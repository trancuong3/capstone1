"""Exercise the full-size allocations that share the web process with OCR polling."""

import hashlib
import os
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from unittest.mock import patch

from fastapi import HTTPException
from PIL import Image, ImageOps

from app.jobs import viread_ocr_outbox_worker as outbox
from app.services import document_rasterizer_service as raster
from app.services import viread_flow2_hygiene as hygiene
from app.services.admin_ocr_service import AdminOcrService
from app.services.local_ocr_scan_service import _decode_and_normalize_image_bytes
from app.services.ocr_ai.page_review import _views


def _source(mode="RGB", orientation=1):
    with Image.new(mode, (640, 400), "white") as page, BytesIO() as buffer:
        page.putpixel((0, 0), 0)
        exif = page.getexif()
        exif[274] = orientation
        page.save(buffer, "PNG", exif=exif)
        return buffer.getvalue()


class PageMemoryTests(unittest.TestCase):
    def test_scanner_reuses_upright_pixels_and_preserves_exact_review_input(self):
        for mode in ("RGB", "RGBA", "L", "LA"):
            for orientation in (1, 2, 3, 4, 5, 6, 7, 8):
                with self.subTest(mode=mode, orientation=orientation):
                    with Image.new(mode, (320, 216), "white") as page, BytesIO() as buf:
                        page.paste("black", (5, 18, 81, 27))
                        exif = page.getexif()
                        exif[274] = orientation
                        page.save(buf, "PNG", exif=exif)
                        raw = buf.getvalue()
                    with Image.open(BytesIO(raw)) as original, BytesIO() as baseline:
                        ImageOps.exif_transpose(original).convert("RGB").save(
                            baseline, "JPEG", quality=85, optimize=True,
                        )
                        expected = baseline.getvalue()
                    with patch.object(Image.Image, "copy", side_effect=AssertionError("full page copy")):
                        encoded, digest = _decode_and_normalize_image_bytes(raw)
                    self.assertEqual(encoded, expected)
                    self.assertEqual(digest, hashlib.sha256(expected).hexdigest())

    def test_scan_and_all_review_crops_discard_private_jpeg_annotations(self):
        for size in ((640, 480), (960, 1810)):
            with self.subTest(size=size), Image.new("RGB", size, "white") as image, BytesIO() as buf:
                image.paste("black", (12, 11, 110, 20))
                exif = image.getexif()
                exif[274] = 6
                exif[315] = "private-author-fixture"
                image.save(buf, "JPEG", exif=exif, quality=90)
                raw = buf.getvalue()
                # Insert a JPEG COM segment independently of the Pillow version.
                note = b"private-note-fixture"
                flagged = raw[:2] + b"\xff\xfe" + (len(note) + 2).to_bytes(2, "big") + note + raw[2:]
                clean, digest = _decode_and_normalize_image_bytes(raw)
                expected_views = _views(raw)
                if max(size) > 1280:
                    self.assertGreater(len(expected_views), 1)
                photo, actual_digest = _decode_and_normalize_image_bytes(flagged)
                views = _views(flagged)
                self.assertNotIn(note, photo)
                self.assertTrue(all(note not in view for view in views))
                self.assertTrue(all(b"private-author-fixture" not in data for data in [photo, *views]))
                self.assertEqual((photo, actual_digest), (clean, digest))
                self.assertEqual(views, expected_views)

    def test_scanner_still_withholds_a_single_transparent_pixel_in_all_png_modes(self):
        for mode, hidden, options in (
            ("RGBA", (20, 36, 17, 254), {}),
            ("LA", (20, 0), {}),
            ("P", 1, {"transparency": 1}),
            ("RGB", (20, 36, 17), {"transparency": (20, 36, 17)}),
        ):
            with self.subTest(mode=mode), BytesIO() as buf:
                image = Image.new(mode, (96, 120), 0 if mode == "P" else "white")
                if mode == "P":
                    image.putpalette([255, 255, 255, 20, 36, 17])
                image.putpixel((95, 119), hidden)
                image.save(buf, "PNG", **options)
                with self.assertRaises(HTTPException) as error:
                    _decode_and_normalize_image_bytes(buf.getvalue())
                self.assertEqual(error.exception.status_code, 422)

    @patch.dict(os.environ, {"VIREAD_OCR_MODE": "remote_worker"})
    def test_scanning_and_visual_checks_share_the_small_web_instance_pixel_limit(self):
        raw = _source()
        for process in (_decode_and_normalize_image_bytes, _views):
            with self.subTest(fn=process.__name__), patch.object(raster, "_PAGE_MEMORY_LOCK") as lock:
                process(raw)
                lock.__enter__.assert_called_once()
                lock.__exit__.assert_called_once()

    def test_upright_rgb_reuses_decoded_pixels_without_full_page_copies(self):
        raw = _source()
        with patch.object(Image.Image, "copy", side_effect=AssertionError("duplicate page")):
            with hygiene.open_image_exif_safe(raw) as rgb:
                self.assertEqual(rgb.getpixel((0, 0)), (0, 0, 0))
            result = AdminOcrService._verify_and_normalize_image_bytes(raw, "image/png", "a.png")
            self.assertEqual(result[0], raw)
            with Image.open(BytesIO(raw)) as frame:
                raster._normalize_pil_frame(frame)
                self.assertEqual(frame.getpixel((0, 0)), (0, 0, 0))

    def test_transparent_page_is_flattened_without_duplicate_rgba_or_closing_source(self):
        with Image.new("RGBA", (360, 210), (20, 90, 140, 128)) as page:
            with patch.object(Image.Image, "copy", side_effect=AssertionError("duplicate RGBA")):
                with raster._flatten_to_rgb(page) as canvas:
                    self.assertEqual(canvas.mode, "RGB")
                    self.assertEqual(canvas.getpixel((0, 0)), (137, 172, 197))
            self.assertEqual(page.getpixel((0, 0)), (20, 90, 140, 128))
        with BytesIO(_source("RGBA")) as stream:
            pages = list(raster._iter_image_pages(stream, "PNG"))
            self.assertEqual(len(pages), 1)
            self.assertFalse(stream.closed)

    def test_orientation_and_color_survive_both_ingestion_paths(self):
        for mode in ("RGB", "RGBA", "L"):
            for orientation in (1, 2, 6, 8):
                with self.subTest(mode=mode, orientation=orientation):
                    raw = _source(mode, orientation)
                    with Image.open(BytesIO(raw)) as source:
                        expected = ImageOps.exif_transpose(source).convert("RGB")
                    with hygiene.open_image_exif_safe(raw) as rgb:
                        self.assertEqual(rgb.size, expected.size)
                        self.assertEqual(rgb.tobytes(), expected.tobytes())
                    normalized, _, _, w, h = AdminOcrService._verify_and_normalize_image_bytes(
                        raw, "image/png", "page.png"
                    )
                    self.assertEqual((w, h), expected.size)
                    with Image.open(BytesIO(normalized)) as actual:
                        self.assertEqual(ImageOps.exif_transpose(actual).convert("RGB").tobytes(), expected.tobytes())
                    expected.close()

    def test_invalid_line_never_allocates_float_image_or_full_page_crop(self):
        raw = _source()
        words = [dict(wordindex=0, lineindex=0, boundingbox=[0.0, 0.0, 1.0, 1.0], text="ViRead")]
        with patch.object(hygiene.np, "asarray", side_effect=AssertionError("float image")):
            with Image.open(BytesIO(raw)) as page:
                ok, _, reason = hygiene.validate_flow2_line_crop(page, label="ViRead", page_height=400)
                self.assertFalse(ok)
                self.assertEqual(reason, "IMAGE_TOO_TALL_MULTILINE")
        with patch.object(Image.Image, "crop", side_effect=AssertionError("full page crop")):
            with self.assertRaisesRegex(ValueError, "IMAGE_TOO_TALL_MULTILINE"):
                outbox._line_crops(raw, words)

    @patch.dict(os.environ, {"RENDER": "true"})
    def test_decoding_is_serialized_even_if_caller_stops_waiting(self):
        entered, release, second = threading.Event(), threading.Event(), threading.Event()

        @raster.limit_page_memory
        def first():
            entered.set()
            release.wait(5)
            raise ValueError("failed decode")

        @raster.limit_page_memory
        def other():
            second.set()

        with ThreadPoolExecutor(max_workers=2) as pool:
            one = pool.submit(first)
            self.assertTrue(entered.wait(3))
            two = pool.submit(other)
            try:
                self.assertFalse(second.wait(0.15))
            finally:
                release.set()
            with self.assertRaisesRegex(ValueError, "failed decode"):
                one.result(timeout=3)
            two.result(timeout=3)
            self.assertTrue(second.is_set())
