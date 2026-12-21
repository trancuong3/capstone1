"""Measure one pixel filter in both real OCR paths, offline on authored pages.

From backend/: python -B scripts/benchmark_ocr_impulses.py --engine fallback
or --engine hybrid. Use --set development to replay the eight Windows fonts.
No child or family data. The report contains only aggregate counts and timings.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import re
import statistics
import time
from pathlib import Path
from unittest.mock import patch

import ocr_reading_benchmark as lab


def evaluation_pages():
    """Fresh text, with digits, punctuation, varied ink, shade and compression."""
    import cv2
    import numpy as np
    from ocr_color_benchmark import render_page

    stories = [
        ["Trên đồi có 12 mái nhà.", "Khói bếp tỏa nhẹ qua hàng rào.", "Sương đọng trên cỏ."],
        ["– Mấy giờ rồi, mẹ nhỉ?", "– Mới 6 giờ, con ạ!", "Tí khẽ mở cửa sổ."],
        ["Nước chảy róc rách qua kẽ đá.", "Hà nhặt 3 viên sỏi.", "Cá nhỏ quẫy đuôi."],
        ["Quyển vở của Vũ có 48 trang.", "Chữ đầu là chữ gì?", "Vũ mỉm cười rồi đọc."],
        ["Chúng tớ đếm được 27 hạt.", "Mỗi bạn giữ một ít.", "Cả nhóm ra vườn gieo hạt."],
        ["“Đợi tớ với!”", "Tú đứng giữa sân trường.", "Đội bóng có 9 bạn."],
    ]
    # Each story supplies eight dependent views, not eight independent texts.
    for index, lines in enumerate(stories):
        for style in ("regular", "serif"):
            for condition, size, rate, quality in (
                ("small", 19, .003, None), ("shade", 26, .006, None),
                ("jpeg", 31, .010, 85), ("color", 28, .004, 94),
            ):
                color = {} if condition != "color" else {
                    "foreground": (24, 43, 89), "background": (245, 235, 216)
                }
                page, boxes = render_page(lines, style=style, font_size=size, margin=24, **color)
                h, w = page.shape[:2]
                rng = np.random.default_rng(170003 + 101 * index + size + (style == "serif") * 47)
                shade = np.linspace(.58 if condition == "shade" else .91, 1, w)
                image = np.clip(page * shade[None, :, None] + rng.normal(0, 7, (h, w, 1)),
                                0, 255).astype(np.uint8)
                draw = rng.random((h, w))
                image[draw < rate] = 0
                image[draw > 1 - rate] = 255
                ok, encoded = (cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, quality])
                               if quality else cv2.imencode(".png", image))
                if not ok:
                    raise RuntimeError("Could not encode the test page.")
                yield {"condition": condition, "story": index, "expected_text": "\n".join(lines),
                       "width": w, "height": h, "word_boxes_px": boxes, "_png": encoded.tobytes()}


def confirmation_pages():
    """Six dependent views per new passage, generated after choosing the algorithm."""
    import cv2
    import numpy as np
    from ocr_color_benchmark import render_page

    stories = [
        ["Hè này Nam về quê.", "Nhà bà có 4 chú vịt.", "Vịt rủ nhau ra ao."],
        ["– Xe số 15 đến chưa?", "– Đến rồi, mình lên nhé!", "An nắm tay bà."],
        ["Cả nhóm qua cầu gỗ.", "Đường lên dốc có 8 bậc.", "Bên kia là bãi cỏ."],
        ["Bến đò có 21 người.", "Bác lái đò khẽ gọi.", "Mọi người mặc áo phao."],
        ["Hôm ấy trời mưa nhẹ.", "Bé vẽ 2 chiếc ô.", "Ô đỏ ở bên ô vàng."],
        ["Cô kể chuyện chú thỏ.", "Thỏ mang về 36 củ cải.", "Thỏ chia cho cả xóm."],
        ["Tiếng sáo ở đâu nhỉ?", "Lũ trẻ ngẩng đầu nhìn.", "Trên cao có 7 cánh diều."],
        ["Lá thư gửi từ đảo xa.", "Thư đến sau 10 ngày.", "Mẹ đọc thư cho cả nhà."],
        ["Chi ngồi nghỉ bên suối.", "Chi nghĩ ra 5 câu đố.", "Bạn thử giải xem nhé!"],
        ["Gió thổi qua đồi chè.", "Chị đếm đủ 18 giỏ.", "Ông chở chè về xưởng."],
        ["– Mấy chú chim sẻ?", "– Còn 3 chú trên cành.", "Chim ríu rít gọi nhau."],
        ["Linh có 9 chiếc lá khô.", "Bạn ghép lá thành cá.", "Đuôi cá cong cong."],
        ["Trời tối rồi, mẹ ơi!", "Đồng hồ chỉ 6 giờ.", "Mẹ bật đèn bên hiên."],
        ["Cửa lớp mở từ sớm.", "Có 24 bông hoa giấy.", "Hoa tím xen hoa hồng."],
        ["Vườn nhà nở đầy hoa.", "Chú ong ghé 11 bông.", "Rồi chú bay về tổ."],
        ["“Cảm ơn cậu nhé!”", "Hà cất 2 quyển vở.", "Hai bạn rủ nhau về."],
    ]
    for index, lines in enumerate(stories):
        for font, style in enumerate(("regular", "serif")):
            for label, size, rate, quality in (
                ("faint", 23, .0035, None), ("fold", 29, .007, 88), ("oblique", 35, .009, 76)
            ):
                image, boxes = render_page(
                    lines, style=style, font_size=size, margin=29,
                    foreground=(95, 85, 75) if label == "faint" else (29, 34, 38),
                    background=(250, 247, 234),
                )
                h, w = image.shape[:2]
                if label == "oblique":
                    source = np.float32([[0, 0], [w, 0], [w, h], [0, h]])
                    target = np.float32([[.04*w, 0], [w, .04*h], [.96*w, h], [0, .94*h]])
                    warp = cv2.getPerspectiveTransform(source, target)
                    image = cv2.warpPerspective(image, warp, (w, h), borderValue=(234, 247, 250))
                    for box in boxes:
                        x, y, r, b = box["box"]
                        quad = np.float32([[[x, y], [r, y], [r, b], [x, b]]])
                        points = cv2.perspectiveTransform(quad, warp)[0]
                        box["box"] = [*points.min(axis=0).tolist(), *points.max(axis=0).tolist()]
                rng = np.random.default_rng(412703 + index * 131 + font * 59 + size)
                x = np.linspace(0, 1, w)
                illumination = (1 - .38*np.exp(-((x-.38)/.14)**2)
                                if label == "fold" else .84 + .16*x)
                noisy = np.clip(image * illumination[None, :, None] + rng.normal(0, 9, (h, w, 1)),
                                0, 255).astype(np.uint8)
                draw = rng.random((h, w))
                noisy[draw < rate] = 0
                noisy[draw > 1 - rate] = 255
                ok, encoded = (cv2.imencode(".jpg", noisy, [cv2.IMWRITE_JPEG_QUALITY, quality])
                               if quality else cv2.imencode(".png", noisy))
                if not ok:
                    raise RuntimeError("Could not encode the test page.")
                yield {"condition": label, "story": index, "expected_text": "\n".join(lines),
                       "width": w, "height": h, "word_boxes_px": boxes, "_png": encoded.tobytes()}


def paired_story_intervals(pairs):
    """Percentile bootstrap of the paired change in percentage points by story."""
    import numpy as np

    ids = sorted({p["story"] for p in pairs})
    groups = [[p for p in pairs if p["story"] == story] for story in ids]
    draws = np.random.default_rng(7412).integers(0, len(ids), (10_000, len(ids)))
    result = {"clusters": len(ids), "resamples": len(draws)}
    for metric, total in [("char_errors", "chars"), ("exact", "words"),
                          ("exact_boxes", "reference_boxes"), ("numbers_exact", "number_pages")]:
        values = np.array([[sum(p["after"][metric] - p["before"][metric] for p in group),
                            sum(p["before"][total] for p in group)] for group in groups])
        sampled = values[draws].sum(axis=1)
        estimates = 100 * sampled[:, 0] / sampled[:, 1]
        result[metric] = {"change_pp": round(100 * int(values[:, 0].sum()) / int(values[:, 1].sum()), 3),
                          "interval_pp": np.percentile(estimates, [2.5, 97.5]).round(3).tolist()}
    return result


def counts(page, result):
    from app.services.ocr_engine import normalize_word
    from ocr_benchmark_metrics import text_metrics
    from ocr_real_photo_benchmark import normalize, edit_distance
    from ocr_word_box_iou import score_page

    truth, actual = normalize(page["expected_text"]), normalize(result["text"])
    metrics = text_metrics(truth.split(), actual.split())
    wanted = re.findall(r"\d+", truth)
    seen = re.findall(r"\d+", actual)
    values = dict(chars=len(truth), char_errors=edit_distance(truth, actual),
                  words=metrics["truth_words"], exact=metrics["exact"],
                  marked=metrics["marked_total"], marked_exact=metrics["marked_exact"],
                  tones=metrics["tone"][1], tones_exact=metrics["tone"][0],
                  endings=metrics["sentence_boundary"][1], endings_exact=metrics["sentence_boundary"][0],
                  number_pages=int(bool(wanted)), numbers_exact=int(bool(wanted) and seen == wanted),
                  empty=int(not actual), extra_numbers=int(len(seen) > len(wanted)),
                  missing_numbers=int(len(seen) < len(wanted)))
    if page.get("word_boxes_px"):
        w, h = page["width"], page["height"]
        reference = []
        for box in page["word_boxes_px"]:
            if normalize_word(box["text"]):
                x, y, r, b = box["box"]
                reference.append({"text": box["text"], "bbox": [x/w, y/h, (r-x)/w, (b-y)/h]})
        scored = score_page(result["words"], reference)["0.50"]
        values.update(box_pages=1, reference_boxes=len(reference), predicted_boxes=len(result["words"]),
                      exact_boxes=scored["strict_word_position_tp"])
    return values


def benchmark(engine: str, dataset: str, *, audit: Path | None = None) -> dict:
    if audit and dataset != "confirmation":
        raise ValueError("Only the authored confirmation cases may be audited.")
    import cv2
    import numpy as np
    from app.services import ocr_engine as ocr
    from ocr_color_benchmark import load_fixtures

    os.environ["OCR_DEBUG_BOXES_PATH"] = ""
    ocr.SUPABASE_ADMIN_KEY = None
    cv2.setNumThreads(2)
    base = load_fixtures()
    restore = ocr._despeckle_printed_page
    if dataset == "controls":
        groups = {"fixtures": base, "clean_fonts": lab.extra_pages(),
                  "phone": lab.simulated_photos(), "numbers": lab.number_controls()}
        report = {}
        for group, source in groups.items():
            rows = []
            for page in source:
                bgr = ocr._decode_image_bytes(page["_png"])
                gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
                start = time.perf_counter()
                same = restore(bgr) is bgr
                elapsed = (time.perf_counter() - start) * 1000
                if same != (restore(gray) is gray):
                    raise AssertionError("Inconsistent gray and color gates.")
                with patch.object(ocr, "_despeckle_printed_page", lambda x: x):
                    previous = ocr._prepare_tesseract_fallback(gray)
                current = ocr._prepare_tesseract_fallback(gray)
                rows.append((same, page["condition"], elapsed, np.array_equal(previous, current)))
            report[group] = {"pages": len(rows), "changed": [r[1] for r in rows if not r[0]],
                             "fallback_changed": [r[1] for r in rows if not r[3]],
                             "filter_p50_ms": round(statistics.median(r[2] for r in rows), 3)}
        return report

    if dataset == "development":
        pages = list(lab.extra_pages(noise=True))
    elif dataset == "confirmation":
        pages = list(confirmation_pages())
    elif dataset == "legacy":
        pages = [p for p in base if p["condition"] == "noise"]
    else:
        pages = list(evaluation_pages())
    if not pages or not ocr._configure_tesseract():
        raise RuntimeError("Tesseract vie and the test pages are required.")
    run = ocr.extract_text_and_boxes if engine == "hybrid" else ocr._extract_text_and_boxes_tesseract
    warmup = run(next(p for p in base if p["condition"] == "clean")["_png"])
    if engine == "hybrid" and warmup["metadata"]["engine"] != "paddleocr_vietocr_dual":
        raise RuntimeError("Local hybrid models unavailable.")
    random.Random(146).shuffle(pages)
    pairs = []
    comparisons = []
    digest = hashlib.sha256()
    for index, page in enumerate(pages):
        data = page["_png"]
        digest.update(hashlib.sha256(data).digest())
        pair = {"condition": page["condition"], "story": page.get("story"), "activated": 0}
        texts = {}

        def observe(image):
            output = restore(image)
            pair["activated"] += int(output is not image)
            return output

        for side in (("before", "after") if index % 2 == 0 else ("after", "before")):
            with patch.object(ocr, "_despeckle_printed_page", observe if side == "after" else lambda x: x):
                started = time.perf_counter()
                try:
                    result = run(data)
                except ocr.OcrNoTextDetected:
                    result = {"text": "", "words": [], "metadata": {}}
                elapsed = (time.perf_counter() - started) * 1000
            row = counts(page, result)
            if engine == "hybrid" and result["text"]:
                meta = result["metadata"]
                statuses = meta["engine_statuses"]
                if (meta["engine"] != "paddleocr_vietocr_dual" or
                        any(statuses.get(k) != "success" for k in ("paddleocr", "vietocr")) or
                        statuses.get("tesseract") not in {"success", "no_result"}):
                    raise RuntimeError("A hybrid recognizer failed. Do not mix runs.")
                row["cross_check_no_result"] = int(statuses["tesseract"] == "no_result")
            if engine == "fallback" and any(w["ocr_review_status"] != "needs_review" for w in result["words"]):
                raise AssertionError("Fallback words must await review.")
            pair[side] = dict(row, ms=elapsed)
            if audit:
                texts[side] = result["text"]
        if audit:
            comparisons.append({
                "story": page["story"], "condition": page["condition"],
                "sha256": hashlib.sha256(data).hexdigest(),
                "reference": page["expected_text"], **texts,
                "errors": [pair[side]["char_errors"] for side in ("before", "after")],
            })
        if pair["activated"] > 1:
            raise AssertionError("Multiple impulse repairs on one page.")
        pairs.append(pair)

    if audit:
        audit.write_text(json.dumps(comparisons, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    def summarize(items):
        summary = {"pages": len(items), "activated": sum(p["activated"] for p in items)}
        for side in ("before", "after"):
            rows = [p[side] for p in items]
            values = {k: sum(row.get(k, 0) for row in rows)
                      for k in sorted(set().union(*rows) - {"ms"})}
            times = [r["ms"] for r in rows]
            summary[side] = dict(values, p50_ms=round(statistics.median(times), 2),
                                 p95_ms=round(float(np.percentile(times, 95)), 2))
        for field in ("char_errors", "exact", "marked_exact", "exact_boxes", "numbers_exact"):
            changes = [p["after"][field] - p["before"][field] for p in items if field in p["before"]]
            summary[field + "_pages"] = dict(increased=sum(d > 0 for d in changes),
                                            unchanged=changes.count(0), decreased=sum(d < 0 for d in changes))
        return summary

    return {"engine": engine, "set": dataset, "input_sha256": digest.hexdigest(),
            "all": summarize(pairs),
            "paired_story": paired_story_intervals(pairs) if dataset in {"evaluation", "confirmation"} else None,
            "by_condition": {
                c: summarize([p for p in pairs if p["condition"] == c])
                for c in sorted({p["condition"] for p in pairs})
            }}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--engine", choices=("hybrid", "fallback"), required=True)
    parser.add_argument("--set", choices=("development", "evaluation", "confirmation", "controls", "legacy"), default="evaluation")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--audit", type=Path, help="Local per-page details on authored confirmation images only")
    args = parser.parse_args()
    lab.configure()
    report = benchmark(args.engine, args.set, audit=args.audit)
    if args.output:
        args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report.get("all", report), indent=2))
