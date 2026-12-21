"""Publication checks for native text and independent picture layers."""
from __future__ import annotations

import hashlib
import io
import unittest
from unittest.mock import patch

from fastapi import HTTPException
from PIL import Image

from app.services.ocr_ai.child_safety import ChildSafetyOrchestrator
from app.services.ocr_ai.config import OcrCorrectionConfig
from app.services.ocr_ai.page_review import current_private_review, current_review
from app.services.ocr_ai.page_vision import PageVision
from app.services.ocr_ai.story_review import DraftComprehensionQuestion, review_story_pages
from tests.page_review_fixtures import text_report


class StoryPublicationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        buffer = io.BytesIO()
        Image.new("RGB", (256, 192), "#fffcee").save(buffer, format="PNG")
        self.image = buffer.getvalue()
        self.sha = hashlib.sha256(self.image).hexdigest()
        self.request = dict(
            source="micro_story", context="Bé An\nGia đình",
            pages=[("Bé đi học.", self.image), ("Bé về nhà.", self.image)],
            questions=[DraftComprehensionQuestion(1, "Bé đi đâu?", ("Đi học", "Đi chơi"), "Đi học")],
            config=OcrCorrectionConfig(),
        )
        self.safety = self.enterContext(patch.object(ChildSafetyOrchestrator, "analyze", side_effect=text_report))
        self.print_check = self.enterContext(patch.object(PageVision, "artwork_has_print", return_value=False))
        self.proof = self.enterContext(patch.object(PageVision, "proofread", return_value={
            "child_safety": "SAFE", "spelling": "CORRECT",
        }))
        self.art = self.enterContext(patch.object(PageVision, "inspect_artwork", return_value={
            "image_safety": "SAFE", "text_presence": "NONE", "printed_text": "",
        }))

    async def test_story_checks_all_options_and_is_never_a_scan_approval(self):
        receipts = await review_story_pages(**self.request)
        self.assertEqual(len(receipts), 2)
        self.assertEqual(self.art.await_count, 2)
        self.assertEqual(self.proof.await_count, 3)
        questions = "Bé đi đâu?\nĐi học\nĐi chơi\nĐi học"
        self.assertEqual(receipts[0]["question_sha256"], [self.request["questions"][0].digest()])
        self.assertEqual(receipts[1]["question_sha256"], [])
        self.proof.assert_awaited_with(questions, self.request["context"])
        self.assertIn(questions, self.safety.await_args.args[0])
        meta = {"micro_story": True, "source_image_sha256": self.sha, "page_review": receipts[0]}
        args = dict(text="Bé đi học.", context=self.request["context"])
        self.assertTrue(current_private_review({"micro_story": True}, meta, **args))
        self.assertFalse(current_review(receipts[0], image_sha256=self.sha, **args))
        for modified in (
            {**meta, "micro_story": False}, {**meta, "source_image_sha256": "0" * 64},
            {**meta, "page_review": receipts[1]},
            {**meta, "page_review": {**receipts[0], "illustration_text": "PRESENT"}},
            {**meta, "page_review": {**receipts[0], "artwork_print_reader": None}},
            {**meta, "page_review": {**receipts[0], "complete_story_checked": False}},
            {**meta, "page_review": {**receipts[0], "story_sha256": None}},
        ):
            self.assertFalse(current_private_review({"micro_story": True}, modified, **args))
        self.assertFalse(current_private_review({}, meta, **args))

    async def test_unanswerable_or_ambiguous_quiz_never_reaches_review(self):
        for questions in (
            [], [DraftComprehensionQuestion(3, "Ai?", ("An", "Ba"), "An")],
            [DraftComprehensionQuestion(1, "Ai?", ("An", "An."), "An")],
            [DraftComprehensionQuestion(1, "Ai?", ("An", "Ba"), "Hà")],
        ):
            with self.subTest(questions=questions), self.assertRaises(HTTPException):
                await review_story_pages(**{**self.request, "questions": questions})
        self.safety.assert_not_awaited()

    async def test_one_wrong_answer_or_missing_chunk_withholds_the_entire_story(self):
        good = {"child_safety": "SAFE", "spelling": "CORRECT"}
        self.proof.side_effect = [good, good, {**good, "spelling": "ERROR"}]
        with self.assertRaises(HTTPException) as exc:
            await review_story_pages(**self.request)
        self.assertEqual(exc.exception.status_code, 422)
        self.art.assert_not_awaited()
        self.safety.side_effect = lambda text: {**text_report(text), "provider_events": []}
        with self.assertRaises(HTTPException) as exc:
            await review_story_pages(**self.request)
        self.assertEqual(exc.exception.status_code, 503)

    async def test_text_in_a_picture_and_unavailable_models_cannot_be_approved(self):
        self.print_check.return_value = True
        with self.assertRaises(HTTPException):
            await review_story_pages(**self.request)
        self.print_check.return_value = False
        self.art.return_value = {"image_safety": "SAFE", "text_presence": "PRESENT", "printed_text": "Bấm vào đây"}
        with self.assertRaises(HTTPException):
            await review_story_pages(**self.request)
        with self.assertRaises(HTTPException) as caught:
            await review_story_pages(**{**self.request, "config": OcrCorrectionConfig(local_enabled=False)})
        self.assertEqual(caught.exception.status_code, 503)
