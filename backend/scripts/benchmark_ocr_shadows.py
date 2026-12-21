"""Verify single-engine illumination handling against known text and word boxes.

Run python -B backend/scripts/benchmark_ocr_shadows.py --output REPORT.json.
This companion to the MDPBench coverage check also penalizes insertions.
Only rendered images in memory, no book scans or child data.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import time
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch

import ocr_reading_benchmark as lab
from benchmark_ocr_impulses import counts, paired_story_intervals


PASSAGES = [
    [
        "Cơn mưa vừa tạnh hẳn.",
        "Mây trắng lững lờ trên đồi.",
        "Bé Thư đếm được 14 vũng nước.",
        "Một vũng trong như tấm gương.",
        "Bạn cúi nhìn thật gần.",
        "Bỗng một chiếc lá rơi xuống.",
        "Vòng tròn nhỏ lan ra xa.",
        "Bóng mây chợt rung rinh.",
        "Thư cười và vẫy tay chào.",
    ],
    [
        "Hôm nay là phiên chợ sớm.",
        "Hai chị em đi cùng mẹ.",
        "Mẹ mua 3 chiếc giỏ tre.",
        "Chị chọn ít quả lê chín.",
        "Em muốn mang giỏ giúp chị.",
        "Từng bước chân vang trên cầu.",
        "Bên dưới, suối chảy róc rách.",
        "Đàn cá bơi qua ghềnh đá.",
        "Các bạn dừng ngắm một lát.",
    ],
    [
        "Ở góc sân có cây khế.",
        "Trên cành là một tổ chim.",
        "Mấy chiếc lông mềm rơi xuống.",
        "Tùng nhặt được 2 chiếc.",
        "Cậu đặt chúng bên bậu cửa.",
        "Gió nhẹ đưa lông bay lên.",
        "Tùng đưa bàn tay ra đỡ.",
        "Ngoài vườn chim vẫn hót.",
        "Cậu khe khẽ hát theo.",
    ],
    [
        "Giờ ra chơi đã đến rồi.",
        "Linh mở hộp màu mới.",
        "Bạn chia giấy cho cả nhóm.",
        "Mỗi tờ có 8 ô vuông.",
        "Hạnh vẽ ngôi nhà ngói đỏ.",
        "Tú thêm con đường uốn lượn.",
        "Linh vẽ hàng cây rợp bóng.",
        "Ba bạn ghép tranh lại.",
        "Cả lớp cùng ngắm phố nhỏ.",
    ],
    [
        "Chiếc thuyền rời bến sớm.",
        "Bố chèo qua khúc sông rộng.",
        "Sương mỏng phủ ven bờ.",
        "Một chú cò bay sát nước.",
        "Phía xa có 16 chiếc bè.",
        "Mấy bác ngư dân vẫy tay.",
        "Bé An đứng bên cửa sổ.",
        "Chiếc khăn đỏ bay trong gió.",
        "Nắng đã lên trên mái ngói.",
    ],
    [
        "Bà đặt khay bánh lên bàn.",
        "Mùi thơm lan khắp căn bếp.",
        "Mỗi đĩa có 6 chiếc bánh.",
        "Cháu xin bà một chiếc.",
        "Bà khẽ gật đầu mỉm cười.",
        "Cháu bẻ đôi phần của mình.",
        "Một nửa dành cho em bé.",
        "Hai chị em ngồi bên cửa.",
        "Đĩa bánh vơi dần rồi hết.",
    ],
    [
        "Tối nay trăng sáng quá!",
        "Cả nhà mở cửa ra sân.",
        "Mẹ hỏi trăng giống vật gì.",
        "Bố bảo giống chiếc đĩa.",
        "Em lại nghĩ đến quả bóng.",
        "Bé đếm được 25 ngôi sao.",
        "Một đám mây trôi thật chậm.",
        "Trăng trốn sau làn mây.",
        "Rồi trăng lại ló ra.",
    ],
    [
        "Quyển sách nằm trên giá gỗ.",
        "Bìa sách in hình chú hổ.",
        "Dũng mở đến trang 42.",
        "Chú hổ đang tìm bạn.",
        "Sóc nâu nhảy từ cành cao.",
        "Thỏ trắng chạy ra đón.",
        "Các bạn chơi đùa bên suối.",
        "Dũng đánh dấu trang sách.",
        "Mai bạn sẽ đọc tiếp.",
    ],
]


# A second set of independent texts after restricting the use of the filter.
# Explicit line breaks keep the boxes independent of the OCR result.
DENSE = [
    """Cả lớp ra vườn trường.
