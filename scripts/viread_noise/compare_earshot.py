"""Compare the small WASM detector on the same 623 clips as compare_activity.

Offline only. This never uses the microphone or stores audio or transcripts.
Thresholds are exploratory. The primary 0.5 is the package recommendation.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import struct
import subprocess
import sys

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from viread_noise.compare_activity import active90, clips  # noqa: E402
from viread_noise.corpus import sha  # noqa: E402
from viread_noise.build_earshot import PUBLIC, WASM, BINARY_HASH  # noqa: E402

FRAME = 256
MODEL = PUBLIC / WASM
THRESHOLDS = (0.2, 0.5)
REPORTS = ROOT / "docs/research/viread-reading-lab"


def predict(batch, model):
    packet = bytearray()
    for _, x in batch:
        if not len(x) or not np.isfinite(x).all() or x.ndim != 1:
            raise ValueError("Invalid audio")
        pcm = np.asarray(x, dtype="<f4").tobytes()
        packet.extend(struct.pack("<I", len(pcm)))
        packet.extend(pcm)
    answer = subprocess.run(
        ["node", str(Path(__file__).with_name("earshot-probe.mjs")), str(model)],
        input=packet, stdout=subprocess.PIPE, check=True, timeout=90,
    )
    return json.loads(answer.stdout)


def run(model=MODEL):
    if sha(model) != BINARY_HASH:
        raise ValueError("Unexpected Earshot WASM")
    results = defaultdict(Counter)
    batch = []
    timings, durations = [], []
    runtime = set()

    def process():
        reply = predict(batch, model)
        runtime.add(reply["node"])
        for (groups, x), item in zip(batch, reply["results"], strict=True):
            p = np.array(item["scores"])
            if len(p) != (len(x) + FRAME - 1) // FRAME or not ((p >= 0) & (p <= 1)).all():
                raise ValueError("Invalid probability stream")
            timings.append(item["elapsed"])
            durations.append(len(x) / 16)
            hits = {f"earshot_{v}": active90(p >= v, FRAME, len(x)) for v in THRESHOLDS}
            for group in groups:
                result = results[group]
                result["clips"] += 1
                for key, hit in hits.items():
                    result[key] += int(hit)

    for groups, x in clips():
        batch.append((groups, x))
        if len(batch) == 48:
            process()
            batch.clear()
    if batch:
        process()
    previous = json.loads((REPORTS / "speech-vad.json").read_text("utf-8"))
    if (len(timings) != previous["clips"] or len(runtime) != 1
            or {k: v["clips"] for k, v in results.items()} !=
            {k: v["clips"] for k, v in previous["counts"].items()}):
        raise ValueError("Fixture set differs")
    return {
        "source": "pykeio/earshot 2.0.0", "exploratory": True,
        "sha256": sha(model), "wasm_bytes": model.stat().st_size,
        "node": runtime.pop(), "frame_samples": FRAME, "rate": 16000, "clips": len(timings),
        "criteria": "90 ms positive within clip, reset after 320 ms. See speech-vad.json.",
        "timing_scope": "Warmed Node WASM plus frame copy, excludes module setup and transport.",
        "ms_per_audio_second_median": round(float(np.median(np.array(timings) * 1000 / durations)), 4),
        "ms_per_audio_second_p95": round(float(np.percentile(np.array(timings) * 1000 / durations, 95)), 4),
        "counts": dict(sorted(results.items())),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, default=MODEL)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    report = run(args.model)
    for key in ("no_target", "extra_ambient", "short", "fleurs", "other_voice_only", "hum"):
        print(key, dict(report["counts"][key]))
    print("Milliseconds per second, median and p95:",
          report["ms_per_audio_second_median"], report["ms_per_audio_second_p95"])
    if args.output:
        args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
