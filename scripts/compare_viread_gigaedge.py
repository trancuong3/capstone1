"""Exploratory quality48 comparison against the existing FLEURS-v1 paired rows.

Run with the research Python used by compare_viread_denoisers.py. Only --prepare
downloads anything. The default run uses no mic and writes counters only.
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import time

from viread_noise.gigaedge import FILES, FOLDER, RATE, Quality48, limit_process_tree, prepare

ROWS = FOLDER / "test-quality48.jsonl"
USAGE = FOLDER / "usage.json"
ENGINE = "gigaedge-quality48-v1"


def fingerprint(plan):
    return {
        "version": plan["experiment"], "engine": ENGINE, "split": "test",
        "worker": plan["worker_sha256"], "blend": False,
        "sha256": {key: item[2] for key, item in FILES.items()},
    }


def validate_row(row, expected_run, baseline):
    from analyze_viread_denoisers import FIELDS
    key = (row["case"], row["condition"])
    if (row["run"] != expected_run or type(key[0]) is not int or key not in baseline
            or set(row["results"]) != {"full"}):
        raise ValueError(f"Unexpected GigaEdge row: {key}")
    original, item = baseline[key], row["results"]["full"]
    for field in ("snr", "samples"):
        if row[field] != original[field] or type(row[field]) is not type(original[field]):
            raise ValueError(f"Unpaired {field}: {key}")
    for field in ("chars", "tokens"):
        if item[field] != original["results"]["full"][field]:
            raise ValueError(f"Reference mismatch: {key}")
    if (any(type(item[f]) is not int or item[f] < 0 for f in FIELDS)
            or item["errors"] > item["tokens"] + item["ins"]
            or item["del"] + item["ins"] + item["tone_only_sub"] > item["errors"]):
        raise ValueError(f"Invalid edits: {key}")
    for ms in (row["filter_ms"], item["decode_ms"]):
        if type(ms) not in (int, float) or not math.isfinite(ms) or ms < 0:
            raise ValueError(f"Invalid timing: {key}")
    return key


def read_rows(path, run, baseline, *, partial=False):
    result = {}
    if path.exists():
        for line in path.read_text("utf-8").splitlines():
            row = json.loads(line)
            key = validate_row(row, run, baseline)
            if key in result:
                raise ValueError(f"Duplicate observation: {key}")
            result[key] = row
    if not partial and result.keys() != baseline.keys():
        raise ValueError(f"Incomplete quality48 results: {len(result)}/{len(baseline)}")
    return result


def measure(plan, baseline, peak):
    from compare_viread_denoisers import (
        WORKER, WorkerInput, count_errors, decode, demand, make_recognizer, mix, read_fleurs, sha, tokens,
    )
    from analyze_viread_denoisers import CONDITIONS

    if sha(WORKER) != plan["worker_sha256"]:
        raise ValueError("ViRead worker differs from the locked protocol")
    run = fingerprint(plan)
    done = read_rows(ROWS, run, baseline, partial=True)
    if len(done) == len(baseline):
        return
    data = read_fleurs("test", plan["test"]["cases"])
    noises = {name: demand(name) for name in CONDITIONS if name != "clean"}
    recognizer = make_recognizer()
    with Quality48() as denoise, WorkerInput() as worker, ROWS.open("a", encoding="utf-8") as output:
        decode(recognizer, worker(denoise(data[0][2])))  # warm-up, excluded
        for i, (key, text, x) in enumerate(data):
            ref = tokens(text)
            for k, kind in enumerate(CONDITIONS):
                if (i, kind) in done:
                    continue
                snr = None if kind == "clean" else (0 if (i + k) % 2 else 10)
                noisy = mix(x, noises.get(kind), snr, f"test/{key}/{kind}", "test")
                start = time.perf_counter()
                filtered = denoise(noisy)
                filter_ms = (time.perf_counter() - start) * 1000
                final = worker(filtered)
                start = time.perf_counter()
                hypothesis = decode(recognizer, final)
                decode_ms = (time.perf_counter() - start) * 1000
                row = {
                    "run": run, "case": i, "condition": kind, "snr": snr, "samples": len(x),
                    "filter_ms": round(filter_ms, 3),
                    "results": {"full": {**count_errors(ref, hypothesis), "decode_ms": round(decode_ms, 3)}},
                }
                validate_row(row, run, baseline)
                print(json.dumps(row), file=output, flush=True)
            print(f"quality48 {i + 1}/{len(data)}", flush=True)
        usage = json.loads(USAGE.read_text("utf-8")) if done and USAGE.exists() else {}
        usage["peak_job_commit_bytes"] = max(usage.get("peak_job_commit_bytes", 0), peak())
        USAGE.write_text(json.dumps(usage) + "\n", encoding="utf-8")


def as_reference(rows, variant):
    return {key: {**row, "results": {"full": row["results"][variant]}} for key, row in rows.items()}


def report(plan, tables, candidate):
    import numpy as np
    from analyze_viread_denoisers import summarize
    from viread_noise.corpus import FLEURS_REV

    boot, base = plan["bootstrap"], tables["base"]
    choice = plan["selected"]["dpdfnet2"]["method"]
    dpdf = as_reference(tables["dpdfnet2"], choice)
    raw_summary = summarize(base, "full", base, boot)
    results = {
        "exploratory_only": True, "run": fingerprint(plan), "fleurs_revision": FLEURS_REV,
        "bootstrap": {**boot, "unit": "percentage points vs named comparator"},
        "observations": len(candidate), "unique_prompts": plan["test"]["cases"],
        "seconds_including_noise_repeats": sum(row["samples"] for row in candidate.values()) / RATE,
        "baseline": raw_summary["overall"], "baseline_groups": raw_summary["groups"],
        "dpdfnet2": summarize(tables["dpdfnet2"], choice, base, boot),
        "quality48": summarize(candidate, "full", base, boot),
        "quality48_vs_dpdfnet2": summarize(candidate, "full", dpdf, boot)["vs_base"],
    }
    for name, rows in (("baseline", base), ("dpdfnet2", dpdf), ("quality48", candidate)):
        # A complete loss of the utterance is especially costly for hesitant readers.
        silent = [row["results"]["full"] for row in rows.values()
                  if row["results"]["full"]["del"] == row["results"]["full"]["tokens"]
                  and not row["results"]["full"]["ins"]]
        results.setdefault("empty_hypotheses", {})[name] = len(silent)
    elapsed = np.array([row["filter_ms"] for row in candidate.values()])
    duration = np.array([row["samples"] / RATE for row in candidate.values()])
    results["quality48_filter_wall_time"] = {
        "includes": "native C SDK, context, resampling, padding, Python and local pipe transfer",
        "excludes": "cold start, worker preprocessing, ASR, browser, microphone",
        "median_ms": round(float(np.median(elapsed)), 3),
        "p95_ms": round(float(np.percentile(elapsed, 95)), 3),
        "aggregate_real_time_factor": round(float(elapsed.sum() / 1000 / duration.sum()), 5),
        "median_ms_per_second": round(float(np.median(elapsed / duration)), 3),
        "p95_ms_per_second": round(float(np.percentile(elapsed / duration, 95)), 3),
    }
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--prepare", action="store_true", help="Fetch and check the SDK + quality48 only")
    mode.add_argument("--report-only", action="store_true", help="No SDK or inference")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.prepare:
        prepare()
        return
    peak = limit_process_tree() if not args.report_only else None
    from analyze_viread_denoisers import PLAN, load_split
    plan = json.loads(PLAN.read_text("utf-8"))
    tables = load_split(FOLDER.parent / plan["experiment"], "test", plan, ["base", "dpdfnet2"])
    if not args.report_only:
        measure(plan, tables["base"], peak)
    rows = read_rows(ROWS, fingerprint(plan), tables["base"])
    result = report(plan, tables, rows)
    if USAGE.exists():
        result["job"] = json.loads(USAGE.read_text("utf-8"))
    if args.output:
        args.output.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(result["quality48"]["overall"], result["quality48"]["vs_base"])
    print("vs DPDFNet2", result["quality48_vs_dpdfnet2"], result["quality48_filter_wall_time"])


if __name__ == "__main__":
    main()
