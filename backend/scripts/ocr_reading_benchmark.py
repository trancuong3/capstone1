"""Reproduce the ViRead reading lab on synthetic text only, without a database.

From backend/, run python -B scripts/ocr_reading_benchmark.py --engine fallback
or --engine hybrid (cached models required), or --engine alignment.
The optional --extra-fonts set uses Windows fonts and never writes images.
"""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import random
import re
import statistics
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def configure() -> None:
    # Non-empty placeholders keep the app's dotenv loader from filling in
    # credentials from the user's environment. This CLI uses cached models.
    os.environ.update(
        APP_ENVIRONMENT="test", DATABASE_URL="postgresql+asyncpg://test:test@127.0.0.1:1/test",
        SUPABASE_URL="http://127.0.0.1:1", SUPABASE_KEY="isolated-test-key",
        SUPABASE_SECRET_KEY="isolated-test-key", SUPABASE_SERVICE_ROLE_KEY="isolated-test-key",
        TESSERACT_LANG="vie", VIREAD_OCR_MODE="local_inprocess",
    )

    def offline(event, _args):
        if event == "socket.connect":
            raise OSError("This benchmark requires local models and makes no network requests.")

    sys.addaudithook(offline)


def extra_pages(*, noise: bool = False):
    """Eight typefaces on six new texts, one condition per text, no photos."""
    import cv2
    import numpy as np
    from PIL import Image, ImageDraw, ImageFont
    from ocr_color_benchmark import _covers_text

    pages = [
        ("clean", 30, ["Bé Thư ngắm mưa ngoài ngõ.", "Mái hiên nhỏ dần khô ráo.", "Mẹ mở cửa cho nắng vào."]),
        ("soft", 34, ["Mỗi khi trăng sáng, bà kể chuyện.", "Chú Cuội ngồi dưới gốc đa.", "Lũ trẻ cười khúc khích."]),
        ("gradient", 27, ["Những hạt thóc vàng óng.", "Bố vỗ tay, gọi đàn gà.", "Ủa, gà trống đâu rồi?"]),
        ("small", 18, ["Biển rộng và bầu trời xanh.", "Cánh buồm đón gió nhẹ.", "Thuyền đưa cả nhà về đảo."]),
        ("light", 22, ["Sớm mai, cả lớp tập đọc.", "Chúng mình ghép vần rồi đọc.", "Đừng quên dấu hỏi nhé!"]),
        ("angled", 31, ["Bà bế bé đi giữa vườn.", "Quả bưởi đã tỏa hương.", "Trên cây, chim gọi bầy."]),
    ]
    fonts = ("arial.ttf", "arialbd.ttf", "times.ttf", "tahoma.ttf",
             "segoeui.ttf", "calibri.ttf", "verdana.ttf", "cambria.ttc")
    for font_index, name in enumerate(fonts):
        path = Path(os.environ.get("WINDIR", r"C:\Windows")) / "Fonts" / name
        if not path.is_file():
            raise SystemExit(f"Missing {name}. Run without --extra-fonts on this host.")
        for page_index, (condition, size, lines) in enumerate(pages):
            font = ImageFont.truetype(str(path), size)
            if not _covers_text(font, "".join(lines)):
                raise SystemExit(f"{name} cannot draw every glyph in {condition}.")
            probe = ImageDraw.Draw(Image.new("L", (5, 5)))
            margin, step = 18, size * 2
            w = math.ceil(max(probe.textlength(s, font=font) for s in lines) + 2 * margin)
            h = step * len(lines) + 2 * margin
            image = Image.new("L", (w, h), 252)
            draw = ImageDraw.Draw(image)
            boxes = []
            for i, line in enumerate(lines):
                x, y = margin, margin + i * step
                for token in line.split():
                    draw.text((x, y), token, fill=32, font=font)
                    boxes.append({"box": draw.textbbox((x, y), token, font=font), "text": token})
                    x += draw.textlength(token + " ", font=font)
            gray = np.array(image)
            if condition == "soft":
                gray = cv2.GaussianBlur(gray, (7, 7), 1.1)
            elif condition == "gradient":
                gray = np.clip(gray * np.linspace(.46, 1.0, w)[None, :], 0, 255).astype("uint8")
            elif condition == "light":
                gray = np.clip(gray * .38 + 146, 0, 255).astype("uint8")
            elif condition == "angled":
                matrix = cv2.getRotationMatrix2D((w / 2, h / 2), -1.8, 1.0)
                gray = cv2.warpAffine(gray, matrix, (w, h), borderValue=255)
                boxes = None
            if noise:
                generator = np.random.default_rng(20260207 + font_index * len(pages) + page_index)
                salt = generator.random(gray.shape)
                rate = (0.0025, 0.005, 0.008, 0.012)[font_index % 4]
                gray = np.clip(gray.astype(np.float32) + generator.normal(0, 12, gray.shape),
                               0, 255).astype(np.uint8)
                gray[salt < rate] = 0
                gray[salt > 1 - rate] = 255
            yield {"condition": condition, "width": w, "height": h, "word_boxes_px": boxes,
                   "expected_text": "\n".join(lines), "_png": cv2.imencode(".png", gray)[1].tobytes()}


