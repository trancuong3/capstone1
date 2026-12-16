"""A small quote can be detected twice, once as a spurious line of digits."""
from __future__ import annotations

from copy import deepcopy
import unittest

from app.services.ocr_punctuation import flag_quote_fragments


def sample():
    return [
        {
            "line_index": 1, "text": "37", "bbox": [.894, .390, .026, .048],
            "ocr_review_status": "engine_disagreement",
            "ocr_evidence": {
                "engine_outputs": {"paddleocr": "77", "vietocr": "37"},
                "engine_statuses": {"paddleocr": "success", "vietocr": "success", "tesseract": "success"},
                "crop_evidence": {"paddleocr_candidate": '"', "adjudication_status": "unresolved"},
                "review_reason": "Kiểm tra số trong ảnh.",
            },
        },
        {
            "line_index": 2, "text": "mưa.", "bbox": [.768, .402, .146, .083],
            "ocr_evidence": {
                "engine_outputs": {"tesseract": "mưa.”"},
                "engine_statuses": {"tesseract": "success"},
                "crop_evidence": {"bbox_source": "tesseract_word_box"},
            },
        },
    ]


class QuoteFragmentTests(unittest.TestCase):
    def test_only_explains_disagreement_never_deletes_digits_or_changes_review_status(self):
        words = sample()
        before = deepcopy(words)
        self.assertEqual(flag_quote_fragments(words), 1)
        reason = words[0]["ocr_evidence"]["review_reason"]
        self.assertIn("ngoặc kép", reason)
        self.assertIn("Kiểm tra số trong ảnh.", reason)
        flag_quote_fragments(words)
        self.assertEqual(words[0]["ocr_evidence"]["review_reason"], reason)
        words[0]["ocr_evidence"]["review_reason"] = before[0]["ocr_evidence"]["review_reason"]
        self.assertEqual(words, before)

    def test_handles_different_digits_order_and_measured_curly_quotes(self):
        words = sample()
        words[0]["text"] = words[0]["ocr_evidence"]["engine_outputs"]["vietocr"] = "73"
        words[0]["ocr_evidence"]["crop_evidence"]["paddleocr_candidate"] = "”"
        self.assertEqual(flag_quote_fragments(list(reversed(words))), 1)

    def test_small_unresolved_crop_can_overlie_a_quote_without_a_second_digit_reading(self):
        words = sample()
        number, _ = words
        number["ocr_review_status"] = "needs_review"
        evidence = number["ocr_evidence"]
        evidence["engine_outputs"]["paddleocr"] = None
        evidence["crop_evidence"].update(
            status="completed", bbox_quality="valid", crop_quality="usable", paddleocr_candidate="1",
        )
        self.assertEqual(flag_quote_fragments(words), 1)

    def test_opening_quote_with_padded_box_requires_another_reading_of_the_same_mark(self):
        words = sample()
        number, host = words
        number["bbox"] = [.112, .379, .096, .097]
        host["bbox"] = [.128, .399, .164, .086]
        other = host["ocr_evidence"]["engine_outputs"]
        other.update(tesseract="“Có", vietocr="Có")
        number["ocr_evidence"]["crop_evidence"].update(
            status="completed", bbox_quality="valid", crop_quality="usable", paddleocr_candidate=None,
        )
        self.assertEqual(flag_quote_fragments(words), 0)
        other["vietocr"] = '"Có'
        self.assertEqual(flag_quote_fragments(words), 1)
        self.assertNotIn("cuối câu", number["ocr_evidence"]["review_reason"])

    def test_independent_digit_support_or_a_box_away_from_the_mark_blocks_the_hint(self):
        for case in ("opposite_end", "below_quote", "middle", "second_vote", "nonlexical",
                     "high_digit", "unusable_crop", "number_confirmed", "no_digit_read"):
            words = sample()
            number, host = words
            evidence = number["ocr_evidence"]
            crop = evidence["crop_evidence"]
            if case == "opposite_end":
                number["bbox"][0] = .765
            elif case == "below_quote":
                number["bbox"][1] = .450
            elif case == "middle":
                number["bbox"][0] = .830
            elif case == "second_vote":
                crop["tesseract_candidate"] = "37"
            elif case == "nonlexical":
                host["ocr_evidence"]["engine_outputs"]["tesseract"] = '10”'
            elif case == "high_digit":
                number["bbox"][1] = .260
            elif case == "unusable_crop":
                crop.update(paddleocr_candidate=None, crop_quality="blurry")
            elif case == "number_confirmed":
                number["ocr_review_status"] = "engine_agreement"
            elif case == "no_digit_read":
                evidence["engine_outputs"].update(paddleocr=None, vietocr="B")
            with self.subTest(case):
                self.assertEqual(flag_quote_fragments(words), 0)

    def test_does_not_flag_a_page_number_a_word_or_an_unrelated_quote(self):
        for reason in ("distant", "full_height", "text", "number_agreement", "crop_number",
                       "measured_number", "unverified_box", "no_quote", "same_line",
                       "wrong_line", "second_word", "resolved", "verified", "missing_box",
                       "failed_read"):
            words = sample()
            number, host = words
            evidence = number["ocr_evidence"]
            other = host["ocr_evidence"]
            if reason == "distant":
                number["bbox"][0] = .3
            elif reason == "full_height":
                number["bbox"][3] = .085
            elif reason == "text":
                number["text"] = "An"
            elif reason == "number_agreement":
                evidence["engine_outputs"]["paddleocr"] = "37"
            elif reason == "crop_number":
                evidence["crop_evidence"]["paddleocr_candidate"] = "37"
            elif reason == "measured_number":
                evidence["engine_outputs"]["tesseract"] = "37"
            elif reason == "unverified_box":
                other["crop_evidence"].clear()
            elif reason == "no_quote":
                other["engine_outputs"]["tesseract"] = "mưa."
            elif reason == "same_line":
                host["line_index"] = 1
            elif reason == "wrong_line":
                host["line_index"] = 6
            elif reason == "second_word":
                words.append({"text": "trang", "line_index": 1})
            elif reason == "resolved":
                evidence["crop_evidence"]["adjudication_status"] = "resolved"
            elif reason == "verified":
                evidence["verification_source"] = "admin"
            elif reason == "missing_box":
                number["bbox"] = None
            elif reason == "failed_read":
                other["engine_statuses"]["tesseract"] = "error"
            before = deepcopy(words)
            with self.subTest(reason=reason):
                self.assertEqual(flag_quote_fragments(words), 0)
                self.assertEqual(words, before)
