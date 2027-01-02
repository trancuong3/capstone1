"""Isolated duplicate consent regressions (no storage, providers, or real DB)."""
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi import HTTPException

from app.schemas.parent_private_book import ParentConfirmDuplicateRequest, ParentRetrySubmissionRequest
from app.services.parent_private_book_pipeline import PipelineHooks, process_submission_stages
from app.services.parent_private_book_service import ParentPrivateBookService
from app.services.private_duplicate_consent import (
    KEY, accept_duplicate, duplicate_marker, merge_ocr_metadata, pending_duplicate,
    pause_for_duplicate, stage_source_duplicates,
)
from test_wave2_private_flow2_quality import _make_book, _make_submission, BOOK_ID, PARENT_ID, SUB_ID

NOW = datetime.now(timezone.utc)


class PrivateDuplicateConsentTests(IsolatedAsyncioTestCase):
    async def test_preflight_same_batch_duplicate_and_no_cross_owner_or_deleted_match(self):
        first = _make_submission(Id=uuid4())
        second = _make_submission(Id=uuid4())
        third = _make_submission(Id=uuid4(), SourceSha256="b" * 64)
        foreign = _make_submission(Id=uuid4(), SourceSha256="b" * 64, OwnerParentId=uuid4())
        deleted = _make_submission(Id=uuid4(), SourceSha256="b" * 64, CommittedPageId=uuid4())
        repo = SimpleNamespace(
            list_committed_pages=AsyncMock(return_value=[]),
            list_submissions_for_book=AsyncMock(return_value=[foreign, deleted]),
        )
        await stage_source_duplicates(repo, BOOK_ID, [first, second, third], NOW)
        self.assertEqual(first.WorkflowStatus, "CHECKING")
        self.assertEqual(second.WorkflowStatus, "NEEDS_RECHECK")
        self.assertEqual(second.OcrStatus, "PENDING")
        self.assertEqual(pending_duplicate(second)["kind"], "SOURCE_IMAGE")
        self.assertEqual(third.WorkflowStatus, "CHECKING")

    async def test_committed_hash_match_is_held_even_without_staged_history(self):
        page = SimpleNamespace(Id=uuid4(), PageNumber=4)
        revision = SimpleNamespace(ProcessingMeta={"source_image_sha256": "a" * 64})
        repo = SimpleNamespace(list_committed_pages=AsyncMock(return_value=[(page, revision)]),
                               list_submissions_for_book=AsyncMock(return_value=[]))
        sub = _make_submission()
        await stage_source_duplicates(repo, BOOK_ID, [sub], NOW)
        self.assertEqual(pending_duplicate(sub)["matched_page_number"], 4)
        self.assertEqual(sub.OcrStatus, "PENDING")

    async def test_consent_is_bound_to_source_and_version_and_ocr_cannot_overwrite_it(self):
        sub = _make_submission()
        pause_for_duplicate(sub, "SOURCE_IMAGE", 1, NOW)
        warning = pending_duplicate(sub)
        accept_duplicate(sub, NOW)
        self.assertEqual(sub.WorkflowStatus, "CHECKING")
        self.assertEqual(sub.OcrStatus, "PENDING")
        sub.OcrMetaJson = merge_ocr_metadata(sub, {KEY: {"accepted": False}, "engine": "fixture"})
        self.assertEqual(duplicate_marker(sub)["warning_id"], warning["warning_id"])
        self.assertTrue(duplicate_marker(sub)["accepted"])
        sub.SubmissionVersion += 1
        self.assertIsNone(duplicate_marker(sub))
        self.assertNotIn(KEY, merge_ocr_metadata(sub, sub.OcrMetaJson))
        sub.CandidateHash = "c" * 64
        pause_for_duplicate(sub, "TEXT", 1, NOW)
        sub.CandidateHash = "d" * 64
        self.assertIsNone(pending_duplicate(sub))

    async def test_owner_confirmation_atomic_enqueue_and_idempotent_replay(self):
        sub = _make_submission()
        pause_for_duplicate(sub, "SOURCE_IMAGE", 1, NOW)
        payload = ParentConfirmDuplicateRequest(expected_submission_version=1, warning_id=pending_duplicate(sub)["warning_id"])
        svc = ParentPrivateBookService(SimpleNamespace(refresh=AsyncMock()))
        svc._require_parent = AsyncMock()
        svc.repo = SimpleNamespace(
            get_owned_private_book=AsyncMock(return_value=_make_book()),
            get_owned_submission=AsyncMock(return_value=sub),
            commit=AsyncMock(), rollback=AsyncMock(),
        )
        events = []
        async def sync(rows, **kw):
            self.assertEqual(rows, [sub])
            self.assertEqual(sub.WorkflowStatus, "CHECKING")
            self.assertTrue(duplicate_marker(sub)["accepted"])
            events.append("enqueue")
            return []
        async def commit():
            events.append("commit")
        svc._sync_remote_ocr_for_submissions = AsyncMock(side_effect=sync)
        svc.repo.commit.side_effect = commit
        svc._dispatch_post_ocr_if_ready = lambda rows: events.append("dispatch")
        svc._serialize_submission_async = AsyncMock(return_value=SimpleNamespace())
        with self.assertRaises(HTTPException) as err:
            await svc.retry_submission(PARENT_ID, BOOK_ID, SUB_ID, ParentRetrySubmissionRequest())
        self.assertEqual(err.exception.status_code, 409)
        wrong = ParentConfirmDuplicateRequest(expected_submission_version=2, warning_id=payload.warning_id)
        with self.assertRaises(HTTPException) as err:
            await svc.confirm_duplicate(PARENT_ID, BOOK_ID, SUB_ID, wrong)
        self.assertEqual(err.exception.status_code, 409)
        svc._sync_remote_ocr_for_submissions.assert_not_called()
        await svc.confirm_duplicate(PARENT_ID, BOOK_ID, SUB_ID, payload)
        self.assertEqual(events, ["enqueue", "commit", "dispatch"])
        await svc.confirm_duplicate(PARENT_ID, BOOK_ID, SUB_ID, payload)
        self.assertEqual(events, ["enqueue", "commit", "dispatch"])
        svc.repo.get_owned_submission.assert_awaited_with(BOOK_ID, SUB_ID, PARENT_ID, lock=True)
        svc.repo.get_owned_private_book.assert_awaited_with(BOOK_ID, PARENT_ID, lock=True)
        svc.repo.get_owned_submission.return_value = None
        with self.assertRaises(HTTPException) as err:
            await svc.confirm_duplicate(uuid4(), BOOK_ID, SUB_ID, payload)
        self.assertEqual(err.exception.status_code, 404)

    async def test_text_duplicate_pauses_before_child_safety_without_losing_ocr(self):
        sub = _make_submission(OcrStatus="COMPLETED", ProofreadStatus="COMPLETED", ToolCheckStatus="PENDING",
                               CandidateText="Bé Lan trồng đậu.", CandidateHash="c" * 64)
        db = SimpleNamespace(commit=AsyncMock(), rollback=AsyncMock(), refresh=AsyncMock())
        repo = SimpleNamespace(get_submission=AsyncMock(return_value=sub),
                               list_committed_page_texts=AsyncMock(return_value=[]),
                               list_staged_duplicate_texts=AsyncMock(return_value=[(None, "Bé Lan trồng đậu.")]))
        safety = SimpleNamespace(analyze=AsyncMock())
        with patch("app.services.parent_private_book_pipeline.ParentPrivateBookRepository", return_value=repo):
            result = await process_submission_stages(db, SUB_ID, hooks=PipelineHooks(safety_orchestrator_factory=lambda: safety))
        self.assertIs(result, sub)
        self.assertEqual(sub.WorkflowStatus, "NEEDS_RECHECK")
        self.assertEqual(sub.OcrStatus, "COMPLETED")
        self.assertEqual(sub.ProofreadStatus, "COMPLETED")
        self.assertEqual(sub.CandidateHash, "c" * 64)
        self.assertEqual(pending_duplicate(sub)["kind"], "TEXT")
        self.assertIsNone(pending_duplicate(sub)["matched_page_number"])
        safety.analyze.assert_not_called()
        db.commit.assert_awaited_once()

    async def test_confirmed_duplicate_still_requires_complete_safety_and_clean_receipt(self):
        from hashlib import sha256
        from app.services.parent_private_book_post_ocr import compute_candidate_hash
        from tests.page_review_fixtures import approve_fixture, text_report

        image = b"synthetic fixture bytes"
        digest = sha256(image).hexdigest()
        text = "Bé Lan trồng đậu."
        candidate = compute_candidate_hash(text, source_sha256=digest)
        for unsafe in (False, True):
            with self.subTest(unsafe=unsafe):
                sub = _make_submission(OcrStatus="COMPLETED", ProofreadStatus="COMPLETED", ToolCheckStatus="PENDING",
                                       CandidateText=text, CandidateHash=candidate, SourceSha256=digest)
                pause_for_duplicate(sub, "TEXT", 1, NOW)
                accept_duplicate(sub, NOW)
                db = SimpleNamespace(commit=AsyncMock(), rollback=AsyncMock(), refresh=AsyncMock())
                repo = SimpleNamespace(get_submission=AsyncMock(return_value=sub),
                                       get_owned_private_book=AsyncMock(return_value=_make_book()),
                                       list_committed_page_texts=AsyncMock(return_value=[(1, text)]))
                report = text_report(text)
                if unsafe:
                    report.update(suitability="REVIEW_REQUIRED", findings=[{
                        "finding_id": "risk-1", "category": "VIOLENCE", "severity": "MEDIUM",
                        "content_type": "DESCRIPTION", "evidence_text": text,
                        "explanation": "Synthetic risk fixture", "recommendation": "Review",
                    }])
                safety = SimpleNamespace(analyze=AsyncMock(return_value=report))
                with (
                    patch("app.services.parent_private_book_pipeline.ParentPrivateBookRepository", return_value=repo),
                    patch("app.services.parent_private_book_pipeline.review_page", side_effect=approve_fixture) as review,
                ):
                    result = await process_submission_stages(db, SUB_ID, hooks=PipelineHooks(
                        safety_orchestrator_factory=lambda: safety, download_fn=lambda _: image,
                    ))
                safety.analyze.assert_awaited_once_with(text)
                review.assert_awaited_once()
                self.assertEqual(result.WorkflowStatus, "NEEDS_ADMIN_REVIEW" if unsafe else "PASSED_READY_TO_ADD")
                self.assertEqual(result.ToolCheckStatus, "FLAGGED" if unsafe else "PASSED")
                self.assertNotIn("POSSIBLE_DUPLICATE_PAGE", {finding["category"] for finding in result.ToolCheckFindingsJson})
