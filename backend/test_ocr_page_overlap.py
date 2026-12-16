"""Bounded Tesseract pre-read paired with the existing VietOCR line pass."""
from __future__ import annotations

import os
from threading import Event
import unittest
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

import numpy as np

from app.services import ocr_engine as ocr
from scripts.benchmark_ocr_overlap import combine


class PairedMeasurementTests(unittest.TestCase):
    def reports(self):
        pair = dict(
            image_sha256="one", condition="clean", chars=12, serial_errors=1, candidate_errors=1,
            same_output=True, overlapped=True, candidate_first=False, serial_ms=20, candidate_ms=10,
        )
        reverse = {**pair, "candidate_first": True, "serial_ms": 40, "candidate_ms": 35}
        return ({"warmup_ms": 400, "pairs": [pair]}, {"warmup_ms": 200, "pairs": [reverse]})

    def test_combines_each_image_once_after_reversing_the_order_and_ignores_initialization(self):
        report = combine(*self.reports())
        summary = report["summary"]
        self.assertEqual(summary["pages"], 1)
        self.assertEqual(summary["serial"]["total_ms"], 30)
        self.assertEqual(summary["candidate"]["total_ms"], 22.5)
        self.assertEqual(summary["candidate"]["char_errors"], 1)
        self.assertEqual(summary["total_saving_percent"], 25)
        self.assertEqual(report["pairs"][0]["candidate_ms"], [10, 35])

    def test_refuses_changed_inputs_missing_pages_repeated_order_and_inconsistent_outputs(self):
        for updates in ({"image_sha256": "other"}, {"candidate_first": False}, {"overlapped": False},
                        {"same_output": False}, {"candidate_errors": 2}, {"chars": 123}):
            with self.subTest(updates), self.assertRaises(ValueError):
                a, b = self.reports()
                b["pairs"][0].update(updates)
                combine(a, b)
        a, b = self.reports()
        a["pairs"] *= 2
        with self.assertRaises(ValueError):
            combine(a, b)
        b["pairs"] *= 2
        with self.assertRaises(ValueError):
            combine(a, b)


class PageOverlapTests(unittest.TestCase):
    def setUp(self):
        self.image = np.full((128, 300, 3), 215, dtype=np.uint8)
        self.env = patch.dict(os.environ, {"VIREAD_OCR_OVERLAP_TESSERACT": "1"})
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_busy_worker_uses_serial_path_without_queuing_or_waiting(self):
        started, finish = Event(), Event()

        def block(image):
            started.set()
            if not finish.wait(3):
                raise TimeoutError()
            return image.shape

        with patch.object(ocr, "_read_tesseract_page", side_effect=block) as read:
            with ocr._page_cross_check(self.image, enabled=True) as future:
                try:
                    self.assertTrue(started.wait(2))
                    with ocr._page_cross_check(self.image, enabled=True) as busy:
                        self.assertIsNone(busy)
                    read.assert_called_once()
                finally:
                    finish.set()
            self.assertTrue(future.done())
            self.assertEqual(future.result(), self.image.shape)

    def test_does_not_start_for_disabled_unbatched_or_oversized_images(self):
        with patch.object(ocr, "_read_tesseract_page") as read:
            with ocr._page_cross_check(self.image, enabled=False) as future:
                self.assertIsNone(future)
            large = np.broadcast_to(np.uint8(0), (4000, 4000, 3))
            with ocr._page_cross_check(large, enabled=True) as future:
                self.assertIsNone(future)
            for value in ["0", "false", "unknown"]:
                with patch.dict(os.environ, {"VIREAD_OCR_OVERLAP_TESSERACT": value}):
                    with ocr._page_cross_check(self.image, enabled=True) as future:
                        self.assertIsNone(future)
            read.assert_not_called()

    def test_pre_read_and_sequential_pairing_keep_the_same_word_and_measured_box(self):
        data = {
            "text": ["đồi"], "left": [20], "top": [30], "width": [60], "height": [40],
            "block_num": [1], "par_num": [1], "line_num": [1],
        }

        def words():
            return [{"text": "đồi", "line_index": 0, "bbox": [0.06, 0.22, 0.22, 0.33],
                     "ocr_evidence": {"engine_outputs": {}}}]

        serial, concurrent = words(), words()
        with (
            patch.object(ocr, "_configure_tesseract", return_value=True),
            patch.object(ocr.pytesseract, "image_to_data", return_value=data) as read,
        ):
            expected = ocr._attach_tesseract_line_readings(self.image, serial)
            with ocr._page_cross_check(self.image, enabled=True) as future:
                pass
            actual = ocr._attach_tesseract_line_readings(self.image, concurrent, future.result())
            self.assertEqual(read.call_count, 2)
            self.assertEqual(read.call_args.kwargs["timeout"], 25)
        self.assertEqual(serial, concurrent)
        self.assertEqual(actual["measured_boxes"], 1)
        for stats in [expected, actual]:
            stats.pop("elapsed_ms")
        self.assertEqual(actual, expected)
        self.assertTrue(np.all(self.image == 215))

    def test_timeout_is_reported_without_rerunning_the_binary_or_inventing_a_vote(self):
        words = [{"text": "nắng", "ocr_evidence": {"engine_outputs": {}}}]
        with (
            patch.object(ocr, "_configure_tesseract", return_value=True),
            patch.object(ocr.pytesseract, "image_to_data", side_effect=TimeoutError("secret")) as read,
        ):
            with ocr._page_cross_check(self.image, enabled=True) as future:
                pass
            stats = ocr._attach_tesseract_line_readings(self.image, words, future.result())
            read.assert_called_once()
        self.assertEqual(stats["status"], "error")
        self.assertEqual(stats["error"], "TimeoutError")
        self.assertNotIn("secret", str(stats))
        self.assertNotIn("tesseract", words[0]["ocr_evidence"]["engine_outputs"])

    def test_releases_the_slot_even_when_primary_inference_raises(self):
        with patch.object(ocr, "_read_tesseract_page", return_value={}) as read:
            with self.assertRaisesRegex(ValueError, "primary"):
                with ocr._page_cross_check(self.image, enabled=True):
                    raise ValueError("primary")
            with ocr._page_cross_check(self.image, enabled=True) as another:
                self.assertIsNotNone(another)
            self.assertEqual(read.call_count, 2)

    def test_cannot_start_helper_thread_falls_back_and_releases_slot(self):
        with (
            patch.object(ocr.ThreadPoolExecutor, "submit", side_effect=RuntimeError("no threads")),
            ocr._page_cross_check(self.image, enabled=True) as skipped,
        ):
            self.assertIsNone(skipped)
        with patch.object(ocr, "_read_tesseract_page", return_value={}):
            with ocr._page_cross_check(self.image, enabled=True) as next_page:
                self.assertIsNotNone(next_page)

    def test_default_does_not_speculate_on_small_windows_or_unmeasured_containers(self):
        with (
            patch.dict(os.environ, {"VIREAD_OCR_OVERLAP_TESSERACT": ""}),
            patch.object(ocr, "_read_tesseract_page") as read,
        ):
            for platform, cores in (("win32", 2), ("linux", 16), ("darwin", 8)):
                with (
                    patch.object(ocr.sys, "platform", platform),
                    patch.object(ocr.os, "cpu_count", return_value=cores),
                    ocr._page_cross_check(self.image, enabled=True) as future,
                ):
                    self.assertIsNone(future)
            read.assert_not_called()
