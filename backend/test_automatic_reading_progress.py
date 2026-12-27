from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

from fastapi import BackgroundTasks, HTTPException
from sqlalchemy.dialects import postgresql

from app.api.routes import reading, system
from app.models import ProgressReport
from app.schemas.reading import SessionSummaryRead
from app.services.reading_progress_snapshot import ReadingProgressSnapshotService


class AutomaticProgressTests(IsolatedAsyncioTestCase):
    def setUp(self):
        self.parent, self.child = uuid4(), uuid4()
        self.start = datetime(2026, 9, 30, 18, 15, tzinfo=timezone.utc)
        self.end = self.start + timedelta(minutes=4)
        self.repository = MagicMock()
        self.repository.lock_owned_child = AsyncMock(return_value=True)
        self.repository.latest_start = AsyncMock(return_value=self.start)
        self.repository.completed_sessions = AsyncMock(return_value=[
            (self.start, self.end),
            (self.start - timedelta(days=3), self.start - timedelta(days=2)),
        ])
        self.repository.automatic_report = AsyncMock(return_value=None)
        self.repository.save = AsyncMock(side_effect=lambda row: row)

    async def sync(self):
        return await ReadingProgressSnapshotService(self.repository).sync(self.child, self.parent)

    async def test_uses_actual_reading_dates_and_caps_abandoned_sessions(self):
        snapshot = await self.sync()
        self.assertEqual(snapshot.ChildId, self.child)
        self.assertEqual(snapshot.PeriodStart, date(2026, 9, 2))
        self.assertEqual(snapshot.PeriodEnd, date(2026, 10, 1))
        self.assertEqual(snapshot.Summary["completed_sessions"], 2)
        self.assertEqual(snapshot.Summary["reading_duration_ms"], 94 * 60000)
        snapshot.Id = uuid4()
        displayed = system.ProgressService.saved_report(snapshot)
        self.assertTrue(displayed.automatic)
        self.assertIsNone(displayed.comprehension_accuracy)
        self.assertIsNone(displayed.omission_count)
        self.assertIsNone(displayed.difficult_words)

    async def test_reopening_does_not_duplicate_and_new_session_refreshes_same_period(self):
        first = await self.sync()
        first.Id = uuid4()
        original_time = first.GeneratedAt
        self.repository.automatic_report.return_value = first
        self.assertIs(await self.sync(), first)
        self.assertEqual(first.GeneratedAt, original_time)
        self.repository.save.assert_awaited_once()
        self.repository.completed_sessions.return_value.append((self.start, self.end))
        updated = await self.sync()
        self.assertEqual(updated.Id, first.Id)
        self.assertEqual(updated.Summary["completed_sessions"], 3)
        self.assertEqual(updated.Summary["reading_duration_ms"], 98 * 60000)
        self.assertEqual(self.repository.save.await_count, 2)

    async def test_empty_or_unfinished_history_creates_no_snapshot(self):
        self.repository.latest_start.return_value = None
        self.assertIsNone(await self.sync())
        self.repository.save.assert_not_awaited()

    async def test_foreign_profile_never_reads_or_writes_sessions(self):
        self.repository.lock_owned_child.return_value = False
        with self.assertRaises(HTTPException) as caught:
            await self.sync()
        self.assertEqual(caught.exception.status_code, 404)
        self.repository.latest_start.assert_not_awaited()
        self.repository.save.assert_not_awaited()

    async def test_repository_scopes_the_session_window_and_does_not_modify_manual_reports(self):
        from app.repositories.reading_progress_snapshot import ReadingProgressSnapshotRepository
        db = MagicMock()
        db.scalar = AsyncMock(return_value=None)
        db.execute = AsyncMock(return_value=MagicMock())
        repo = ReadingProgressSnapshotRepository(db)
        await repo.lock_owned_child(self.parent, self.child)
        await repo.latest_start(self.parent, self.child, self.end)
        await repo.completed_sessions(self.parent, self.child, self.start, self.end, self.end)
        await repo.automatic_report(self.parent, self.child, self.start.date(), self.end.date())
        queries = [call.args[0].compile(dialect=postgresql.dialect()) for call in db.scalar.await_args_list]
        queries.append(db.execute.await_args.args[0].compile(dialect=postgresql.dialect()))
        for query in queries:
            self.assertIn(self.parent, query.params.values())
            self.assertIn(self.child, query.params.values())
        self.assertIn("FOR UPDATE", str(queries[0]))
        self.assertIn("progressreports.summary", str(queries[2]))
        for query in (queries[1], queries[-1]):
            self.assertIn("readingsessions.endedat >= readingsessions.startedat", str(query))
            self.assertIn("readingsessions.endedat <=", str(query))
            self.assertIn("COMPLETED", str(query.params))
            self.assertIn("FINISHED", str(query.params))

    async def test_finish_syncs_the_authorized_child_and_keeps_a_committed_session_on_sync_failure(self):
        summary = SessionSummaryRead(
            id=uuid4(), child_id=self.child, book_id=uuid4(), state="FINISHED",
            started_at=self.start, ended_at=self.end, duration_ms=240000,
        )
        db = MagicMock()
        db.rollback = AsyncMock()
        with patch.object(reading.ReadingContentService, "finish_session", AsyncMock(return_value=summary)), \
             patch.object(reading.ReadingPresenceService, "cancel_for_session", AsyncMock()), \
             patch.object(ReadingProgressSnapshotService, "sync", AsyncMock(side_effect=RuntimeError())) as sync:
            result = await reading.finish_session(summary.id, self.parent, db)
        self.assertEqual(result, summary)
        sync.assert_awaited_once_with(self.child, self.parent)
        db.rollback.assert_awaited()

    async def test_periods_offer_repair_only_for_an_owned_child_with_unreported_sessions(self):
        db = MagicMock()
        db.scalar = AsyncMock(return_value=True)
        db.execute = AsyncMock(return_value=MagicMock())
        with patch.object(system.HistoryService, "require_child", AsyncMock()), \
             patch.object(system.ProgressRepository, "periods", AsyncMock(return_value=[])):
            result = await system.get_owned_progress_periods(self.child, None, 20, self.parent, db)
        self.assertTrue(result.needs_sync)
        self.assertEqual(result.items, [])

    async def test_finish_only_queues_art_after_the_owned_session_and_progress_are_saved(self):
        summary = SessionSummaryRead(
            id=uuid4(), child_id=self.child, book_id=uuid4(), state="FINISHED",
            started_at=self.start, ended_at=self.end, duration_ms=240000,
        )
        jobs = BackgroundTasks()
        with (
            patch.object(reading.ReadingContentService, "finish_session", AsyncMock(return_value=summary)),
            patch.object(reading.ReadingPresenceService, "cancel_for_session", AsyncMock()),
            patch.object(reading, "update_saved_progress", AsyncMock()) as saved,
            patch("app.services.games.word_illustration_service.prepare_after_reading", new_callable=AsyncMock) as prepare,
        ):
            db = MagicMock()
            result = await reading.finish_session(summary.id, self.parent, db, jobs)
            self.assertEqual(result, summary)
            saved.assert_awaited_once_with(db, self.child, self.parent)
            prepare.assert_not_awaited()
            await jobs()
            prepare.assert_awaited_once_with(self.parent, self.child, summary.id)

    async def test_offline_upload_refreshes_progress_after_persisting_the_session(self):
        payload = SimpleNamespace(child_id=self.child)
        saved = SimpleNamespace(session_id=uuid4(), idempotent_replay=False)
        db = MagicMock()
        db.rollback = AsyncMock()
        with patch.object(reading.OfflineReadingService, "sync_offline_session", AsyncMock(return_value=saved)) as upload, \
             patch.object(ReadingProgressSnapshotService, "sync", AsyncMock()) as sync:
            result = await reading.sync_offline_reading_session(
                payload=payload, response=reading.Response(), actor_id=self.parent, db=db,
            )
        self.assertIs(result, saved)
        upload.assert_awaited_once_with(self.parent, payload)
        sync.assert_awaited_once_with(self.child, self.parent)

    async def test_sync_exposes_saved_report_with_its_word_assessment(self):
        snapshot = ProgressReport(
            Id=uuid4(), ChildId=self.child, PeriodStart=self.start.date(), PeriodEnd=self.end.date(),
            Summary={"source":"auto_completed_sessions_v1", "completed_sessions":1, "reading_duration_ms":240000},
            GeneratedAt=self.end,
        )
        evidence = {"assessment": None, "assessment_coverage":{"assessed_sessions":0, "total_sessions":1}}
        with patch.object(system.HistoryService, "require_child", AsyncMock()), \
             patch.object(ReadingProgressSnapshotService, "sync", AsyncMock(return_value=snapshot)), \
             patch.object(system.ProgressRepository, "period_assessment", AsyncMock(return_value=evidence)):
            report = await system.sync_owned_progress(self.child, self.parent, MagicMock())
        self.assertEqual(report.id, snapshot.Id)
        self.assertEqual(report.completed_sessions, 1)
        self.assertEqual(report.assessment_coverage.total_sessions, 1)
