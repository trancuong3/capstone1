"""Trace individual, synthetic Tesseract examples for the reading lab. No network.

Reproduces both fallback versions on all 63 authored test pages. The baseline
module is read from the stated repository commit and checked by SHA-256.
Runs only on the developer machine, with Vietnamese Tesseract installed.
"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
import types

from ocr_reading_benchmark import configure, ROOT

BASELINE = "49dccf4c2d4180e4e6610c7fe978979558b0f849"
HASH = "86eab5e145b4db199380be9d0cb7afe6cd45184af6845ee6e456ddf4ebcd7655"
REPORTS = ROOT.parent / "docs/research/viread-reading-lab"


def original_engine():
    source = subprocess.check_output(
        ["git", "show", f"{BASELINE}:backend/app/services/ocr_engine.py"], cwd=ROOT.parent,
    )
    if sha256(source).hexdigest() != HASH:
        raise ValueError("Unexpected baseline source")
    module = types.ModuleType("app.services.viread_lab_baseline")
    module.__file__ = str(ROOT / "app/services/ocr_engine.py")
    sys.modules[module.__name__] = module
    exec(compile(source, module.__file__, "exec"), module.__dict__)
    return module


def run():
    configure()
    os.environ["OCR_DEBUG_BOXES_PATH"] = ""
    from app.services import ocr_engine
    from ocr_color_benchmark import load_fixtures
    from ocr_real_photo_benchmark import normalize, edit_distance
    import cv2

    cv2.setNumThreads(2)
    before = original_engine()
    for eng in (before, ocr_engine):
        eng.SUPABASE_ADMIN_KEY = None
        if not eng._configure_tesseract():
            raise RuntimeError("Provide local Vietnamese Tesseract")
    rows = []
    for f in load_fixtures():
        if not f.get("verified") or not f.get("expected_text"):
            raise ValueError("Missing verified reference")
        truth = normalize(f["expected_text"])
        row = {
            "id": f["fixture_id"], "condition": f["condition"],
            "sha256": sha256(f["_png"]).hexdigest(),
            "expected": f["expected_text"], "characters": len(truth),
        }
        for name, engine in (("before", before), ("after", ocr_engine)):
            try:
                result = engine._extract_text_and_boxes_tesseract(f["_png"])
            except engine.OcrNoTextDetected:
                result = {"text": "", "words": []}
            if any(w["ocr_review_status"] != "needs_review" for w in result["words"]):
                raise AssertionError("Single-engine output must be reviewed")
            row[name] = {
                "text": result["text"],
                "errors": edit_distance(truth, normalize(result["text"])),
            }
        rows.append(row)
        print(row["id"], row["before"]["errors"], row["after"]["errors"], flush=True)
    totals = {k: sum(r[k]["errors"] for r in rows) for k in ("before", "after")}
    scores = json.loads((REPORTS / "ocr-reading-results.json").read_text("utf-8"))["fallback"]
    for key in totals:
        recorded = scores[key]["fixed"]
        if (len(rows), sum(r["characters"] for r in rows), totals[key]) != (
                recorded["pages"], recorded["chars"], recorded["char_errors"]):
            raise ValueError("Output differs from the published fallback. Check fonts and OCR versions.")
    return {"baseline": BASELINE, "rows": rows, "totals": totals}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = run()
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", "utf-8")
    print("Verified", len(result["rows"]), "pages", result["totals"])
