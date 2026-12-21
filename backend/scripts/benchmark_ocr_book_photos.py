"""Frozen external check on the 15 Vietnamese book/textbook pages of MDPBench.

Use only the pinned local input prepared by benchmark-reading-pages.mjs.
Network, debug crops and application credentials are disabled. Aggregate data
only. Reference polygons belong to the digital image and are NOT used for
camera views. The contiguous triples metric is not CER or an MDPBench score.
"""
from __future__ import annotations
from collections import Counter
from contextlib import nullcontext
from pathlib import Path
import argparse
import hashlib
import json
import math
import os
import random
import re
import statistics
import time
import unicodedata
from unittest.mock import patch

import ocr_reading_benchmark as lab

CACHE = Path(__file__).resolve().parents[2] / ".cache" / "reading-research" / "mdp27"
REVISION = "b17f061400103313fd92094395b82e0bf9fcf386"
LABELS = "9b5f0f233917f5ab6c83c55dd526f66c930414254079097477d2ec5572e450f3"
SOURCE = "27e0eec4e2b274c543f720fadb9d44c153320738483f945773b4880226f26faa"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def reference():
    data = (CACHE / "MDPBench_public.json").read_bytes()
    if sha(data) != LABELS:
        raise ValueError("Wrong reference revision")
    result = {}
    for item in json.loads(data):
        name = item["page_info"]["image_path"]
        if not re.fullmatch(r"vi_(?:textbook|book)_[\w.-]+\.jpe?g", name, re.I):
            continue
        blocks = []
        for block in item["layout_dets"]:
            line = block.get("text") or ""
            if (block["category_type"] == "text_block"
                    and block["attribute"].get("text_language") == "Vietnamese"
                    and not re.search(r"[\\${}]", line)):
                blocks.append(tokens(line))
        result[name] = blocks
    if len(result) != 60:
        raise ValueError("Incomplete benchmark")
    return result


def tokens(text):
    return re.findall(r"[^\W_]+", unicodedata.normalize("NFC", text.lower()))


def windows(words):
    return Counter(zip(words, words[1:], words[2:]))


def scores(blocks, actual):
    expected = Counter()
    for block in blocks:
        expected.update(windows(block))
    heard = tokens(actual)
    marks = Counter(x for x in expected.elements() if any(ord(c) > 127 for c in "".join(x)))
    emitted = windows(heard)
    return dict(total=expected.total(), marked=marks.total(),
                matched=(expected & emitted).total(), matched_marked=(marks & emitted).total(),
                emitted=len(heard), no_text=int(not heard))


def paired_lighting(ocr, data, gray, blocks, *, reverse):
    """Compare the exact public fallback, changing one illumination gate only."""
    seen = {}
    for treatment in (("after", "before") if reverse else ("before", "after")):
        switch = (patch.object(ocr, "_prepare_shaded_book_photo", return_value=None)
                  if treatment == "before" else nullcontext())
        with switch:
            start = time.perf_counter()
            try:
                result = ocr._extract_text_and_boxes_tesseract(data)
                text = result["text"]
            except ocr.OcrNoTextDetected:
                text = ""
            elapsed = (time.perf_counter() - start) * 1000
        measured = scores(blocks, text)
        measured["ocr_ms"] = elapsed
        seen[treatment] = measured

    base, updated = seen["before"], seen["after"]
    change = updated["matched"] - base["matched"]
    row = dict(total=base["total"], marked=base["marked"],
               selected=int(ocr._prepare_shaded_book_photo(gray) is not None),
               improved=int(change > 0), unchanged=int(change == 0), worse=int(change < 0))
    for treatment, values in seen.items():
        for key, value in values.items():
            if key not in {"total", "marked"}:
                row[f"{treatment}_{key}"] = value
    return row


def quantile(data, p):
    values = sorted(data)
    if not values:
        return None
    return round(values[math.ceil(p * len(values)) - 1], 2)


