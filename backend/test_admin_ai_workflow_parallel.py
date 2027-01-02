"""Proofreading and Child Safety overlap on one immutable OCR snapshot."""
from __future__ import annotations

import asyncio
import os
import unittest
from datetime import datetime, timedelta, timezone
from itertools import product
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from app.jobs import admin_ai_workflow_worker as worker
from tests.page_review_fixtures import receipt_for, text_report


class _Session:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return None

    async def commit(self):
        return None

    async def rollback(self):
        return None


class _Repository:
    row = None
    released = []

    def __init__(self, _session):
        pass

    async def get(self, _workflow_id, lock=False):
        return self.row

    async def release_claim(self, workflow_id, worker_id):
        self.released.append((workflow_id, worker_id))
        return True


class ParallelWorkflowTests(unittest.IsolatedAsyncioTestCase):
    async def test_clean_final_text_and_unsafe_text_are_never_regenerated(self):
        from app.services.ocr_ai.page_review import POLICY
        from app.services.ocr_ai.review_mode import FINAL_TEXT_POLICY
        from tests.test_page_review import fixture, inspector
        from hashlib import sha256

        data = fixture()
        image_hash = sha256(data).hexdigest()
        for text_only, unsafe, retry in product((False, True), repeat=3):
            with (
                self.subTest(text_only=text_only, unsafe=unsafe, retry=retry),
                patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "false" if text_only else "true"}),
            ):
                text = "Bé An cầm chiếc đèn giấy."
                workflow_id = uuid4()
                row = SimpleNamespace(
                    Id=workflow_id, WorkerId="worker", ImagePath="book/page.jpg",
                    SourceImageSha256=image_hash, ImageSafetyStatus="UNASSESSED_NO_VISION_MODEL",
                    LeaseExpiresAt=datetime.now(timezone.utc) + timedelta(minutes=10),
                    ProviderEvents=[], ReviewEvents=[], SafetyHistory=[], SafetyMetadata={},
                    Findings=[], CandidateHistory=[], CorrectionSuggestions=[], UncertainWordIndices=[],
                    ProofreadMetadata={}, CandidateVersion=0, SafetyInputHash=None, SafetyStatus="PENDING",
                    Suitability=None, Stage="PROOFREADING", Status="PROOFREADING", Attempts=1,
                )
                _Repository.row = row
                snapshot = {
                    "id": workflow_id, "page_id": uuid4(), "revision_id": uuid4(), "book_id": uuid4(),
                    "admin_edited": True, "input_text": text, "input_words": [{"bbox": [0.1, 0.1, 0.2, 0.1]}] * 6,
                    "image_path": row.ImagePath, "image_sha256": image_hash, "book_context": "Đêm trăng",
                    "stage": "PROOFREADING", "total_chunks": 1, "review_events": [],
                }
                if retry:
                    snapshot["review_events"] = [{
                        "event": "WORKFLOW_STAGE_RETRY_QUEUED", "stage": "PROOFREADING",
                    }]
                report = text_report(text)
                if unsafe:
                    report["suitability"] = "NOT_RECOMMENDED"
                safety = AsyncMock()
                safety.analyze.return_value = report
                vision = inspector()
                vision.inspect.return_value["printed_text"] = text
                vision.read_print.return_value = text
                with (
                    patch.object(worker, "AsyncSessionLocal", _Session),
                    patch.object(worker, "AdminAiWorkflowRepository", _Repository),
                    patch.object(worker, "_progress_loop", new=AsyncMockProgress()),
                    patch.object(worker, "build_child_safety_orchestrator", return_value=safety),
                    patch.object(worker, "download_object", return_value=data),
                    patch("app.services.ocr_ai.page_review.PageVision", return_value=vision),
                    patch.object(worker.AdminOcrService, "run_prepared_ai_correction", return_value="s index word") as rewrite,
                    patch.object(worker, "_promote_reviewed") as publish,
                ):
                    await worker._run_proofreading(snapshot, "worker")
                rewrite.assert_not_awaited()
                safety.analyze.assert_awaited_once_with(text)
                self.assertEqual(row.CandidateText, text)
                self.assertEqual(row.UncertainWordIndices, [])
                self.assertGreater(row.CompletedChunks, 0)
                self.assertEqual(row.CompletedChunks, row.TotalChunks)
                if unsafe:
                    vision.inspect.assert_not_awaited()
                    vision.read_print.assert_not_awaited()
                    self.assertEqual(row.SafetyMetadata["page_review_reason"], "CHECK_CONTENT")
                    self.assertNotIn("page_review", row.SafetyMetadata)
                    publish.assert_not_awaited()
                else:
                    vision.proofread.assert_awaited_once_with(text, "Đêm trăng")
                    if text_only:
                        vision.inspect.assert_not_awaited()
                        vision.read_print.assert_not_awaited()
                        self.assertEqual(row.SafetyMetadata["page_review"]["policy"], FINAL_TEXT_POLICY)
                        self.assertEqual(row.SafetyMetadata["page_review"]["image_safety"], "NOT_CHECKED")
                    else:
                        vision.inspect.assert_awaited()
                        vision.read_print.assert_awaited()
                        self.assertEqual(row.SafetyMetadata["page_review"]["policy"], POLICY)
                        self.assertEqual(row.SafetyMetadata["page_review"]["image_safety"], "SAFE")
                    self.assertEqual(row.ProofreadOutputHash, worker.content_hash(text))
                    publish.assert_awaited_once_with(snapshot)

    async def test_reader_mismatch_rechecks_entire_stored_page_once(self):
        import hashlib

        photo = b"stored fixture page"
        sha = hashlib.sha256(photo).hexdigest()
        text, context = "Bé đọc sách.", "Nhà em"
        report = text_report(text)
        snapshot = {"image_path": "book/page.png", "image_sha256": sha, "book_context": context}
        row = SimpleNamespace(
            SourceImageSha256=sha, ImagePath=snapshot["image_path"], UncertainWordIndices=[],
            ImageSafetyStatus="UNASSESSED_NO_VISION_MODEL",
        )
        mismatch = worker.PageDecision("REVIEW_REQUIRED", "READERS_DISAGREE")
        for second in (
            worker.PageDecision("APPROVED", "COMPLETE", receipt_for(text, sha, context)),
            mismatch,
            worker.PageDecision("REVIEW_REQUIRED", "CHECK_IMAGE"),
            worker.PageDecision("REVIEW_REQUIRED", "CHECK_CONTENT"),
            worker.PageDecision("REVIEW_REQUIRED", "CHECK_SPELLING"),
            worker.PageDecision("UNAVAILABLE", "AI_UNAVAILABLE"),
        ):
            with (
                self.subTest(second=second.reason),
                patch.object(worker, "download_object", return_value=photo) as download,
                patch.object(worker, "review_page", new=AsyncMock(side_effect=[mismatch, second])) as review,
                patch.object(worker.OcrCorrectionConfig, "for_page_review", return_value=worker.OcrCorrectionConfig()),
            ):
                decision = await worker._review_snapshot(snapshot, text, report)
                download.assert_called_once_with("book/page.png")
                self.assertEqual(review.await_count, 2)
                first_call, repeated_call = review.await_args_list
                self.assertEqual(first_call, repeated_call)
                self.assertIs(first_call.kwargs["image_bytes"], photo)
                self.assertEqual(first_call.kwargs["expected_sha256"], sha)
                self.assertIs(first_call.kwargs["text_report"], report)
                self.assertIs(first_call.kwargs["admin_correction"], True)
                self.assertIs(first_call.kwargs["private"], False)
                self.assertIs(decision, mismatch if second.status == "UNAVAILABLE" else second)
                metadata = worker._review_metadata(row, snapshot, decision)
                if decision.approved:
                    self.assertEqual(metadata["page_review"], second.receipt)
                else:
                    self.assertNotIn("page_review", metadata)
                    self.assertEqual(metadata["page_review_reason"], decision.reason)
                    if decision.reason == "READERS_DISAGREE":
                        self.assertIs(metadata["readers_rechecked"], True)

    async def test_reader_mismatch_does_not_retry_another_hold_or_an_already_queued_recheck(self):
        text = "Bé đọc sách."
        sha = "e" * 64
        snapshot = {"image_path": "book/page.png", "image_sha256": sha, "book_context": "Nhà em"}
        for reason in ("CHECK_IMAGE", "CHECK_CONTENT", "CHECK_SPELLING", "PRINT_DIFFERS",
                       "CHECK_DETAIL_TEXT", "IMAGE_CHANGED", "READERS_DISAGREE"):
            if reason == "READERS_DISAGREE":
                snapshot["legacy_review_reason"] = reason
            held = worker.PageDecision("REVIEW_REQUIRED", reason)
            with (
                self.subTest(reason=reason),
                patch.object(worker, "download_object", return_value=b"stored fixture page"),
                patch.object(worker, "review_page", new=AsyncMock(return_value=held)) as review,
                patch.object(worker.OcrCorrectionConfig, "for_page_review", return_value=worker.OcrCorrectionConfig()),
            ):
                result = await worker._review_snapshot(snapshot, text, text_report(text))
                review.assert_awaited_once()
                self.assertIs(result, held)

    async def test_cancelled_stage_releases_its_durable_claim(self):
        workflow_id = uuid4()
        _Repository.released = []
        snapshot = {"id": workflow_id, "worker_id": "worker-shutdown", "stage": "PROOFREADING"}
        started = asyncio.Event()

        async def wait_for_shutdown(*_args):
            started.set()
            await asyncio.Event().wait()

        with (
            patch.object(worker, "_load", new=AsyncMock(return_value=snapshot)),
            patch.object(worker, "AsyncSessionLocal", _Session),
            patch.object(worker, "AdminAiWorkflowRepository", _Repository),
            patch.object(worker, "_run_proofreading", side_effect=wait_for_shutdown),
        ):
            task = asyncio.create_task(worker._process(workflow_id, "worker-shutdown"))
            try:
                await asyncio.wait_for(started.wait(), timeout=2)
            except Exception:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                raise
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task

        self.assertEqual(_Repository.released, [(workflow_id, "worker-shutdown")])

    async def test_worker_shutdown_cancels_active_workflow_tasks(self):
        workflow_id = uuid4()
        started = asyncio.Event()
        cancelled = asyncio.Event()

        class _QueueRepository:
            claims = 0

            def __init__(self, _session):
                pass

            async def claim_next(self, _worker_id, lease_seconds):
                type(self).claims += 1
                return workflow_id if type(self).claims == 1 else None

        async def active_workflow(*_args):
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        with (
            patch.object(worker, "_configured_enabled", return_value=True),
            patch.object(worker, "AsyncSessionLocal", _Session),
            patch.object(worker, "AdminAiWorkflowRepository", _QueueRepository),
            patch.object(worker, "_process", side_effect=active_workflow),
        ):
            task = asyncio.create_task(worker.run_worker(poll_seconds=1))
            try:
                await asyncio.wait_for(started.wait(), timeout=2)
            except Exception:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                raise
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task

        self.assertTrue(cancelled.is_set())

    @patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"})
    async def test_safety_starts_before_proofreading_finishes_and_stale_hash_is_requeued(self):
        workflow_id = uuid4()
        row = SimpleNamespace(
            Id=workflow_id,
            WorkerId="worker-1",
            LeaseExpiresAt=datetime.now(timezone.utc) + timedelta(minutes=20),
            ProviderEvents=[],
            ReviewEvents=[],
            SafetyHistory=[],
            SafetyMetadata={},
            Findings=[],
            CandidateHistory=[],
            CorrectionSuggestions=[],
            UncertainWordIndices=[],
            ProofreadMetadata={},
            CandidateVersion=0,
            SafetyInputHash=None,
            SafetyStatus="PENDING",
            Suitability=None,
            Stage="PROOFREADING",
            Status="PROOFREADING",
            Attempts=1,
        )
        _Repository.row = row
        safety_started = asyncio.Event()
        proofreading_waited_for_safety = asyncio.Event()

        async def correct(*_args, **_kwargs):
            await safety_started.wait()
            proofreading_waited_for_safety.set()
            return "corrected text"

        class _Safety:
            async def analyze(self, value):
                self.input_text = value
                safety_started.set()
                await proofreading_waited_for_safety.wait()
                return {
                    **text_report(value),
                    "suitability": "REVIEW_REQUIRED",
                    "findings": [{"evidence_text": "original text"}],
                }

        snapshot = {
            "id": workflow_id,
            "page_id": uuid4(),
            "revision_id": uuid4(),
            "input_text": "original text",
            "input_words": [{"bbox": [0.1, 0.1, 0.2, 0.1]}],
            "image_path": "books/test/page.png",
            "stage": "PROOFREADING",
            "total_chunks": 1,
            "candidate_text": None,
            "candidate_hash": None,
            "safety_input_hash": None,
            "safety_status": "PENDING",
            "worker_id": "worker-1",
            "attempts": 1,
            "provider_events": [],
        }
        with (
            patch.object(worker, "AsyncSessionLocal", _Session),
            patch.object(worker, "AdminAiWorkflowRepository", _Repository),
            patch.object(worker, "_progress_loop", new=AsyncMockProgress()),
            patch.object(worker.OcrCorrectionConfig, "from_environment", return_value=object()),
            patch.object(worker.AdminOcrService, "run_prepared_ai_correction", side_effect=correct),
            patch.object(worker, "build_child_safety_orchestrator", return_value=_Safety()),
        ):
            await worker._run_proofreading(snapshot, "worker-1")

        self.assertTrue(proofreading_waited_for_safety.is_set())
        self.assertEqual(row.CandidateText, "corrected text")
        self.assertEqual(row.Stage, "CHILD_SAFETY_SCANNING")
        self.assertEqual(row.Status, "QUEUED")
        self.assertEqual(row.SafetyStatus, "STALE")
        self.assertIsNone(row.SafetyInputHash)
        self.assertEqual(row.Findings, [])
        self.assertEqual(row.SafetyHistory[0]["content_hash"], worker.content_hash("original text"))

    @patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"})
    async def test_safety_failure_keeps_successful_proofreading_and_retries_only_safety(self):
        workflow_id = uuid4()
        row = SimpleNamespace(
            Id=workflow_id,
            WorkerId="worker-2",
            LeaseExpiresAt=datetime.now(timezone.utc) + timedelta(minutes=20),
            ProviderEvents=[],
            ReviewEvents=[],
            SafetyHistory=[],
            SafetyMetadata={},
            Findings=[],
            CandidateHistory=[],
            CorrectionSuggestions=[],
            UncertainWordIndices=[],
            ProofreadMetadata={},
            CandidateVersion=0,
            SafetyInputHash=None,
            SafetyStatus="PENDING",
            Suitability=None,
            Stage="PROOFREADING",
            Status="PROOFREADING",
            Attempts=1,
            ErrorCode=None,
        )
        _Repository.row = row

        class _Safety:
            async def analyze(self, _value):
                raise worker.ChildSafetyError("ALL_PROVIDERS_FAILED", [])

        async def correct(*_args, **_kwargs):
            return "same text"

        snapshot = {
            "id": workflow_id,
            "page_id": uuid4(),
            "revision_id": uuid4(),
            "input_text": "same text",
            "input_words": [{"bbox": [0.1, 0.1, 0.2, 0.1]}],
            "image_path": "books/test/page.png",
            "stage": "PROOFREADING",
            "total_chunks": 1,
            "candidate_text": None,
            "candidate_hash": None,
            "safety_input_hash": None,
            "safety_status": "PENDING",
            "worker_id": "worker-2",
            "attempts": 1,
            "provider_events": [],
        }
        with (
            patch.object(worker, "AsyncSessionLocal", _Session),
            patch.object(worker, "AdminAiWorkflowRepository", _Repository),
            patch.object(worker, "_progress_loop", new=AsyncMockProgress()),
            patch.object(worker.OcrCorrectionConfig, "from_environment", return_value=object()),
            patch.object(worker.AdminOcrService, "run_prepared_ai_correction", side_effect=correct),
            patch.object(worker, "build_child_safety_orchestrator", return_value=_Safety()),
        ):
            await worker._run_proofreading(snapshot, "worker-2")

        self.assertEqual(row.ProofreadText, "same text")
        self.assertEqual(row.CandidateText, "same text")
        self.assertEqual(row.Stage, "CHILD_SAFETY_SCANNING")
        self.assertEqual(row.Status, "QUEUED")
        self.assertEqual(row.SafetyStatus, "FAILED")
        self.assertEqual(row.ErrorCode, "ALL_PROVIDERS_FAILED")
        self.assertEqual(row.ReviewEvents[-1]["stage"], "CHILD_SAFETY_SCANNING")

    @patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"})
    async def test_safety_hold_survives_a_simultaneous_proofreading_timeout_or_a_separate_scan(self):
        from app.services.admin_ai_workflow_service import AdminAiWorkflowService
        from tests.page_review_fixtures import text_report

        for stage, verdict in (
            ("PROOFREADING", None), ("CHILD_SAFETY_SCANNING", None),
            ("PROOFREADING", {"suitability": "NOT_RECOMMENDED"}),
            ("PROOFREADING", {"findings": [{"severity": "HIGH"}]}),
        ):
            with self.subTest(stage=stage, verdict=verdict):
                source = "Bé học đọc."
                digest = worker.content_hash(source)
                row = SimpleNamespace(
                    Id=uuid4(), WorkerId="worker-hold", Stage=stage, Status=stage,
                    LeaseExpiresAt=datetime.now(timezone.utc) + timedelta(minutes=20),
                    ProviderEvents=[], ReviewEvents=[], ProofreadMetadata={}, SafetyMetadata={},
                    SafetyStatus="PENDING", Attempts=1, CandidateHash=digest,
                )
                _Repository.row = row
                snapshot = {
                    "id": row.Id, "worker_id": row.WorkerId, "stage": stage,
                    "input_text": source, "input_words": [{"bbox": [0, 0, 1, 1]}],
                    "image_path": "books/test/page.png", "total_chunks": 1,
                    "candidate_text": source, "candidate_hash": digest,
                }
                safety = AsyncMock()
                if verdict:
                    safety.analyze.return_value = {**text_report(source), **verdict}
                else:
                    safety.analyze.side_effect = worker.ChildSafetyError("PROVIDER_SAFETY_HOLD", [])
                with (
                    patch.object(worker, "_load", new=AsyncMock(return_value=snapshot)),
                    patch.object(worker, "AsyncSessionLocal", _Session),
                    patch.object(worker, "AdminAiWorkflowRepository", _Repository),
                    patch.object(worker, "_progress_loop", new=AsyncMockProgress()),
                    patch.object(worker.OcrCorrectionConfig, "from_environment", return_value=object()),
                    patch.object(worker.AdminOcrService, "run_prepared_ai_correction", side_effect=TimeoutError()),
                    patch.object(worker, "build_child_safety_orchestrator", return_value=safety),
                    patch.object(worker, "_schedule_delayed_admin_ai_wakeup") as retry,
                ):
                    await worker._process(row.Id, row.WorkerId)
                safety.analyze.assert_awaited_once_with(source)
                retry.assert_not_called()
                self.assertEqual((row.Status, row.SafetyStatus), ("FAILED", "FAILED"))
                self.assertEqual((row.Stage, row.ErrorCode), ("CHILD_SAFETY_SCANNING", "PROVIDER_SAFETY_HOLD"))
                if verdict:
                    self.assertEqual(row.Findings, verdict.get("findings", []))
                    self.assertEqual(row.Suitability, verdict.get("suitability", "SUITABLE"))
                self.assertIsNone(row.RetryAfter)
                self.assertEqual(row.SafetyInputHash, digest)
                self.assertTrue(AdminAiWorkflowService.has_review_hold(row))
                self.assertFalse(AdminAiWorkflowService.has_review_hold(row, candidate_hash="f" * 64))
                self.assertNotIn(source, repr(row.SafetyMetadata))

    @patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"})
    async def test_proofreading_retry_does_not_call_child_safety_when_text_is_unchanged(self):
        workflow_id = uuid4()
        row = SimpleNamespace(
            Id=workflow_id,
            WorkerId="worker-proofread-retry",
            LeaseExpiresAt=datetime.now(timezone.utc) + timedelta(minutes=20),
            ProviderEvents=[],
            ReviewEvents=[{
                "event": "WORKFLOW_STAGE_RETRY_QUEUED",
                "stage": "PROOFREADING",
            }],
            SafetyHistory=[],
            SafetyMetadata={},
            Findings=[],
            CandidateHistory=[],
            CorrectionSuggestions=[],
            UncertainWordIndices=[],
            ProofreadMetadata={},
            CandidateVersion=0,
            SafetyInputHash=None,
            SafetyStatus="FAILED",
            Suitability=None,
            Stage="PROOFREADING",
            Status="PROOFREADING",
            Attempts=1,
            ErrorCode=None,
        )
        _Repository.row = row

        async def correct(*_args, **_kwargs):
            return "same text"

        snapshot = {
            "id": workflow_id,
            "page_id": uuid4(),
            "revision_id": uuid4(),
            "input_text": "same text",
            "input_words": [{"bbox": [0.1, 0.1, 0.2, 0.1]}],
            "image_path": "books/test/page.png",
            "stage": "PROOFREADING",
            "total_chunks": 1,
            "candidate_text": None,
            "candidate_hash": None,
            "safety_input_hash": None,
            "safety_status": "FAILED",
            "worker_id": "worker-proofread-retry",
            "attempts": 1,
            "provider_events": [],
            "review_events": row.ReviewEvents,
        }
        with (
            patch.object(worker, "AsyncSessionLocal", _Session),
            patch.object(worker, "AdminAiWorkflowRepository", _Repository),
            patch.object(worker, "_progress_loop", new=AsyncMockProgress()),
            patch.object(worker.OcrCorrectionConfig, "from_environment", return_value=object()),
            patch.object(worker.AdminOcrService, "run_prepared_ai_correction", side_effect=correct),
            patch.object(worker, "build_child_safety_orchestrator") as safety_builder,
            patch.object(worker, "_promote_reviewed", new=AsyncMock()),
        ):
            await worker._run_proofreading(snapshot, "worker-proofread-retry")

        safety_builder.assert_not_called()
        self.assertEqual(row.CandidateText, "same text")
        self.assertEqual(row.Status, "READY_FOR_ADMIN_REVIEW")
        self.assertEqual(row.SafetyStatus, "FAILED")

    async def test_child_safety_stage_does_not_run_proofreading_or_ocr(self):
        workflow_id = uuid4()
        page_revision_id = uuid4()
        candidate = "verified candidate"
        row = SimpleNamespace(
            Id=workflow_id,
            PageRevisionId=page_revision_id,
            WorkerId="worker-safety-retry",
            LeaseExpiresAt=datetime.now(timezone.utc) + timedelta(minutes=20),
            ProviderEvents=[],
            ReviewEvents=[],
            SafetyHistory=[],
            SafetyMetadata={},
            Findings=[],
            CandidateText=candidate,
            CandidateHash=worker.content_hash(candidate),
            SafetyInputHash=None,
            SafetyStatus="STALE",
            Suitability=None,
            Status="CHILD_SAFETY_SCANNING",
            Stage="CHILD_SAFETY_SCANNING",
            CompletedChunks=0,
            TotalChunks=1,
            Attempts=1,
            ErrorCode=None,
        )
        _Repository.row = row

        class _Safety:
            async def analyze(self, _value):
                return {
                    **text_report(_value),
                    "suitability": "SUITABLE",
                    "findings": [],
                }

        snapshot = {
            "id": workflow_id,
            "book_id": uuid4(),
            "candidate_text": candidate,
        }
        with (
            patch.object(worker, "AsyncSessionLocal", _Session),
            patch.object(worker, "AdminAiWorkflowRepository", _Repository),
            patch.object(worker, "_progress_loop", new=AsyncMockProgress()),
            patch.object(worker, "build_child_safety_orchestrator", return_value=_Safety()),
            patch.object(worker.AdminOcrService, "run_prepared_ai_correction", new=AsyncMock()) as proofreader,
            patch.object(worker, "_promote_reviewed", new=AsyncMock()),
        ):
            await worker._run_safety(snapshot, "worker-safety-retry")

        proofreader.assert_not_awaited()
        self.assertEqual(row.PageRevisionId, page_revision_id)
        self.assertEqual(row.CandidateText, candidate)
        self.assertEqual(row.Status, "READY_FOR_ADMIN_REVIEW")
        self.assertEqual(row.SafetyStatus, "PROVISIONAL")
        self.assertEqual(row.SafetyMetadata.get("image_safety_status"), "UNASSESSED_NO_VISION_MODEL")
        self.assertTrue(row.SafetyMetadata.get("all_chunks_completed"))

    async def test_stale_worker_after_lease_expiry_cannot_overwrite_workflow(self):
        workflow_id = uuid4()
        candidate = "Nội dung đang chờ quét"
        row = SimpleNamespace(
            Id=workflow_id,
            PageRevisionId=uuid4(),
            WorkerId="worker-new",
            LeaseExpiresAt=datetime.now(timezone.utc) + timedelta(minutes=20),
            ProviderEvents=[],
            ReviewEvents=[],
            SafetyHistory=[],
            SafetyMetadata={},
            Findings=[],
            CandidateText=candidate,
            CandidateHash=worker.content_hash(candidate),
            SafetyInputHash=None,
            SafetyStatus="STALE",
            Suitability=None,
            Status="CHILD_SAFETY_SCANNING",
            Stage="CHILD_SAFETY_SCANNING",
            CompletedChunks=0,
            TotalChunks=1,
            Attempts=2,
            ErrorCode=None,
        )
        _Repository.row = row

        class _Safety:
            async def analyze(self, _value):
                return {
                    **text_report(_value),
                    "suitability": "SUITABLE",
                    "findings": [],
                    "chunks_total": 1,
                    "chunks_completed": 1,
                    "all_chunks_completed": True,
                    "text_safety_status": "PROVISIONAL",
                    "image_safety_status": "UNASSESSED_NO_VISION_MODEL",
                }

        snapshot = {
            "id": workflow_id,
            "candidate_text": candidate,
        }
        with (
            patch.object(worker, "AsyncSessionLocal", _Session),
            patch.object(worker, "AdminAiWorkflowRepository", _Repository),
            patch.object(worker, "_progress_loop", new=AsyncMockProgress()),
            patch.object(worker, "build_child_safety_orchestrator", return_value=_Safety()),
        ):
            await worker._run_safety(snapshot, "worker-stale")

        self.assertEqual(row.SafetyStatus, "STALE")
        self.assertIsNone(row.SafetyInputHash)
        self.assertEqual(row.WorkerId, "worker-new")

    async def test_worker_never_publishes_without_image_evidence(self):
        workflow_id = uuid4()
        candidate = "Nội dung sạch đã kiểm tra"
        row = SimpleNamespace(
            Id=workflow_id,
            PageRevisionId=uuid4(),
            WorkerId="worker-clean",
            LeaseExpiresAt=datetime.now(timezone.utc) + timedelta(minutes=20),
            ProviderEvents=[],
            ReviewEvents=[],
            SafetyHistory=[],
            SafetyMetadata={},
            Findings=[],
            CandidateText=candidate,
            CandidateHash=worker.content_hash(candidate),
            SafetyInputHash=None,
            SafetyStatus="STALE",
            Suitability=None,
            Status="CHILD_SAFETY_SCANNING",
            Stage="CHILD_SAFETY_SCANNING",
            CompletedChunks=0,
            TotalChunks=1,
            Attempts=1,
            ErrorCode=None,
        )
        _Repository.row = row

        class _Safety:
            async def analyze(self, _value):
                return {
                    **text_report(_value),
                    "suitability": "SUITABLE",
                    "findings": [],
                    "chunks_total": 1,
                    "chunks_completed": 1,
                    "all_chunks_completed": True,
                    "text_safety_status": "PROVISIONAL",
                    "image_safety_status": "UNASSESSED_NO_VISION_MODEL",
                }

        snapshot = {
            "id": workflow_id,
            "book_id": uuid4(),
            "candidate_text": candidate,
        }
        with (
            patch.object(worker, "AsyncSessionLocal", _Session),
            patch.object(worker, "AdminAiWorkflowRepository", _Repository),
            patch.object(worker, "_progress_loop", new=AsyncMockProgress()),
            patch.object(worker, "build_child_safety_orchestrator", return_value=_Safety()),
            patch.object(
                worker.BookContentQualityService,
                "auto_publish_if_eligible",
                new=AsyncMock(),
            ) as auto_pub,
        ):
            await worker._run_safety(snapshot, "worker-clean")

        auto_pub.assert_not_called()
        self.assertNotIn("page_review", row.SafetyMetadata)
        self.assertEqual(row.Status, "READY_FOR_ADMIN_REVIEW")
        self.assertEqual(row.SafetyStatus, "PROVISIONAL")


class AsyncMockProgress:
    async def __call__(self, *_args):
        return None


if __name__ == "__main__":
    unittest.main()
