"""Small local parity check on synthetic ViRead previews. Never uses a capture device."""

from __future__ import annotations

import hashlib
import json
import struct
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy import signal

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from viread_noise.engines import RNNoise, RN_DELAY  # noqa: E402

RATE = 48_000
WORKER = Path(__file__).with_name("rnnoise-web.mjs")
DLL_HASH = "2ed431c1e2924d7f8c0e2b785d8f3a55a84b9cdda649b0e7a82392636244ec1d"


def preview(stem: str) -> np.ndarray:
    file = ROOT / "frontend/public/audio/voice-previews" / f"local_{stem}.mp3"
    source, rate = sf.read(file, dtype="float32", always_2d=True)
    # Match ViRead's 16 kHz path, then present the same 48 kHz input to both engines.
    mono16 = signal.resample_poly(source.mean(axis=1), 16_000, rate)
    return signal.resample_poly(mono16[4_000:36_013], 3, 1).astype("<f4")


def dll_clip(engine: RNNoise, source: np.ndarray):
    start = time.perf_counter()
    cpu = time.process_time()
    padded = np.pad(source, (0, (-source.size) % 480 + 3 * 480))
    raw = np.ascontiguousarray(padded * 32768, dtype=np.float32)
    state = engine.lib.rnnoise_create(None)
    if not state:
        raise RuntimeError("RNNoise DLL failed to initialize")
    try:
        for frame in raw.reshape(-1, 480):
            ptr = frame.ctypes.data
            engine.lib.rnnoise_process_frame(state, ptr, ptr)
    finally:
        engine.lib.rnnoise_destroy(state)
    raw /= 32768
    aligned = raw[RN_DELAY : RN_DELAY + source.size]
    stats = {
        "cpuMs": (time.process_time() - cpu) * 1000,
        "ms": (time.perf_counter() - start) * 1000,
    }
    return aligned, raw, stats


def web_clips(clips: list[np.ndarray], chromium: bool):
    data = b"".join(struct.pack("<I", x.nbytes) + x.tobytes() for x in clips)
    cmd = ["node", str(WORKER), "--stats"]
    if chromium:
        cmd.append("--chromium")
    p = subprocess.run(cmd, input=data, capture_output=True, timeout=90)
    if p.returncode:
        raise RuntimeError(p.stderr.decode(errors="replace"))
    stats = [json.loads(line) for line in p.stderr.splitlines()]
    if len(stats) != len(clips) + 1:
        raise RuntimeError("Missing per-clip timings")
    outputs = []
    pos = 0
    for x in clips:
        size = struct.unpack_from("<I", p.stdout, pos)[0]
        if size != x.nbytes:
            raise RuntimeError("Changed clip length")
        outputs.append(np.frombuffer(p.stdout, dtype="<f4", offset=pos + 4, count=x.size))
        pos += size + 4
    if pos != len(p.stdout) or not np.array_equal(outputs[0], outputs[-1]):
        raise RuntimeError("Unexpected binary data or non-deterministic state reset")
    if any(not np.isfinite(x).all() for x in outputs):
        raise RuntimeError("Invalid waveform")
    return outputs, stats


def peak_lag(output, reference):
    return int(np.argmax(signal.correlate(output, reference, method="fft"))) - reference.size + 1


def main():
    engine = RNNoise()
    with engine.dll.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != DLL_HASH:
            raise ValueError("Wrong comparison DLL")
    voice = preview("central_ngoc_tran__female")
    other = preview("north_ngoc_linh__male")
    fan = np.sin(2 * np.pi * 50 * np.arange(voice.size) / RATE)
    fan += 0.10 * np.random.default_rng(41).standard_normal(voice.size)
    mixed = voice + fan * (voice.std() / fan.std())
    # An independent broadband pulse measures the delay against the input,
    # without relying on the DLL and the browser having the same trim.
    pulse = np.random.default_rng(48).standard_normal(24_007).astype("<f4") * 0.02
    pulse[:8_000] = pulse[-8_000:] = 0
    clips = [voice, mixed.astype("<f4"), other, pulse, np.zeros(0, "<f4"), voice]
    reference = [dll_clip(engine, x) for x in clips[:3]]
    node, node_stats = web_clips(clips, False)
    chrome, chrome_stats = web_clips(clips, True)
    _, raw_pulse, _ = dll_clip(engine, pulse)
    pulse_lags = [
        peak_lag(raw_pulse, pulse),
        peak_lag(chrome[3], pulse),
        peak_lag(node[3], pulse),
    ]
    if pulse_lags != [960, 0, 0]:
        raise RuntimeError(f"Pulse timing mismatch: {pulse_lags}")
    results = []
    for i, (aligned, raw, timing) in enumerate(reference):
        lag = peak_lag(chrome[i], aligned)
        corr = float(np.corrcoef(chrome[i], aligned)[0, 1])
        diff = float(np.max(np.abs(chrome[i] - node[i])))
        if lag or corr < 0.99 or diff > 1e-5:
            raise RuntimeError(f"Parity failed on fixture {i}: {lag=}, {corr=}, {diff=}")
        results.append({
            "clip": ["clean_a", "fan_a", "clean_b"][i],
            "samples": int(aligned.size),
            "rawDllLagVsAlignedWeb": peak_lag(raw, chrome[i]),
            "webLagVsAlignedDll": lag,
            "webVsDllCorrelation": corr,
            "webVsDllRmse": float(np.sqrt(np.mean((chrome[i] - aligned) ** 2))),
            "webVsNodeMaxAbs": diff,
            "dll": timing,
            "node": node_stats[i + 1],
            "chromium": chrome_stats[i + 1],
        })
    print(json.dumps({
        "pulseLagSamplesDllRawChromiumNode": pulse_lags,
        "nodeStart": node_stats[0],
        "chromiumStartIncludingBrowser": chrome_stats[0],
        "clips": results,
    }, indent=2))


if __name__ == "__main__":
    main()
