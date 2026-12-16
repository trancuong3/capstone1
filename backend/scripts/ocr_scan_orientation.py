"""Check camera EXIF handling with authored Vietnamese text in real Chromium.

No camera, database, HTTP requests, books or student data. Reuses the current
OCR engine for both versions, changing only the browser's image preparation.
"""
from __future__ import annotations

import argparse
from base64 import b64encode, b64decode
from collections import Counter, defaultdict
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess

from ocr_reading_benchmark import configure, ROOT

SCRIPT = ROOT.parent / "frontend/scripts/benchmark-scan-input.mjs"


def generate():
    from ocr_color_benchmark import render_page
    from PIL import Image

    pages = [
        ("regular", ["Mỗi sáng, Bé tưới cây.", "Chú sẻ đậu trên cành.", "Lá ướt đẫm sương mai."]),
        ("serif", ["Những quả bưởi tròn.", "Gió thổi qua vườn nhỏ.", "Mẹ đỡ cành cho bé hái."]),
        ("regular", ["Đường đến trường uốn khúc.", "Mây phủ đỉnh núi.", "Cả nhóm nghỉ dưới bóng cây."]),
        ("serif", ["Cá bơi dưới suối.", "Sỏi cuội đủ màu sắc.", "Thảo ngồi ngắm thật kỹ."]),
    ]
    # Encode a sensor image whose independent EXIF transform restores the page.
    tr = Image.Transpose
    inverse = [None, tr.FLIP_LEFT_RIGHT, tr.ROTATE_180, tr.FLIP_TOP_BOTTOM,
               tr.TRANSPOSE, tr.ROTATE_90, tr.TRANSVERSE, tr.ROTATE_270]
    for index, (style, lines) in enumerate(pages):
        rgb, _ = render_page(lines, style=style, font_size=36, margin=36)
        upright = Image.fromarray(rgb[:, :, ::-1])
        for orientation, transform in enumerate(inverse, 1):
            image = upright if transform is None else upright.transpose(transform)
            exif = Image.Exif()
            exif[274] = orientation
            buf = BytesIO()
            image.save(buf, "JPEG", quality=92, exif=exif.tobytes())
            yield index, orientation, " ".join(lines), b64encode(buf.getvalue()).decode("ascii")


def run(engine: str):
    configure()
    os.environ["OCR_DEBUG_BOXES_PATH"] = ""
    from app.services import ocr_engine as ocr
    from ocr_real_photo_benchmark import normalize, edit_distance
    from ocr_benchmark_metrics import text_metrics
    import cv2

    cv2.setNumThreads(2)
    ocr.SUPABASE_ADMIN_KEY = None
    if not ocr._configure_tesseract():
        raise RuntimeError("Local Vietnamese Tesseract missing")
    inputs = list(generate())
    proc = subprocess.run(["node", str(SCRIPT), "--pages"],
                          input=json.dumps([p[3] for p in inputs]), capture_output=True,
                          encoding="utf-8", timeout=120,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if proc.returncode:
        raise RuntimeError(proc.stderr[:500])
    pairs = [json.loads(line) for line in proc.stdout.splitlines()]
    assert len(pairs) == len(inputs) == 32
    process = ocr._extract_text_and_boxes_tesseract if engine == "fallback" else ocr.extract_text_and_boxes
    groups = defaultdict(lambda: defaultdict(Counter))
    rows = []
    for (index, orientation, text, _), pair in zip(inputs, pairs, strict=True):
        row = {"page": index + 1, "orientation": orientation}
        for version in ("before", "after"):
            try:
                result = process(b64decode(pair[version], validate=True))
                if (engine == "fallback" and
                        any(w["ocr_review_status"] != "needs_review" for w in result["words"])):
                    raise RuntimeError("An unverified word escaped review")
                prediction = normalize(result["text"])
                source = result["metadata"]["engine"]
            except ocr.OcrNoTextDetected:
                prediction, source = "", "empty"
            target = normalize(text)
            stats = text_metrics(target.split(), prediction.split())
            delta = edit_distance(target, prediction)
            numbers = dict(pages=1, chars=len(target), errors=delta,
                           marked=stats["marked_total"], marked_correct=stats["marked_exact"],
                           empty=int(not prediction), exact=int(delta == 0))
            row[version] = {"engine": source, **numbers}
            for group in ["all", "upright" if orientation == 1 else "rotated_or_mirrored",
                          f"exif_{orientation}"]:
                groups[group][version].update(numbers)
        rows.append(row)
        print("Page", index + 1, "EXIF", orientation, "character errors",
              row["before"]["errors"], row["after"]["errors"], flush=True)
    return {"scope": "Four authored Vietnamese pages, eight EXIF tags per page. "
                     "Only the client changes. Both use the same current recognition code. "
                     "Balanced stress test, not the frequency of real phone orientations.",
            "engine": engine, "groups": dict(groups), "rows": rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--engine", choices=["fallback", "hybrid"], default="fallback")
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    report = run(args.engine)
    args.output.write_text(json.dumps(report, indent=2) + "\n", "utf8")
    print(report["groups"]["all"])