def simulated_photos():
    """A separate post-tuning check. Synthetic perspective, shade and JPEG, never real photos."""
    import cv2
    import numpy as np
    from ocr_color_benchmark import render_page

    texts = [
        ["Bình ngồi nghỉ dưới tán cây.", "Bỗng Bình nghĩ ra cách.", "Cậu rủ chị cùng thử."],
        ["Đỗ xanh vừa nảy mầm.", "Thảo tưới nước thật khẽ.", "Giọt nước đọng trên lá."],
        ["– Cậu có thấy bút đỏ?", "– Bút ở dưới quyển vở.", "Thủy cúi xuống nhặt bút."],
        ["Dòng suối uốn quanh đồi.", "Phía xa, khói bếp bay.", "Hương lúa thoảng qua cửa."],
        ["Hươu đi giữa rừng vắng.", "Ở đâu có tiếng động?", "Ồ, sóc nhỏ đang chuyền cành!"],
        ["Cả nhóm xếp thuyền giấy.", "Chiếc thuyền tím nổi lên.", "Chiếc thuyền nâu xoay tròn."],
    ]
    for style in ("regular", "serif"):
        for lines in texts:
            for label, size, shift, shade, quality in (
                ("mild", 33, .025, .15, 85),
                ("oblique", 27, .070, .30, 65),
                ("dim_small", 19, .045, .55, 45),
            ):
                image, boxes = render_page(lines, style=style, font_size=size, margin=26)
                h, w = image.shape[:2]
                src = np.float32([[0, 0], [w, 0], [w, h], [0, h]])
                dst = np.float32([[w * shift, 0], [w, h * shift], [w * (1 - shift), h],
                                  [0, h * (1 - 2 * shift)]])
                matrix = cv2.getPerspectiveTransform(src, dst)
                gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
                gray = cv2.warpPerspective(gray, matrix, (w, h), borderValue=255)
                gray = (gray * np.linspace(1 - shade, 1, w)[None, :]).astype(np.uint8)
                ok, jpeg = cv2.imencode(".jpg", gray, [cv2.IMWRITE_JPEG_QUALITY, quality])
                if not ok:
                    raise RuntimeError("Could not render synthetic JPEG")
                for word in boxes:
                    x, y, r, b = word["box"]
                    corners = np.float32([[[x, y], [r, y], [r, b], [x, b]]])
                    points = cv2.perspectiveTransform(corners, matrix)[0]
                    word["box"] = [*points.min(axis=0).tolist(), *points.max(axis=0).tolist()]
                yield {"condition": label, "width": w, "height": h, "word_boxes_px": boxes,
                       "expected_text": "\n".join(lines), "_png": jpeg.tobytes()}


