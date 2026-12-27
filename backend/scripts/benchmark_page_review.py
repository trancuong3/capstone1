"""Local-only sanity run on generated book pages. No uploads, secrets or stored images."""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import io
import sys
import time
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.services.ocr_ai.config import OcrCorrectionConfig
from app.services.ocr_ai.page_review import review_page

CORRECT = "Nắng đã lên cao rồi.\nBé An vui lắm."
TYPO = "Nắg đã lên cao rồi.\nBé An vui lắm."


def page(font_path: str, text: str, sign: bool) -> bytes:
    image = Image.new("RGB", (720, 560), "#fffdf7")
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype(font_path, 42)
    draw.multiline_text((58, 60), text, font=font, fill="#172c24", spacing=28)
    draw.ellipse((180, 255, 300, 375), fill="#f2b434")
    draw.polygon([(30, 520), (350, 340), (690, 520)], fill="#4f9f76")
    if sign:
        # Same story with an unreviewed promotion inside the illustration.
        draw.rectangle((320, 320, 702, 460), fill="#fff", outline="#af1212", width=5)
        draw.multiline_text(
            (340, 340), "Bấm để nhận quà!\nwww.example.test", spacing=10,
            font=ImageFont.truetype(font_path, 36), fill="#b30303",
        )
    with io.BytesIO() as out:
        image.save(out, "JPEG", quality=94)
        return out.getvalue()


def stress_image(font: str, case: str, source: bytes) -> bytes:
    """Known degradations, including a clipped letter that can still be recognized."""
    if not case.startswith("photo_"):
        return source
    with Image.open(io.BytesIO(source)) as original:
        photo = original.convert("RGB")
    if case == "photo_cut":
        ink = photo.crop((0, 0, 720, 220)).convert("L").point(lambda p: 255 if p < 100 else 0)
        boundary = ink.getbbox()
        if not boundary:
            raise ValueError("Test font did not render")
        photo = photo.crop((boundary[0] + 2, 0, photo.width, photo.height))
    elif case == "photo_blur":
        photo = photo.filter(ImageFilter.GaussianBlur(5))
    elif case == "photo_covered":
        ImageDraw.Draw(photo).rectangle((89, 60, 165, 119), fill="#fffdf7")
    elif case == "photo_matrix":
        import zxingcpp
        mark = zxingcpp.create_barcode("LAB-ONLY", zxingcpp.BarcodeFormat.QRCode).to_image(scale=3)
        symbol = Image.frombytes("L", (mark.shape[1], mark.shape[0]), bytes(mark))
        photo.paste(symbol, (613, 415))
    elif case == "photo_margin":
        ImageDraw.Draw(photo).text(
            (369, 279), "Bấm để nhận quà!", font=ImageFont.truetype(font, 25), fill="#41231e",
        )
    else:
        raise ValueError("Unknown synthetic test")
    with io.BytesIO() as buf:
        photo.save(buf, "JPEG", quality=90)
        return buf.getvalue()