def run(mode, edge, split):
    import cv2
    import numpy as np
    from app.services import ocr_engine as ocr

    cv2.setNumThreads(2)
    os.environ["OCR_DEBUG_BOXES_PATH"] = ""
    ocr.SUPABASE_ADMIN_KEY = None
    inputs = CACHE / f"edge-{edge}"
    source = json.loads((inputs / "report.json").read_text(encoding="utf8"))
    labels = reference()
    pages = source["records"]
    if (source["input"] != SOURCE or source["edge"] != edge or len(pages) != 60
            or set(labels) != {p["name"] for p in pages}):
        raise ValueError("Check input set")
    random.Random(63811).shuffle(pages)
    results = []
    indices = set()
    if mode != "pixels" and not ocr._configure_tesseract():
        raise RuntimeError("Missing Tesseract vie")
    for page in pages:
        name = page["name"]
        number = int(name.split("_")[2].split(".")[0])
        if split != "all" and (number % 2 == 1) != (split == "odd"):
            continue
        indices.add(number)
        data = (inputs / name).read_bytes()
        if sha(data) != page["sha256"]:
            raise ValueError("Input changed")
        frame = ocr._decode_image_bytes(data)
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        if gray.shape != (page["height"], page["width"]):
            raise ValueError("Unexpected orientation")
        is_phone = name.count("_") > 2
        row = dict(phone=is_phone, input_bytes=page["input"], output_bytes=len(data),
                   oriented=int(page["orientation"] != 1), preparation_ms=page["ms"])
        if mode == "lighting":
            row.update(paired_lighting(ocr, data, gray, labels[name], reverse=len(results) % 2))
        elif mode == "pixels":
            start = time.perf_counter()
            color = ocr._despeckle_printed_page(frame)
            row["gate_ms"] = (time.perf_counter() - start) * 1000
            row["hybrid_changed"] = int(not np.array_equal(frame, color))
            with patch.object(ocr, "_despeckle_printed_page", lambda x: x):
                base = ocr._prepare_tesseract_fallback(gray)
            updated = ocr._prepare_tesseract_fallback(gray)
            row["fallback_changed"] = int(not np.array_equal(base, updated))
        else:
            before = time.perf_counter()
            try:
                if mode == "hybrid":
                    result = ocr.extract_text_and_boxes(data)
                    meta = result["metadata"]
                    statuses = meta["engine_statuses"]
                    if meta["engine"] == "paddleocr_vietocr_dual":
                        budget = meta["page_time_budget"]
                        row["soft_skips"] = int(budget["soft_skipped"])
                        row["hard_stops"] = int(budget["hard_aborted"])
                        row["no_vietocr_line"] = int(statuses["vietocr"] != "success")
                    elif statuses["paddleocr"] == "no_result":
                        row["fallback_after_no_detection"] = 1
                    else:
                        raise RuntimeError("Unexpected fallback in hybrid experiment")
                else:
                    # Resolution was selected before we tested the lighting change.
                    with patch.object(ocr, "_prepare_shaded_book_photo", return_value=None):
                        result = ocr._extract_text_and_boxes_tesseract(data)
                text = result["text"]
            except ocr.OcrNoTextDetected:
                text = ""
                row["no_detection"] = 1
            row["ocr_ms"] = (time.perf_counter() - before) * 1000
            row.update(scores(labels[name], text))
        results.append(row)
        if len(results) % 4 == 0:
            print(f"{mode} {edge} / {len(results)}", flush=True)

    def summarize(rows):
        keys = set().union(*(set(r) for r in rows)) - {"phone"}
        stats = {"views": len(rows)}
        for key in sorted(keys):
            values = [r.get(key, 0) for r in rows]
            if key.endswith("_ms"):
                stats[key] = {"p50": round(statistics.median(values), 2), "p95": quantile(values, .95)}
            else:
                stats[key] = sum(values)
        if stats.get("total"):
            for prefix in (("before_", "after_") if mode == "lighting" else ("",)):
                stats[prefix + "coverage_pct"] = round(100 * stats[prefix + "matched"] / stats["total"], 2)
                if stats["marked"]:
                    stats[prefix + "coverage_marked_pct"] = round(
                        100 * stats[prefix + "matched_marked"] / stats["marked"], 2)
            stats["unscored_views"] = sum(r["total"] == 0 for r in rows)
        return stats

    if mode == "hybrid" and not any("soft_skips" in row for row in results):
        raise RuntimeError("No dual-engine results")
    return dict(revision=REVISION, input=SOURCE, reference=LABELS,
                browser=source["browser"], preprocessor=source["preprocessor"],
                mode=mode, edge=edge, split=split, pages=len(indices),
                photos=summarize([r for r in results if r["phone"]]),
                digital=summarize([r for r in results if not r["phone"]]))


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--mode", choices=["pixels", "hybrid", "fallback", "lighting"], default="pixels")
    p.add_argument("--edge", type=int, choices=[1280, 1600, 2048, 2400], default=2048)
    p.add_argument("--split", choices=["all", "odd", "even"], default="all")
    p.add_argument("--output", type=Path)
    args = p.parse_args()
    lab.configure()
    report = json.dumps(run(args.mode, args.edge, args.split), indent=2)
    if args.output:
        args.output.write_text(report+"\n", encoding="utf-8")
    print(report)
