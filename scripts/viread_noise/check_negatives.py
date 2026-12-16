"""Negative controls and short-word checks. No child or microphone input.

Run after compare_viread_denoisers.py --prepare. All inputs are fixtures,
generated signals or the development part of the five DEMAND recordings.
Do not infer whether other speakers were present from blank/nonblank alone.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
import json
from pathlib import Path
import struct
import subprocess
import sys

import numpy as np
from scipy import signal
import soundfile as sf

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from benchmark_viread_speech import teacher_clips, tokens  # noqa: E402
from compare_viread_denoisers import (  # noqa: E402
    WorkerInput, count_errors, decode, make_engine, make_recognizer, mix, rms, variants,
)
from viread_noise.corpus import demand, WAV_HASH  # noqa: E402

RATE = 16000
ENGINES = {"base": "full", "wiener": "full", "dpdfnet2": "mix25"}


def at_level(x, level):
    return np.clip(x * (level / max(rms(x), 1e-10)), -0.98, 0.98).astype("<f4")


def controls():
    t = np.arange(2 * RATE) / RATE
    yield "silence", "zero", np.zeros_like(t, dtype="<f4"), []
    for hz in (50, 60):
        for harmonic in (0, 0.2):
            y = np.sin(2 * np.pi * hz * t) + harmonic * np.sin(4 * np.pi * hz * t)
            yield "hum", str(hz) + ("-harmonic" if harmonic else ""), at_level(y, 0.012), []
    rooms = {name: demand(name) for name in WAV_HASH}
    for room, background in rooms.items():
        for sec in (1, 19, 43, 77):
            part = background[sec * RATE:(sec + 2) * RATE]
            yield "no_target", room, at_level(part - part.mean(), 0.012), []
    # Project fixtures for the two contrasted tones. Preserve both ends,
    # and expose failures on isolated words even if long sentences are easy.
    for accent, word in (("sac", "thức"), ("nang", "thực")):
        data, sr = sf.read(ROOT / f"frontend/public/audio/word-samples/thuc-{accent}.wav",
                           dtype="float32", always_2d=True)
        clip = signal.resample_poly(data.mean(axis=1), RATE, sr)
        for level in (0.005, 0.025):
            x = at_level(clip, level)
            yield "short", f"{accent}-clean", x, tokens(word)
            for room in ("PCAFETER", "NRIVER", "DKITCHEN"):
                y = mix(x, rooms[room], 0, f"short-v1/{accent}/{room}", "dev")
                yield "short", f"{accent}-{room}", y, tokens(word)
    for i, (_, region, reference, x) in enumerate(teacher_clips()):
        if i not in (0, 6, 15):
            continue
        for level in (0.005, 0.025):
            yield "sentence", region, at_level(x, level), reference


def activity(clips):
    pcm = [np.asarray(x, dtype="<f4").tobytes() for x in clips]
    data = b"".join(struct.pack("<I", len(x)) + x for x in pcm)
    raw = subprocess.run(["node", str(Path(__file__).with_name("check_negative_activity.mjs"))],
                         input=data, capture_output=True, check=True, timeout=45)
    return json.loads(raw.stdout)["results"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    clips = list(controls())
    probes = activity([x for _, _, x, _ in clips])
    rec = make_recognizer()
    counts = {}
    for name, choice in ENGINES.items():
        engine = make_engine(name)
        group_counts = defaultdict(lambda: defaultdict(int))
        with WorkerInput() as prepare:
            for (category, label, x, reference), probe in zip(clips, probes, strict=True):
                filtered = engine(x)
                y = filtered if choice == "full" else dict(variants(filtered, x, True))[choice]
                hypothesis = decode(rec, prepare(y))
                groups = [category]
                if category == "no_target":
                    groups.append("room_" + label)
                if category == "short":
                    groups.append("short_clean" if label.endswith("clean") else "short_mixed")
                    groups.append("tone_" + label.split("-")[0])
                for group in groups:
                    bucket = group_counts[group]
                    bucket["clips"] += 1
                    bucket["onset_original"] += int(probe["onset"])
                    bucket["active90_original"] += int(probe["active90"])
                    bucket["nonempty"] += int(bool(hypothesis))
                    bucket["onset_and_nonempty"] += int(probe["onset"] and bool(hypothesis))
                    bucket["active90_and_nonempty"] += int(probe["active90"] and bool(hypothesis))
                    bucket["output_tokens"] += len(hypothesis)
                    if reference:
                        edits = count_errors(reference, hypothesis)
                        bucket["reference_tokens"] += edits["tokens"]
                        bucket["errors"] += edits["errors"]
                        bucket["tone_only"] += edits["tone_only_sub"]
                        bucket["exact"] += int(reference == hypothesis)
        counts[name] = group_counts
        print(name, "ambient", group_counts["no_target"]["nonempty"], "short exact",
              group_counts["short"]["exact"], "sentence errors", group_counts["sentence"]["errors"], flush=True)
    report = {
        "protocol": "speech-controls-1.1", "n_unique_inputs": len(clips),
        "n_runs": len(clips) * len(ENGINES), "input_hz": RATE, "variants": ENGINES,
        "detector": "Same onset and 90 ms activity probe on original input for every condition. No decode gating.",
        "evaluation": "Each clip decoded once as final, no reference prompt or voicedDurationMs override.",
        "counts": counts,
    }
    if args.output:
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