Cô mang theo một túi nhỏ.
Bên trong có những hạt đậu.
Các bạn xới đất thật tơi.
Mỗi nhóm gieo 12 hạt.
Lớp đất mỏng phủ lên trên.
Mấy bạn thay phiên tưới nước.
Buổi trưa trời bỗng đổ mưa.
Thảo chạy ra ngó qua cửa.
Một chiếc lá chắn giọt mưa.
Hạt đậu nằm im trong đất.
Vài hôm sau, Thảo reo lên.
Một mầm xanh vừa nhú!
Cô mỉm cười nhìn cả lớp.
Ai cũng muốn ngắm mầm cây.""",
    """Đường lên bản uốn khúc.
Chiếc xe dừng bên gốc cây.
Từ đây, hai bố con đi bộ.
Bố chỉ tay lên sườn núi.
Mây đang trôi ngang mái nhà.
Bên đường có hoa tím.
Xa xa có tiếng khèn vang.
Bé đếm được 4 nhịp cầu.
Bố dừng bên dòng suối.
Hai người cùng ngồi nghỉ.
Bé lấy nước mời bố uống.
Nắng chiều hong khô lối đi.
Sau hàng tre là nhà bà.
Bé vội chạy ra đầu ngõ.
Bà đã đợi tự lúc nào.""",
    """Tiếng trống vừa dứt.
Sân trường yên ắng hẳn.
Ngoài cổng có một chú chó.
Chú ngồi nhìn về phía lớp.
Cô giáo nhờ bác bảo vệ.
Bác mang cho chú ít nước.
Chú vẫy đuôi cảm ơn.
Bác tìm thấy tấm thẻ nhỏ.
Trên đó có ghi số 26.
Đó là số nhà của Hà.
Hà nhận ra chú chó nhà mình.
Thì ra cổng nhà chưa khép.
Mẹ Hà đến đón chú về.
Chú ngoảnh đầu nhìn lại.
Chiếc đuôi vẫn vẫy chào.""",
    """Từ sớm trời đã nổi gió.
Bố lấy giấy làm diều.
Mẹ chuốt nan tre thật mỏng.
Hoài chọn màu xanh da trời.
Bạn tô thêm 7 đám mây.
Em nhỏ cắt đuôi bằng giấy.
Cả nhà mang diều ra bãi.
Đầu tiên diều lượn rất thấp.
Hoài chạy thêm mấy bước.
Gió nâng cánh diều lên.
Sợi dây căng trong tay bố.
Em nhỏ ngước nhìn mãi.
Mây thật trôi qua mây giấy.
Một cánh chim bay ngang.
Cả nhà cùng reo vui.""",
    """Nhà Nga có một bể cá.
Chú cá vàng hay trốn nhất.
Sáng nay Nga tìm mãi.
Dưới chiếc lá chỉ có sỏi.
Sau tảng đá cũng chẳng thấy.
Nga ghé mắt nhìn thật kĩ.
Một cái đuôi khẽ quẫy.
Chú đang nấp sau cành rong.
Nga thả vào 3 viên thức ăn.
Cá bơi một vòng thật nhanh.
Mấy chú cá khác bơi theo.
Mặt nước dập dềnh ánh nắng.
Nga lau khô thành bể.
Bạn cất hộp vào trong tủ.
Mai ta lại chơi nhé!""",
    """Sáng thứ bảy, Minh dậy sớm.
