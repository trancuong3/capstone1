"""Paired CPU timing for the two line decoders on the same inputs.

Only hashes and measurements of public or self-authored pages, no transcripts.
See the reading lab guide for the pinned local input and runtime.
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import random
import statistics
import time
from unittest.mock import patch

from benchmark_ocr_book_photos import CACHE, SOURCE, quantile, reference, scores, sha
from benchmark_ocr_overlap import digest
import ocr_reading_benchmark as lab


def inputs(source):
    if source == "book":
        root = CACHE / "edge-2048"
        data = json.loads((root / "report.json").read_text(encoding="utf-8"))
        records = data["records"]
        labels = reference()
        if (data["input"] != SOURCE or data["edge"] != 2048 or len(records) != 60
                or set(labels) != {v["name"] for v in records}):
            raise ValueError("Expected the pinned book subset")
        for row in records:
            name = row["name"]
            payload = (root / name).read_bytes()
            if sha(payload) != row["sha256"]:
                raise ValueError("Unexpected page bytes")
            media = "photos" if name.count("_") > 2 else "digital"
            yield media, int(name.split("_")[2].split(".")[0]), payload, labels[name]
    else:
        from ocr_color_benchmark import load_fixtures
        from benchmark_ocr_shadows import pages
        source_pages = load_fixtures() if source == "fixtures" else pages("dense")
        for number, page in enumerate(source_pages):
            yield source, page.get("story", number), page["_png"], page


def measure(ocr, cached, payload, label, enabled):
    from benchmark_ocr_impulses import counts as score_page

    line_batches = []
    workload = Counter()
    original = ocr._predict_line_batch
    decode = cached._decode_groups
    agree = cached._agrees

    def track_lines(engine, images):
        start = time.perf_counter()
        result = original(engine, images)
        workload["line_ms"] += 1000 * (time.perf_counter() - start)
        workload["lines"] += len(images)
        line_batches.append(digest(result))
        return result

    def track_cache(engine, images, groups):
        workload["cache_lines"] += len(images)
        workload["checked_groups"] += len(groups)
        return decode(engine, images, groups)

    def track_checks(tokens, logits):
        ok = agree(tokens, logits)
        workload["checks"] += 1
        if not ok:
            workload["replayed_lines"] += len(tokens)
        return ok

    os.environ["VIREAD_OCR_CACHED_DECODER"] = "1" if enabled else "0"
    with (patch.object(ocr, "_predict_line_batch", track_lines),
          patch.object(cached, "_decode_groups", track_cache),
          patch.object(cached, "_agrees", track_checks)):
        start = time.perf_counter()
        result = ocr.extract_text_and_boxes(payload)
        ms = (time.perf_counter() - start) * 1000
    meta = result["metadata"]
    if (meta["engine"] != "paddleocr_vietocr_dual" or
            any(meta["engine_statuses"].get(key) != "success" for key in ("paddleocr", "vietocr")) or
            workload["checks"] != workload["checked_groups"] or
            (not enabled and workload["checks"])):
        raise RuntimeError("Missing reader or incomplete cache checks")
    budget = meta["page_time_budget"]
    counts = dict(ms=round(ms, 2), line_ms=round(workload["line_ms"], 2),
                  lines=workload["lines"], cache_lines=workload["cache_lines"],
                  checked_groups=workload["checked_groups"], replayed_lines=workload["replayed_lines"],
                  soft_skips=int(budget["soft_skipped"]), hard_stops=int(budget["hard_aborted"]))
    if isinstance(label, list):
        counts.update(scores(label, result["text"]))
    else:
        counts.update(score_page(label, result))
    hashes = dict(lines=digest(line_batches), text=digest(result["text"]), words=digest(result["words"]),
                  evidence=digest(meta["line_evidence"]))
    return counts, hashes


def summarize(rows):
    result = dict(views=len(rows), pages=len({r["id"] for r in rows}),
                  faster=sum(r["after"]["ms"] < r["before"]["ms"] for r in rows),
                  candidate_first=sum(r["candidate_first"] for r in rows),
                  paired_saving_p50_ms=round(statistics.median(
                      r["before"]["ms"] - r["after"]["ms"] for r in rows), 2),
                  identical=sum(all(r["same"].values()) for r in rows),
                  identical_by_field={k: sum(r["same"][k] for r in rows) for k in rows[0]["same"]})
    for side in ("before", "after"):
        totals = {}
        for key in rows[0][side]:
            values = [r[side][key] for r in rows]
            if key.endswith("ms"):
                totals[key] = dict(p50=round(statistics.median(values), 2), p95=quantile(values, .95),
                                   total=round(sum(values), 2))
            else:
                totals[key] = sum(values)
        result[side] = totals
    result["saving_pct"] = round(100 * (1 - result["after"]["ms"]["total"] /
                                       result["before"]["ms"]["total"]), 2)
    return result


def benchmark(source, reverse):
    import cv2
    from app.services import ocr_cached_lines as cached, ocr_engine as ocr
    from ocr_color_benchmark import load_fixtures

    cv2.setNumThreads(2)
    ocr.SUPABASE_ADMIN_KEY = None
    os.environ["OCR_DEBUG_BOXES_PATH"] = ""
    if not ocr._configure_tesseract():
        raise RuntimeError("Missing local Tesseract")
    records = list(inputs(source))
    random.Random(4117).shuffle(records)
    warm = next(page for page in load_fixtures() if page["condition"] == "clean")
    warmup = measure(ocr, cached, warm["_png"], warm, False)[0]["ms"]
    soft = ocr._resolve_page_budget_seconds(
        "VIREAD_OCR_PAGE_SOFT_BUDGET_SECONDS", ocr.DEFAULT_OCR_PAGE_SOFT_BUDGET_SECONDS)
    hard = ocr._resolve_page_budget_seconds(
        "VIREAD_OCR_PAGE_HARD_BUDGET_SECONDS", ocr.DEFAULT_OCR_PAGE_HARD_BUDGET_SECONDS)
    report = dict(source=source, warmup_ms=warmup, reverse=reverse,
                  soft_seconds=soft, hard_seconds=max(soft, hard),
                  threads=ocr.torch.get_num_threads(), torch_version=str(ocr.torch.__version__),
                  input=digest([sha(item[2]) for item in records]))
    rows = []
    for i, (media, number, payload, label) in enumerate(records):
        first = bool(i % 2) != reverse
        pair = {arm: measure(ocr, cached, payload, label, arm) for arm in (first, not first)}
        before, a = pair[False]
        after, b = pair[True]
        same = {k: a[k] == b[k] for k in a}
        rows.append(dict(id=number, media=media, before=before, after=after, same=same, candidate_first=first))
        print(i + 1, media, before["ms"], after["ms"], "unchanged", all(same.values()),
              "budget", before["soft_skips"], after["soft_skips"], flush=True)
    report["all"] = summarize(rows)
    report["differences"] = [
        dict(view=i + 1, media=r["media"], fields=[k for k, equal in r["same"].items() if not equal],
             soft_skips=[r[arm]["soft_skips"] for arm in ("before", "after")],
             hard_stops=[r[arm]["hard_stops"] for arm in ("before", "after")])
        for i, r in enumerate(rows) if not all(r["same"].values())
    ]
    if soft >= 240 and max(soft, hard) >= 300:
        if report["differences"] or any(row[side]["hard_stops"] or row[side]["soft_skips"]
                                        for row in rows for side in ("before", "after")):
            print("Investigate differing pages or timeouts in the equivalence run.", flush=True)
    if source == "book":
        for media in ("photos", "digital"):
            report[media] = summarize([r for r in rows if r["media"] == media])
    if report["all"]["after"]["cache_lines"] == 0 and source != "fixtures":
        raise RuntimeError("No accelerated lines in this run")
    return report


if __name__ == "__main__":
    lab.configure()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", choices=["book", "dense", "fixtures"], required=True)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--reverse", action="store_true")
    args = parser.parse_args()
    result = benchmark(args.source, args.reverse)
    if args.output:
        args.output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result["all"], indent=2))
