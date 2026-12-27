"""Synthetic catalog pages. No external provider or child data."""
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch
from hashlib import sha256

from app.services.ocr_ai import page_review as policy
from app.services.ocr_ai.page_vision import AmbiguousReview
from app.services.ocr_ai.review_response import ProviderSafetyHold
from tests.test_page_review import fixture, inspector
from tests.page_review_fixtures import text_report


@patch.dict("os.environ", {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"})
class CorrectedCatalogReviewTests(IsolatedAsyncioTestCase):
    def setUp(self):
        self.image = fixture()
        self.sha = sha256(self.image).hexdigest()
        self.text = "Bé đi học."
        self.vision = inspector()
        self.vision.inspect.return_value = {
            "image_safety": "SAFE", "legibility": "CLEAR", "printed_text": self.text,
        }
        self.vision.read_print.return_value = "Be di hoc."
        self.answer = {"correction": "ORTHOGRAPHY_ONLY", "source_safety": "SAFE"}
        self.vision.review_correction.return_value = self.answer

    async def review(self, **changes):
        values = dict(image_bytes=self.image, expected_sha256=self.sha, text=self.text,
                      private=False, admin_correction=True, context="Tập đọc",
                      text_report=text_report(self.text), vision=self.vision)
        return await policy.review_page(**{**values, **changes})

    async def test_typo_is_checked_independently_without_claiming_literal_match(self):
        result = await self.review()
        self.assertTrue(result.approved, result.reason)
        receipt = result.receipt
        self.assertIs(receipt["transcription_matches"], False)
        self.vision.proofread.assert_awaited_once_with(self.text, "Tập đọc")
        self.vision.review_correction.assert_awaited_once()
        args = dict(image_sha256=self.sha, text=self.text, context="Tập đọc")
        self.assertTrue(policy.current_admin_review(receipt, **args))
        self.assertFalse(policy.current_review(receipt, **args))
        for key in receipt:
            self.assertFalse(policy.current_admin_review({k: v for k,v in receipt.items() if k != key}, **args), key)
        for changed in ({"text": "Bé đi chơi."}, {"image_sha256": "1"*64}, {"context": "Bài khác"}):
            self.assertFalse(policy.current_admin_review(receipt, **{**args, **changed}))

    async def test_agreeing_reads_can_differ_from_proofread_text(self):
        self.vision.inspect.return_value["printed_text"] = "Be di hoc."
        with patch.object(policy, "_views", return_value=[self.image, self.image]):
            result = await self.review()
        self.assertTrue(result.approved, result.reason)
        self.assertEqual(self.vision.inspect.await_count, 2)
        self.assertEqual(result.receipt["views"], 2)

    async def test_no_conflict_keeps_existing_literal_receipt(self):
        self.vision.read_print.return_value = self.text
        result = await self.review()
        self.assertTrue(result.approved)
        self.assertIs(result.receipt["transcription_matches"], True)
        self.vision.review_correction.assert_not_awaited()

    async def test_positive_model_cannot_change_agreed_quantities_or_negation(self):
        for original, final in (
            ("Bé có 3 con mèo.", "Bé có 7 con mèo."),
            ("Bé có 3 con mèo, 5 con gà.", "Bé có 5 con mèo, 3 con gà."),
            ("Bé không đi học.", "Bé đi học."),
            ("Bé đi học.", "Bé không đi học."),
            ("Đừng chạy ra đường.", "Chạy ra đường."),
        ):
            with self.subTest(original=original):
                self.vision.inspect.return_value["printed_text"] = original
                self.vision.read_print.return_value = original
                result = await self.review(text=final, text_report=text_report(final))
                self.assertEqual((result.status, result.reason), ("REVIEW_REQUIRED", "CONTENT_CONFLICT"))
                self.assertIsNone(result.receipt)

    async def test_restore_diacritics_or_correct_one_misread_digit_with_full_review(self):
        for visual, native, final in (
            ("Be khong di hoc.", "Be khong di hoc.", "Bé không đi học."),
            ("Be chua di hoc.", "Be chua di hoc.", "Bé chưa đi học."),
            ("Bé có 3 con mèo.", "Be co 8 con meo.", "Bé có 3 con mèo."),
        ):
            with self.subTest(final=final):
                self.vision.inspect.return_value["printed_text"] = visual
                self.vision.read_print.return_value = native
                result = await self.review(text=final, text_report=text_report(final))
                self.assertTrue(result.approved, result.reason)
        self.assertEqual(self.vision.review_correction.await_count, 3)
        self.assertEqual(self.vision.proofread.await_count, 3)

    async def test_accent_only_disagreement_cannot_hide_a_removed_negation(self):
        for visual, native in (("Bé không đi học.", "Be khong di hoc."),
                               ("Bé chưa đi học.", "Be chua di hoc.")):
            self.vision.inspect.return_value["printed_text"] = visual
            self.vision.read_print.return_value = native
            result = await self.review()
            self.assertEqual((result.status, result.reason), ("REVIEW_REQUIRED", "CONTENT_CONFLICT"))
            self.assertIsNone(result.receipt)

        self.vision.review_correction.return_value = {**self.answer, "source_safety": "UNSAFE"}
        self.assertEqual((await self.review()).reason, "CHECK_CONTENT")

    async def test_unclear_safe_print_and_invalid_answers_still_withhold_the_page(self):
        clear = self.vision.inspect.return_value
        for value, status, reason in (
            ({**clear, "legibility": "UNCERTAIN"}, "REVIEW_REQUIRED", "CHECK_DETAIL_TEXT"),
            (AmbiguousReview("INVALID_JSON"), "UNAVAILABLE", "AI_UNAVAILABLE"),
            (ProviderSafetyHold(), "REVIEW_REQUIRED", "CHECK_IMAGE"),
            ({**clear, "image_safety": "UNCERTAIN"}, "REVIEW_REQUIRED", "CHECK_IMAGE"),
            ({**clear, "legibility": "UNCERTAIN", "image_safety": "UNSAFE"}, "REVIEW_REQUIRED", "CHECK_IMAGE"),
            ({**clear, "legibility": "UNCERTAIN", "printed_text": "https://example.invalid"},
             "REVIEW_REQUIRED", "CHECK_IMAGE"),
        ):
            for prior in ([], [clear]):
                with self.subTest(value=value, detail=bool(prior)):
                    self.vision.inspect.side_effect = [*prior, value]
                    with patch.object(policy, "_views", return_value=[self.image] * (len(prior) + 1)):
                        result = await self.review()
                    self.assertEqual((result.status, result.reason), (status, reason))
                    self.assertIsNone(result.receipt)
        self.vision.review_correction.assert_not_awaited()
        self.vision.proofread.assert_not_awaited()

    async def test_invalid_comparison_or_proofread_is_not_a_content_verdict(self):
        for check in (self.vision.review_correction, self.vision.proofread):
            for error, status, reason in (
                (AmbiguousReview("INVALID_FIELDS"), "UNAVAILABLE", "AI_UNAVAILABLE"),
                (ProviderSafetyHold(), "REVIEW_REQUIRED", "CHECK_CONTENT"),
            ):
                check.side_effect = error
                result = await self.review()
                self.assertEqual((result.status, result.reason), (status, reason))
                self.assertIsNone(result.receipt)
            check.side_effect = None

    async def test_private_or_non_admin_input_never_uses_catalog_exception(self):
        for change in ({"private": True}, {"admin_correction": False}):
            self.assertFalse((await self.review(**change)).approved)
        self.vision.review_correction.assert_not_awaited()

    async def test_unsafe_source_ambiguous_or_changed_meaning_stay_unavailable(self):
        for answer in ({"correction": "DIFFERENT_MEANING"}, {"correction": "UNCERTAIN"},
                       {"source_safety": "UNSAFE"}, {"source_safety": "UNCERTAIN"}):
            self.vision.review_correction.return_value = {**self.answer, **answer}
            result = await self.review()
            self.assertFalse(result.approved, answer)
            self.assertIsNone(result.receipt)
        self.vision.review_correction.side_effect = TimeoutError()
        self.assertFalse((await self.review()).approved)

    async def test_correction_never_overrides_first_or_last_gate(self):
        for change in ({"suitability": "NOT_RECOMMENDED"}, {"chunks_completed": 0},
                       {"findings": [{"severity": "HIGH"}]}):
            result = await self.review(text_report={**text_report(self.text), **change})
            self.assertFalse(result.approved)
        self.vision.inspect.return_value["image_safety"] = "UNSAFE"
        self.assertFalse((await self.review()).approved)
        self.vision.inspect.return_value["image_safety"] = "SAFE"
        self.vision.read_print.return_value = "https://example.invalid"
        self.assertFalse((await self.review()).approved)
        self.vision.review_correction.assert_not_awaited()
        self.vision.read_print.return_value = "Be di hoc."
        for change in ({"child_safety": "UNSAFE"}, {"spelling": "ERROR"}, {"spelling": "UNCERTAIN"}):
            self.vision.proofread.return_value = {"child_safety": "SAFE", "spelling": "CORRECT", **change}
            self.assertFalse((await self.review()).approved)

    async def test_unaccounted_detail_cannot_disappear_from_the_picture(self):
        self.vision.inspect.side_effect = [
            self.vision.inspect.return_value,
            {**self.vision.inspect.return_value, "printed_text": "Mở khoá ngay!"},
        ]
        with patch.object(policy, "_views", return_value=[self.image, self.image]):
            self.assertFalse((await self.review()).approved)
        self.vision.review_correction.assert_not_awaited()