Bạn cùng ông ra bờ biển.
Dấu chân in trên cát ướt.
Sóng xô vào rồi rút đi.
Trên bờ có nhiều vỏ ốc.
Ông nhặt một chiếc lên xem.
Minh thấy những vân xoắn.
Bạn đếm được 5 vòng nhỏ.
Bên trong có tiếng sột soạt.
Một đôi càng ló ra.
Thì ra là chú còng bé xíu.
Ông đặt nhẹ vỏ ốc xuống.
Chú còng bò đi thật nhanh.
Gặp sóng, chú lại trốn.
Hai ông cháu bật cười.""",
    """Ngoài hiên mưa rơi tí tách.
Mẹ bày giấy màu ra bàn.
Mỗi bạn gấp một con thuyền.
Sơn chọn màu xanh lá.
Mai thích màu vàng nhạt.
Chị dạy cả hai gấp giấy.
Gấp đôi rồi miết thật phẳng.
Hai góc giấy gặp nhau.
Các nếp gấp dần hiện rõ.
Mấy chiếc thuyền xinh quá!
Mẹ rót nước vào chậu nhỏ.
Có 9 chiếc thuyền cùng bơi.
Sơn thổi một hơi thật dài.
Thuyền lướt qua bến giấy.
Ngoài trời mưa đã ngớt.""",
    """Thư viện mới mở cửa.
