"""Fallback must keep Vietnamese accents, dialogue and the existing review gate."""
from __future__ import annotations

import os
import unittest
from unittest.mock import Mock, patch

import cv2
import numpy as np

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "http://127.0.0.1:1")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from app.services import ocr_engine
from scripts.ocr_color_benchmark import _covers_text


class FallbackPageTests(unittest.TestCase):
    def test_faint_mark_is_not_erased_and_input_geometry_is_unchanged(self):
        image = np.full((240, 600), 240, dtype=np.uint8)
        image[100:130, 120:122] = 25
        image[95:97, 120:122] = 175
        prepared = ocr_engine._prepare_tesseract_fallback(image)
        self.assertEqual(prepared.shape, image.shape)
        self.assertEqual(prepared.dtype, np.uint8)
        self.assertLess(int(prepared[95, 121]), 225)
        self.assertGreater(int(prepared[95, 121]), 0)
        self.assertLess(int(prepared[105, 121]), 80)
        self.assertEqual(int(image[95, 121]), 175)

    def test_heavy_strokes_preserve_binary_input_and_blank_pages_stay_safe(self):
        page = np.full((200, 380), 210, dtype=np.uint8)
        page[55:120, 90:102] = 25
        page[53:61, 102:137] = 25
        prepared = ocr_engine._prepare_tesseract_fallback(page)
        self.assertEqual(set(np.unique(prepared)), {0, 255})
        for tiny in (np.zeros((1, 1), dtype=np.uint8), np.full((16, 19), 255, dtype=np.uint8)):
            self.assertEqual(ocr_engine._prepare_tesseract_fallback(tiny).shape, tiny.shape)

    def test_noise_filter_preserves_thin_strokes_and_only_runs_for_speckle(self):
        for stroke, speckle, expected in ((3, True, 1), (1, True, 0), (3, False, 0)):
            page = np.full((240, 260), 245, dtype=np.uint8)
            for x in range(32, 208, 20):
                page[90:145, x:x + stroke] = 25
            if speckle:
                page[6:46:5, 8:108:10] = 0
            with self.subTest(stroke=stroke, speckle=speckle), patch.object(
                cv2, "medianBlur", wraps=cv2.medianBlur
            ) as median:
                prepared = ocr_engine._prepare_tesseract_fallback(page)
                self.assertEqual(median.call_count, expected)
                self.assertLess(int(prepared[120, 32]), 80)
                if expected:
                    self.assertGreater(int(prepared[6, 8]), 200)

    def test_dialogue_punctuation_does_not_become_an_assessed_word(self):
        image = np.full((250, 460, 3), 255, dtype=np.uint8)
        encoded = cv2.imencode(".png", image)[1].tobytes()
        pt = Mock()
        pt.image_to_data.return_value = {
            "text": ["…", "–", "Be\u0301", "đọc", "!", "–", "Bà", "ơi!", "-"],
            "left": [12, 12, 56, 106, 180, 12, 56, 106, 158],
            "top": [4, 42, 42, 42, 42, 92, 92, 92, 92],
            "width": [10, 15, 30, 56, 3, 15, 30, 36, 12],
            "height": [5, 3, 26, 26, 19, 3, 26, 26, 4],
            "line_num": [1, 2, 2, 2, 2, 3, 3, 3, 3],
            "conf": [95] * 9,
        }
        with (
            patch.object(ocr_engine, "_resolve_tesseract_command", return_value=None),
            patch.object(ocr_engine, "_ensure_pytesseract", return_value=(pt, None)),
        ):
            result = ocr_engine._extract_text_and_boxes_tesseract(encoded)
        pt.image_to_data.assert_called_once()
        self.assertEqual(result["text"], "– Bé đọc !\n– Bà ơi!")
        words = result["words"]
        self.assertEqual([w["text"] for w in words], ["Bé", "đọc", "Bà", "ơi!"])
        self.assertEqual([w["line_index"] for w in words], [0, 0, 1, 1])
        self.assertEqual([w["word_index"] for w in words], [0, 1, 2, 3])
        self.assertEqual(ocr_engine.normalize_text_tokens(result["text"]),
                         [w["normalized_text"] for w in words])
        self.assertEqual(result["metadata"]["line_count"], 2)
        self.assertTrue(all(w["ocr_review_status"] == "needs_review" for w in words))
        self.assertTrue(all(w["ocr_evidence"]["verification_source"] is None for w in words))

    def test_fixture_generator_rejects_missing_vietnamese_glyphs(self):
        class FakeFont:
            @staticmethod
            def getmask(character: str):
                class Mask(bytes):
                    size = (8, 8)
                return Mask(b"missing" if character in {"\uffff", "Ữ"} else character.encode())

        self.assertFalse(_covers_text(FakeFont(), "BỮA SÁNG"))
        self.assertTrue(_covers_text(FakeFont(), "Bé đọc sách."))
