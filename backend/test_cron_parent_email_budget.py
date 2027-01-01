"""Scheduled engagement dispatch with a deterministic clock and no real I/O."""
from __future__ import annotations

import os
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, call, patch
from uuid import uuid4

from sqlalchemy import text

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "http://127.0.0.1:1")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")
os.environ.setdefault("APP_ENVIRONMENT", "test")

from app.database import config as settings
from app.repositories.parent_email_notification_repository import ParentEmailNotificationRepository
from app.services import cron_dispatch_service as cron
from app.services import parent_email_notification_service as notifications
from test_cron_and_worker_heartbeats import _make_sqlite_session_factory


class ScheduledEmailBudgetTests(unittest.IsolatedAsyncioTestCase):
    async def dispatch(self, remaining, *, fail=False):
        elapsed = 0.0
        waits = []
        attempts = []

        async def reminders(*, now):
            return 0

        async def alerts(*, now):
            nonlocal elapsed
            elapsed = 50.0 - remaining
            return 0

        async def engagement(*, now, max_seconds):
            attempts.append((max_seconds, waits[-1]))
            if fail:
                raise TimeoutError("provider timed out")
            return 2

        async def bounded(awaitable, timeout):
            waits.append(timeout)
            return await awaitable

        persist = AsyncMock()
        with (
            patch.object(settings, "SMTP_SEND_TIMEOUT_SECONDS", 10.0),
            patch.object(cron, "time", SimpleNamespace(monotonic=lambda: elapsed)),
            patch.object(cron, "asyncio", SimpleNamespace(wait_for=bounded)),
            patch.object(cron, "_persist_cron_heartbeats_batch", persist),
            patch.object(cron, "record_worker_success") as success,
            patch.object(cron, "record_worker_error") as error,
        ):
            result = await cron.run_scheduled_cron_dispatch(
                run_remote_sweeps=False,
                reminders_runner=reminders,
                alerts_runner=alerts,
                engagement_runner=engagement,
                total_budget_seconds=50.0,
            )
        persist.assert_awaited_once()
        emails = [
            entry for entry in persist.await_args.args[0]
            if entry["worker_id"] == "parent_email_dispatcher"
        ]
        return result, attempts, emails, success, error

    async def test_defers_before_claim_when_there_is_no_send_window(self):
        for remaining in (0.0, 0.6, 1.2, 8.0):
            with self.subTest(remaining=remaining):
                result, attempts, emails, success, _ = await self.dispatch(remaining)
                self.assertEqual(attempts, [])
                self.assertEqual(result["engagement_emails_delivered"], 0)
                self.assertIn("parent_email_engagement", result["sweep_errors"])
                self.assertFalse(any(row["ok"] for row in emails))
                self.assertNotIn(call("parent_email_dispatcher"), success.call_args_list)

    async def test_leaves_a_send_window_after_the_soft_deadline(self):
        for remaining in (21.0, 50.0):
            with self.subTest(remaining=remaining):
                result, attempts, emails, _, _ = await self.dispatch(remaining)
                self.assertEqual(len(attempts), 1)
                soft, hard = attempts[0]
                self.assertGreaterEqual(soft, 1.0)
                self.assertLessEqual(soft, 10.0)
                self.assertGreater(hard - soft, 10.0)
                self.assertLessEqual(hard + cron.HEARTBEAT_PERSIST_TIMEOUT_SECONDS, remaining)
                self.assertEqual(result["engagement_emails_delivered"], 2)
                self.assertTrue(emails[0]["ok"])
                self.assertEqual(emails[0]["items_processed"], 2)

    async def test_actual_timeout_stays_a_failure_without_a_delivery_count(self):
        result, _, emails, _, error = await self.dispatch(50.0, fail=True)
        self.assertEqual(result["engagement_emails_delivered"], 0)
        self.assertIn("parent_email_engagement", result["sweep_errors"])
        self.assertFalse(emails[0]["ok"])
        self.assertEqual(emails[0]["error_code"], "TimeoutError")
        error.assert_called_once()


