"""Exercise the full-size allocations that share the web process with OCR polling."""

import hashlib
import os
import struct
import threading
import unittest
import zlib
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from unittest.mock import patch

from fastapi import HTTPException
from PIL import Image, ImageOps

from app.jobs import viread_ocr_outbox_worker as outbox
from app.services import document_rasterizer_service as raster
from app.services import viread_flow2_hygiene as hygiene
from app.services.admin_ocr_service import AdminOcrService
from app.services.book_cover_service import validate_and_process_cover_image
from app.services.local_ocr_scan_service import _decode_and_normalize_image_bytes
from app.services.ocr_ai.page_review import _views


def _source(mode="RGB", orientation=1):
    with Image.new(mode, (640, 400), "white") as page, BytesIO() as buffer:
        # The marker tests rotation. Keep it visible even in RGBA mode.
        page.putpixel((0, 0), (0, 0, 0, 255) if mode == "RGBA" else 0)
        exif = page.getexif()
        exif[274] = orientation
        page.save(buffer, "PNG", exif=exif)
        return buffer.getvalue()


def _png_samples(depth, color_type, data, key=None):
    """Build a constant PNG row without letting Pillow round the source samples."""
    def chunk(name, body):
        crc = zlib.crc32(name + body)
        return struct.pack(">I", len(body)) + name + body + struct.pack(">I", crc)

    return (
        b"\x89PNG\r\n\x1a\n" +
        chunk(b"IHDR", struct.pack(">IIBBBBB", 192, 128, depth, color_type, 0, 0, 0)) +
        (chunk(b"tRNS", key) if key is not None else b"") +
        chunk(b"IDAT", zlib.compress((b"\0" + data) * 128)) +
        chunk(b"IEND", b"")
    )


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

    def assert_source_withheld(self, raw, fmt="png"):
        mime, name = "image/" + fmt, "page." + fmt
        for route, ingest in (
            ("scanner", lambda: _decode_and_normalize_image_bytes(raw)),
            ("admin", lambda: AdminOcrService._verify_and_normalize_image_bytes(raw, mime, name)),
            ("cover", lambda: validate_and_process_cover_image(raw, mime)),
            ("book", lambda: raster.rasterize_uploaded_document(filename=name, content_type=mime, data=raw)),
        ):
            with self.subTest(route=route):
                with self.assertRaises(HTTPException) as error:
                    ingest()
                self.assertEqual(error.exception.status_code, 422)

    def test_withholds_a_single_transparent_pixel_in_all_png_modes(self):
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
                self.assert_source_withheld(buf.getvalue())

    def test_withholds_later_frames_before_crop_orientation_or_flattening(self):
        for fmt in ("png", "webp"):
            with self.subTest(fmt=fmt), BytesIO() as buf:
                with Image.new("RGB", (180, 240), "white") as first, Image.new(
                    "RGB", (180, 240), "blue"
                ) as second:
                    first.save(buf, fmt.upper(), save_all=True, append_images=[second], duration=150)
                with Image.open(buf) as animated:
                    self.assertEqual(animated.n_frames, 2)
                    raw = buf.getvalue()
                self.assert_source_withheld(raw, fmt)

    def test_webp_with_one_translucent_pixel_is_not_converted_to_rgb(self):
        with Image.new("RGBA", (180, 240), "white") as frame, BytesIO() as buf:
            frame.putpixel((179, 239), (19, 35, 75, 254))
            frame.save(buf, "WEBP", lossless=True)
            self.assert_source_withheld(buf.getvalue(), "webp")

    def test_png_transparency_is_checked_at_its_source_bit_depth(self):
        for depth, color, row, key in (
            (1, 0, b"\xff" * 24, b"\0\1"),
            (2, 0, b"\x55" * 48, b"\0\1"),
            (4, 0, b"\x77" * 96, b"\0\7"),
            (16, 0, b"\x58\xac" * 192, b"\x58\xac"),
            (16, 2, b"\0\1\0\2\0\3" * 192, b"\0\1\0\2\0\3"),
            (16, 4, b"\0\1\xff\xfe" * 192, None),
            (16, 6, b"\0\1\0\2\0\3\xff\xfe" * 192, None),
        ):
            with self.subTest(depth=depth, color=color):
                raw = _png_samples(depth, color, row, key)
                self.assert_source_withheld(raw)
                with self.assertRaisesRegex(ValueError, "transparent"):
                    _views(raw)

    def test_unused_low_depth_gray_keys_and_plain_16_bit_print_stay_readable(self):
        for depth, row, key in (
            (1, b"\xff" * 24, b"\0\0"),
            (2, b"\x55" * 48, b"\0\2"),
            (4, b"\x77" * 96, b"\0\3"),
            (16, b"\x58\xac" * 192, None),
        ):
            with self.subTest(depth=depth):
                raw = _png_samples(depth, 0, row, key)
                self.assertTrue(_decode_and_normalize_image_bytes(raw)[0])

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

    def test_compositing_keeps_source_and_uploaded_opaque_rgba_keeps_stream_open(self):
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
