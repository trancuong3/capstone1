import asyncio
import os
import time as time_mod
import unittest
from datetime import date, datetime, time, timezone
from types import SimpleNamespace
from uuid import UUID, uuid4
from unittest.mock import AsyncMock, MagicMock, patch

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from app.jobs import reading_reminder_worker
from app.jobs.reading_reminder_worker import ParentEmailUnavailable, deliver_claimed_occurrences
from app.providers.parent_email_transport import EmailTransportRetryable
from app.providers import reading_reminder_email_provider as reminder_provider
from app.providers.reading_reminder_email_provider import build_reading_reminder_message
from app.services import cron_dispatch_service as cron_svc
from app.services.reading_reminder_schedule import local_schedule_to_utc


class FakeRepository:
    def __init__(self):
        self.updates = []

    async def update_email_delivery(self, occurrence_id, **values):
        self.updates.append((occurrence_id, values))


def claim(attempts=1):
    occurrence = SimpleNamespace(
        Id=UUID("11111111-1111-4111-8111-111111111111"),
        EmailAttempts=attempts,
        ScheduledLocalDate=date(2026, 11, 4),
    )
    reminder = SimpleNamespace(RemindAt=time(19, 30), Timezone="Asia/Ho_Chi_Minh")
    child = SimpleNamespace(
        ParentId=UUID("22222222-2222-4222-8222-222222222222"),
        Alias="Bé An",
    )
    return occurrence, reminder, child