Quân đến mượn sách cùng em.
Em muốn xem hình các loài cá.
Quân thích đọc về núi lửa.
Cô chỉ đến ngăn thứ 2.
Hai anh em tìm đúng ngăn.
Trên bìa có một ngọn núi.
Trang bên là dòng nham thạch.
Quân đọc cho em nghe.
Em lại kể chuyện cá voi.
Cô giúp ghi tên vào sổ.
Mỗi người cầm một cuốn.
Ra về, em cười tít mắt.
Cuối tuần ta lại đến nhé!
Quân gật đầu rồi vẫy chào.""",
]


def pages(layout="sparse"):
    import cv2
    import numpy as np
    from ocr_color_benchmark import render_page

    w, h = 1200, 1600
    y, x = np.ogrid[0:1:complex(h), 0:1:complex(w)]
    dense = layout == "dense"
    texts = [story.splitlines() for story in DENSE] if dense else PASSAGES
    for story, lines in enumerate(texts):
        for i, condition in enumerate(("bright", "dim", "gradient", "fold", "oblique", "bold")):
            style = "bold" if condition == "bold" else ("regular", "serif")[story % 2]
            image, boxes = render_page(lines, style=style, font_size=38 + story % 3 * 4,
                                       margin=24, background=(248, 245, 238))
            ph, pw = image.shape[:2]
            left = (w - pw) // 2
            top = (h - ph) // 2
            if left < 10 or top < 10:
                raise ValueError("Authored line outside the page")
            frame = cv2.copyMakeBorder(image, top, h - ph - top, left, w - pw - left,
                                       cv2.BORDER_CONSTANT, value=(238, 245, 248))
            # All cases use the same ground-truth boxes before skew.
            matrix = cv2.getRotationMatrix2D((w / 2, h / 2), 4 if condition == "oblique" else 0, 1)
            if condition == "oblique":
                frame = cv2.warpAffine(frame, matrix, (w, h), borderMode=cv2.BORDER_REPLICATE)
            for box in boxes:
                a, b, c, d = box["box"]
                corners = np.float32([[[a, b], [c, b], [c, d], [a, d]]]) + (left, top)
                pts = cv2.transform(corners, matrix)[0]
                box["box"] = [*pts.min(axis=0).tolist(), *pts.max(axis=0).tolist()]
            if dense and condition not in {"bright", "dim"}:
                # Simulate a page held against a darker table. Neither border
                # crosses the true boxes. Optical blur precedes sensor noise.
                frame[:, :min(32, left - 4)] = (55, 60, 62)
                frame[-min(32, top - 4):, :] = (55, 60, 62)
                frame = cv2.GaussianBlur(frame, (7, 7), sigmaX=1.05 + (story % 3) * .35)
            if condition == "bright":
                light = 1
            elif condition == "dim":
                light = .36
            elif condition == "fold":
                light = .87 - .42 * np.exp(-((x - .46 - y * .05) / .13) ** 2)
            else:
                light = .38 + .53 * x + .09 * y
            rng = np.random.default_rng(19037 + story * 37 + i)
            gray_noise = rng.normal(0, 2 if condition == "bright" else 6, (h, w))
            pixels = frame.astype(np.float32) * np.asarray(light, np.float32)[..., None]
            pixels += gray_noise[:, :, None]
            ok, data = cv2.imencode(".jpg", np.clip(pixels, 0, 255).astype(np.uint8),
                                    [cv2.IMWRITE_JPEG_QUALITY, 85])
            if not ok:
                raise ValueError("Could not encode page")
            yield {"condition": condition, "story": story, "expected_text": "\n".join(lines),
                   "width": w, "height": h, "word_boxes_px": boxes, "_png": data.tobytes()}


def measure(layout):
    import cv2
    import numpy as np
    from app.services import ocr_engine as ocr

    os.environ["OCR_DEBUG_BOXES_PATH"] = ""
    ocr.SUPABASE_ADMIN_KEY = None
    cv2.setNumThreads(2)
    if not ocr._configure_tesseract():
        raise RuntimeError("Missing local Tesseract vie")
    items = list(pages(layout))
    random.Random(91627).shuffle(items)
    combined = hashlib.sha256()
    pairs = []
    for index, page in enumerate(items):
        data = page["_png"]
        combined.update(hashlib.sha256(data).digest())
        gray = cv2.cvtColor(ocr._decode_image_bytes(data), cv2.COLOR_BGR2GRAY)
        selected = ocr._prepare_shaded_book_photo(gray) is not None
        pair = dict(condition=page["condition"], story=page["story"], selected=int(selected))
        for side in (("after", "before") if index % 2 else ("before", "after")):
            switch = (nullcontext() if side == "after" else
                      patch.object(ocr, "_prepare_shaded_book_photo", return_value=None))
            with switch:
                start = time.perf_counter()
                try:
                    result = ocr._extract_text_and_boxes_tesseract(data)
                except ocr.OcrNoTextDetected:
                    result = {"text": "", "words": []}
                elapsed = (time.perf_counter() - start) * 1000
            if any(w["ocr_review_status"] != "needs_review" for w in result["words"]):
                raise AssertionError("An unverified word would reach the reader.")
            pair[side] = dict(counts(page, result), ms=elapsed)
        pairs.append(pair)
        if not selected and any(pair["before"][k] != pair["after"][k]
                                for k in pair["before"] if k != "ms"):
            raise RuntimeError("Control changed without the filter.")
        if len(pairs) % 8 == 0:
            print("Checked", len(pairs), "pairs", flush=True)

    def aggregate(group):
        delta = [r["after"]["char_errors"] - r["before"]["char_errors"] for r in group]
        record = dict(views=len(group), selected=sum(r["selected"] for r in group),
                      improved=sum(d < 0 for d in delta), same=delta.count(0), worse=sum(d > 0 for d in delta))
        for side in ("before", "after"):
            metrics = {k: sum(r[side][k] for r in group) for k in group[0][side] if k != "ms"}
            metrics["p50_ms"] = round(float(np.median([r[side]["ms"] for r in group])), 2)
            record[side] = metrics
        return record

    return {"layout": layout, "input": combined.hexdigest(), "all": aggregate(pairs),
            "paired_story": paired_story_intervals(pairs),
            "conditions": {k: aggregate([r for r in pairs if r["condition"] == k])
                           for k in sorted({r["condition"] for r in pairs})}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--layout", choices=["sparse", "dense"], default="sparse")
    args = parser.parse_args()
    lab.configure()
    report = measure(args.layout)
    if args.output:
        args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report["all"], indent=2))
