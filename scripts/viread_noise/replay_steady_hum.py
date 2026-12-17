"""Compare the browser's final-only hum control on actual segment boundaries.

No microphone, recording or service. Inputs are public evaluation clips. Only
aggregates and source hashes are written. Native CPU ASR replaces WASM inference.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np
import sherpa_onnx

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))

from benchmark_viread_steady_hum import SOURCE, cases
from viread_noise.replay_boundaries import (
    CONTROLLER,
    FLEURS_REV,
    JS,
    PAIRED,
    RULES,
    WAV_HASH,
    WORKER,
    compare_stats,
    count_errors,
    decoder,
    demand,
    mix,
    read_fleurs,
    sha,
    stimuli,
    summarize,
    tokens,
)

TRANSFER = SOURCE.with_name("browser-wasm-stt.ts")


def reserve_controls():
    rooms = {name: demand(name) for name in WAV_HASH}
    data = read_fleurs("test", 180, append_long=True)
    for i, (key, ref, x) in enumerate(data[120:], 120):
        for k, name in enumerate(("clean", *rooms)):
            snr = None if not k else 0 if (i + k) % 2 else 10
            yield (
                i,
                name,
                snr,
                mix(x, rooms.get(name), snr, f"test/{key}/{name}", "test"),
                tokens(ref),
            )


def run(split, previews, quick=False):
    rows = defaultdict(list)
    durations = []
    maxima = Counter()
    mix_counts = Counter()
    if split == "holdout-controls":
        stream = reserve_controls()
    elif split == "controls":
        stream = stimuli("validation")
    else:
        stream = (
            (i, group, db, x, ref) for i, group, db, x, _, ref in cases(split, quick)
        )
    with decoder(previews) as (_, simulate):
        for n, (i, group, db, x, ref) in enumerate(stream, 1):
            data = simulate(x, ref, ["original", "hum"])
            original, edited = data["original"], data["hum"]
            for key in (
                "calls",
                "preview_samples",
                "finals",
                "first_final",
                "forced",
                "decode_samples",
                "peak_window",
            ):
                if original[key] != edited[key]:
                    raise ValueError("Filter changed capture decisions: " + key)
            if len(edited["copy_ms"]) != original["finals"]:
                raise ValueError("Missed a final window")
            durations.extend(edited["copy_ms"])
            mix_counts[group] += int(edited["filtered"] > 0)
            maxima["largest_window_samples"] = max(
                maxima["largest_window_samples"], original["peak_window"]
            )
            base = count_errors(ref, tokens(original["transcript"]))
            for model, item in data.items():
                counts = compare_stats(item, original, ref)
                counts["filtered"] = item.get("filtered", 0)
                score = count_errors(ref, tokens(item["transcript"]))
                rows[model].append(
                    {
                        "pair": (i, group),
                        "snr": db,
                        "base": base,
                        "score": score,
                        "stats": counts,
                    }
                )
            if n % 12 == 0:
                print("Paired controller replays", n, flush=True)
    expected = 360 if split.endswith("controls") else 72 if split == "dev" else 180
    if not durations or len(rows["hum"]) != (24 if quick else expected):
        raise ValueError("Incomplete replay")
    sources = (
        WORKER,
        JS,
        RULES,
        CONTROLLER,
        TRANSFER,
        SOURCE,
        Path(__file__),
        Path(__file__).with_name("corpus.py"),
        ROOT / "scripts/benchmark_viread_steady_hum.py",
    )
    return {
        "scope": "Virtual 20 ms capture, actual client final transfer and worker, native CPU ASR. "
        "No competing in-flight tasks. No verified child speakers. Times exclude recognition.",
        "design": {
            "split": split,
            "quick": quick,
            "fleurs": FLEURS_REV,
            "noise": WAV_HASH,
            "interims_and_book_reconciliation": previews,
            "bootstrap": PAIRED,
            "sherpa_onnx": sherpa_onnx.__version__,
            "limit_ms": 3600,
            "carry_ms": 320,
            "sha256": {p.name: sha(p) for p in sources},
        },
        "changed_clips_by_group": dict(mix_counts),
        "maxima": dict(maxima),
        "copy_and_filter_ms_p50_p95": np.round(
            np.percentile(durations, [50, 95]), 3
        ).tolist(),
        "methods": {key: summarize(items) for key, items in rows.items()},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "split", choices=("dev", "test", "controls", "holdout", "holdout-controls")
    )
    parser.add_argument("--no-previews", action="store_true")
    parser.add_argument("--quick", action="store_true")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.quick and args.split != "dev":
        parser.error("Use dev for a smoke test")
    result = run(args.split, not args.no_previews, args.quick)
    for policy, summary in result["methods"].items():
        print(policy, summary["all"], summary["vs_original"])
    if args.output:
        args.output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