def alignments() -> dict:
    from app.services.ocr_evidence import find_split_merge_candidates
    from app.services.ocr_text_utils import align_ocr_tokens
    from ocr_color_benchmark import SENTENCES, PUNCTUATION_SENTENCES

    left = ("Bé đọc sách cùng mẹ. Cò bay về tổ. " * 16).split()
    right = left.copy()
    right[26] = "tô."
    missing = left[:46] + left[47:]
    prose = " ".join(SENTENCES + PUNCTUATION_SENTENCES).split()[:144]
    changed = prose.copy()
    changed[8] = "đep."
    changed.pop(46)
    changed.insert(93, "một")
    results = {}
    for name, source, target in (
        ("exact", left, left), ("tone", left, right), ("omission", left, missing),
        ("prose", prose, changed),
    ):
        timings = []
        for _ in range(7):
            started = time.perf_counter()
            steps = align_ocr_tokens(source, target)
            find_split_merge_candidates(source, target)
            timings.append((time.perf_counter() - started) * 1000)
        results[name] = {"primary": len(source), "secondary": len(target),
                         "steps": len(steps), "p50_ms": round(statistics.median(timings), 3)}
    return results


def number_controls():
    """Digits near quotes, with a separate set of unseen sentences and sizes."""
    import cv2
    from ocr_color_benchmark import render_page

    examples = {
        "page_number": ["37", "Na chỉ lên trời.", "“Kìa, con chim nhỏ!”"],
        "after_quote": ["Bé đọc “Nắng lên.”", "77", "Cả nhà cùng nghe."],
        "inside_quote": ["“Có 37 hạt đậu.”", "“Có 73 viên sỏi.”", "Cô gật đầu."],
        "same_line": ["“Mưa rồi!” 33", "32 “Nắng lên.”", "Bé đếm lại."],
    }
    unseen = {
        "new_count": ["“Có 16 cánh hoa.”", "“Có 28 chiếc lá.”", "Mai đếm cùng chị."],
        "new_time": ["Bà bảo: “Đã 7 giờ!”", "“Cháu chờ 5 phút nhé.”", "An nhìn đồng hồ."],
        "new_labels": ["12", "“Mình cùng đi nhé!”", "45"],
        "new_end": ["“Có bạn nào đến?” 66", "“Mẹ về rồi!” 22", "Bé ra cổng."],
        "new_start": ["21 “Bình minh”", "103 “Đêm rằm”", "Bé chọn bài thơ."],
        "new_plain": ["Hôm nay là ngày 15.", "8", "An tập đếm đến 60."],
    }
    for name, lines in {**examples, **unseen}.items():
        for style in ("regular", "bold", "serif"):
            size = {"regular": 30, "bold": 27, "serif": 38}[style] if name in unseen else 34
            page, boxes = render_page(lines, style=style, font_size=size)
            h, w = page.shape[:2]
            yield {"condition": name, "expected_text": "\n".join(lines), "width": w, "height": h,
                   "word_boxes_px": boxes, "_png": cv2.imencode(".png", page)[1].tobytes()}


