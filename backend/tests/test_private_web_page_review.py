"""The hosted post-OCR worker must enforce the same policy as the local worker."""
from __future__ import annotations

import hashlib
import io
import unittest
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

from PIL import Image

from app.models import ParentBookPageSubmission
from app.repositories.parent_private_book_repository import ParentPrivateBookRepository
from app.services import ocr_inference_job_service as jobs
from app.services.ocr_ai.page_review import book_context, current_review
from tests.page_review_fixtures import FixtureVision, text_report


class HostedPrivatePageTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        with io.BytesIO() as buf:
            Image.new("RGB", (200, 300), "white").save(buf, "PNG")
            self.photo = buf.getvalue()
        self.sha = hashlib.sha256(self.photo).hexdigest()
        self.text = "Con mèo ngủ bên cửa sổ."
        self.book = SimpleNamespace(
            Title="Chuyện của mèo", Author="Mẹ An", IsDeleted=False, ModerationStatus="ACTIVE",
        )
        self.row = ParentBookPageSubmission(
            Id=uuid4(), BookId=uuid4(), OwnerParentId=uuid4(), SubmissionVersion=2,
            WorkflowStatus="CHECKING", SourceSha256=self.sha, SourceStoragePath="private/book/test.png",
            SourceType="SELF_CREATED", IsImageOnly=False, OcrStatus="COMPLETED",
            OcrText=self.text, OcrWordsJson=[], ProofreadStatus="COMPLETED", ProofreadText=self.text,
            UncertainWordIndicesJson=[], ToolCheckStatus="PENDING", CandidateText=self.text,
            CandidateHash=jobs.compute_candidate_hash(self.text, source_sha256=self.sha),
        )
        self.vision = FixtureVision(self.text)
        self.safety = SimpleNamespace(analyze=AsyncMock(return_value=text_report(self.text)))
        self.download = Mock(return_value=self.photo)

        @asynccontextmanager
        async def session():
            yield SimpleNamespace(
                scalar=AsyncMock(return_value=self.row), rollback=AsyncMock(), commit=AsyncMock(),
            )

        self.enterContext(patch.object(jobs, "AsyncSessionLocal", session))
        self.lookup = self.enterContext(patch.object(
            ParentPrivateBookRepository, "get_owned_private_book", return_value=self.book,
        ))
        self.enterContext(patch("app.services.ocr_ai.page_review.PageVision", return_value=self.vision))

    async def run_review(self):
        result = await jobs.run_parent_submission_post_ocr(
            self.row.Id, download_bytes=self.download, safety_orchestrator=self.safety,
        )
        return result["status"]

    async def test_resume_reloads_photo_and_rechecks_book_under_lock(self):
        self.assertEqual(await self.run_review(), "PASSED_READY_TO_ADD")
        self.download.assert_called_once_with(self.row.SourceStoragePath)
        self.lookup.assert_awaited_with(self.row.BookId, self.row.OwnerParentId, lock=True)
        self.assertTrue(current_review(
            self.row.ToolCheckScopeJson["page_review"], image_sha256=self.sha, text=self.text,
            context=book_context(self.book.Title, self.book.Author),
        ))

    async def test_missing_chunk_is_never_inferred_from_a_success_flag(self):
        self.safety.analyze.return_value["provider_events"] = []
        self.assertEqual(await self.run_review(), "CHECK_FAILED")
        self.assertEqual(self.row.ToolCheckErrorCode, "INCOMPLETE_CHUNK_COVERAGE")
        self.assertNotEqual(self.row.ToolCheckStatus, "PASSED")
        self.assertIsNone(self.row.RetryAfter)
        self.download.assert_not_called()

    async def test_new_image_bytes_do_not_inherit_previous_review(self):
        self.download.return_value = self.photo + b"changed"
        self.assertEqual(await self.run_review(), "NEEDS_ADMIN_REVIEW")
        self.assertNotIn("page_review", self.row.ToolCheckScopeJson)

    @patch.dict("os.environ", {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "false"})
    async def test_explicit_text_only_retains_text_safety_without_claiming_image_review(self):
        self.vision.inspect = AsyncMock(wraps=self.vision.inspect)
        self.vision.read_print = AsyncMock(wraps=self.vision.read_print)
        self.assertEqual(await self.run_review(), "PASSED_READY_TO_ADD")
        self.vision.inspect.assert_not_awaited()
        self.vision.read_print.assert_not_awaited()
        scope = self.row.ToolCheckScopeJson
        self.assertEqual(scope["modality"], "TEXT_ONLY")
        self.assertFalse(scope["image_visual_safety_checked"])
        self.assertEqual(scope["page_review"]["image_safety"], "NOT_CHECKED")
        self.assertEqual(scope["page_review"]["spelling"], "CORRECT")
        self.safety.analyze.assert_awaited_once_with(self.text)

    @patch.dict("os.environ", {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "false"})
    async def test_text_hold_never_implies_complete_visual_verification(self):
        self.safety.analyze.return_value["suitability"] = "NOT_RECOMMENDED"
        self.assertEqual(await self.run_review(), "NEEDS_ADMIN_REVIEW")
        self.assertEqual(self.row.ToolCheckScopeJson["modality"], "TEXT_ONLY")
        self.assertFalse(self.row.ToolCheckScopeJson["image_visual_safety_checked"])
        self.assertNotIn("page_review", self.row.ToolCheckScopeJson)
        self.assertFalse(self.row.ToolCheckStatus == "PASSED")

    @patch.dict("os.environ", {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"})
    async def test_unsafe_illustration_blocks_a_clean_text(self):
        self.vision.safety = "UNSAFE"
        self.assertEqual(await self.run_review(), "NEEDS_ADMIN_REVIEW")
        self.assertTrue(self.row.ToolCheckPolicyBlocked)
        self.assertNotIn("page_review", self.row.ToolCheckScopeJson)

    async def test_uncertain_word_blocks_automatic_review(self):
        self.row.UncertainWordIndicesJson = [1]
        self.assertEqual(await self.run_review(), "CHECK_FAILED")
        self.assertNotEqual(self.row.ToolCheckStatus, "PASSED")

    async def test_book_title_changed_during_inspection(self):
        self.lookup.side_effect = [self.book, SimpleNamespace(**{**vars(self.book), "Title": "Khác"})]
        self.assertEqual(await self.run_review(), "STALE_DISCARDED")
        self.assertNotEqual(self.row.ToolCheckStatus, "PASSED")

    async def test_expired_worker_cannot_approve_even_if_nobody_has_reclaimed_the_job(self):
        def fetch(_path):
            self.row.LeaseExpiresAt = datetime.now(timezone.utc) - timedelta(seconds=1)
            return self.photo

        self.download.side_effect = fetch
        self.assertEqual(await self.run_review(), "STALE_DISCARDED")
        self.assertNotEqual(self.row.ToolCheckStatus, "PASSED")

    async def test_timeout_of_old_worker_cannot_mark_new_worker_failed(self):
        async def delayed(_text):
            self.row.WorkerId = "web-post-ocr-new"
            raise RuntimeError("unavailable")

        self.safety.analyze.side_effect = delayed
        await self.run_review()
        self.assertEqual(self.row.ToolCheckStatus, "PENDING")
        self.assertEqual(self.row.WorkerId, "web-post-ocr-new")
