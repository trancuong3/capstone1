"""Paired serial vs overlapped page checks, using only synthetic fixtures.

Run from backend/ with all three OCR engines and the pinned local weights:
python -B scripts/benchmark_ocr_overlap.py --output ../.cache/ocr-pairs.json
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import random
import statistics
import sys
import time


def digest(value) -> str:
    data = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(data.encode()).hexdigest()


def summarize(rows: list[dict]) -> dict:
    result = {
        "pages": len(rows),
        "same_output": sum(r["same_output"] for r in rows),
        "overlapped": sum(r["overlapped"] for r in rows),
        "reference_characters": sum(r["chars"] for r in rows),
        "faster_pages": sum(r["serial_ms"] > r["candidate_ms"] for r in rows),
        "paired_saving_median_ms": round(statistics.median(
            r["serial_ms"] - r["candidate_ms"] for r in rows
        ), 2),
    }
    for arm in ("serial", "candidate"):
        values = sorted(r[f"{arm}_ms"] for r in rows)
        result[arm] = {
            "median_ms": round(statistics.median(values), 2),
            "p95_ms": round(values[math.ceil(.95 * len(values)) - 1], 2),
            "total_ms": round(sum(values), 2),
            "char_errors": sum(r[f"{arm}_errors"] for r in rows),
        }
    return result


def combine(first: dict, reverse: dict) -> dict:
    """One vote per image. Reject repeated order or a change in the inputs."""
    rows, pairs = [], []
    seen = set()
    for a, b in zip(first["pairs"], reverse["pairs"], strict=True):
        key = a["image_sha256"]
        if key in seen or a["candidate_first"] == b["candidate_first"] or any(
            a[k] != b[k] for k in ("image_sha256", "condition", "chars", "serial_errors", "candidate_errors")
        ):
            raise ValueError("Expected the same distinct pages with opposite orders and stable error counts.")
        seen.add(key)
        if not all(r["same_output"] and r["overlapped"] for r in (a, b)):
            raise ValueError("Review output changes or a missed overlap before combining timings.")
        raw = {k: a[k] for k in ("image_sha256", "condition", "chars", "candidate_first",
                                  "serial_errors", "candidate_errors", "same_output", "overlapped")}
        raw.update({k: [a[k], b[k]] for k in ("serial_ms", "candidate_ms")})
        pairs.append(raw)
        rows.append({**a, **{k: statistics.mean(raw[k]) for k in ("serial_ms", "candidate_ms")}})
    if not rows:
        raise ValueError("No pages were measured.")
    summary = summarize(rows)
    summary["total_saving_percent"] = round(100 * (
        1 - summary["candidate"]["total_ms"] / summary["serial"]["total_ms"]
    ), 2)
    return {
        "method": "Mean per image per arm, then median and nearest-rank p95. "
                  "candidate_first describes pass 1. Pass 2 reversed every pair. Warm-ups excluded.",
        "warmup_ms": [first["warmup_ms"], reverse["warmup_ms"]],
        "summary": summary, "pairs": pairs,
    }


def run(output: Path, reverse: bool) -> None:
    from ocr_reading_benchmark import configure

    configure()
    os.environ["OCR_DEBUG_BOXES_PATH"] = ""
    import cv2
    from app.services import ocr_engine as ocr
    from ocr_color_benchmark import load_fixtures
    from ocr_real_photo_benchmark import normalize, edit_distance

    ocr.SUPABASE_ADMIN_KEY = None
    cv2.setNumThreads(2)
    pages = load_fixtures()
    if not pages or not all(p.get("verified") and p.get("expected_text") for p in pages):
        raise SystemExit("Synthetic fixtures with verified reference text are required.")
    if not ocr._configure_tesseract():
        raise SystemExit("Tesseract with Vietnamese data is required.")
    warm = next(p for p in pages if p["condition"] == "clean")
    random.Random(146).shuffle(pages)

    def measure(page, enabled):
        os.environ["VIREAD_OCR_OVERLAP_TESSERACT"] = "1" if enabled else "0"
        start = time.perf_counter()
        result = ocr.extract_text_and_boxes(page["_png"])
        ms = round((time.perf_counter() - start) * 1000, 2)
        meta = result["metadata"]
        if (meta["engine"] != "paddleocr_vietocr_dual"
                or any(meta["engine_statuses"].get(name) != "success"
                       for name in ("paddleocr", "vietocr", "tesseract"))
                or meta["page_time_budget"]["soft_skipped"]
                or meta["page_time_budget"]["hard_aborted"]):
            raise SystemExit("An engine or a refinement was skipped. Refusing a mixed result.")
        signature = digest([result["text"], result["words"], meta["line_evidence"]])
        errors = edit_distance(normalize(page["expected_text"]), normalize(result["text"]))
        overlapped = bool(meta["tesseract_line_stats"].get("overlapped_line_pass"))
        if overlapped and not enabled:
            raise SystemExit("The serial control unexpectedly overlapped.")
        return ms, signature, errors, overlapped

    warm_ms = measure(warm, False)[0]
    rows = []
    for i, page in enumerate(pages):
        candidate_first = bool(i % 2) != reverse
        results = {mode: measure(page, mode) for mode in (candidate_first, not candidate_first)}
        before, after = results[False], results[True]
        rows.append({
            "image_sha256": hashlib.sha256(page["_png"]).hexdigest(),
            "condition": page["condition"], "candidate_first": candidate_first,
            "serial_ms": before[0], "candidate_ms": after[0],
            "chars": len(normalize(page["expected_text"])),
            "serial_errors": before[2], "candidate_errors": after[2],
            "same_output": before[1] == after[1], "overlapped": after[3],
        })
        print(f"{i + 1}/{len(pages)} {page['condition']} {before[0]} -> {after[0]} ms", file=sys.stderr)
    report = {"warmup_ms": warm_ms, "summary": summarize(rows), "pairs": rows}
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report["summary"]), flush=True)
    if not report["summary"]["overlapped"] or report["summary"]["same_output"] != len(rows):
        raise SystemExit("No overlap occurred or recognition output changed. Review the report.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--reverse", action="store_true", help="Reverse the order inside every pair.")
    mode.add_argument("--combine", nargs=2, type=Path, metavar=("FIRST", "REVERSED"),
                      help="Combine two matched reports without loading any OCR models.")
    args = parser.parse_args()
    if args.combine:
        report = combine(*(json.loads(p.read_text(encoding="utf-8")) for p in args.combine))
        args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(report["summary"]))
    else:
        run(args.output, args.reverse)
