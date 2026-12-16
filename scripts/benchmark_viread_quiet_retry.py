"""Offline no-onset counterfactual for ViRead's one-word retry.

Requires the speech lab's Python environment and Node 24. No device, account,
audio upload, training, text hints, microphone, or network access during replay.
Only --prepare fetches verified public dependencies, never user assets.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass
from hashlib import sha256
from importlib.metadata import version
import json
import os
from pathlib import Path
import subprocess
import sys

# Use one numerical thread even when the parent shell enables parallel BLAS.
for key in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ[key] = "1"

import numpy as np
from scipy import signal
import soundfile as sf

from benchmark_viread_speech import DIGESTS, RATE, REVISION, ROOT, model_file, teacher_clips
from viread_noise.corpus import CACHE, WAV_HASH, demand, fetch_demand, sha

JS = ROOT / "scripts/viread_noise/quiet-retry.mjs"
FIXTURES = ROOT / "frontend/public/audio/word-samples"
N = 3 * RATE
START = 600 * RATE // 1000
TEST_LEVELS = (0.0008, 0.001, 0.0012, 0.0015, 0.0018, 0.002, 0.0025, 0.003, 0.004, 0.005)
BACKGROUND_LEVELS = (0.0004, 0.0008, 0.0015, 0.012)
PLAYBACK_LEVELS = (0.0004, 0.0006, 0.0008, 0.001, 0.0015)
WORDS = {
    "nang": ("thực", "d424c561454f12a43cd978daf0596c3bc23b3ff4014e2d8135595652bf0ee84f"),
    "sac": ("thức", "d913cbf9ee3de337141390ef01496b225efbb1c055168a8f6d70ec8ca33c8ed7"),
}
MODELS = {k: v for k, v in DIGESTS.items() if k != "dpdfnet2.onnx"}
COUNTS = {"silence": 1, "hum": 8, "click": 4, "clean_target": 20, "room_only": 200,
          "room_target": 40, "other_voice_only": 64, "other_voice_target": 32,
          "speaker_only": 20}


@dataclass(frozen=True)
class Case:
    group: str
    pcm: np.ndarray
    reference: str = ""
    level: float = 0.0
    room: str = ""
    snr: int | None = None
    playback: str = ""


def level_adjust(x, level):
    rms = np.sqrt(np.mean(np.square(x, dtype=np.float64)))
    if not np.isfinite(rms) or rms <= 1e-10 or not level > 0:
        raise ValueError("Expected nonzero audio at a positive level")
    return np.asarray(x * (level / rms), dtype="<f4")


def fixtures():
    for accent, (word, digest) in WORDS.items():
        source = FIXTURES / f"thuc-{accent}.wav"
        if sha(source) != digest:
            raise ValueError("The source words changed")
        raw, rate = sf.read(source, dtype="float32", always_2d=True)
        samples = signal.resample_poly(raw.mean(axis=1), RATE, rate)
        if not 0 < len(samples) < N - START:
            raise ValueError("Unexpected word duration")
        yield word, samples


def place(word, level, background=None, snr=None):
    """Equalize only the background portion concurrent with this word file."""
    output = np.zeros(N, dtype="<f4")
    window = slice(START, START + len(word))
    if background is not None:
        if len(background) != N or snr not in (0, 10):
            raise ValueError("Invalid paired background")
        scale = level * 10 ** (-snr / 20)
        bed = background - background.mean()
        base_rms = np.sqrt(np.mean(np.square(bed[window], dtype=np.float64)))
        if not base_rms > 1e-10:
            raise ValueError("No background in the target interval")
        output[:] = bed * (scale / base_rms)
    output[window] += level_adjust(word, level)
    return output


def speaker_path(word):
    """Construct a counterexample, not a calibrated room or device model."""
    band = signal.butter(2, (180, 4200), btype="bandpass", fs=RATE, output="sos")
    filtered = signal.sosfilt(band, word)
    delayed = np.zeros(len(word) + 304)
    for delay, gain in ((0, 1.0), (112, 0.25), (304, 0.1)):
        delayed[delay:delay + len(word)] += filtered * gain
    return delayed


def cases():
    yield Case("silence", np.zeros(N, dtype="<f4"))
    times = np.arange(N) / RATE
    for freq in (50, 60):
        for level in BACKGROUND_LEVELS:
            yield Case("hum", level_adjust(np.sin(2 * np.pi * freq * times), level), level=level)
    for width in (1, 16, 32, 64):
        x = np.zeros(N, dtype="<f4")
        x[START:START + width] = 0.1
        yield Case("click", x)
    words = list(fixtures())
    for word, x in words:
        for level in TEST_LEVELS:
            yield Case("clean_target", place(x, level), word, level)
    # Challenge added after the main run. No target reader. A second device
    # plays a model answer with a different spectrum and two early reflections.
    hiss = np.random.default_rng(20261216).standard_normal(N)
    for word, x in words:
        sample = speaker_path(x)
        for level in PLAYBACK_LEVELS:
            for bed, snr in ((None, None), (hiss, 10)):
                yield Case("speaker_only", place(sample, level, bed, snr), level=level,
                           snr=snr, playback=word)
    for name in WAV_HASH:
        # One channel, ten disjoint intervals, each replayed at four levels.
        # Keep the fixed positive mixtures separate from those intervals.
        room = demand(name)
        for sec in range(180, 210, 3):
            part = room[sec * RATE:(sec + 3) * RATE]
            for level in BACKGROUND_LEVELS:
                yield Case("room_only", level_adjust(part - part.mean(), level), level=level, room=name)
        bed = room[210 * RATE:213 * RATE]
        for word, x in words:
            for level in (0.0008, 0.0015):
                for snr in (0, 10):
                    yield Case("room_target", place(x, level, bed, snr), word, level, name, snr)
        del room, part, bed
    for _, _, _, voice in teacher_clips():
        if len(voice) < N:
            raise ValueError("Expected a three-second teacher extract")
        bed = voice[:N]
        for level in BACKGROUND_LEVELS:
            yield Case("other_voice_only", level_adjust(bed, level), level=level)
        for word, x in words:
            yield Case("other_voice_target", place(x, 0.0008, bed, 0), word, 0.0008, snr=0)


def packet(x):
    if x.shape != (N,) or not np.isfinite(x).all() or np.max(np.abs(x)) >= 0.99:
        raise ValueError("Expected an unclipped, finite three-second take")
    x = np.asarray(x, dtype="<f4")
    y = signal.resample_poly(x, 3, 1).astype("<f4")
    if len(y) != 3 * N:
        raise ValueError("Incorrect analyser sample count")
    # No answer, clip id, scenario, level, speaker or expected transcript.
    return x.tobytes() + y.tobytes()


def score(case, event):
    """Compare no extra attempt, a narrow LOW_VOLUME attempt and a broad attempt.

    Observed onsets get no new processing. A broader probe passes all timeouts
    supported by the existing short-word quality gate, including background.
    """
    onset = event["onset"]
    c = Counter(clips=1, observed=int(onset), discarded=int(not onset))
    c.update({"different_onset_30fps": int(event["onset30"] != onset),
              "different_onset_120fps": int(event["onset120"] != onset)})
    if onset:
        if "tokens" in event:
            raise ValueError("Unexpected replay of an observed take")
        return c
    status = event["status"]
    c["timeout_" + status.lower()] += 1
    if event["blocked"]:
        if event.get("prepared") or "tokens" in event:
            raise ValueError("A blocked recording reached the worker")
        return c
    narrow = (status == "LOW_VOLUME" and event["speechMs"] == 0
              and not event["clipped"] and not event["active"])
    if event["prepared"] != ("tokens" in event):
        raise ValueError("Missing worker reply")
    n = event.get("tokens", 0)
    if not isinstance(n, int) or n < 0 or (n == 1) != ("single" in event):
        raise ValueError("Bad anonymous token result")
    match = bool(case.reference and n == 1 and
                 sha256(case.reference.encode()).hexdigest() == event["single"])
    for policy in (("broad", "low") if narrow else ("broad",)):
        c[policy + "_eligible"] += 1
        c[policy + "_worker"] += int(event["prepared"])
        c[policy + "_nonempty"] += int(n > 0)
        c[policy + "_one_token"] += int(n == 1)
        if case.reference:
            c[policy + "_exact"] += int(match)
            c[policy + "_off_target"] += int(n > 0 and not match)
        else:
            c[policy + "_one_of_two"] += int(n == 1 and any(
                sha256(word.encode()).hexdigest() == event["single"] for word, _ in WORDS.values()))
            if case.playback:
                c[policy + "_playback_exact"] += int(
                    n == 1 and sha256(case.playback.encode()).hexdigest() == event["single"])
    return c


def validate(c, positive):
    if c["observed"] + c["discarded"] != c["clips"]:
        raise ValueError("Unaccounted takes")
    for p in ("broad", "low"):
        if not (0 <= c[p + "_one_token"] <= c[p + "_nonempty"] <= c[p + "_worker"]
                <= c[p + "_eligible"] <= c["discarded"]):
            raise ValueError("Invalid gate counts")
        if positive:
            if c[p + "_exact"] + c[p + "_off_target"] != c[p + "_nonempty"]:
                raise ValueError("Unaccounted recognition results")
            if c[p + "_exact"] > c[p + "_one_token"]:
                raise ValueError("Exact result has more than one token")
        elif not (c[p + "_playback_exact"] <= c[p + "_one_of_two"] <= c[p + "_one_token"]):
            raise ValueError("Invalid false match count")
    for name, value in c.items():
        if name.startswith("low_") and value > c["broad_" + name[4:]]:
            raise ValueError("The narrow arm must be a subset")


def hashes():
    paths = [JS, Path(__file__).resolve(), ROOT / "scripts/benchmark_viread_speech.py",
             ROOT / "scripts/viread_noise/corpus.py",
             ROOT / "frontend/public/workers/sherpa-stt-worker.js"]
    paths += [ROOT / "frontend/lib/reading" / (s + ".ts")
              for s in ("audio-quality", "short-word-audio", "word-practice-engine")]
    paths += [ROOT / "frontend/public/wasm/sherpa" / s for s in
              ("sherpa-onnx-asr.js", "sherpa-onnx-wasm-main-vad-asr-clean.js",
               "sherpa-onnx-wasm-main-vad-asr.wasm")]
    return {p.relative_to(ROOT).as_posix(): sha(p) for p in paths}


def run():
    fingerprints = hashes()
    for name in MODELS:
        model_file(name, CACHE.parent, False)
    groups = defaultdict(Counter)
    strata = defaultdict(Counter)
    count = 0
    with subprocess.Popen(
        ["node", "--v8-pool-size=1", "--wasm-num-compilation-tasks=1", str(JS)],
        cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ) as child:
        try:
            handshake = json.loads(child.stdout.readline())
            if handshake.get("protocol") != 1:
                raise ValueError("Unexpected Node probe")
            for case in cases():
                child.stdin.write(packet(case.pcm))
                child.stdin.flush()
                line = child.stdout.readline()
                if not line:
                    raise RuntimeError("Short-word probe stopped")
                event = json.loads(line)
                counts = score(case, event)
                groups[case.group].update(counts)
                if case.level:
                    strata[f"{case.group}/rms_{case.level:.4f}"].update(counts)
                if case.snr is not None:
                    strata[f"{case.group}/snr_{case.snr}"].update(counts)
                elif case.playback:
                    strata["speaker_only/no_hiss"].update(counts)
                if case.room:
                    strata[f"{case.group}/room_{case.room}"].update(counts)
                count += 1
                if count % 25 == 0:
                    print("Checked takes", count, flush=True)
            child.stdin.close()
            if child.wait(timeout=30):
                raise RuntimeError("Worker simulation failed")
        finally:
            if child.poll() is None:
                child.terminate()
    if {key: value["clips"] for key, value in groups.items()} != COUNTS or hashes() != fingerprints:
        raise ValueError("Unexpected case count or a dependency changed during replay")
    for key, result in [*groups.items(), *strata.items()]:
        validate(result, key.split("/")[0].endswith("_target"))
    return {
        "scope": "Offline counterfactual after no onset. Decoded PCM and synthetic clocks. "
                 "No microphone, child participants, prompts, browser STT, scores or network. "
                 "Only timeouts enter the lab worker. This is not an app-level accuracy study.",
        "design": {
            "primary_fps": 60, "sensitivity_fps": [30, 120], "poll_ms": 60, "timeout_ms": 3000,
            "analyser_samples": 2048, "analyser_hz": 48000, "pcm_hz": RATE, "onset_offset_ms": 600,
            "clean_rms": TEST_LEVELS, "control_rms": BACKGROUND_LEVELS,
            "room_windows_seconds": "channel 01, [180,210) in 3 s intervals and [210,213) for mixtures",
            "teacher_windows_seconds": "first 3 s of each of 16 synthetic previews",
            "speaker_only": "Post hoc challenge without a reader. Bandpass 180-4200 Hz, taps "
                            "0/7/19 ms at 1/0.25/0.1. With or without 10 dB synthetic white noise.",
            "playback_rms": PLAYBACK_LEVELS,
            "snr": "RMS over the target WAV interval. Same background offset within each pair.",
            "decoder": "Unmodified ViRead worker and packaged Sherpa WASM. Final beam 4, no hints.",
            "baseline": "Discard every no-onset take. Extra decodes and transcripts are both zero.",
            "low": "Timeout, low volume, zero speech duration, inactive, unclipped, quality gate allows.",
            "broad": "All timeouts passing the short-word quality gate, including background.",
            "scoring": "NFC lowercase letter/number/underscore tokens. Exact requires one equal token.",
            "counts": "Absent counters are zero. Strata overlap. Distinct levels reuse the same sources.",
        },
        "sources": {
            "model_revision": REVISION, "models": MODELS, "dependencies": fingerprints,
            "words": {key: digest for key, (_, digest) in WORDS.items()}, "demand": WAV_HASH,
            "teacher_set_sha256": sha256("".join(sha(path) for path in sorted(
                (ROOT / "frontend/public/audio/voice-previews").glob("*__*.mp3"))).encode()).hexdigest(),
            "node": handshake["node"], "python": sys.version.split()[0],
            "libraries": {k: version(k) for k in ("numpy", "scipy", "soundfile")},
            "libsndfile": sf.__libsndfile_version__,
        },
        "takes": count, "groups": groups, "strata": strata,
    }


def prepare():
    CACHE.mkdir(parents=True, exist_ok=True)
    for name in MODELS:
        model_file(name, CACHE.parent, True)
    for name in WAV_HASH:
        fetch_demand(name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--prepare", action="store_true", help="Fetch public models and DEMAND assets only")
    mode.add_argument("--output", type=Path, help="Write aggregate JSON without identifiers or transcripts")
    args = parser.parse_args()
    if args.prepare:
        prepare()
    else:
        report = run()
        args.output.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        print("Checked takes", report["takes"], "with local Sherpa WASM")