class EngagementDeadlineTests(unittest.IsolatedAsyncioTestCase):
    async def test_setup_time_counts_towards_scan_deadline(self):
        epoch = [0.0]

        async def slow_readiness():
            epoch[0] = 11.0
            return True

        repo = SimpleNamespace(
            is_storage_ready=slow_readiness,
            list_active_parents_with_children=AsyncMock(return_value=[]),
            expire_stale_retries=AsyncMock(return_value=0),
        )
        sender = Mock()
        with (
            patch.object(notifications, "time", SimpleNamespace(monotonic=lambda: epoch[0])),
            patch.object(notifications, "parent_email_delivery_is_configured", return_value=True),
        ):
            count = await notifications.ParentEmailNotificationService(repo).dispatch_engagement_emails(
                recipient_resolver=AsyncMock(), message_sender=sender, max_seconds=10.0,
            )
        self.assertEqual(count, 0)
        repo.list_active_parents_with_children.assert_not_awaited()
        sender.assert_not_called()

    async def test_no_send_or_consumed_attempt_if_budget_expires_before_provider(self):
        for stage in ("resolve", "claim", "compose"):
            with self.subTest(stage=stage):
                epoch = [0.0]
                now = datetime.now(timezone.utc)
                delivery_id = uuid4()
                sender = Mock()

                async def resolve(_parent_id):
                    if stage == "resolve":
                        epoch[0] = 10.0
                    return "isolated@example.invalid"

                async def claim(**kwargs):
                    if stage == "claim":
                        epoch[0] = 10.0
                    return SimpleNamespace(Id=delivery_id, Attempts=3)

                def compose(*_args):
                    if stage == "compose":
                        epoch[0] = 10.0
                    return object()

                repo = SimpleNamespace(
                    claim_or_retry_delivery=AsyncMock(side_effect=claim),
                    defer_unstarted_delivery=AsyncMock(return_value=True),
                    finish_delivery=AsyncMock(),
                )
                with patch.object(notifications, "time", SimpleNamespace(monotonic=lambda: epoch[0])):
                    sent = await notifications.ParentEmailNotificationService(repo)._claim_and_send(
                        parent_id=uuid4(), child_id=None, category="WEEKLY_DIGEST",
                        dedupe_key="isolated", subject="QA", metadata={}, now=now,
                        recipient_resolver=resolve, message_sender=sender,
                        message_builder=compose, deadline=10.0,
                    )
                self.assertFalse(sent)
                sender.assert_not_called()
                repo.finish_delivery.assert_not_awaited()
                if stage == "resolve":
                    repo.claim_or_retry_delivery.assert_not_awaited()
                    repo.defer_unstarted_delivery.assert_not_awaited()
                else:
                    repo.defer_unstarted_delivery.assert_awaited_once_with(
                        delivery_id, claimed_at=now, attempts=3,
                    )

    async def test_only_current_unsent_claim_is_refunded_even_on_last_attempt(self):
        engine, sessions = _make_sqlite_session_factory(
            "CREATE TABLE parentemaildeliveries (id TEXT PRIMARY KEY, status TEXT, "
            "attempts INTEGER, lastattemptat DATETIME, nextattemptat DATETIME, sentat DATETIME)"
        )
        try:
            delivery_id = uuid4()
            now = datetime(2026, 12, 27, 10, 0, 0, 123456, tzinfo=timezone.utc)
            async with sessions() as db:
                await db.execute(
                    text("INSERT INTO parentemaildeliveries VALUES (:id, 'SENDING', 3, :at, NULL, NULL)"),
                    {"id": delivery_id.hex, "at": now.replace(tzinfo=None)},
                )
                await db.commit()
                repo = ParentEmailNotificationRepository(db)
                self.assertFalse(await repo.defer_unstarted_delivery(
                    delivery_id, claimed_at=now - timedelta(seconds=1), attempts=3,
                ))
                self.assertFalse(await repo.defer_unstarted_delivery(
                    delivery_id, claimed_at=now, attempts=2,
                ))
                self.assertTrue(await repo.defer_unstarted_delivery(
                    delivery_id, claimed_at=now, attempts=3,
                ))
                self.assertFalse(await repo.defer_unstarted_delivery(
                    delivery_id, claimed_at=now, attempts=3,
                ))
                row = (await db.execute(text("SELECT status, attempts, sentat FROM parentemaildeliveries"))).one()
                self.assertEqual(tuple(row), ("RETRY", 2, None))
                await db.execute(text("UPDATE parentemaildeliveries SET status='SENT', attempts=3"))
                await db.commit()
                self.assertFalse(await repo.defer_unstarted_delivery(
                    delivery_id, claimed_at=now, attempts=3,
                ))
        finally:
            engine.dispose()