def benchmark(engine: str, extra: bool, noise: bool, redraw_child_font: bool = False,
              simulate_phone: bool = False, numbers: bool = False) -> dict:
    import cv2
    import numpy as np
    from app.services import ocr_engine as ocr
    from ocr_benchmark_metrics import text_metrics
    from ocr_color_benchmark import load_fixtures, render_page, find_font
    from ocr_real_photo_benchmark import normalize, edit_distance
    from ocr_word_box_iou import score_page

    os.environ["OCR_DEBUG_BOXES_PATH"] = ""
    ocr.SUPABASE_ADMIN_KEY = None
    cv2.setNumThreads(2)
    fixtures = load_fixtures()
    if not fixtures or any(not f.get("verified") or not f.get("expected_text") for f in fixtures):
        raise SystemExit("All images must have verified ground truth.")
    pages = list(extra_pages(noise=noise)) if extra else list(fixtures)
    if simulate_phone:
        pages = list(simulated_photos())
    if numbers:
        pages = list(number_controls())
    if redraw_child_font:
        # The three legacy PNGs contain missing-glyph rectangles. Keep them in
        # the historical benchmark and independently redraw only this group.
        pages = []
        for fixture in fixtures:
            if fixture["condition"] != "childrens_font":
                continue
            lines = fixture["expected_text"].splitlines()
            page, boxes = render_page(lines, style="child")
            h, w = page.shape[:2]
            font = find_font("child", "".join(lines))
            pages.append({**fixture, "width": w, "height": h, "word_boxes_px": boxes,
                          "condition": f"redrawn_{font.name}", "_png": cv2.imencode(".png", page)[1].tobytes()})
    random.Random(146).shuffle(pages)
    run = ocr.extract_text_and_boxes if engine == "hybrid" else ocr._extract_text_and_boxes_tesseract
    if not pages or not ocr._configure_tesseract():
        raise SystemExit("The synthetic fixtures and Tesseract with vie data are required.")
    # Warm on the same clean page for every set, including severe noise.
    warm = next(page for page in fixtures if page["condition"] == "clean")
    started = time.perf_counter()
    run(warm["_png"])
    first_page_ms = round((time.perf_counter() - started) * 1000, 2)
    rows = []
    for page in pages:
        t = time.perf_counter()
        try:
            result = run(page["_png"])
        except ocr.OcrNoTextDetected:
            if engine == "hybrid":
                raise
            # Failure counts as deletion of every reference character and
            # word. Do not drop unreadable pages from the denominator.
            result = {"words": [], "text": "", "metadata": {}}
        elapsed = (time.perf_counter() - t) * 1000
        meta = result["metadata"]
        if engine == "hybrid" and (meta["engine"] != "paddleocr_vietocr_dual" or any(
            meta["engine_statuses"].get(k) != "success" for k in ("paddleocr", "vietocr", "tesseract")
        )):
            raise SystemExit("A hybrid engine did not run. Refusing a mixed result.")
        if engine == "fallback" and any(w["ocr_review_status"] != "needs_review" for w in result["words"]):
            raise SystemExit("A fallback word was allowed to bypass review.")
        if engine == "fallback" and ocr.normalize_text_tokens(result["text"]) != [
            word["normalized_text"] for word in result["words"]
        ]:
            raise SystemExit("The fallback text is out of sync with the words used for reading.")
        truth, prediction = normalize(page["expected_text"]), normalize(result["text"])
        metrics = text_metrics(truth.split(), prediction.split())
        row = {"ms": elapsed, "condition": page["condition"], "chars": len(truth),
               "empty_pages": int(not prediction),
               "char_errors": edit_distance(truth, prediction),
               "surface_words": len(truth.split()), "word_errors": edit_distance(truth.split(), prediction.split()),
               "lexical": metrics["truth_words"], "correct": metrics["exact"],
               "marked": metrics["marked_total"], "marked_correct": metrics["marked_exact"],
               "tones": metrics["tone"][1], "tones_correct": metrics["tone"][0],
               "vowels": metrics["vowel_quality"][1], "vowels_correct": metrics["vowel_quality"][0]}
        if engine == "hybrid":
            stats = meta.get("tesseract_line_stats") or {}
            conflicts = int(stats.get("position_conflicts", 0))
            row.update(position_conflicts=conflicts, pages_with_conflict=int(conflicts > 0))
            punctuation = meta.get("punctuation_stats") or {}
            if "possible_quote_fragments" in punctuation:
                flagged = int(punctuation["possible_quote_fragments"])
                row.update(quote_fragment_warnings=flagged, pages_with_quote_warning=int(flagged > 0))
        if numbers:
            expected = re.findall(r"\d+", truth)
            observed = re.findall(r"\d+", prediction)
            # Count retained reference numbers in order, allowing extra detections.
            remaining = iter(observed)
            retained = sum(1 for token in expected if token in remaining)
            row.update(reference_numbers=len(expected), predicted_numbers=len(observed),
                       pages_retaining_numbers=int(retained == len(expected)),
                       pages_with_exact_numbers=int(expected == observed))
            if "quote_fragment_warnings" in row:
                digit_boxes = [box["box"] for box in page["word_boxes_px"] if re.search(r"\d", box["text"])]
                warned = [
                    w for w in result["words"]
                    if "ngoặc kép" in str((w.get("ocr_evidence") or {}).get("review_reason") or "")
                ]
                if len(warned) != row["quote_fragment_warnings"]:
                    raise ValueError("Quote warning counter does not match the review hints.")
                hits = 0
                for word in warned:
                    x, y, width, height = word["bbox"]
                    cx, cy = (x + width / 2) * page["width"], (y + height / 2) * page["height"]
                    hits += any(left <= cx <= right and top <= cy <= bottom
                                for left, top, right, bottom in digit_boxes)
                row.update(warnings_centered_on_reference_numbers=hits)
        if page["word_boxes_px"]:
            reference = []
            w, h = page["width"], page["height"]
            for box in page["word_boxes_px"]:
                if ocr.normalize_word(box["text"]):
                    x, y, r, b = box["box"]
                    reference.append({"text": box["text"], "bbox": [x/w, y/h, (r-x)/w, (b-y)/h]})
            row.update(score_page(result["words"], reference)["0.50"], box_pages=1)
        rows.append(row)

    def summary(items):
        totals = {k: sum(r.get(k, 0) for r in items)
                  for k in sorted(set().union(*(r.keys() for r in items)) - {"condition", "ms"})}
        times = [r["ms"] for r in items]
        return dict(pages=len(items), p50_ms=round(statistics.median(times), 2),
                    p95_ms=round(float(np.percentile(times, 95)), 2), **totals)

    output = {"first_page_ms": first_page_ms, "all": summary(rows), "conditions": {
        key: summary([r for r in rows if r["condition"] == key])
        for key in sorted({r["condition"] for r in rows})
    }}
    if numbers:
        output["original_layouts"] = summary([r for r in rows if not r["condition"].startswith("new_")])
        output["new_layouts"] = summary([r for r in rows if r["condition"].startswith("new_")])
    if not extra and not redraw_child_font and not simulate_phone and not numbers:
        output["without_legacy_child_font"] = summary(
            [r for r in rows if r["condition"] != "childrens_font"]
        )
    return output


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--engine", choices=["alignment", "fallback", "hybrid"], required=True)
    sets = parser.add_mutually_exclusive_group()
    sets.add_argument("--extra-fonts", action="store_true")
    sets.add_argument("--number-controls", action="store_true",
                      help="Render 12 original and 18 additional pages with real digits in memory.")
    sets.add_argument("--redraw-child-font", action="store_true",
                      help="Re-render only the three legacy pages with missing Vietnamese glyphs, in memory.")
    sets.add_argument("--simulate-phone", action="store_true",
                      help="Generate new texts with simulated perspective, shading and JPEG compression.")
    parser.add_argument("--noise", action="store_true", help="Apply deterministic speckle to --extra-fonts.")
    args = parser.parse_args()
    if args.noise and not args.extra_fonts:
        parser.error("--noise requires --extra-fonts")
    if args.engine == "alignment" and (
        args.extra_fonts or args.redraw_child_font or args.simulate_phone or args.number_controls
    ):
        parser.error("Image options require the fallback or hybrid engine")
    configure()
    output = alignments() if args.engine == "alignment" else benchmark(
        args.engine, args.extra_fonts, args.noise, args.redraw_child_font, args.simulate_phone,
        args.number_controls,
    )
    print(json.dumps(output, indent=2))
