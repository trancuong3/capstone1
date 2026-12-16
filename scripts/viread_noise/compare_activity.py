"""Exploratory speech-presence test. No microphone, child recordings or text matching.

Use the compare_viread_denoisers environment and add onnxruntime==1.24.4 and
webrtcvad-wheels==2.0.14. Only --prepare may access the network.
"""
from __future__ import annotations

import argparse
from collections import defaultdict, Counter
import hashlib
from importlib.metadata import version
import json
from pathlib import Path
import sys
import tempfile
import urllib.request

import numpy as np
import onnxruntime as ort
import webrtcvad

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from benchmark_viread_speech import teacher_clips  # noqa: E402
from compare_viread_denoisers import COUNTS, mix  # noqa: E402
from viread_noise.check_negatives import activity, at_level, controls, RATE  # noqa: E402
from viread_noise.corpus import CACHE, demand, read_fleurs, sha, WAV_HASH  # noqa: E402

REV = "63d4a2a7bfce8cd9bb39ed8fa0afcb5236d73e01"
WEIGHTS = CACHE / "silero_vad_16k_op15.onnx"
DIGEST = "59892301a48e373121ff29ef512598b4e5ff7ebba1a461e05d490fb3c21b354b"
URL = f"https://raw.githubusercontent.com/snakers4/silero-vad/{REV}/src/silero_vad/data/{WEIGHTS.name}"


def prepare_model(download=False):
    if WEIGHTS.is_file() and sha(WEIGHTS) == DIGEST:
        return
    if not download:
        raise ValueError("Run compare_activity.py --prepare before testing")
    CACHE.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(URL, timeout=60) as response:
        raw = response.read(2_000_000)
    if hashlib.sha256(raw).hexdigest() != DIGEST:
        raise ValueError("Unexpected Silero model")
    with tempfile.TemporaryDirectory(dir=CACHE) as folder:
        tmp = Path(folder) / "vad.onnx"
        tmp.write_bytes(raw)
        tmp.replace(WEIGHTS)


class Silero:
    """16 kHz streaming v6.3. Reset the context and recurrent state per clip."""
    def __init__(self):
        prepare_model()
        options = ort.SessionOptions()
        options.intra_op_num_threads = options.inter_op_num_threads = 1
        self.session = ort.InferenceSession(str(WEIGHTS), options, providers=["CPUExecutionProvider"])

    def probabilities(self, samples):
        x = np.pad(samples, (64, (-len(samples)) % 512)).astype(np.float32, copy=False)
        state = np.zeros((2, 1, 128), dtype=np.float32)
        sr = np.array(RATE, dtype=np.int64)
        for pos in range(0, len(samples), 512):
            values, state = self.session.run(None, {
                "input": x[None, pos:pos+576], "state": state, "sr": sr,
            })
            p = float(values[0, 0])
            if not 0 <= p <= 1:
                raise ValueError("Bad VAD probability")
            yield p


def webrtc_frames(x, mode):
    vad = webrtcvad.Vad(mode)
    chunk = RATE // 50
    data = np.rint(np.clip(x, -1, 1) * 32767).astype("<i2")
    padded = np.pad(data, (0, (-len(data)) % chunk))
    return [vad.is_speech(frame.tobytes(), RATE) for frame in padded.reshape(-1, chunk)]


def active90(flags, width, size):
    """At least 90 ms flagged, resetting after 320 ms consecutive unflagged sound.

    Count real samples only, including in the last partial frame. This is not
    the vendors' default endpointing or a simulation of the complete UI.
    """
    active = gap = 0
    for i, flag in enumerate(flags):
        n = min(width, size - i * width)
        if n <= 0:
            raise ValueError("Too many windows")
        if flag:
            active += n
            if active >= 1440:
                return True
            gap = 0
        else:
            gap += n
            if gap >= 5120:
                active = 0
    return False


def clips():
    for category, label, x, _ in controls():
        groups = [category]
        if category == "short":
            groups.append("short_clean" if label.endswith("clean") else "short_mixed")
        if category == "no_target":
            groups.append("no_target_" + label)
        yield groups, x
    rooms = {name: demand(name) for name in WAV_HASH}
    # Auxiliary windows never overlap each other or the first third used in controls().
    # They do share environments with the FLEURS mixtures; not 200 independent rooms.
    for name, background in rooms.items():
        start = len(background) // 3
        if len(background) - start < 80 * RATE:
            raise ValueError("Expected 80 seconds after the boundary")
        for i in range(40):
            part = background[start + i * 2 * RATE:start + (i + 1) * 2 * RATE]
            yield ["extra_ambient", "extra_" + name], at_level(part - part.mean(), 0.012)
    for i, (filename, _, speech) in enumerate(read_fleurs("test", COUNTS["test"])):
        for k, name in enumerate(("clean", *rooms)):
            snr = None if name == "clean" else (0 if (i + k) % 2 else 10)
            x = mix(speech, rooms.get(name), snr, f"test/{filename}/{name}", "test")
            yield ["fleurs", "fleurs_" + name, *([] if not k else [f"fleurs_{snr}dB"])], x
    # A different voice in the room cannot be identified as the reader by VAD.
    for _, _, _, speech in teacher_clips():
        yield ["other_voice_only"], at_level(speech, 0.012)


def run():
    silero = Silero()
    results = defaultdict(Counter)
    batch = []
    inputs = 0

    def process(items):
        original = activity([x for _, x in items])
        for (groups, samples), verdict in zip(items, original, strict=True):
            ps = list(silero.probabilities(samples))
            hits = {
                "band_meter": verdict["active90"],
                "webrtc_2": active90(webrtc_frames(samples, 2), 320, len(samples)),
                "webrtc_3": active90(webrtc_frames(samples, 3), 320, len(samples)),
                "silero_0.5": active90([p >= 0.5 for p in ps], 512, len(samples)),
                "silero_0.2": active90([p >= 0.2 for p in ps], 512, len(samples)),
            }
            for group in groups:
                result = results[group]
                result["clips"] += 1
                for key, hit in hits.items():
                    result[key] += int(hit)
                    if key != "band_meter":
                        result["band_and_" + key] += int(hit and hits["band_meter"])

    for groups, x in clips():
        if not len(x) or not np.isfinite(x).all():
            raise ValueError("Invalid clip")
        inputs += 1
        batch.append((groups, x))
        if len(batch) == 48:
            process(batch)
            print("Checked", inputs, flush=True)
            batch = []
    if batch:
        process(batch)
    if inputs != 47 + 200 + 360 + 16:
        raise ValueError("Unexpected fixture size")
    return {
        "version": "activity-1", "exploratory": True, "clips": inputs,
        "metric": "Count with at least 90 ms positive activity per clip. No decoder, no score.",
        "gap_reset_ms": 320, "rate": RATE,
        "on_device_meter": "20 ms onset/hold harness. Not the whole app.",
        "silero": {"revision": REV, "sha256": DIGEST, "bytes": WEIGHTS.stat().st_size,
                   "frame_samples": 512, "context": 64, "thresholds": [0.5, 0.2]},
        "webrtc": {"frame_samples": 320, "modes": [2, 3]},
        "runtime": {name: version(name) for name in ("numpy", "onnxruntime", "webrtcvad-wheels")},
        "counts": dict(sorted(results.items())),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepare", action="store_true")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.prepare:
        prepare_model(True)
        print("Verified Silero VAD", REV)
    else:
        report = run()
        for name in ("no_target", "extra_ambient", "short", "fleurs", "other_voice_only"):
            print(name, dict(report["counts"][name]))
        if args.output:
            args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
