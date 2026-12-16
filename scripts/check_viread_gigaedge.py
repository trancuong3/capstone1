"""Additional GigaEdge controls. Run separately after the main offline comparison."""
from __future__ import annotations

import argparse
from collections import Counter
from itertools import islice
import json
from pathlib import Path
from time import perf_counter

from viread_noise.gigaedge import Quality48, RATE, limit_process_tree


def negatives(engine):
    """Reuse the first 25 control inputs, all before the project's voice fixtures."""
    from analyze_viread_denoisers import PLAN, REPORTS
    from compare_viread_denoisers import WORKER, WorkerInput, decode, make_recognizer, sha
    from viread_noise.check_negatives import activity, controls

    if sha(WORKER) != json.loads(PLAN.read_text("utf-8"))["worker_sha256"]:
        raise ValueError("Worker differs from the locked comparison")
    old = json.loads((REPORTS / "speech-negatives.json").read_text("utf-8"))
    if (old["protocol"] != "speech-controls-1.1" or old["input_hz"] != RATE
            or old["variants"]["dpdfnet2"] != "mix25" or old["variants"]["base"] != "full"):
        raise ValueError("Negative-control reference changed")
    clips = list(islice(controls(), 25))
    expected = {"silence": 1, "hum": 4, "no_target": 20}
    if Counter(name for name, _, _, _ in clips) != expected or any(ref for _, _, _, ref in clips):
        raise ValueError("Unexpected negative-control inputs")
    probes = activity([x for _, _, x, _ in clips])
    recognizer = make_recognizer()
    groups = {key: Counter() for key in expected}
    with WorkerInput() as prepare:
        for (category, _, x, _), probe in zip(clips, probes, strict=True):
            hypothesis = decode(recognizer, prepare(engine(x)))
            groups[category].update(
                clips=1, nonempty=int(bool(hypothesis)), output_tokens=len(hypothesis),
                active90_original=int(probe["active90"]),
                active90_and_nonempty=int(probe["active90"] and bool(hypothesis)),
            )
    comparison = {"quality48": groups}
    for key in ("base", "dpdfnet2"):
        comparison[key] = {}
        for group, counts in groups.items():
            prior = old["counts"][key][group]
            if any(prior[k] != counts[k] for k in ("clips", "active90_original")):
                raise ValueError(f"Control group mismatch: {group}")
            comparison[key][group] = {field: prior[field] for field in counts}
    return comparison


def timing(engine):
    """Compare the two exact adapters on paired snippets, alternating first position."""
    import numpy as np
    from compare_viread_denoisers import make_engine, mix, variants
    from viread_noise.corpus import WAV_HASH, demand, read_fleurs

    dev = read_fleurs("dev", 24)
    rooms = {name: demand(name) for name in WAV_HASH}
    dpdf = make_engine("dpdfnet2")

    def mix25(x):
        return next(y for name, y in variants(dpdf(x), x, True) if name == "mix25")

    methods = {"quality48": engine, "dpdfnet2_mix25": mix25}
    samples = []
    for key, _, clip in dev[:2]:
        start = len(clip)//2 - RATE
        if start < 0:
            raise ValueError("Expected at least two seconds")
        for name, noise in rooms.items():
            x = clip[start:start + RATE * 2]
            samples.append(mix(x, noise, 0, f"gigaedge-speed/{key}/{name}", "dev"))
    for denoise in methods.values():
        denoise(samples[0])  # warm-up excluded
    rows = []
    for i, x in enumerate(samples):
        for repeat in range(2):
            order = list(methods)
            if (i + repeat) % 2:
                order.reverse()
            row = {"clip": i, "first": order[0]}
            for label in order:
                started = perf_counter()
                y = methods[label](x)
                row[label] = round((perf_counter() - started) * 1000, 3)
                if not np.isfinite(y).all() or y.shape != x.shape:
                    raise ValueError("Invalid paired timing output")
            rows.append(row)
    stats = {}
    for name in methods:
        values = np.array([row[name] for row in rows])
        stats[name] = {"median_ms": round(float(np.median(values)), 3),
                       "p95_ms": round(float(np.percentile(values, 95)), 3)}
    return {
        "input": "two central seconds of first two dev prompts, five DEMAND backgrounds, 0 dB",
        "unique_inputs": len(samples), "runs_per_method": len(rows),
        "excludes": "initialization, ASR, ViRead worker, microphone, browser",
        "quality48_includes": "16-48-16 kHz SDK resampling and local pipe transfer",
        "dpdfnet2_includes": "12 dB attenuation limit, 100 ms tail padding, mix25",
        "stats": stats, "milliseconds": rows,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    peak = limit_process_tree()
    with Quality48() as engine:
        result = {
            "exploratory_only": True, "negative_protocol": "speech-controls-1.1, first 25",
            "negative_counts": negatives(engine), "paired_filter_timing": timing(engine),
            "peak_job_commit_bytes": peak(),
        }
    args.output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(result["negative_counts"]["quality48"], result["paired_filter_timing"]["stats"])


if __name__ == "__main__":
    main()
