"""Privacy, queue readiness and stage timing for catalog-only OCR review."""
from __future__ import annotations

import asyncio
import json
import logging
import unittest
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from app.jobs import admin_ai_workflow_worker as worker
from app.repositories import admin_ai_workflow_repository as repository
from app.services.ocr_ai import admin_review_timing as timing
from tests.page_review_fixtures import text_report


class TimingTests(unittest.TestCase):
    def test_timers_use_monotonic_elapsed_ms_and_do_not_serialize_raw_errors(self):
        logger = logging.getLogger("admin-review-timing-fixture")
        workflow_id = uuid4()
        with self.assertLogs(logger, level="INFO") as output, patch.object(
            timing.time, "monotonic_ns", side_effect=[1_000_000, 6_000_000, 15_000_000, 27_000_000],
        ):
            with timing.measure_admin_review_stage(logger, "text_safety", workflow_id=workflow_id,
                                                   attempt=2, mode="TEXT_ONLY"):
                pass
            with self.assertRaisesRegex(RuntimeError, "private fixture"):
                with timing.measure_admin_review_stage(logger, "source_download", workflow_id="page-image-private-path",
                                                       attempt="actor-private-data", mode="private fixture"):
                    raise RuntimeError("private fixture provider response")
        payloads = [json.loads(line.split("readalong_diagnostic ", 1)[1]) for line in output.output]
        self.assertEqual(payloads[0]["duration_ms"], 5)
        self.assertEqual(payloads[0]["outcome"], "completed")
        self.assertEqual(payloads[0]["workflow_id"], str(workflow_id))
        self.assertEqual(payloads[0]["attempt"], 2)
        self.assertEqual(payloads[0]["mode"], "TEXT_ONLY")
        self.assertEqual(payloads[1]["duration_ms"], 12)
        self.assertEqual(payloads[1]["outcome"], "failed")
        self.assertNotIn("workflow_id", payloads[1])
        self.assertNotIn("attempt", payloads[1])
        self.assertNotIn("mode", payloads[1])
        self.assertNotIn("private fixture", "\n".join(output.output))
        self.assertNotIn("page-image-private-path", "\n".join(output.output))

    def test_cancel_and_bounded_durations_and_logging_failure(self):
        logger = logging.getLogger("admin-review-timing-fixture")
        with patch.object(timing, "log_diagnostic") as log, patch.object(
            timing.time, "monotonic_ns", side_effect=[1_000_000, 7_000_000],
        ):
            with self.assertRaises(asyncio.CancelledError):
                with timing.measure_admin_review_stage(logger, "final_review"):
                    raise asyncio.CancelledError()
            self.assertEqual(log.call_args.kwargs["outcome"], "cancelled")
            self.assertEqual(log.call_args.kwargs["duration_ms"], 6)
            timing.record_admin_review_timing(logger, "final_review", 10**1000)
            self.assertEqual(log.call_args.kwargs["duration_ms"], 86_400_000)
            self.assertTrue(log.call_args.kwargs["duration_clamped"])
            timing.record_admin_review_timing(logger, "claim_queue_wait", -10)
            self.assertEqual(log.call_args.kwargs["duration_ms"], 0)
            self.assertTrue(log.call_args.kwargs["duration_clamped"])
            timing.record_admin_review_timing(logger, "arbitrary-private-stage", 100)
            timing.record_admin_review_timing(logger, "final_review", float("nan"))
            timing.record_admin_review_timing(logger, "final_review", 5, outcome="raw private result")
            self.assertEqual(log.call_count, 3)
        with patch.object(timing, "log_diagnostic", side_effect=RuntimeError("bad handler")):
            timing.record_admin_review_timing(logger, "final_review", 1)


class ClaimTimingTests(unittest.IsolatedAsyncioTestCase):
    async def test_claim_wait_excludes_retry_backoff_and_preserves_total_age(self):
        now = datetime.now(timezone.utc)
        row = SimpleNamespace(
            Id=uuid4(), Status="QUEUED", Stage="CHILD_SAFETY_SCANNING", Attempts=1,
            RetryAfter=now - timedelta(seconds=4), UpdatedAt=now - timedelta(seconds=39),
            CreatedAt=now - timedelta(minutes=10), LeaseExpiresAt=None, ErrorCode="PROVIDER_TIMEOUT",
        )
        db = SimpleNamespace(scalar=AsyncMock(return_value=row), commit=AsyncMock())
        with patch.object(repository, "datetime", SimpleNamespace(now=lambda _: now)), patch.object(
            repository, "record_admin_review_timing",
        ) as log:
            self.assertEqual(await repository.AdminAiWorkflowRepository(db).claim_next("worker", lease_seconds=30), row.Id)
        db.commit.assert_awaited_once()
        self.assertEqual(row.Status, "CHILD_SAFETY_SCANNING")
        self.assertEqual(row.Attempts, 2)
        self.assertIsNone(row.RetryAfter)
        self.assertEqual([(c.args[1], c.args[2]) for c in log.call_args_list], [
            ("claim_queue_wait", 4000.0), ("workflow_age_at_claim", 600000.0),
        ])

    async def test_expired_lease_wait_and_no_log_on_failed_commit(self):
        now = datetime.now(timezone.utc)
        row = SimpleNamespace(Id=uuid4(), Status="CHILD_SAFETY_SCANNING", Stage="CHILD_SAFETY_SCANNING",
                              Attempts=1, RetryAfter=None, CreatedAt=now - timedelta(minutes=3),
                              UpdatedAt=now - timedelta(seconds=50), LeaseExpiresAt=now - timedelta(seconds=7),
                              ErrorCode=None)
        db = SimpleNamespace(scalar=AsyncMock(return_value=row), commit=AsyncMock())
        with patch.object(repository, "datetime", SimpleNamespace(now=lambda _: now)), patch.object(
            repository, "record_admin_review_timing",
        ) as log:
            await repository.AdminAiWorkflowRepository(db).claim_next("new-worker", lease_seconds=30)
            self.assertEqual(log.call_args_list[0].args[1:3], ("claim_expired_lease_wait", 7000.0))
            log.reset_mock()
            db.commit.side_effect = RuntimeError("database unavailable")
            with self.assertRaises(RuntimeError):
                await repository.AdminAiWorkflowRepository(db).claim_next("new-worker", lease_seconds=30)
            log.assert_not_called()


