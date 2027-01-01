"""A scan finishes OCR before it may supply any words to a child."""
from __future__ import annotations

import asyncio
import hashlib
import unittest
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy.dialects import postgresql

from app.jobs import scan_page_review as worker
from app.repositories.ocr_inference_job_repository import reset_ocr_queue_repo_state_for_tests
from app.services.global_tasks_service import GlobalTasksService
from app.services.local_ocr_scan_service import LocalOcrScanService
from app.services.ocr_ai.page_review import POLICY, PageDecision
from app.services.ocr_inference_job_service import OcrInferenceJobService
from tests.page_review_fixtures import approve_fixture


TEXT = "Nắng đã lên cao rồi."
SOURCE = b"sample for the mock model"
SHA = hashlib.sha256(SOURCE).hexdigest()


def scan_job():
    now = datetime.now(timezone.utc)
    owner = uuid4()
    return SimpleNamespace(
        Id=uuid4(), OwnerUserId=owner, JobKind="LOCAL_PAGE_SCAN", BookId=None, PageId=None,
        SubmissionId=None, WorkerId=None, CancelledReason=None,
        RevisionId=None, Status="SUCCEEDED", CompletedAt=now, ClaimedAt=now, CreatedAt=now,
        UpdatedAt=now, ImageBucket=worker.SUPABASE_PRIVATE_BOOKS_BUCKET,
        ImagePath=f"local-scans/{owner}/{uuid4()}.jpg", ImageSha256=SHA, FencingToken=3,
        Priority=10, AttemptCount=1, MaxAttempts=1, ErrorMessage=None, ErrorCode=None,
        ModelProfile=None, ModelSha256=None, DurationMs=None,
        ProcessingMeta={"review_policy": POLICY, "submitted_sha256": SHA, "child_id": str(uuid4())},
        ResultPayload={"full_text": TEXT, "words": [{"text": "khác"}]},
    )


class ScanReviewTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.job = scan_job()
        self.db = SimpleNamespace(commit=AsyncMock(), rollback=AsyncMock())
        self.saved = []

        @asynccontextmanager
        async def session():
            yield self.db

        async def commit():
            self.saved.append(worker._record(self.job).get("state"))

        self.db.commit.side_effect = commit
        self.enterContext(patch.object(worker, "AsyncSessionLocal", session))
        self.get = self.enterContext(patch.object(worker.OcrInferenceJobRepository, "get", new_callable=AsyncMock))
        self.get.side_effect = lambda *args, **kwargs: self.job
        self.review = self.enterContext(patch.object(worker, "review_page", new_callable=AsyncMock))
        self.review.side_effect = approve_fixture
        self.download = self.enterContext(patch.object(worker.storage_service, "download_object", return_value=SOURCE))
        self.delete = self.enterContext(patch.object(worker.storage_service, "delete_object"))
        self.repo = SimpleNamespace(db=self.db, profile_role=AsyncMock(return_value="parent"),
                                    image_is_held=AsyncMock(return_value=False),
                                    child_belongs_to_parent=AsyncMock(return_value=True))
        self.service = LocalOcrScanService(self.repo)

    def task_status(self):
        return GlobalTasksService(self.db)._map_ocr_job(
            self.job, actor_role="parent", worker_online=True, book_titles={}, page_numbers={},
        )

    async def test_reclaimed_scan_gets_one_full_review_after_a_successful_retry(self):
        self.addCleanup(reset_ocr_queue_repo_state_for_tests)
        job = self.job
        job.Status = "FAILED_RETRYABLE"
        job.MaxAttempts = 3
        job.ErrorCode = "LEASE_EXPIRED_RECLAIMED"
        job.ErrorMessage = "Previous attempt stopped."
        job.ResultPayload = {}
        job.CompletedAt = job.SubmissionId = None
        previous_token = job.FencingToken
        self.db.scalar = AsyncMock(return_value=job)
        service = OcrInferenceJobService(self.db)
        with patch.object(service.repo, "boost_aged_waiting_jobs", new_callable=AsyncMock):
            await service.repo.claim_next_job(worker_id="new-reader", lease_seconds=120)
        self.assertGreater(job.FencingToken, previous_token)
        args = dict(
            job_id=job.Id, worker_id="new-reader", source_sha256=SHA, full_text=TEXT,
            words=[], ocr_meta={}, no_text_detected=False, model_profile=None,
            model_sha256=None, engine_diagnostics={}, duration_ms=125,
        )
        with (
            patch.object(service.repo, "touch_worker_heartbeat", new_callable=AsyncMock),
            patch.object(worker, "schedule_scan_review", return_value=True) as schedule,
        ):
            with self.assertRaises(HTTPException) as late:
                await service.complete_job(fencing_token=previous_token, **args)
            self.assertEqual(late.exception.status_code, 409)
            schedule.assert_not_called()
            self.assertFalse(worker.decision_for(job).approved)
            await service.complete_job(fencing_token=job.FencingToken, **args)
            schedule.assert_called_once_with(job)
            self.assertFalse(worker.decision_for(job).approved)
            self.assertTrue(worker.review_pending(job))
            await worker._evaluate(job.Id, SOURCE)
            self.review.assert_awaited_once()
            self.assertTrue(worker.decision_for(job).approved)
            self.assertIsNone(job.ErrorCode)
            self.assertIsNone(job.ErrorMessage)
            replay = await service.complete_job(fencing_token=job.FencingToken, **args)
            self.assertTrue(replay["idempotent_replay"])
            schedule.assert_called_once_with(job)
            self.assertTrue(worker.decision_for(job).approved)

    async def test_retry_without_print_cannot_promise_a_review_or_hide_a_pending_job(self):
        self.addCleanup(reset_ocr_queue_repo_state_for_tests)
        for empty, text in ((True, TEXT), (False, "   ")):
            with self.subTest(empty=empty):
                job = self.job = scan_job()
                job.Status, job.ErrorCode, job.MaxAttempts = "FAILED_RETRYABLE", "OCR_TIMEOUT", 3
                job.CompletedAt = job.SubmissionId = None
                self.db.scalar = AsyncMock(return_value=job)
                service = OcrInferenceJobService(self.db)
                with (
                    patch.object(service.repo, "boost_aged_waiting_jobs", new_callable=AsyncMock),
                    patch.object(service.repo, "touch_worker_heartbeat", new_callable=AsyncMock),
                    patch.object(worker, "schedule_scan_review") as schedule,
                ):
                    await service.repo.claim_next_job(worker_id="reader", lease_seconds=120)
                    await service.complete_job(
                        job_id=job.Id, worker_id="reader", fencing_token=job.FencingToken,
                        source_sha256=SHA, full_text=text, no_text_detected=empty,
                        words=[{"word_index": 0, "line_index": 0, "text": "Bé", "bbox": [0.1, 0.1, 0.1, 0.1]}],
                        ocr_meta={}, model_profile=None, model_sha256=None, engine_diagnostics={}, duration_ms=20,
                    )
                schedule.assert_not_called()
                self.assertFalse(worker.review_pending(job))
                item = await self.service._serialize_scan_job(job, worker_online=True, request_id="test")
                task = self.task_status()
                self.assertEqual((item.status, item.error_code), ("DEAD_LETTER", "NO_TEXT_DETECTED"))
                self.assertEqual((task.status, task.error_code), ("FAILED", "NO_TEXT_DETECTED"))
                self.assertIsNone(item.result)
                self.assertNotEqual(task.stage, "PAGE_REVIEW")
                self.assertEqual(task.progress_pct, 0)

    async def test_active_scan_limit_is_applied_after_errors_and_empty_pages_are_filtered(self):
        self.db.scalars = AsyncMock(return_value=SimpleNamespace(all=lambda: []))
        repo = worker.OcrInferenceJobRepository(self.db)
        await repo.list_local_scans_for_owner(self.job.OwnerUserId, limit=1)
        query = self.db.scalars.await_args.args[0]
        sql = str(query.compile(dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}))
        filters = sql.split("WHERE", 1)[1].split("ORDER BY", 1)[0]
        self.assertIn("error_code IS NULL", filters)
        self.assertIn("no_text_detected", filters)
        self.assertIn("full_text", filters)
        self.assertIn("LIMIT 1", sql)

    async def test_no_text_cache_hit_never_turns_into_an_hour_of_page_review(self):
        cached = self.job
        cached.ResultPayload = {"no_text_detected": True, "full_text": TEXT, "words": []}
        service = OcrInferenceJobService(self.db)

        async def persist(row, **kwargs):
            return row, True

        with (
            patch.object(service.repo, "find_active_duplicate_job", return_value=None),
            patch.object(service.repo, "find_completed_cached_job", return_value=cached),
            patch.object(service, "_resolve_cache_key_components", return_value=("ORIGINAL", SHA, SHA, "sample")),
            patch.object(service, "_persist_job_with_idempotency_recovery", side_effect=persist),
        ):
            self.job = await service.enqueue_job(
                job_kind="LOCAL_PAGE_SCAN", image_path=cached.ImagePath, image_sha256=SHA,
                owner_user_id=cached.OwnerUserId, processing_meta=cached.ProcessingMeta,
            )
        self.assertNotEqual(self.job.Id, cached.Id)
        self.assertFalse(worker.review_pending(self.job))
        item = await self.service._serialize_scan_job(self.job, worker_online=True, request_id="cache")
        self.assertEqual(item.status, "DEAD_LETTER")
        task = self.task_status()
        self.assertEqual((task.status, task.error_code), ("FAILED", "NO_TEXT_DETECTED"))
        self.assertIsNone(item.result)
        self.review.assert_not_awaited()

    async def test_duplicate_completion_uses_the_saved_ids_before_rollback_expires_the_row(self):
        job = self.job
        job.WorkerId, job.RevisionId, job.SubmissionId = "reader", uuid4(), uuid4()
        expected = tuple(map(str, (job.Id, job.RevisionId, job.SubmissionId)))

        async def expire():
            del job.Id, job.RevisionId, job.SubmissionId

        self.db.rollback.side_effect = expire
        report = await OcrInferenceJobService(self.db).complete_job(
            job_id=job.Id, worker_id=job.WorkerId, fencing_token=job.FencingToken, source_sha256=SHA,
            full_text=TEXT, no_text_detected=False, words=[], ocr_meta={}, model_profile=None,
            model_sha256=None, engine_diagnostics={}, duration_ms=10,
        )
        self.assertTrue(report["idempotent_replay"])
        self.assertEqual((report["job_id"], report["revision_id"], report["submission_id"]), expected)
        self.db.rollback.assert_awaited_once()
        self.review.assert_not_awaited()

    async def test_diagnostic_text_is_never_a_scan_or_task_message(self):
        raw = "Nội dung bản nháp chưa được kiểm tra"
        self.job.ErrorMessage = raw
        self.job.ErrorCode = raw
        self.job.ProcessingMeta["worker_phase"] = raw
        for state in ("FAILED_RETRYABLE", "DEAD_LETTER", "CANCELLED"):
            with self.subTest(state=state):
                self.job.Status = state
                item = await self.service._serialize_scan_job(self.job, worker_online=True, request_id="test")
                task = self.task_status()
                self.assertNotIn(raw, item.model_dump_json())
                self.assertNotIn(raw, task.model_dump_json())
                self.assertIsNone(item.result)
                self.assertEqual(item.error_code, task.error_code)
                self.assertEqual(item.error_message, task.error_message_vi)
                self.assertEqual(self.job.ErrorMessage, raw)
        self.job.Status = "DEAD_LETTER"
        self.job.ErrorCode = "NO_TEXT_DETECTED"
        item = await self.service._serialize_scan_job(self.job, worker_online=True, request_id="test")
        self.assertEqual(item.error_code, "NO_TEXT_DETECTED")
        self.assertIn("chữ", item.error_message)
        self.assertNotIn(raw, item.model_dump_json())
        self.assertEqual(self.task_status().error_message_vi, item.error_message)

    async def test_contradictory_terminal_error_cannot_keep_review_spinning(self):
        self.job.ErrorCode = "REVIEW_FAILED"
        self.job.ErrorMessage = "Thông báo riêng của máy"
        with patch("app.services.local_ocr_scan_service.schedule_scan_review") as schedule:
            item = await self.service._serialize_scan_job(self.job, worker_online=True, request_id="test")
        self.assertFalse(worker.review_pending(self.job))
        schedule.assert_not_called()
        self.assertIsNone(item.result)
        self.assertEqual(item.status, "DEAD_LETTER")
        self.assertEqual(self.task_status().status, "FAILED")
        self.assertNotIn(self.job.ErrorMessage, self.task_status().model_dump_json())

    async def test_incomplete_terminal_evidence_never_triggers_a_second_review(self):
        for damage in ("missing", "replaced", "empty", "malformed"):
            with self.subTest(damage=damage):
                job = self.job = scan_job()
                worker.save_decision(job, PageDecision("REVIEW_REQUIRED", "CHECK_IMAGE"))
                if damage == "missing":
                    del job.ResultPayload["reading_review"]
                elif damage == "replaced":
                    job.ResultPayload["reading_review"] = {"state": "CHECKING"}
                else:
                    del job.ProcessingMeta["scan_review_state"]
                    job.ResultPayload["reading_review"] = {} if damage == "empty" else "invalid"
                self.assertFalse(worker.review_pending(job))
                with patch("app.services.local_ocr_scan_service.schedule_scan_review") as schedule:
                    item = await self.service._serialize_scan_job(job, worker_online=True, request_id="test")
                schedule.assert_not_called()
                self.assertEqual(item.result.review_status, "UNAVAILABLE")
                self.assertEqual(item.result.ocr_text, "")
                self.assertIsNone(item.result.parent_draft)
                self.assertNotEqual(self.task_status().status, "RUNNING")
                self.review.assert_not_awaited()

    async def test_old_approved_harmful_scan_returns_no_words_and_is_not_requeued(self):
        text = "Hãy đánh bạn nhỏ hơn con để giành đồ chơi của bạn."
        self.job.ResultPayload["full_text"] = text
        self.job.ResultPayload["words"] = [{"text": w} for w in text.split()]
        worker.save_decision(self.job, await approve_fixture(image_bytes=SOURCE, expected_sha256=SHA, text=text))
        with patch("app.services.local_ocr_scan_service.schedule_scan_review") as schedule:
            item = await self.service._serialize_scan_job(self.job, worker_online=True, request_id="test")
        self.assertEqual(item.result.review_status, "UNAVAILABLE")
        self.assertEqual(item.result.ocr_text, "")
        self.assertFalse(item.result.words)
        self.assertIsNone(item.result.parent_draft)
        self.assertNotIn(text, item.model_dump_json())
        schedule.assert_not_called()
        self.review.assert_not_awaited()

    async def test_task_never_claims_success_for_a_broken_or_stale_decision(self):
        for damage in ("unknown", "old-policy", "missing", "different", "no-receipt"):
            with self.subTest(damage=damage):
                job = self.job = scan_job()
                worker.save_decision(job, await approve_fixture(image_bytes=SOURCE, expected_sha256=SHA, text=TEXT))
                if damage == "unknown":
                    job.ProcessingMeta["scan_review_state"] = "INVALID"
                elif damage == "old-policy":
                    job.ProcessingMeta["review_policy"] = "retired"
                elif damage == "missing":
                    del job.ResultPayload["reading_review"]
                elif damage == "different":
                    job.ResultPayload["reading_review"]["state"] = "REVIEW_REQUIRED"
                else:
                    del job.ResultPayload["reading_review"]["receipt"]
                self.assertFalse(worker.review_pending(job))
                self.assertFalse(worker.decision_for(job).approved)
                task = self.task_status()
                self.assertEqual((task.status, task.progress_pct), ("FAILED", 0))

    async def test_corrupt_scan_flags_do_not_enter_review_or_support_a_verdict(self):
        for damage in ("empty-code", "null-flag", "string-flag", "numeric-flag", "space-only"):
            with self.subTest(damage=damage):
                job = self.job = scan_job()
                if damage == "empty-code":
                    job.ErrorCode = ""
                elif damage == "space-only":
                    job.ResultPayload["full_text"] = "\u00a0\u202f\u3000"
                else:
                    job.ResultPayload["no_text_detected"] = {
                        "null-flag": None, "string-flag": "false", "numeric-flag": 0,
                    }[damage]
                self.assertFalse(worker.review_pending(job))
                self.assertEqual(self.task_status().status, "FAILED")
                worker.save_decision(job, await approve_fixture(image_bytes=SOURCE, expected_sha256=SHA, text=TEXT))
                self.assertFalse(worker.decision_for(job).approved)

    async def test_parent_task_list_uses_the_projected_stage_without_accessing_deferred_text(self):
        class HeaderOnly:
            @property
            def ResultPayload(self):
                raise AssertionError("Task feed should not read OCR text")

        row = HeaderOnly()
        row.__dict__.update({k: v for k, v in vars(self.job).items() if k != "ResultPayload"})
        self.job = row
        for stage in ("CHECKING", "UNAVAILABLE", None):
            with self.subTest(stage=stage):
                row.ScanReviewStage = stage
                pending = stage == "CHECKING"
                item = self.task_status()
                self.assertEqual(item.status, "RUNNING" if pending else "FAILED")
                self.assertEqual(item.stage, "PAGE_REVIEW" if pending else "OCR")
                self.assertEqual(item.progress_pct, 92 if pending else 0)

    async def test_scanner_can_distinguish_siblings_and_book_specific_jobs(self):
        self.job.Status = "QUEUED"
        self.job.BookId = uuid4()
        item = await self.service._serialize_scan_job(self.job, worker_online=False, request_id="test")
        self.assertEqual(str(item.child_id), self.job.ProcessingMeta["child_id"])
        self.assertEqual(item.book_id, self.job.BookId)
        self.job.ProcessingMeta["child_id"] = "bad-id"
        item = await self.service._serialize_scan_job(self.job, worker_online=False, request_id="test")
        self.assertIsNone(item.child_id)

    async def test_foreign_book_hint_rejected_before_upload_cache_or_worker(self):
        self.repo.can_scan_book = AsyncMock(return_value=False)
        self.service._validated_upload = AsyncMock()
        book_id = uuid4()
        for submit in (self.service.scan_page, self.service.enqueue_scan_page_job):
            with self.assertRaises(HTTPException) as error:
                await submit(
                    self.job.OwnerUserId, object(), request_id="test",
                    book_id=book_id, idempotency_key=uuid4(),
                )
            self.assertEqual(error.exception.status_code, 404)
            self.repo.can_scan_book.assert_awaited_with(self.job.OwnerUserId, book_id)
        self.service._validated_upload.assert_not_awaited()
        self.db.commit.assert_not_awaited()
        self.download.assert_not_called()

    def test_scan_task_cannot_reveal_book_hints_even_in_a_mixed_task_list(self):
        self.job.BookId, self.job.PageId, self.job.RevisionId = uuid4(), uuid4(), uuid4()
        item = GlobalTasksService(self.db)._map_ocr_job(
            self.job, actor_role="parent", worker_online=True,
            book_titles={self.job.BookId: "Sách riêng"}, page_numbers={self.job.PageId: 123},
        )
        self.assertEqual(item.result_href, "/book-scanner")
        for field in ("book_id", "book_title", "book_page_id", "page_number", "source_revision_id"):
            self.assertIsNone(getattr(item, field))
        for private in (self.job.BookId, self.job.PageId, self.job.RevisionId, "Sách riêng"):
            self.assertNotIn(str(private), item.model_dump_json())

    async def test_late_duplicate_cannot_attach_new_pixels_or_remove_the_other_upload(self):
        self.repo.reviewed_image = AsyncMock(return_value=None)
        self.service._validated_upload = AsyncMock(return_value=(SOURCE, SHA, "a" * 64))
        self.enterContext(patch("app.services.local_ocr_scan_service.is_remote_ocr_mode", return_value=True))
        self.enterContext(patch(
            "app.services.local_ocr_scan_service._probe_image_dimensions_and_format",
            return_value=(600, 800, "JPEG"),
        ))
        upload = self.enterContext(patch.object(worker.storage_service, "upload_object"))
        self.enterContext(patch.object(OcrInferenceJobService, "has_online_worker", return_value=True))
        self.enterContext(patch.object(worker.OcrInferenceJobRepository, "get_by_idempotency", return_value=None))
        self.enterContext(patch.object(OcrInferenceJobService, "enqueue_job", return_value=self.job))
        self.job.ProcessingMeta["child_id"] = None
        with self.assertRaises(HTTPException) as conflict:
            await self.service.enqueue_scan_page_job(
                self.job.OwnerUserId, SimpleNamespace(filename="page.jpg"), request_id="test",
                idempotency_key=uuid4(),
            )
        self.assertEqual(conflict.exception.status_code, 409)
        self.db.commit.assert_not_awaited()
        self.delete.assert_called_once()
        self.assertEqual(self.delete.call_args.args[0], upload.call_args.args[0])
        self.assertNotEqual(self.delete.call_args.args[0], self.job.ImagePath)
        self.assertNotIn(self.job.Id, worker._tasks)

    async def test_poll_without_pixels_cannot_consume_an_in_memory_scan_claim(self):
        self.job.ProcessingMeta["temp_image_cleaned"] = True
        # A poll can reach a different web process while the source bytes
        # are still queued in the one that accepted the upload.
        await worker._evaluate(self.job.Id, None)
        self.assertEqual(self.saved, [])
        self.assertTrue(worker.review_pending(self.job))
        self.assertFalse(worker.decision_for(self.job).approved)
        await worker._evaluate(self.job.Id, SOURCE)
        self.review.assert_awaited_once()
        self.assertTrue(worker.decision_for(self.job).approved)
        self.download.assert_not_called()
        self.delete.assert_not_called()

    async def test_exact_resubmission_can_resume_an_unclaimed_local_review_only_once(self):
        self.job.ProcessingMeta.update(temp_image_cleaned=True, child_id=None)
        self.service._validated_upload = AsyncMock(return_value=(SOURCE, SHA, SHA))
        self.enterContext(patch(
            "app.services.local_ocr_scan_service._probe_image_dimensions_and_format",
            return_value=(600, 800, "JPEG"),
        ))
        self.enterContext(patch.object(
            worker.OcrInferenceJobRepository, "get_by_idempotency", return_value=self.job,
        ))
        self.service._job_response = AsyncMock()
        key = uuid4()

        async def resubmit():
            await self.service.enqueue_scan_page_job(
                self.job.OwnerUserId, object(), request_id="retry", idempotency_key=key,
            )

        await resubmit()
        self.assertIn(self.job.Id, worker._tasks)
        await worker._tasks[self.job.Id]
        self.assertTrue(worker.decision_for(self.job).approved)
        self.download.assert_not_called()
        await resubmit()
        worker.save_decision(self.job, PageDecision("REVIEW_REQUIRED", "CHECK_IMAGE"))
        await resubmit()
        self.assertNotIn(self.job.Id, worker._tasks)
        self.review.assert_awaited_once()
        self.assertFalse(worker.decision_for(self.job).approved)
        self.service._validated_upload.return_value = (SOURCE, SHA, "b" * 64)
        with self.assertRaises(HTTPException) as denied:
            await resubmit()
        self.assertEqual(denied.exception.status_code, 409)
        self.assertNotIn(self.job.Id, worker._tasks)

    async def test_full_local_queue_is_retryable_and_does_not_lose_or_expose_the_page(self):
        self.job.ProcessingMeta["temp_image_cleaned"] = True
        with patch.dict(worker._tasks, {uuid4(): object() for _ in range(8)}):
            with self.assertRaises(HTTPException) as error:
                self.service._submit_local_review(self.job, SOURCE)
            self.assertEqual(error.exception.status_code, 503)
            self.assertIn("Retry-After", error.exception.headers)
            self.assertNotIn(self.job.Id, worker._tasks)
            self.assertTrue(worker.review_pending(self.job))
            self.assertFalse(worker.decision_for(self.job).approved)
        pending = await self.service._serialize_scan_job(
            self.job, worker_online=False, request_id="other-process",
        )
        self.assertEqual(pending.worker_phase, "PAGE_REVIEW")
        self.assertIsNone(pending.result)
        self.assertNotIn(self.job.Id, worker._tasks)
        self.service._submit_local_review(self.job, SOURCE)
        await worker._tasks[self.job.Id]
        self.assertTrue(worker.decision_for(self.job).approved)
        self.review.assert_awaited_once()

    async def test_completed_scans_and_page_review_never_wait_for_remote_ocr_health(self):
        self.job.ProcessingMeta["temp_image_cleaned"] = True
        self.enterContext(patch.object(worker.OcrInferenceJobRepository, "list_worker_heartbeats", return_value=[]))
        self.enterContext(patch("app.services.remote_ocr_wakeup.is_remote_worker_wakeup_configured", return_value=True))
        self.enterContext(patch("app.services.remote_ocr_wakeup.peek_cached_remote_ocr_worker_health", return_value=(False, None)))
        probe = self.enterContext(patch("app.services.remote_ocr_wakeup.probe_configured_remote_ocr_worker_health", return_value=None))
        self.job.ResultPayload["reading_review"] = {
            "state": "CHECKING", "claim": "held", "until": (datetime.now(timezone.utc) + timedelta(minutes=2)).isoformat(),
        }
        pending = await self.service.get_scan_page_job(self.job.OwnerUserId, self.job.Id, request_id="test")
        self.assertEqual(pending.worker_phase, "PAGE_REVIEW")
        self.assertIsNone(pending.result)
        worker.save_decision(self.job, await approve_fixture(image_bytes=SOURCE, expected_sha256=SHA, text=TEXT))
        ready = await self.service.get_scan_page_job(self.job.OwnerUserId, self.job.Id, request_id="test")
        self.assertEqual(ready.result.review_status, "APPROVED")
        probe.assert_not_awaited()

    async def test_new_image_hold_withdraws_an_approved_scan_and_parent_preview(self):
        self.job.ProcessingMeta["submitted_sha256"] = "a" * 64
        self.repo.image_is_held.return_value = True
        for decision in (
            await approve_fixture(image_bytes=SOURCE, expected_sha256=SHA, text=TEXT),
            PageDecision("REVIEW_REQUIRED", "PRINT_DIFFERS"),
        ):
            worker.save_decision(self.job, decision)
            result = await self.service._serialize_scan_job(
                self.job, worker_online=True, request_id="test",
            )
            args, scope = self.repo.image_is_held.await_args
            self.assertEqual(args, (SHA, "a" * 64))
            self.assertEqual(scope["actor_id"], self.job.OwnerUserId)
            self.assertEqual(str(scope["child_id"]), self.job.ProcessingMeta["child_id"])
            self.assertEqual(result.result.review_status, "REVIEW_REQUIRED")
            self.assertEqual(result.result.ocr_text, "")
            self.assertEqual(result.result.words, [])
            self.assertIsNone(result.result.parent_draft)

    async def test_finished_review_rechecks_the_child_and_book_before_sharing_even_a_draft(self):
        self.job.BookId = uuid4()
        owner, book = self.job.OwnerUserId, self.job.BookId
        child = self.job.ProcessingMeta["child_id"]
        async def denied(_sha, _raw, **scope):
            return (scope.get("actor_id") == owner and scope.get("book_id") == book
                    and str(scope.get("child_id")) == child)
        self.repo.image_is_held.side_effect = denied
        for decision in (
            await approve_fixture(image_bytes=SOURCE, expected_sha256=SHA, text=TEXT),
            PageDecision("REVIEW_REQUIRED", "PRINT_DIFFERS"),
        ):
            worker.save_decision(self.job, decision)
            item = await self.service._serialize_scan_job(self.job, worker_online=False, request_id="changed")
            self.assertEqual(item.result.ocr_text, "")
            self.assertEqual(item.result.words, [])
            self.assertIsNone(item.result.parent_draft)
            self.assertNotIn(TEXT, item.model_dump_json())

    async def test_malformed_child_identity_cannot_turn_a_reviewed_job_into_an_unscoped_scan(self):
        for invalid in ("not-a-child", "", 0, False):
            self.job.ProcessingMeta["child_id"] = invalid
            worker.save_decision(self.job, await approve_fixture(image_bytes=SOURCE, expected_sha256=SHA, text=TEXT))
            item = await self.service._serialize_scan_job(self.job, worker_online=False, request_id="malformed")
            self.assertEqual(item.result.ocr_text, "")
            self.assertEqual(item.result.words, [])
            self.assertIsNone(item.result.parent_draft)

    async def test_concurrent_polls_cannot_publish_text_or_duplicate_work(self):
        entered, resume = asyncio.Event(), asyncio.Event()

        async def pause(**kwargs):
            self.assertEqual(self.saved, ["CHECKING"])
            entered.set()
            await resume.wait()
            return await approve_fixture(**kwargs)

        self.review.side_effect = pause
        worker.schedule_scan_review(self.job)
        task = worker._tasks[self.job.Id]
        try:
            await asyncio.wait_for(entered.wait(), timeout=2)
            worker.schedule_scan_review(self.job)
            self.assertIs(worker._tasks[self.job.Id], task)
            await worker._evaluate(self.job.Id, SOURCE)
            self.assertEqual(self.review.await_count, 1)
            self.assertFalse(worker.decision_for(self.job).approved)
            pending = self.task_status()
            self.assertEqual((pending.status, pending.stage), ("RUNNING", "PAGE_REVIEW"))
            self.assertLess(pending.progress_pct, 100)
            self.assertIsNone(pending.completed_at)
            self.delete.assert_not_called()
        finally:
            resume.set()
            await task
        self.assertNotIn(self.job.Id, worker._tasks)
        self.assertEqual(self.saved, ["CHECKING", "APPROVED", "APPROVED"])
        self.assertTrue(self.job.ProcessingMeta["temp_image_cleaned"])
        self.delete.assert_called_once()
        self.assertTrue(worker.decision_for(self.job).approved)
        self.assertEqual(self.task_status().status, "SUCCEEDED")
        self.assertFalse(worker.review_pending(self.job))

    async def test_a_live_slow_review_keeps_its_lease_without_releasing_or_restarting(self):
        # Advance a virtual clock across the original 12 minute lease while a
        # single review inspects a whole page and its overlapping detail views.
        start = datetime.now(timezone.utc)
        renewed = asyncio.Event()

        class Clock(datetime):
            now_at = start

            @classmethod
            def now(cls, tz=None):
                return cls.now_at

        async def commit():
            record = worker._record(self.job)
            if record.get("state") == "CHECKING" and datetime.fromisoformat(
                record["until"]
            ) > start + worker._LEASE:
                renewed.set()

        async def slow(**kwargs):
            Clock.now_at = start + timedelta(minutes=5)
            await renewed.wait()
            Clock.now_at = start + timedelta(minutes=13)
            self.assertFalse(worker.decision_for(self.job).approved)
            self.assertTrue(worker.review_pending(self.job))
            self.assertTrue(worker._claim_active(self.job))
            await worker._evaluate(self.job.Id, SOURCE)
            return await approve_fixture(**kwargs)

        self.db.commit.side_effect = commit
        self.review.side_effect = slow
        with patch.object(worker, "datetime", Clock), patch.object(worker, "_RENEW_SECONDS", 0.01):
            await asyncio.wait_for(worker._evaluate(self.job.Id, SOURCE), timeout=1)
        self.review.assert_awaited_once()
        self.assertTrue(worker.decision_for(self.job).approved)
        self.delete.assert_called_once()

    async def test_lost_lease_during_a_long_review_stops_analysis_without_overwriting_the_new_claim(self):
        cancelled = asyncio.Event()

        async def slow(**kwargs):
            self.job.ResultPayload["reading_review"].update(claim="new-worker")
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        self.review.side_effect = slow
        with patch.object(worker, "_RENEW_SECONDS", 0.01):
            await asyncio.wait_for(worker._evaluate(self.job.Id, SOURCE), timeout=1)
        self.assertTrue(cancelled.is_set())
        self.assertEqual(self.saved, ["CHECKING"])
        self.assertEqual(worker._record(self.job)["claim"], "new-worker")
        self.assertFalse(worker.decision_for(self.job).approved)
        self.delete.assert_not_called()

    async def test_result_is_discarded_after_input_change_cancellation_or_lease_loss(self):
        for change in (
            lambda j: setattr(j, "Status", "CANCELLED"),
            lambda j: setattr(j, "OwnerUserId", uuid4()),
            lambda j: setattr(j, "BookId", uuid4()),
            lambda j: setattr(j, "FencingToken", 4),
            lambda j: setattr(j, "ImageSha256", "c" * 64),
            lambda j: j.ProcessingMeta.update(child_id=str(uuid4())),
            lambda j: j.ProcessingMeta.update(review_policy="old"),
            lambda j: j.ResultPayload.update(full_text="Trang khác."),
            lambda j: j.ResultPayload["reading_review"].update(claim="replaced"),
            lambda j: j.ResultPayload["reading_review"].update(until="2000-01-01T00:00:00+00:00"),
        ):
            self.job = scan_job()

            async def delayed(**kwargs):
                change(self.job)
                return await approve_fixture(**kwargs)

            self.review.side_effect = delayed
            await worker._evaluate(self.job.Id, SOURCE)
            self.assertFalse(worker.decision_for(self.job).approved)
        self.delete.assert_not_called()

    async def test_recovery_only_from_current_private_image_and_valid_job(self):
        self.job.ResultPayload["reading_review"] = {
            "state": "CHECKING", "claim": "abandoned", "until": "2020-01-01T00:00:00+00:00",
        }
        await worker._evaluate(self.job.Id, None)
        self.assertTrue(worker.decision_for(self.job).approved)
        self.download.assert_called_once()
        self.delete.assert_called_once()
        self.job = scan_job()
        self.job.ImagePath = f"local-scans/{uuid4()}/another-family.jpg"
        await worker._evaluate(self.job.Id, None)
        self.assertFalse(worker.decision_for(self.job).approved)
        self.download.assert_called_once()
        self.delete.assert_called_once()
        self.job = scan_job()
        self.job.CompletedAt -= timedelta(hours=2)
        await worker._evaluate(self.job.Id, SOURCE)
        self.assertFalse(worker.review_pending(self.job))
        self.assertFalse(worker.decision_for(self.job).approved)
        self.assertEqual(self.review.await_count, 1)

    async def test_held_draft_cannot_be_transplanted_or_relabelled_as_approved(self):
        worker.save_decision(self.job, PageDecision("REVIEW_REQUIRED", "PRINT_DIFFERS"))
        task = self.task_status()
        self.assertEqual(task.status, "WAITING_FOR_REVIEW")
        self.assertLess(task.progress_pct, 100)
        self.assertEqual(worker.decision_for(self.job).reason, "PRINT_DIFFERS")
        self.job.ProcessingMeta["scan_review_state"] = "APPROVED"
        self.assertFalse(worker.decision_for(self.job).approved)
        self.job.Id = uuid4()
        self.assertEqual(worker.decision_for(self.job).status, "UNAVAILABLE")
        self.job.ResultPayload["reading_review"]["state"] = "APPROVED"
        self.assertFalse(worker.decision_for(self.job).approved)

    async def test_cut_print_offers_only_a_retake_and_never_an_editable_or_readable_draft(self):
        worker.save_decision(self.job, PageDecision("REVIEW_REQUIRED", "CHECK_FRAMING"))
        status = await self.service._serialize_scan_job(self.job, worker_online=False, request_id="test")
        self.assertEqual(status.result.review_status, "REVIEW_REQUIRED")
        self.assertEqual(status.result.review_hint, "RETAKE_WITH_MARGIN")
        self.assertIsNone(status.result.parent_draft)
        self.assertFalse(status.result.matched)
        self.assertEqual(status.result.ocr_text, "")
        self.assertEqual(status.result.words, [])

    async def test_disagreement_cannot_be_solved_by_editing_the_same_photo(self):
        for reason in ("READERS_DISAGREE", "CHECK_DETAIL_TEXT"):
            with self.subTest(reason=reason):
                worker.save_decision(self.job, PageDecision("REVIEW_REQUIRED", reason))
                status = await self.service._serialize_scan_job(self.job, worker_online=False, request_id="test")
                self.assertEqual(status.result.review_status, "REVIEW_REQUIRED")
                self.assertEqual(status.result.review_hint, "RETAKE_CLEAR_PRINT")
                self.assertIsNone(status.result.parent_draft)
                self.assertEqual((status.result.ocr_text, status.result.words), ("", []))
                with self.assertRaises(HTTPException) as error:
                    await self.service.review_edited_scan(
                        self.job.OwnerUserId, self.job.Id, None, TEXT, request_id="no-edit",
                    )
                self.assertEqual(error.exception.status_code, 409)

    async def test_worker_words_never_replace_the_exact_reviewed_text(self):
        result = await approve_fixture(image_bytes=SOURCE, expected_sha256=SHA, text=TEXT)
        response = await self.service._build_scan_response(
            actor_id=self.job.OwnerUserId, child_id=None,
            ocr_result={"text": TEXT, "words": self.job.ResultPayload["words"]},
            scan_job_id=self.job.Id, request_id="test", idempotency_key=None,
            book_id=None, elapsed_ms=2, decision=result, image_sha256=SHA, submitted_sha=SHA,
        )
        self.assertEqual(response.review_status, "APPROVED")
        self.assertEqual([word.text for word in response.words], TEXT.split())
        self.assertTrue(all(word.accent_alternative is None for word in response.words))

    async def test_edited_draft_is_rechecked_then_persisted_without_poisoning_raw_ocr(self):
        self.job.ResultPayload["full_text"] = "Năng đã lên cao rồi."
        worker.save_decision(self.job, PageDecision("REVIEW_REQUIRED", "PRINT_DIFFERS"))
        self.service._validated_upload = AsyncMock(return_value=(SOURCE, SHA, SHA))
        with patch("app.services.local_ocr_scan_service.review_page", side_effect=approve_fixture) as check:
            result = await self.service.review_edited_scan(
                self.job.OwnerUserId, self.job.Id, None, TEXT, request_id="check",
            )
        check.assert_awaited_once()
        self.assertEqual(result.ocr_text, TEXT)
        self.assertTrue(worker.decision_for(self.job).approved)
        self.assertEqual(worker.scan_text(self.job, worker.decision_for(self.job)), TEXT)
        self.assertTrue(self.job.ResultPayload["full_text"].startswith("Năng"))
        self.job.ResultPayload["reading_review"]["edited_text"] = "Trang khác."
        self.assertFalse(worker.decision_for(self.job).approved)

    async def test_edit_must_match_photo_and_still_belong_to_family_after_ai(self):
        worker.save_decision(self.job, PageDecision("REVIEW_REQUIRED", "CHECK_SPELLING"))
        self.service._validated_upload = AsyncMock(return_value=(SOURCE, SHA, "a" * 64))
        actor = self.job.OwnerUserId

        async def change_family(**kwargs):
            self.job.OwnerUserId = uuid4()
            return await approve_fixture(**kwargs)

        with patch("app.services.local_ocr_scan_service.review_page", side_effect=change_family) as check:
            for i in range(2):
                with self.assertRaises(HTTPException) as held:
                    await self.service.review_edited_scan(actor, self.job.Id, None, TEXT, request_id="check")
                self.assertEqual(held.exception.status_code, 409)
                self.assertEqual(check.await_count, i)
                self.service._validated_upload.return_value = (SOURCE, SHA, SHA)
        self.db.commit.assert_not_called()

    async def test_parent_can_report_an_approved_typo_but_neither_version_is_available_during_review(self):
        original = await approve_fixture(image_bytes=SOURCE, expected_sha256=SHA, text=TEXT)
        correction = "Nắng đã lên cao rồi!"
        self.service._validated_upload = AsyncMock(return_value=(SOURCE, SHA, SHA))
        for outcome in ("APPROVED", "REVIEW_REQUIRED", "UNAVAILABLE"):
            self.job = scan_job()
            worker.save_decision(self.job, original)
            self.assertTrue(worker.decision_for(self.job).approved)

            async def inspect(**kwargs):
                self.assertEqual(self.saved[-1], "REVIEW_REQUIRED")
                self.assertEqual(worker.decision_for(self.job).reason, "PARENT_EDIT_PENDING")
                self.assertNotIn(correction, str(self.job.ResultPayload))
                self.assertEqual(kwargs["text"], correction)
                if outcome == "APPROVED":
                    return await approve_fixture(**kwargs)
                return PageDecision(outcome, "CHECK_IMAGE" if outcome == "REVIEW_REQUIRED" else "AI_UNAVAILABLE")

            with patch("app.services.local_ocr_scan_service.review_page", side_effect=inspect) as check:
                result = await self.service.review_edited_scan(
                    self.job.OwnerUserId, self.job.Id, None, correction, request_id="parent-edit",
                )
            check.assert_awaited_once()
            self.assertEqual(result.review_status, outcome)
            self.assertEqual(result.ocr_text, correction if outcome == "APPROVED" else "")
            self.assertIsNone(result.parent_draft)
            self.assertEqual(worker.decision_for(self.job).approved, outcome == "APPROVED")

    async def test_retry_after_unavailable_review_checks_only_the_same_disputed_edit(self):
        correction = "Nắng đã lên cao rồi!"
        worker.save_decision(self.job, await approve_fixture(image_bytes=SOURCE, expected_sha256=SHA, text=TEXT))
        self.service._validated_upload = AsyncMock(return_value=(SOURCE, SHA, SHA))

        async def submit(text):
            return await self.service.review_edited_scan(
                self.job.OwnerUserId, self.job.Id, None, text, request_id="retry",
            )

        async def unavailable_then_clear(**kwargs):
            if check.await_count == 1:
                return PageDecision("UNAVAILABLE", "AI_UNAVAILABLE")
            self.assertEqual(worker.decision_for(self.job).reason, "PARENT_EDIT_PENDING")
            return await approve_fixture(**kwargs)

        with patch("app.services.local_ocr_scan_service.review_page", side_effect=unavailable_then_clear) as check:
            first = await submit(correction)
            self.assertEqual(first.review_status, "UNAVAILABLE")
            self.assertEqual((first.ocr_text, first.words, first.parent_draft), ("", [], None))
            self.assertFalse(worker.decision_for(self.job).approved)
            self.assertFalse(worker.review_pending(self.job))
            self.assertNotIn(correction, str(self.job.ResultPayload))
            with self.assertRaises(HTTPException) as other:
                await submit(TEXT)
            self.assertEqual(other.exception.status_code, 409)
            self.assertEqual(check.await_count, 1)
            second = await submit(correction)
        self.assertEqual(check.await_count, 2)
        self.assertEqual(second.review_status, "APPROVED")
        self.assertEqual(second.ocr_text, correction)
        self.assertEqual(self.job.ResultPayload["full_text"], TEXT)
        self.assertTrue(worker.decision_for(self.job).approved)

    async def test_interrupted_edit_requires_expiry_same_text_and_fresh_ownership(self):
        actor = self.job.OwnerUserId
        adjusted = "Nắng đã lên cao rồi!"
        self.service._validated_upload = AsyncMock(return_value=(SOURCE, SHA, SHA))
        worker.save_decision(self.job, await approve_fixture(image_bytes=SOURCE, expected_sha256=SHA, text=TEXT))

        async def submit(text=adjusted):
            return await self.service.review_edited_scan(actor, self.job.Id, None, text, request_id="recover")

        with patch("app.services.local_ocr_scan_service.review_page", side_effect=asyncio.CancelledError):
            with self.assertRaises(asyncio.CancelledError):
                await submit()
        pending = self.job.ResultPayload["reading_review"]
        self.assertEqual(pending["reason"], "PARENT_EDIT_PENDING")
        self.assertNotIn(adjusted, str(pending))
        self.assertFalse(worker.decision_for(self.job).approved)
        with patch("app.services.local_ocr_scan_service.review_page", side_effect=approve_fixture) as check:
            with self.assertRaises(HTTPException) as busy:
                await submit()
            self.assertEqual(busy.exception.status_code, 409)
            for invalid in (None, "not-a-date", datetime.now().isoformat()):
                pending["edit_until"] = invalid
                with self.assertRaises(HTTPException):
                    await submit()
            pending["edit_until"] = (datetime.now(timezone.utc) - timedelta(seconds=5)).isoformat()
            with self.assertRaises(HTTPException):
                await submit(TEXT)
            self.repo.child_belongs_to_parent.return_value = False
            with self.assertRaises(HTTPException) as removed:
                await submit()
            self.assertEqual(removed.exception.status_code, 404)
            self.repo.child_belongs_to_parent.return_value = True
            self.service._validated_upload.return_value = (SOURCE, SHA, "1" * 64)
            with self.assertRaises(HTTPException) as replaced:
                await submit()
            self.assertEqual(replaced.exception.status_code, 409)
            check.assert_not_awaited()
            self.service._validated_upload.return_value = (SOURCE, SHA, SHA)
            result = await submit()
            self.assertEqual(result.ocr_text, adjusted)
            check.assert_awaited_once()

    async def test_failed_retry_does_not_overwrite_a_newer_objection(self):
        adjusted = "Nắng đã lên cao rồi!"
        worker.save_decision(self.job, PageDecision("REVIEW_REQUIRED", "PARENT_EDIT_RETRY"), edited_text=adjusted)
        self.service._validated_upload = AsyncMock(return_value=(SOURCE, SHA, SHA))

        async def supersede(**kwargs):
            worker.save_decision(self.job, PageDecision("REVIEW_REQUIRED", "CHECK_IMAGE"))
            return PageDecision("UNAVAILABLE", "AI_UNAVAILABLE")

        with patch("app.services.local_ocr_scan_service.review_page", side_effect=supersede) as check:
            with self.assertRaises(HTTPException) as stale:
                await self.service.review_edited_scan(
                    self.job.OwnerUserId, self.job.Id, None, adjusted, request_id="older",
                )
            self.assertEqual(stale.exception.status_code, 409)
            check.assert_awaited_once()
        self.assertEqual(worker.decision_for(self.job).reason, "CHECK_IMAGE")
        self.assertFalse(worker.can_retry_parent_edit(self.job, adjusted))

    async def test_hard_objection_to_an_edit_survives_reopening_the_original_draft(self):
        for reason in ("CHECK_IMAGE", "CHECK_CONTENT", "CHECK_DETAIL_TEXT", "READERS_DISAGREE"):
            with self.subTest(reason=reason):
                self.job = scan_job()
                worker.save_decision(self.job, PageDecision("REVIEW_REQUIRED", "CHECK_SPELLING"))
                self.service._validated_upload = AsyncMock(return_value=(SOURCE, SHA, SHA))
                with patch("app.services.local_ocr_scan_service.review_page",
                           return_value=PageDecision("REVIEW_REQUIRED", reason)) as check:
                    result = await self.service.review_edited_scan(
                        self.job.OwnerUserId, self.job.Id, None, TEXT, request_id="objection",
                    )
                    self.assertEqual((result.ocr_text, result.words, result.parent_draft), ("", [], None))
                    self.assertEqual(worker.decision_for(self.job).reason, reason)
                    reopened = await self.service._serialize_scan_job(
                        self.job, worker_online=False, request_id="reopen",
                    )
                    self.assertEqual((reopened.result.ocr_text, reopened.result.words), ("", []))
                    self.assertIsNone(reopened.result.parent_draft)
                    with self.assertRaises(HTTPException) as retry:
                        await self.service.review_edited_scan(
                            self.job.OwnerUserId, self.job.Id, None, TEXT, request_id="again",
                        )
                    self.assertEqual(retry.exception.status_code, 409)
                    check.assert_awaited_once()

    async def test_approval_needs_consistent_terminal_state_and_image_identity(self):
        for change in (
            lambda j: j.ProcessingMeta.pop("submitted_sha256"),
            lambda j: j.ProcessingMeta.update(scan_review_state="REVIEW_REQUIRED"),
            lambda j: j.ResultPayload["reading_review"].update(reason="CHECK_IMAGE"),
            lambda j: j.ResultPayload.update(no_text_detected=True),
            lambda j: setattr(j, "ErrorCode", "REVIEW_FAILED"),
        ):
            self.job = scan_job()
            worker.save_decision(self.job, await approve_fixture(image_bytes=SOURCE, expected_sha256=SHA, text=TEXT))
            self.assertTrue(worker.decision_for(self.job).approved)
            change(self.job)
            self.assertFalse(worker.decision_for(self.job).approved)

    async def test_parent_edit_cannot_replace_a_newer_decision_or_submit_a_flagged_image(self):
        worker.save_decision(self.job, await approve_fixture(image_bytes=SOURCE, expected_sha256=SHA, text=TEXT))
        self.service._validated_upload = AsyncMock(return_value=(SOURCE, SHA, SHA))

        async def supersede(**kwargs):
            worker.save_decision(self.job, PageDecision("REVIEW_REQUIRED", "PARENT_EDIT_PENDING"))
            return await approve_fixture(**kwargs)

        for blocked in (False, True):
            worker.save_decision(self.job, await approve_fixture(image_bytes=SOURCE, expected_sha256=SHA, text=TEXT))
            self.repo.image_is_held.return_value = blocked
            with (
                patch("app.services.local_ocr_scan_service.review_page", side_effect=supersede) as check,
                self.assertRaises(HTTPException) as caught,
            ):
                await self.service.review_edited_scan(
                    self.job.OwnerUserId, self.job.Id, None, TEXT, request_id="newer",
                )
            self.assertEqual(caught.exception.status_code, 409)
            self.assertEqual(check.await_count, int(not blocked))
            self.assertFalse(worker.decision_for(self.job).approved)

    async def test_cancelling_during_review_invalidates_claim_and_clears_payload(self):
        receipts = []

        async def cancel(**kwargs):
            receipt = await OcrInferenceJobService(self.db).cancel_job(self.job.Id, reason="USER_CANCELLED")
            receipts.append((receipt["id"], receipt["status"], receipt["cancelled_reason"]))
            return await approve_fixture(**kwargs)

        self.review.side_effect = cancel
        await worker._evaluate(self.job.Id, SOURCE)
        # A handled provider exception must not masquerade as a successful cancellation.
        self.assertEqual(receipts, [(str(self.job.Id), "CANCELLED", "USER_CANCELLED")])
        self.assertEqual(self.job.Status, "CANCELLED")
        self.assertEqual(self.job.FencingToken, 4)
        self.assertIsNone(self.job.ResultPayload)
        self.assertFalse(worker.decision_for(self.job).approved)
        self.delete.assert_called_once()