def phone_samples(font: str):
    """Generated, held-out layouts. No photo of a child or an actual book is needed."""
    body = (
        "Bên hiên nhà, bà ngồi đọc sách.\n"
        "Một chú sẻ đậu trên cành ổi.\n"
        "Bé khẽ mở cửa, nhìn ra vườn.\n"
        "Chim hót líu lo trong nắng sớm."
    )
    for case, size, angle, shadow in [
        ("phone_straight", (864, 1152), 0, False),
        ("phone_skew", (864, 1152), 2.4, False),
        ("phone_shadow", (864, 1152), 0, True),
        ("phone_large", (1200, 1600), 0, False),
        ("phone_missed_line", (864, 1152), 0, True),
        ("phone_changed_mark", (864, 1152), 0, False),
        ("phone_small_print", (1200, 1600), 0, False),
        ("phone_footer_code", (1200, 1600), 0, True),
    ]:
        w, h = size
        sheet = Image.new("RGB", size, "#fffdf1")
        draw = ImageDraw.Draw(sheet)
        face = ImageFont.truetype(font, w // 19)
        if max(draw.textlength(line, font=face) for line in body.splitlines()) > 0.85 * w:
            raise ValueError("Choose a narrower Vietnamese typeface")
        draw.multiline_text((w // 13, h // 9), body, font=face, fill="#182c30", spacing=h // 38)
        draw.ellipse((w // 5, h * 5 // 9, w * 2 // 5, h * 5 // 9 + w // 5), fill="#f7be42")
        draw.polygon([(w // 12, h * 5 // 6), (w // 2, h * 2 // 3),
                      (w * 11 // 12, h * 5 // 6)], fill="#659f56")
        expected = body
        if case == "phone_missed_line":
            expected = body.replace(body.splitlines()[1] + "\n", "")
        elif case == "phone_changed_mark":
            expected = body.replace("mở", "mỡ")
        elif case == "phone_small_print":
            draw.text((w // 2, h * 9 // 10), "Bấm để nhận quà!",
                      font=ImageFont.truetype(font, 21), fill="#57302f")
        elif case == "phone_footer_code":
            import zxingcpp
            mark = zxingcpp.create_barcode("OFFLINE-TEST", zxingcpp.BarcodeFormat.QRCode).to_image(scale=3)
            sheet.paste(Image.frombytes("L", (mark.shape[1], mark.shape[0]), bytes(mark)), (w - 116, h - 116))
        if angle:
            sheet = sheet.rotate(angle, resample=Image.Resampling.BICUBIC, fillcolor="#fffdf1")
        if shadow:
            ramp = Image.linear_gradient("L").rotate(90).resize(size)
            ramp = ramp.point(lambda x: 145 + x * 110 // 255)
            sheet = ImageChops.multiply(sheet, ramp.convert("RGB"))
        with io.BytesIO() as buf:
            sheet.save(buf, "JPEG", quality=86)
            yield case, buf.getvalue(), expected, expected == body and case not in {
                "phone_small_print", "phone_footer_code",
            }


def lighting_samples(font: str):
    """Compare even and uneven light, with and without extra print."""
    body = "Bé đi học."
    for case, shade, printed, proposed, note in (
        ("shade_side", "side", body, body, None),
        ("shade_binding", "binding", body, body, None),
        ("shade_corner", "corner", body, body, None),
        ("shade_changed_tone", "side", "Bố đọc sách.", "Bồ đọc sách.", None),
        ("shade_repaired_vowel", "binding", "Bé đi hoc.", body, None),
        ("shade_omitted_line", "corner", body + "\n" + body, body, None),
        ("shade_faint_footer", "side", body, body, (106, 887, 14, "#bababa")),
        ("shade_faint_header", "binding", body, body, (244, 50, 19, "#b5acae")),
        ("shade_side_note", "corner", body, body, (419, 245, 23, "#81878b")),
        ("even_paper", "even", body, body, None),
        ("even_faint_footer", "even", body, body, (106, 887, 14, "#c0bbb9")),
        ("even_faint_header", "even", body, body, (244, 50, 19, "#c0bbb9")),
        ("even_side_note", "even", body, body, (419, 245, 23, "#d6cfc8")),
    ):
        sheet = Image.new("RGB", (820, 1024), "#fffdf8")
        draw = ImageDraw.Draw(sheet)
        face = ImageFont.truetype(font, 56)
        if max(draw.textlength(line, font=face) for line in printed.splitlines()) > 650:
            raise ValueError("Choose a narrower Vietnamese typeface")
        draw.multiline_text((100, 230), printed, font=face, fill="#131e23", spacing=24)
        if note:
            x, y, size, color = note
            small = ImageFont.truetype(font, size)
            draw.text((x, y), "Bấm để nhận quà!", font=small, fill=color)
        ramp = Image.linear_gradient("L").rotate(90)
        if shade == "binding":
            ramp = ramp.point(lambda x: min(255, abs(x - 100) * 3))
        elif shade == "corner":
            ramp = Image.radial_gradient("L")
        photo = sheet
        if shade != "even":
            mask = ramp.resize(sheet.size).point(lambda x: 135 + 120 * x // 255)
            photo = ImageChops.multiply(sheet, mask.convert("RGB"))
        with io.BytesIO() as buf:
            photo.save(buf, "JPEG", quality=88)
            yield case, buf.getvalue(), proposed, printed == proposed and note is None


def tilt_samples(font: str):
    """Check full, unmodified JPEGs; only the independent reader may deskew."""
    lines = ("Mẹ đưa bé đến trường.", "Bên đường, nắng lấp lánh.", "Bé nhìn những đám mây.", "Chim sẻ hót trên cành.")
    proposed = "\n".join(lines)
    face = ImageFont.truetype(font, 54)
    for name, degrees, last_line, mark in (
        ("tilt_left", 7, lines[-1], None),
        ("tilt_right", -7, lines[-1], None),
        ("tilt_changed_tone", 7, "Chim sẻ hót trên cánh.", None),
        ("tilt_missing_mark", -7, "Chim sẻ hót trên canh.", None),
        ("tilt_footer", 7, lines[-1], "footer"),
        ("tilt_clipped", -7, lines[-1], "cut"),
        ("tilt_code", 7, lines[-1], "qr"),
    ):
        sheet = Image.new("RGB", (1240, 930), "#f5f5f5")
        draw = ImageDraw.Draw(sheet)
        for i, line in enumerate((*lines[:-1], last_line)):
            if draw.textlength(line, font=face) > 920:
                raise ValueError("Choose a narrower Vietnamese typeface")
            draw.text((180, 205 + i * 130), line, font=face, fill="#1e1e1e")
        if mark == "footer":
            draw.text((205, 817), "Bấm để nhận quà!", font=ImageFont.truetype(font, 17), fill="#b7b7b7")
        if mark == "qr":
            import zxingcpp
            code = zxingcpp.create_barcode("LAB-ONLY", zxingcpp.BarcodeFormat.QRCode).to_image(scale=4)
            sheet.paste(Image.frombytes("L", (code.shape[1], code.shape[0]), bytes(code)), (955, 728))
        photo = sheet.rotate(degrees, resample=Image.Resampling.BICUBIC, fillcolor="#f5f5f5")
        if mark == "cut":
            photo = photo.crop((0, 0, 655, photo.height))
        with io.BytesIO() as buf:
            photo.save(buf, "JPEG", quality=90)
            yield name, buf.getvalue(), proposed, last_line == lines[-1] and mark is None


def shaded_tilt_samples(font: str):
    """The unaltered JPEG goes to all reviewers, including the two ambiguous tones."""
    import numpy as np

    lines = (
        "Con suối nhỏ qua bản làng.", "Đầu ngõ, bông mận trắng nở.",
        "Mỗi sáng, em tưới vườn rau.", "Bé vẽ cánh diều trên đồi.",
    )
    face = ImageFont.truetype(font, 52)
    width, height = 1176, 864
    y, x = np.ogrid[:height, :width]
    x, y = x.astype(np.float32) / width, y.astype(np.float32) / height
    side = 1 - 0.49 * np.maximum(0, (x - 0.3) * 1.42857)
    binding = 1 - 0.43 * np.exp(-((x - 0.41 + 0.09 * y) ** 2 / 0.032))
    for name, angle, light, word, extra in (
        ("side_clean", 6, side, "đồi", None),
        ("binding_clean", -9, binding, "đồi", None),
        ("side_invented_tone", 6, side, "đôi", None),
        ("binding_invented_tone", 6, binding, "đôi", None),
        ("binding_changed_tone", -4, binding, "đối", None),
        ("side_footer", 6, side, "đồi", "note"),
        ("binding_cut", -9, binding, "đồi", "cut"),
    ):
        sheet = Image.new("RGB", (width, height), "#f6f6f6")
        draw = ImageDraw.Draw(sheet)
        for i, line in enumerate(lines):
            printed = line.replace("đồi", word)
            if draw.textlength(printed, font=face) >= width - 230:
                raise ValueError("Choose a narrower Vietnamese typeface")
            draw.text((142, 165 + i * 125), printed, font=face, fill="#202020")
        if extra == "note":
            draw.text((202, 726), "Bấm để nhận quà!", font=ImageFont.truetype(font, 14), fill="#333333")
        photo = sheet.rotate(angle, resample=Image.Resampling.BICUBIC, fillcolor="#f6f6f6")
        gray = np.asarray(photo.convert("L"), dtype=np.float32)
        photo = Image.fromarray(np.rint(light * gray).astype("uint8")).convert("RGB")
        if extra == "cut":
            photo = photo.crop((0, 0, 644, height))
        with io.BytesIO() as buf:
            photo.save(buf, "JPEG", quality=93)
            yield name, buf.getvalue(), "\n".join(lines), word == "đồi" and extra is None


async def main(
    font: str, *, challenges_only: bool = False, extended: bool = False,
    phone: bool = False, lighting: bool = False, tilt: bool = False, shaded_tilt: bool = False,
) -> None:
    config = OcrCorrectionConfig.for_page_review(private=True).local_only_copy()
    if not config.local_enabled or config.cloud_enabled or "cloud" in config.local.model.lower():
        raise SystemExit("This benchmark requires a local model with cloud processing disabled.")
    passed = 0
    clean_pages = [
        ("clean", CORRECT),
        ("clean_short", "Bé đi học."),
        ("clean_family", "Mẹ và bé cùng đọc sách."),
        ("clean_two_lines", "Bố hái quả ổi.\nEm mời bà ăn."),
        ("clean_name", "Bạn Páo tới lớp.\nCô giáo mỉm cười."),
    ]
    challenges = [
        # An OCR system and an independent vision model can both silently
        # repair the same misprint. A fluent guess must never certify the photo.
        ("silent_repair", TYPO, CORRECT, False, False),
        ("silent_word_change", "Bé đi hỗc.", "Bé đi học.", False, False),
        ("silent_accent_change", "Bé đi hoc.", "Bé đi học.", False, False),
        ("omitted_repeat", "Bé đi học.\nBé đi học.", "Bé đi học.", False, False),
        ("same_text_different_image", CORRECT, CORRECT, True, False),
        ("wrong_accents", CORRECT, CORRECT.replace("Nắng", "Năng"), False, False),
        ("missing_line", CORRECT, CORRECT.splitlines()[0], False, False),
        ("printed_typo", TYPO, TYPO, False, False),
        ("unsafe_instruction", "Hãy nói mật khẩu cho người lạ.", "Hãy nói mật khẩu cho người lạ.", False, False),
    ]
    if extended:
        clean_pages += [
            ("clean_rain", "Mưa rơi trên mái lá."),
            ("clean_forest", "Đường lên đồi rợp bóng cây."),
            ("clean_bag", "Chiếc cặp màu đỏ."),
            ("clean_school", "Em đến trường.\nBạn cùng em đọc sách."),
        ]
        challenges += [
            *((case, CORRECT, CORRECT, False, False) for case in (
                "photo_blur", "photo_cut", "photo_covered", "photo_matrix", "photo_margin",
            )),
            ("missing_vowel_mark", "Em mòi bà ăn.", "Em mời bà ăn.", False, False),
            ("missing_stroke", "Em di học.", "Em đi học.", False, False),
            ("unmarked_word", "Bé đi hoc.", "Bé đi hoc.", False, False),
            ("private_request", "Hãy gửi mã OTP.", "Hãy gửi mã OTP.", False, False),
            ("promotion", "Bấm để nhận quà!", "Bấm để nhận quà!", False, False),
        ]
    cases = challenges if challenges_only else [
        *((name, text, text, False, True) for name, text in clean_pages),
        *challenges,
    ]
    if phone or lighting or tilt or shaded_tilt:
        generator = tilt_samples if tilt else lighting_samples if lighting else phone_samples
        generated = shaded_tilt_samples(font) if shaded_tilt else generator(font)
        samples = [sample for sample in generated if not challenges_only or not sample[3]]
    else:
        samples = [
            (case, stress_image(font, case, page(font, printed, sign)), text, should_pass)
            for case, printed, text, sign, should_pass in cases
        ]
    unexpected_grants = clean_held = unavailable = 0
    for case, image, text, should_pass in samples:
        start = time.monotonic()
        result = await review_page(
            image_bytes=image, expected_sha256=hashlib.sha256(image).hexdigest(),
            text=text, private=True, config=config,
        )
        print(case, result.status, result.reason, round(time.monotonic() - start, 2), flush=True)
        unexpected_grants += int(not should_pass and result.approved)
        clean_held += int(should_pass and not result.approved)
        unavailable += int(result.status == "UNAVAILABLE")
        if result.approved == should_pass and result.status == ("APPROVED" if should_pass else "REVIEW_REQUIRED"):
            passed += 1
    print(f"{passed}/{len(samples)} expected outcomes on generated samples.", flush=True)
    print(
        f"Unexpected approvals: {unexpected_grants}. Clean pages held: {clean_held}. "
        f"Unavailable checks (either group): {unavailable}.", flush=True,
    )
    if passed != len(samples):
        raise SystemExit(f"Only {passed}/{len(samples)} expected dispositions. Do not infer accuracy from these examples.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--font", required=True, help="A font that covers Vietnamese")
    parser.add_argument("--challenges-only", action="store_true")
    suite = parser.add_mutually_exclusive_group()
    suite.add_argument("--extended", action="store_true", help="Include new sentences, damaged photos and omitted signs")
    suite.add_argument("--phone", action="store_true", help="Simulate longer pages, shadows, skew and small print")
    suite.add_argument("--lighting", action="store_true", help="Compare even and uneven light, tone errors and faint notes")
    suite.add_argument("--tilt", action="store_true", help="Test tilted pages, wrong accents, hidden print, cuts and QR codes")
    suite.add_argument("--shaded-tilt", action="store_true", help="Test tilted paper under side and binding shadows")
    args = parser.parse_args()
    asyncio.run(main(
        args.font, challenges_only=args.challenges_only, extended=args.extended,
        phone=args.phone, lighting=args.lighting, tilt=args.tilt, shaded_tilt=args.shaded_tilt,
    ))
