"""Offline check of cross-engine position conflicts in Vietnamese repeated words.

Use from backend/ with a local Vietnamese Tesseract and the baseline commit
available. The first reader is simulated with known text and rendered boxes.
The second reader is real Tesseract. One occurrence can be hidden from either
side. No child data, stored books, external services or model downloads.
"""
from __future__ import annotations

import argparse
from collections import Counter
import copy
import json
import math
from pathlib import Path

from ocr_lab_examples import BASELINE, original_engine
from ocr_reading_benchmark import configure


LINES = [
    "Bé đi từ từ đến lớp.",
    "Mẹ gọi Na Na lại đây.",
    "Cánh cò bay xa xa ngoài đồng.",
    "Bé cười ha ha trong sân.",
]
STYLES = ("regular", "serif", "bold")
CASES = ("complete", "missing_first", "missing_second", "extra_first", "extra_second")


def pages():
    from ocr_color_benchmark import find_font, render_page

    for style in STYLES:
        original, boxes = render_page(LINES, style=style, font_size=36)
        height, width = original.shape[:2]
        repeated = [
            i for i in range(len(boxes) - 1)
            if boxes[i]["text"] == boxes[i + 1]["text"]
            and boxes[i]["line_index"] == boxes[i + 1]["line_index"]
        ]
        if len(repeated) != len(LINES):
            raise ValueError("Expected one adjacent repeated pair per line")
        for case in CASES:
            image = original.copy()
            hidden = {i + int(case.endswith("second")) for i in repeated} if case != "complete" else set()
            words = []
            for index, token in enumerate(boxes):
                x, y, right, bottom = token["box"]
                if index in hidden:
                    if case.startswith("extra"):
                        # The simulated first reader omitted this occurrence.
                        continue
                    # Only the image sent to the second reader loses the ink.
                    image[math.floor(y):math.ceil(bottom), math.floor(x):math.ceil(right)] = 255
                words.append({
                    "text": token["text"],
                    "word_index": len(words),
                    "line_index": token["line_index"],
                    "bbox": [x / width, y / height, (right - x) / width, (bottom - y) / height],
                    "ocr_evidence": {"engine_outputs": {"vietocr": token["text"]}},
                })
            yield find_font(style, "".join(LINES)).name, case, image, words, len(hidden)


def score(engine, image, reference):
    from app.services.word_box_geometry import build_geometry_evidence

    words = copy.deepcopy(reference)
    stats = engine._attach_tesseract_line_readings(image, words)
    if stats["status"] != "success":
        raise RuntimeError(f"Missing a Tesseract measurement: {stats['status']}")
    counts = Counter(
        pages=1, paired_words=stats["paired_words"], measured_boxes=stats["measured_boxes"],
        position_conflicts=stats.get("position_conflicts", 0),
        geometry_valid=int(build_geometry_evidence(
            words, image.shape[1], image.shape[0], reliable=True
        )["reliable"]),
        moved_outside=0, measured_inside=0,
    )
    for source, selected in zip(reference, words, strict=True):
        if selected.get("bbox_source") != "tesseract_word_box":
            continue
        sx, sy, sw, sh = source["bbox"]
        x, y, w, h = selected["bbox"]
        inside = sx <= x + w / 2 <= sx + sw and sy <= y + h / 2 <= sy + sh
        counts["measured_inside" if inside else "moved_outside"] += 1
    return counts, stats["page_lines"]


def run():
    configure()
    import cv2
    import pytesseract
    from app.services import ocr_engine

    cv2.setNumThreads(2)
    before = original_engine()
    for engine in (before, ocr_engine):
        engine.SUPABASE_ADMIN_KEY = None
        if not engine._configure_tesseract():
            raise RuntimeError("Local Tesseract with Vietnamese data required")
    groups = {case: {"before": Counter(), "after": Counter()} for case in (*CASES, "all")}
    rows = []
    for font, case, image, reference, gaps in pages():
        old, first = score(before, image, reference)
        new, second = score(ocr_engine, image, reference)
        if first != second:
            raise RuntimeError("The engines received different Tesseract lines")
        rows.append({"font": font, "case": case, "gaps": gaps, "before": old, "after": new})
        for key in (case, "all"):
            groups[key]["before"].update(old)
            groups[key]["after"].update(new)
    return {
        "baseline": BASELINE,
        "scope": (
            "Synthetic estimate boxes versus real Vietnamese Tesseract. An occurrence is "
            "hidden on one side in each stress line. Not a full-pipeline or user study."
        ),
        "metric": (
            "moved_outside counts transfers where the measured center falls outside "
            "the intended rendered word. measured_inside counts retained transfers."
        ),
        "tesseract": str(pytesseract.get_tesseract_version()).splitlines()[0],
        "lines_per_page": len(LINES),
        "groups": groups,
        "rows": rows,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = run()
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", "utf8")
    print(json.dumps(result["groups"], indent=2))