class ReviewTimingTests(unittest.IsolatedAsyncioTestCase):
    async def test_source_failure_never_infers_review_and_final_hold_is_distinct(self):
        text = "Bé đọc sách."
        snapshot = {"id": uuid4(), "attempts": 2, "image_path": "fixture/not-real.png",
                    "image_sha256": "f" * 64, "book_context": "Nhà em"}
        with patch.object(worker, "download_object", side_effect=RuntimeError("private provider response")), patch.object(
            worker, "review_page", new_callable=AsyncMock,
        ) as review, patch.object(timing, "log_diagnostic") as log:
            with self.assertRaises(worker.ChildSafetyError) as error:
                await worker._review_snapshot(snapshot, text, text_report(text))
            self.assertEqual(error.exception.code, "PAGE_IMAGE_UNAVAILABLE")
            review.assert_not_awaited()
            self.assertEqual([(c.kwargs["stage"], c.kwargs["outcome"]) for c in log.call_args_list],
                             [("source_download", "failed")])
        with patch.object(worker, "download_object", return_value=b"synthetic source"), patch.object(
            worker, "review_page", new_callable=AsyncMock,
            return_value=worker.PageDecision("REVIEW_REQUIRED", "CHECK_CONTENT"),
        ) as review, patch.object(timing, "log_diagnostic") as log:
            decision = await worker._review_snapshot(snapshot, text, text_report(text))
            self.assertFalse(decision.approved)
            review.assert_awaited_once()
            self.assertEqual([(c.kwargs["stage"], c.kwargs["outcome"]) for c in log.call_args_list],
                             [("source_download", "completed"), ("final_review", "held")])


class RetryTimingTests(unittest.IsolatedAsyncioTestCase):
    async def test_retry_wait_log_matches_persisted_schedule_without_lowering_safety(self):
        workflow_id = uuid4()
        row = SimpleNamespace(Id=workflow_id, Attempts=2, WorkerId="worker",
                              LeaseExpiresAt=datetime.now(timezone.utc) + timedelta(minutes=1),
                              ProviderEvents=[], ReviewEvents=[], SafetyStatus="PENDING")
        db = SimpleNamespace(commit=AsyncMock(), rollback=AsyncMock())
        repo = SimpleNamespace(get=AsyncMock(return_value=row))

        @asynccontextmanager
        async def session():
            yield db

        with patch.object(worker, "AsyncSessionLocal", session), patch.object(
            worker, "AdminAiWorkflowRepository", return_value=repo,
        ), patch.object(worker, "_compute_retry_delay_seconds", return_value=70.0), patch.object(
            worker, "_schedule_delayed_admin_ai_wakeup",
        ) as wake, patch.object(timing, "log_diagnostic") as log:
            await worker._fail(workflow_id, "worker", "CHILD_SAFETY_SCANNING", "PAGE_IMAGE_UNAVAILABLE")
            self.assertEqual(row.Status, "QUEUED")
            self.assertEqual((row.RetryAfter - row.UpdatedAt).total_seconds(), 70.0)
            wake.assert_called_once_with(70.0)
            self.assertEqual(log.call_args.kwargs["stage"], "retry_delay_scheduled")
            self.assertEqual(log.call_args.kwargs["duration_ms"], 70000)
            self.assertEqual(log.call_args.kwargs["outcome"], "scheduled")
            log.reset_mock()
            wake.reset_mock()
            row.WorkerId = "worker"
            row.LeaseExpiresAt = datetime.now(timezone.utc) + timedelta(minutes=1)
            await worker._fail(workflow_id, "worker", "CHILD_SAFETY_SCANNING", "PROVIDER_SAFETY_HOLD")
            self.assertEqual(row.Status, "FAILED")
            self.assertEqual(row.SafetyStatus, "FAILED")
            self.assertIsNone(row.RetryAfter)
            log.assert_not_called()
            wake.assert_not_called()
