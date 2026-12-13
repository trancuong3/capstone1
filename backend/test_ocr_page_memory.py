"""Exercise the full-size allocations that share the web process with OCR polling."""

import os
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from unittest.mock import patch

from PIL import Image, ImageOps

from app.jobs import viread_ocr_outbox_worker as outbox
from app.services import document_rasterizer_service as raster
from app.services import viread_flow2_hygiene as hygiene
from app.services.admin_ocr_service import AdminOcrService


def _source(mode="RGB", orientation=1):
    with Image.new(mode, (640, 400), "white") as page, BytesIO() as buffer:
        page.putpixel((0, 0), 0)
        exif = page.getexif()
        exif[274] = orientation
        page.save(buffer, "PNG", exif=exif)
        return buffer.getvalue()


class PageMemoryTests(unittest.TestCase):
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
