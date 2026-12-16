"""Avoid attaching one occurrence of a word to another after an OCR gap."""
from __future__ import annotations

import os
import unittest
from unittest.mock import Mock, patch

import numpy as np

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "http://127.0.0.1:1")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from app.services import ocr_engine
from app.services.word_box_geometry import build_geometry_evidence


class RepeatedWordBoxTests(unittest.TestCase):
    @staticmethod
    def _scan(estimated, measured):
        """Both lists refer to positions on the same four-slot synthetic line."""
        words = [
            {
                "text": text,
                "word_index": index,
                "line_index": 0,
                "bbox": [(20 + 100 * slot) / 400, 0.4, 0.18, 0.2],
                "ocr_evidence": {"engine_outputs": {"vietocr": text}},
            }
            for index, (text, slot) in enumerate(estimated)
        ]
        count = len(measured)
        pt = Mock()
        pt.image_to_data.return_value = {
            "text": [text for text, _ in measured],
            "left": [22 + 100 * slot for _, slot in measured],
            "top": [83] * count,
            "width": [68] * count,
            "height": [36] * count,
            "block_num": [1] * count,
            "par_num": [1] * count,
            "line_num": [1] * count,
        }
        image = np.full((200, 400, 3), 255, dtype=np.uint8)
        with (
            patch.object(ocr_engine, "_configure_tesseract", return_value=True),
            patch.object(ocr_engine, "_ensure_pytesseract", return_value=(pt, None)),
        ):
            stats = ocr_engine._attach_tesseract_line_readings(image, words)
        pt.image_to_data.assert_called_once()
        outputs = [w["ocr_evidence"]["engine_outputs"].get("tesseract") for w in words]
        return words, outputs, stats

    def test_missing_second_occurrence_cannot_move_the_first_box_onto_the_second(self):
        words, outputs, stats = self._scan(
            [("Bà", 0), ("bà", 1), ("ơi!", 2)], [("Bà", 0), ("ơi!", 2)],
        )
        # Alignment alone chooses the last occurrence. Do not manufacture an
        # alternative vote from geometry when the text alignment contradicts it.
        self.assertEqual(outputs, [None, None, "ơi!"])
        self.assertEqual([word["bbox"][0] for word in words], [0.05, 0.3, 0.555])
        self.assertEqual(stats["paired_words"], 1)
        self.assertEqual(stats["measured_boxes"], 1)
        self.assertEqual(stats["position_conflicts"], 1)
        self.assertEqual(stats["page_lines"], ["Bà ơi!"])
        self.assertTrue(build_geometry_evidence(words, 400, 200, reliable=True)["reliable"])

    def test_extra_occurrence_never_supplies_evidence_for_its_neighbour(self):
        words, outputs, stats = self._scan(
            [("Bé", 0), ("ơi!", 2)], [("Bé", 0), ("bé", 1), ("ơi!", 2)],
        )
        self.assertEqual(outputs, [None, "ơi!"])
        self.assertNotIn("bbox_source", words[0])
        self.assertEqual(stats["position_conflicts"], 1)

    def test_gap_cannot_shift_an_entire_run_of_repeated_syllables(self):
        full = [("Ha", 0), ("ha", 1), ("ha", 2), ("nào!", 3)]
        missing_last = [("Ha", 0), ("ha", 1), ("nào!", 3)]
        for estimated, measured in ((full, missing_last), (missing_last, full)):
            with self.subTest(estimated=estimated):
                words, outputs, stats = self._scan(estimated, measured)
                self.assertEqual(outputs, [None] * (len(words) - 1) + ["nào!"])
                self.assertEqual(stats["position_conflicts"], 2)
                self.assertTrue(build_geometry_evidence(words, 400, 200, reliable=True)["reliable"])

    def test_approximate_geometry_cannot_overrule_a_unique_text_match(self):
        # An imprecise estimate masks "đọc" behind the original slot for
        # "Bé". The latter was dropped but cannot be mistaken for "đọc".
        words, outputs, stats = self._scan(
            [("Bé", 0), ("đọc", 1), ("sách", 2)], [("đọc", 0), ("sách", 2)],
        )
        self.assertEqual(outputs, [None, "đọc", "sách"])
        self.assertEqual(stats["position_conflicts"], 0)
        self.assertEqual(words[1]["bbox_source"], "tesseract_word_box")

    def test_tone_or_vowel_differences_do_not_override_an_omitted_word(self):
        for first, second in [("bà", "ba"), ("nghỉ", "nghĩ"), ("bố", "bớ"), ("đi", "di")]:
            with self.subTest(first=first, second=second):
                words, outputs, stats = self._scan(
                    [(first, 0), (second, 1), ("ơi!", 2)], [(second, 0), ("ơi!", 2)],
                )
                self.assertEqual(outputs, [None, None, "ơi!"])
                self.assertNotIn("bbox_source", words[1])
                self.assertEqual(stats["position_conflicts"], 1)

    def test_clear_repeated_occurrences_and_valid_gaps_keep_measured_boxes(self):
        cases = (
            ([("Bà", 0), ("bà", 1), ("ơi!", 2)], [("bà", 1), ("ơi!", 2)], [None, "bà", "ơi!"]),
            ([("Bà", 0), ("bà", 1), ("ơi!", 2)], [("Bà", 0), ("bà", 1), ("ơi!", 2)], ["Bà", "bà", "ơi!"]),
            ([("Bà", 0), ("ơi!", 2)], [("Bà", 0), ("An", 1), ("ơi!", 2)], ["Bà", "ơi!"]),
            ([("Bà", 0), ("An", 1), ("ơi!", 2)], [("Bà", 0), ("ơi!", 2)], ["Bà", None, "ơi!"]),
        )
        for estimated, measured, expected in cases:
            with self.subTest(expected=expected):
                _, outputs, stats = self._scan(estimated, measured)
                self.assertEqual(outputs, expected)
                self.assertEqual(stats["position_conflicts"], 0)
                self.assertEqual(stats["measured_boxes"], sum(t is not None for t in expected))