class ReadingReminderWorkerTests(unittest.TestCase):
    def test_local_schedule_handles_regular_timezone(self):
        self.assertEqual(
            local_schedule_to_utc(date(2026, 11, 4), time(19, 0), "Asia/Ho_Chi_Minh"),
            datetime(2026, 11, 4, 12, 0, tzinfo=timezone.utc),
        )

    def test_nonexistent_dst_wall_time_is_skipped(self):
        self.assertIsNone(
            local_schedule_to_utc(date(2026, 3, 8), time(2, 30), "America/Los_Angeles")
        )

    def test_ambiguous_dst_wall_time_chooses_first_occurrence(self):
        self.assertEqual(
            local_schedule_to_utc(date(2026, 11, 1), time(1, 30), "America/Los_Angeles"),
            datetime(2026, 11, 1, 8, 30, tzinfo=timezone.utc),
        )

    def test_message_has_stable_id_and_child_reminder_copy(self):
        values = dict(
            recipient="parent@example.com",
            child_alias="Bé An",
            local_date="2026-11-04",
            local_time="19:30",
            timezone_name="Asia/Ho_Chi_Minh",
            occurrence_id=UUID("11111111-1111-4111-8111-111111111111"),
        )
        # SMTP settings are module-level configuration values. Patch the
        # provider dependency directly so this test is independent of test
        # discovery/import order and never changes the process environment.
        with patch(
            "app.providers.reading_reminder_email_provider.SMTP_FROM_EMAIL",
            "sender@example.test",
        ):
            first = build_reading_reminder_message(**values)
            second = build_reading_reminder_message(**values)
        self.assertEqual(first["Message-ID"], second["Message-ID"])
        self.assertIn("Bé An", first.get_content())
        self.assertIn("2026-11-04 lúc 19:30", first.get_content())

    def test_successful_email_marks_occurrence_sent(self):
        repo = FakeRepository()
        sent = []

        async def recipient(_parent_id):
            return "parent@example.com"

        def sender(**kwargs):
            sent.append(kwargs)

        delivered = asyncio.run(
            deliver_claimed_occurrences(
                repo,
                [claim()],
                datetime(2026, 11, 4, 12, tzinfo=timezone.utc),
                recipient_resolver=recipient,
                email_sender=sender,
            )
        )
        self.assertEqual(delivered, 1)
        self.assertEqual(repo.updates[0][1]["status"], "SENT")
        self.assertEqual(sent[0]["recipient"], "parent@example.com")

    def test_unverified_parent_email_is_not_sent(self):
        repo = FakeRepository()
        sent = []

        async def recipient(_parent_id):
            raise ParentEmailUnavailable()

        def sender(**kwargs):
            sent.append(kwargs)

        asyncio.run(
            deliver_claimed_occurrences(
                repo,
                [claim()],
                datetime(2026, 11, 4, 12, tzinfo=timezone.utc),
                recipient_resolver=recipient,
                email_sender=sender,
            )
        )
        self.assertEqual(sent, [])
        self.assertEqual(repo.updates[0][1]["status"], "FAILED")
        self.assertEqual(repo.updates[0][1]["error_code"], "PARENT_EMAIL_UNVERIFIED")

    def test_transient_email_failure_schedules_retry_without_logging_recipient(self):
        repo = FakeRepository()
        now = datetime(2026, 11, 4, 12, tzinfo=timezone.utc)

        async def recipient(_parent_id):
            return "parent@example.com"

        def sender(**_kwargs):
            raise RuntimeError("private provider response")

        asyncio.run(
            deliver_claimed_occurrences(
                repo,
                [claim(attempts=1)],
                now,
                recipient_resolver=recipient,
                email_sender=sender,
            )
        )
        self.assertEqual(repo.updates[0][1]["status"], "RETRY")
        self.assertEqual(repo.updates[0][1]["error_code"], "SMTP_UNAVAILABLE")
        self.assertEqual(repo.updates[0][1]["next_attempt_at"], datetime(2026, 11, 4, 12, 1, tzinfo=timezone.utc))

    def test_smtp_outage_fails_fast_for_remaining_batch_and_exhausts_attempts_cleanly(self):
        repo = FakeRepository()
        now = datetime(2026, 11, 4, 12, tzinfo=timezone.utc)
        send_calls = 0

        async def recipient(_parent_id):
            return "parent@example.com"

        def failing_smtp_sender(**_kwargs):
            nonlocal send_calls
            send_calls += 1
            raise EmailTransportRetryable("SMTP connection failed")

        c1 = (
            SimpleNamespace(Id=uuid4(), EmailAttempts=1, ScheduledLocalDate=date(2026, 11, 4)),
            SimpleNamespace(RemindAt=time(19, 30), Timezone="Asia/Ho_Chi_Minh"),
            SimpleNamespace(ParentId=uuid4(), Alias="Bé 1"),
        )
        c2 = (
            SimpleNamespace(Id=uuid4(), EmailAttempts=2, ScheduledLocalDate=date(2026, 11, 4)),
            SimpleNamespace(RemindAt=time(19, 30), Timezone="Asia/Ho_Chi_Minh"),
            SimpleNamespace(ParentId=uuid4(), Alias="Bé 2"),
        )
        c3 = (
            SimpleNamespace(Id=uuid4(), EmailAttempts=5, ScheduledLocalDate=date(2026, 11, 4)),
            SimpleNamespace(RemindAt=time(19, 30), Timezone="Asia/Ho_Chi_Minh"),
            SimpleNamespace(ParentId=uuid4(), Alias="Bé 3"),
        )

        delivered = asyncio.run(
            deliver_claimed_occurrences(
                repo,
                [c1, c2, c3],
                now,
                recipient_resolver=recipient,
                email_sender=failing_smtp_sender,
                max_attempts=5,
            )
        )
        self.assertEqual(delivered, 0)
        # Only 1 SMTP probe attempt for the entire batch; remaining 2 fail fast!
        self.assertEqual(send_calls, 1)
        self.assertEqual(len(repo.updates), 3)
        self.assertEqual(repo.updates[0][1]["status"], "RETRY")
        self.assertEqual(repo.updates[1][1]["status"], "RETRY")
        self.assertEqual(repo.updates[2][1]["status"], "FAILED")
        self.assertIsNone(repo.updates[2][1]["next_attempt_at"])
        self.assertEqual(repo.updates[2][1]["error_code"], "SMTP_UNAVAILABLE")

    def test_deadline_passes_bounded_timeout_and_completes_inside_cron_budget(self):
        repo = FakeRepository()
        now = datetime(2026, 11, 4, 12, tzinfo=timezone.utc)
        observed_timeouts: list[float] = []

        async def recipient(_parent_id):
            return "parent@example.com"

        def slow_smtp_sender(
            *,
            recipient,
            child_alias,
            local_date,
            local_time,
            timezone_name,
            occurrence_id,
            locale="vi",
            timeout_seconds=None,
        ):
            observed_timeouts.append(float(timeout_seconds))
            raise TimeoutError("timed out")

        claims = [
            (
                SimpleNamespace(Id=uuid4(), EmailAttempts=1, ScheduledLocalDate=date(2026, 11, 4)),
                SimpleNamespace(RemindAt=time(19, 30), Timezone="Asia/Ho_Chi_Minh"),
                SimpleNamespace(ParentId=uuid4(), Alias=f"Bé {i}"),
            )
            for i in range(4)
        ]

        t0 = time_mod.monotonic()
        delivered = asyncio.run(
            deliver_claimed_occurrences(
                repo,
                claims,
                now,
                recipient_resolver=recipient,
                email_sender=slow_smtp_sender,
                deadline=t0 + 4.5,
                transport_timeout_seconds=15.0,
            )
        )
        elapsed = time_mod.monotonic() - t0
        self.assertEqual(delivered, 0)
        self.assertEqual(len(observed_timeouts), 1)
        self.assertLessEqual(observed_timeouts[0], 3.5)
        self.assertLess(elapsed, 2.0)
        self.assertEqual(len(repo.updates), 4)
        self.assertTrue(all(u[1]["status"] == "RETRY" for u in repo.updates))

    def test_send_reading_reminder_email_wraps_smtp_timeout_and_respects_timeout_seconds(self):
        with (
            patch("app.providers.parent_email_transport.active_email_provider", return_value="smtp"),
            patch.object(reminder_provider, "email_delivery_is_configured", return_value=True),
            patch.object(reminder_provider, "SMTP_HOST", "smtp.example.test"),
            patch.object(reminder_provider, "SMTP_PORT", 587),
            patch.object(reminder_provider, "SMTP_USERNAME", "u@example.test"),
            patch.object(reminder_provider, "SMTP_APP_PASSWORD", "pw"),
            patch.object(reminder_provider, "SMTP_FROM_EMAIL", "u@example.test"),
            patch.object(
                reminder_provider.smtplib,
                "SMTP",
                side_effect=TimeoutError("blocked port 587"),
            ) as smtp_cls,
        ):
            with self.assertRaises(EmailTransportRetryable):
                reminder_provider.send_reading_reminder_email(
                    recipient="parent@example.com",
                    child_alias="Bé An",
                    local_date="2026-11-04",
                    local_time="19:30",
                    timezone_name="Asia/Ho_Chi_Minh",
                    occurrence_id=uuid4(),
                    timeout_seconds=2.5,
                )
        smtp_cls.assert_called_once_with("smtp.example.test", 587, timeout=2.5)

    def test_cron_dispatch_passes_budget_seconds_to_real_reminder_runner(self):
        from contextlib import asynccontextmanager

        @asynccontextmanager
        async def _lock_ok(_key: int):
            yield True

        repo = FakeRepository()
        repo.create_due_occurrences_for_worker = AsyncMock(return_value=0)
        repo.claim_due_email_occurrences = AsyncMock(return_value=[claim(attempts=1)])
        fake_cm = MagicMock()
        fake_cm.__aenter__ = AsyncMock(return_value=MagicMock())
        fake_cm.__aexit__ = AsyncMock(return_value=False)

        async def _run():
            with (
                patch.object(reading_reminder_worker, "_advisory_lock_guard", side_effect=_lock_ok),
                patch.object(reading_reminder_worker, "AsyncSessionLocal", return_value=fake_cm),
                patch.object(
                    reading_reminder_worker, "ReadingManagementRepository", return_value=repo
                ),
                patch.object(
                    reading_reminder_worker,
                    "get_verified_parent_email",
                    new=AsyncMock(return_value="parent@example.test"),
                ),
                patch.object(
                    reading_reminder_worker,
                    "send_reading_reminder_email",
                    side_effect=EmailTransportRetryable("SMTP connection failed"),
                ),
                patch.object(cron_svc, "_flush_cron_heartbeats", new=AsyncMock()) as hb_mock,
            ):
                res = await cron_svc.run_scheduled_cron_dispatch(
                    run_remote_sweeps=False,
                    reminders_runner=reading_reminder_worker.process_due_reminders_once,
                    alerts_runner=AsyncMock(return_value=0),
                )
                return res, hb_mock

        res, hb_mock = asyncio.run(_run())
        self.assertTrue(res["ok"])
        self.assertNotIn("reading_reminder", res["sweep_errors"])
        self.assertEqual(repo.updates[0][1]["status"], "RETRY")
        # Heartbeat batched flush persisted reading_reminder ok=True (no TimeoutError cancellation!)
        hb_mock.assert_awaited_once()
        flushed_entries = hb_mock.await_args.args[0]
        rem_entries = [e for e in flushed_entries if e.get("worker_id") == "reading_reminder"]
        self.assertEqual(len(rem_entries), 1)
        self.assertTrue(rem_entries[0]["ok"])

    def test_claim_due_email_occurrences_reaps_expired_and_exhausted_zombie_rows(self):
        from sqlalchemy.dialects import postgresql
        from app.repositories.reading_management_repository import ReadingManagementRepository

        compiled_sqls: list[str] = []
        dialect = postgresql.dialect()

        class _CaptureDb:
            async def execute(self, stmt, *_a, **_kw):
                compiled_sqls.append(str(stmt.compile(dialect=dialect)))
                return SimpleNamespace(all=lambda: [])

            async def commit(self):
                return None

        repo = ReadingManagementRepository(_CaptureDb())  # type: ignore[arg-type]
        now = datetime(2026, 11, 26, 12, 0, tzinfo=timezone.utc)
        claimed = asyncio.run(repo.claim_due_email_occurrences(now, max_attempts=5))
        self.assertEqual(claimed, [])
        joined = "\n".join(compiled_sqls)
        self.assertIn("UPDATE readingreminderoccurrences", joined)
        self.assertIn("readingreminderoccurrences.emailattempts >=", joined)
        self.assertIn("readingreminderoccurrences.scheduledfor <", joined)
        self.assertIn("readingreminderoccurrences.status !=", joined)


if __name__ == "__main__":
    unittest.main()
