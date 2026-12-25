"""Read-only history/report tests; no live credentials or database writes."""
import os
import unittest
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import UUID
from zoneinfo import ZoneInfo

os.environ["DATABASE_URL"] = "postgresql+asyncpg://test:test@127.0.0.1:1/test"
os.environ["SUPABASE_URL"] = "https://example.supabase.co"
os.environ["SUPABASE_KEY"] = "isolated-test-key"

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from sqlalchemy.dialects import postgresql
from app.api.deps import get_current_parent_id, get_db
from app.api.routes.reading import HistoryRepository, HistoryService, router as reading_router
from app.api.routes.system import (
    LegacyReportService,
    ProgressRepository,
    ProgressService,
    router as system_router,
)
from app.schemas import ProgressReportCreate
from app.services.child_progress.metrics import MAX_SESSION_MINUTES

ACTOR = UUID("11111111-1111-4111-8111-111111111111")
CHILD = UUID("22222222-2222-4222-8222-222222222222")
BOOK = UUID("33333333-3333-4333-8333-333333333333")
SESSION = UUID("44444444-4444-4444-8444-444444444444")
QUESTION = UUID("55555555-5555-4555-8555-555555555555")
START = datetime(2026, 10, 8, 1, 0, tzinfo=timezone.utc)


def session_row(**overrides):
    fields = dict(Id=SESSION, ChildId=CHILD, BookId=BOOK, State="ABORTED",
                  StartedAt=START, EndedAt=START + timedelta(minutes=2),
                  SelectedPageRevisionId=BOOK)
    fields.update(overrides)
    return SimpleNamespace(**fields)


def history_repo():
    repo = MagicMock()
    repo.role = AsyncMock(return_value="parent")
    repo.owned_child = AsyncMock(return_value=CHILD)
    repo.sessions = AsyncMock(return_value=[session_row()])
    repo.session = AsyncMock(return_value=session_row())
    repo.session_book = AsyncMock(return_value=SimpleNamespace(
        Id=BOOK, Title="Historical retired book", Author=None,
        MinGrade=1, MaxGrade=3, LifecycleStatus="RETIRED"))
    repo.events = AsyncMock(return_value=[])
    repo.comparison_reports = AsyncMock(return_value=[])
    repo.fluency = AsyncMock(return_value=None)
    repo.questions = AsyncMock(return_value=[])
    repo.answer = AsyncMock(return_value=None)
    repo.session_page_rows = AsyncMock(return_value=[])
    return repo


class HistoryTests(unittest.IsolatedAsyncioTestCase):
    async def test_owner_check_precedes_history_query(self):
        repo = history_repo()
        repo.owned_child.return_value = None
        with self.assertRaises(HTTPException) as caught:
            await HistoryService(repo).list(CHILD, ACTOR, None, 2)
        self.assertEqual(caught.exception.status_code, 404)
        repo.sessions.assert_not_awaited()

    async def test_role_check_precedes_child_and_session_queries(self):
        repo = history_repo()
        repo.role.return_value = "admin"
        with self.assertRaises(HTTPException) as caught:
            await HistoryService(repo).get(SESSION, ACTOR)
        self.assertEqual(caught.exception.status_code, 403)
        repo.session.assert_not_awaited()

    async def test_pagination_uses_limit_plus_one_without_fake_rows(self):
        repo = history_repo()
        repo.sessions.return_value = [session_row(), session_row(), session_row()]
        response = await HistoryService(repo).list(CHILD, ACTOR, "page-2", 2)
        self.assertEqual(len(response.sessions), 2)
        self.assertEqual(response.next_cursor, "page-3")
        repo.sessions.assert_awaited_once_with(CHILD, ACTOR, 2, 2)

    async def test_history_marks_only_books_absent_from_authorized_batch(self):
        repo = history_repo()
        repo.sessions.return_value = [
            session_row(),
            session_row(BookId=QUESTION),
            session_row(BookId=CHILD),
            session_row(BookId=ACTOR),  # next-page sentinel, not part of metadata batch
        ]
        repo.books_by_ids = AsyncMock(return_value={
            BOOK: repo.session_book.return_value,
            CHILD: SimpleNamespace(Id=CHILD, Title=None),  # invalid DTO, not authoritative absence
        })
        response = await HistoryService(repo).list(CHILD, ACTOR, None, 3)
        self.assertEqual(response.unavailable_book_ids, [QUESTION])
        self.assertEqual(response.sessions[0].book.id, BOOK)
        self.assertIsNone(response.sessions[1].book)
        self.assertIsNone(response.sessions[2].book)
        repo.books_by_ids.assert_awaited_once_with([BOOK, QUESTION, CHILD], ACTOR)
        repo.session_book.assert_not_awaited()

    async def test_history_does_not_mark_missing_metadata_without_batch(self):
        response = await HistoryService(history_repo()).list(CHILD, ACTOR, None, 2)
        self.assertEqual(response.unavailable_book_ids, [])

    async def test_actual_empty_history_is_an_empty_list(self):
        repo = history_repo()
        repo.sessions.return_value = []
        response = await HistoryService(repo).list(CHILD, ACTOR, None, 2)
        self.assertEqual(response.sessions, [])
        self.assertIsNone(response.next_cursor)

    async def test_cursor_validation_is_bounded_and_ascii(self):
        for cursor in ("page-0", "page-100001", "page-" + "9" * 5000, "page-²", "page-01", "page-1garbage"):
            with self.subTest(cursor=cursor[:30]):
                repo = history_repo()
                with self.assertRaises(HTTPException) as caught:
                    await HistoryService(repo).list(CHILD, ACTOR, cursor, 2)
                self.assertEqual(caught.exception.status_code, 422)
                repo.sessions.assert_not_awaited()

    async def test_unknown_session_is_404_before_loading_details(self):
        repo = history_repo()
        repo.session.return_value = None
        with self.assertRaises(HTTPException) as caught:
            await HistoryService(repo).get(SESSION, ACTOR)
        self.assertEqual(caught.exception.status_code, 404)
        repo.events.assert_not_awaited()

    async def test_duration_is_actual_or_null_not_active_reading_estimate(self):
        self.assertEqual(HistoryService.summary(session_row()).duration_ms, 120000)
        self.assertIsNone(HistoryService.summary(session_row(EndedAt=None)).duration_ms)

    async def test_unknown_state_and_invalid_duration_are_not_guessed(self):
        for row in (session_row(State="UNKNOWN_STATE"),
                    session_row(EndedAt=START - timedelta(seconds=1)),
                    session_row(EndedAt=datetime(2026, 10, 8, 1, 1))):
            with self.assertRaises(HTTPException) as caught:
                HistoryService.summary(row)
            self.assertEqual(caught.exception.status_code, 501)

    async def test_retired_book_metadata_is_scoped_to_owned_session(self):
        repo = history_repo()
        book = await HistoryService(repo).book(SESSION, ACTOR)
        self.assertEqual(book.lifecycle_status, "RETIRED")
        repo.session_book.assert_awaited_once_with(SESSION, ACTOR)

    async def test_foreign_session_book_is_safe_not_found(self):
        repo = history_repo()
        repo.session_book.return_value = None
        with self.assertRaises(HTTPException) as caught:
            await HistoryService(repo).book(SESSION, ACTOR)
        self.assertEqual(caught.exception.status_code, 404)

    async def test_optional_legacy_assessment_is_unknown_not_fake_zero(self):
        repo = history_repo()
        repo.fluency.return_value = SimpleNamespace(Metrics={"Accuracy": 80, "WCPM": 20},
                                                    Score=80, Uncertainty=None, ModelVersion="legacy")
        detail = await HistoryService(repo).get(SESSION, ACTOR)
        self.assertIsNone(detail.fluency_assessment.metrics)
        self.assertEqual(detail.fluency_assessment.score, 80)
        self.assertEqual(detail.availability.fluency, "partial")
        self.assertIsNone(detail.report_id)
        self.assertEqual(detail.reference_page_revision_ids, [])

    async def test_event_reference_is_historical_and_private_metadata_is_removed(self):
        repo = history_repo()
        repo.events.return_value = [SimpleNamespace(Id=QUESTION, SessionId=SESSION, PageId=BOOK,
            PageRevisionId=CHILD, WordId=None, Type="LONG_PAUSE", Status="CONFIRMED",
            StartMs=1000, EndMs=1500, Confidence=None,
            Metadata={"token": "private", "reason_code": "private"})]
        detail = await HistoryService(repo).get(SESSION, ACTOR)
        self.assertEqual(detail.reference_page_revision_ids, [CHILD])
        self.assertEqual(detail.selected_page_revision_ids, [BOOK])
        self.assertEqual(detail.events[0].metadata, {})

    async def test_persisted_event_enum_is_preserved_not_remapped(self):
        repo = history_repo()
        repo.events.return_value = [SimpleNamespace(Id=QUESTION, SessionId=SESSION, PageId=BOOK,
            PageRevisionId=CHILD, WordId=None, Type="MISPRONUNCIATION", Status="DETECTED",
            StartMs=1000, EndMs=None, Confidence=None, Metadata={})]
        detail = await HistoryService(repo).get(SESSION, ACTOR)
        self.assertEqual(detail.events[0].type, "MISPRONUNCIATION")
        self.assertEqual(detail.events[0].status, "DETECTED")
        self.assertEqual(detail.availability.events, "available")

    async def test_expected_answers_are_never_returned(self):
        repo = history_repo()
        repo.questions.return_value = [SimpleNamespace(Id=QUESTION, Type="FACTUAL", Prompt="Question",
            PageRevisionId=BOOK, SourceSpan={"start_word_index": 0, "end_word_index_exclusive": 2,
            "sentence_index": None}, Difficulty="0.5", ExpectedAnswer="private expected answer")]
        repo.answer.return_value = SimpleNamespace(Id=CHILD, Answer="Actual answer", IsCorrect=None, Score=None)
        detail = await HistoryService(repo).get(SESSION, ACTOR)
        payload = detail.model_dump_json()
        self.assertIn("Actual answer", payload)
        self.assertNotIn("private expected answer", payload)
        self.assertIsNone(detail.comprehension[0].answer.is_correct)

    async def test_queries_join_owner_for_history_detail_and_book(self):
        db = MagicMock()
        db.execute = AsyncMock(return_value=MagicMock())
        db.scalar = AsyncMock(return_value=None)
        repo = HistoryRepository(db)
        await repo.sessions(CHILD, ACTOR, 0, 2)
        queries = [db.execute.await_args.args[0]]
        await repo.session(SESSION, ACTOR)
        queries.append(db.scalar.await_args.args[0])
        await repo.session_book(SESSION, ACTOR)
        queries.append(db.scalar.await_args.args[0])
        for query in queries:
            compiled = query.compile(dialect=postgresql.dialect())
            self.assertIn("childprofiles.parentid", str(compiled))
            self.assertIn(ACTOR, compiled.params.values())


def report_payload():
    return dict(completed_sessions=2, reading_duration_ms=120000, omission_count=1,
        repetition_count=0, long_pause_count=0, omission_rate=None, repetition_rate=None,
        long_pause_rate=None, comprehension_accuracy=None, difficult_words=[], previous_period=None,
        trend_deltas={key: None for key in ("completed_sessions", "reading_duration_ms", "omission_rate",
            "repetition_rate", "long_pause_rate", "comprehension_accuracy")})


class ProgressTests(unittest.IsolatedAsyncioTestCase):
    def setup_service(self, summary):
        self.repo = MagicMock()
        self.access = MagicMock()
        self.access.require_child = AsyncMock()
        self.repo.report = AsyncMock(return_value=SimpleNamespace(Summary=summary, ChildId=CHILD,
            Id=SESSION, GeneratedAt=datetime(2026, 10, 8, tzinfo=timezone.utc),
            PeriodStart=date(2026, 9, 9), PeriodEnd=date(2026, 10, 8)))
        self.repo.latest = AsyncMock(return_value=self.repo.report.return_value)
        self.repo.period_assessment = AsyncMock(return_value={"assessment": None, "assessment_coverage": None})
        return ProgressService(self.repo, self.access)

    async def test_complete_stored_report_preserves_actual_values(self):
        service = self.setup_service(report_payload())
        report = await service.read(CHILD, ACTOR, date(2026, 9, 9), date(2026, 10, 8))
        self.assertEqual(report.completed_sessions, 2)
        self.assertIsNone(report.omission_rate)
        self.assertIsNone(report.previous_period)
        self.assertEqual(report.child_id, CHILD)

    async def test_legacy_summary_is_not_converted_into_invented_metrics(self):
        service = self.setup_service({"avg_fluency": 80, "total_books": 2})
        report = await service.read(CHILD, ACTOR, date(2026, 9, 9), date(2026, 10, 8))
        self.assertEqual(report.legacy.avg_fluency, 80)
        self.assertEqual(report.legacy.total_books, 2)
        self.assertIsNone(report.completed_sessions)
        self.assertEqual(report.data_status, "partial")

    async def test_missing_report_is_unavailable_not_zero_report(self):
        service = self.setup_service({})
        self.repo.report.return_value = None
        self.repo.latest.return_value = None
        with self.assertRaises(HTTPException) as caught:
            await service.read(CHILD, ACTOR, None, None)
        self.assertEqual(caught.exception.status_code, 404)

    async def test_missing_word_key_is_not_an_empty_result(self):
        service = self.setup_service({"avg_fluency": 80})
        with self.assertRaises(HTTPException) as caught:
            await service.read(CHILD, ACTOR, None, None, words_only=True)
        self.assertEqual(caught.exception.status_code, 501)

    async def test_real_empty_word_array_is_empty(self):
        service = self.setup_service({"difficult_words": []})
        self.assertEqual(await service.read(CHILD, ACTOR, None, None, words_only=True), [])

    async def test_foreign_child_does_not_query_reports(self):
        service = self.setup_service(report_payload())
        self.access.require_child.side_effect = HTTPException(status_code=404)
        with self.assertRaises(HTTPException) as caught:
            await service.read(CHILD, ACTOR, None, None)
        self.assertEqual(caught.exception.status_code, 404)
        self.repo.report.assert_not_awaited()

    async def test_inverted_period_is_422_before_query(self):
        service = self.setup_service(report_payload())
        with self.assertRaises(HTTPException) as caught:
            await service.read(CHILD, ACTOR, date(2026, 10, 9), date(2026, 10, 8))
        self.assertEqual(caught.exception.status_code, 422)
        self.repo.report.assert_not_awaited()

    async def test_report_query_filters_parent_child_and_exact_dates(self):
        db = MagicMock()
        db.scalar = AsyncMock(return_value=None)
        await ProgressRepository(db).report(CHILD, date(2026, 9, 9), date(2026, 10, 8), ACTOR)
        compiled = db.scalar.await_args.args[0].compile(dialect=postgresql.dialect())
        self.assertIn("childprofiles.parentid", str(compiled))
        self.assertIn(ACTOR, compiled.params.values())
        self.assertIn(CHILD, compiled.params.values())
        self.assertIn(date(2026, 9, 9), compiled.params.values())


class ParentReadHttpTests(unittest.TestCase):
    def setUp(self):
        self.db = MagicMock()
        self.db.scalar = AsyncMock(return_value="admin")
        self.db.execute = AsyncMock()
        self.app = FastAPI()
        self.app.include_router(reading_router, prefix="/reading")
        self.app.include_router(system_router, prefix="/system")
        self.app.dependency_overrides[get_current_parent_id] = lambda: ACTOR
        self.app.dependency_overrides[get_db] = lambda: self.db
        self.client = TestClient(self.app)
        self.paths = [f"/reading/history?child_id={CHILD}", f"/reading/history/{SESSION}",
            f"/reading/history/{SESSION}/book", f"/system/progress/{CHILD}",
            f"/system/difficult-words/{CHILD}"]

    def test_all_scoped_endpoints_check_parent_role(self):
        for path in self.paths:
            self.assertEqual(self.client.get(path).status_code, 403)
        self.db.execute.assert_not_awaited()

    def test_all_scoped_endpoints_require_token(self):
        del self.app.dependency_overrides[get_current_parent_id]
        for path in self.paths:
            self.assertEqual(self.client.get(path).status_code, 401)
        self.db.scalar.assert_not_awaited()

    def test_limit_and_dates_are_validated_by_fastapi(self):
        self.assertEqual(self.client.get(f"/reading/history?child_id={CHILD}&limit=101").status_code, 422)
        self.assertEqual(self.client.get(f"/system/progress/{CHILD}?period_start=not-a-date").status_code, 422)


class LegacyReportServiceTests(unittest.IsolatedAsyncioTestCase):
    def _repo(self, sessions):
        repo = MagicMock()
        repo.lock_owned_child = AsyncMock(return_value=True)
        repo.trusted_snapshot = AsyncMock(return_value=None)
        repo.completed_sessions = AsyncMock(return_value=sessions)
        repo.save = AsyncMock(side_effect=lambda snapshot: snapshot)
        return repo

    async def test_legacy_report_caps_multi_day_idle_sessions_and_preserves_normal_ones(self):
        base = datetime(2026, 1, 2, 3, 0, tzinfo=timezone.utc)
        sessions = [
            # Normal 10-minute session -> 600,000 ms
            (base, base + timedelta(minutes=10)),
            # Multi-day idle/resumed session (72 hours) -> capped at MAX_SESSION_MINUTES (90m)
            (base + timedelta(hours=1), base + timedelta(days=3, hours=1)),
            # Exact boundary 90-minute session -> 5,400,000 ms
            (base + timedelta(days=1), base + timedelta(days=1, minutes=MAX_SESSION_MINUTES)),
        ]
        repo = self._repo(sessions)
        payload = ProgressReportCreate(
            ChildId=CHILD,
            PeriodStart=date(2026, 1, 1),
            PeriodEnd=date(2026, 1, 7),
            Summary={},
        )
        snapshot = await LegacyReportService(repo).create(payload, ACTOR)
        expected_ms = (10 + MAX_SESSION_MINUTES + MAX_SESSION_MINUTES) * 60 * 1000
        self.assertEqual(snapshot.Summary["completed_sessions"], 3)
        self.assertEqual(snapshot.Summary["reading_duration_ms"], expected_ms)
        self.assertEqual(snapshot.Summary["source"], "server_completed_sessions_v1")

    async def test_legacy_report_sanitizes_inverted_none_and_mixed_timezone_timestamps(self):
        aware_start = datetime(2026, 1, 3, 2, 0, tzinfo=timezone.utc)
        naive_start = datetime(2026, 1, 4, 2, 0)
        sessions = [
            # Inverted timestamps -> 0 ms
            (aware_start, aware_start - timedelta(minutes=5)),
            # None timestamps -> 0 ms
            (None, aware_start),
            (aware_start, None),
            # Mixed naive start + aware end spanning 48 hours -> capped at 90m without TypeError
            (naive_start, datetime(2026, 1, 6, 2, 0, tzinfo=timezone.utc)),
            # Naive start + naive end of 15 minutes -> 900,000 ms
            (naive_start, naive_start + timedelta(minutes=15)),
        ]
        repo = self._repo(sessions)
        payload = ProgressReportCreate(
            ChildId=CHILD,
            PeriodStart=date(2026, 1, 1),
            PeriodEnd=date(2026, 1, 7),
            Summary={},
        )
        snapshot = await LegacyReportService(repo).create(payload, ACTOR)
        expected_ms = (MAX_SESSION_MINUTES + 15) * 60 * 1000
        self.assertEqual(snapshot.Summary["completed_sessions"], 2)
        self.assertEqual(snapshot.Summary["reading_duration_ms"], expected_ms)

    async def test_legacy_report_rejects_only_corrupt_session_rows(self):
        aware_start = datetime(2026, 1, 3, 2, 0, tzinfo=timezone.utc)
        repo = self._repo(
            [
                (None, aware_start),
                (aware_start, None),
                (aware_start, aware_start - timedelta(minutes=2)),
            ]
        )
        payload = ProgressReportCreate(
            ChildId=CHILD,
            PeriodStart=date(2026, 1, 1),
            PeriodEnd=date(2026, 1, 7),
            Summary={},
        )
        with self.assertRaises(HTTPException) as caught:
            await LegacyReportService(repo).create(payload, ACTOR)
        self.assertEqual(caught.exception.status_code, 409)
        repo.save.assert_not_awaited()

    async def test_duration_helpers_use_utc_elapsed_time_across_dst_transitions(self):
        from app.services.profile_service import ProfileService
        from app.services.reading_content_service import ReadingContentService

        ny = ZoneInfo("America/New_York")
        # Spring-forward: 01:30 EST -> 03:30 EDT is 60 real minutes (not 120m / 90m cap).
        sf_start = datetime(2026, 3, 8, 1, 30, tzinfo=ny)
        sf_end = datetime(2026, 3, 8, 3, 30, tzinfo=ny)
        # Fall-back: 01:30 EDT (fold=0) -> 01:30 EST (fold=1) is 60 real minutes (not 0m).
        fb_start = datetime(2026, 11, 1, 1, 30, fold=0, tzinfo=ny)
        fb_end = datetime(2026, 11, 1, 1, 30, fold=1, tzinfo=ny)

        expected_ms = 60 * 60 * 1000
        for label, start_dt, end_dt in (
            ("spring_forward", sf_start, sf_end),
            ("fall_back", fb_start, fb_end),
        ):
            with self.subTest(transition=label):
                self.assertEqual(
                    LegacyReportService._bounded_session_duration_ms(start_dt, end_dt),
                    expected_ms,
                )
                row = session_row(State="COMPLETED", StartedAt=start_dt, EndedAt=end_dt)
                self.assertEqual(HistoryService.summary(row).duration_ms, expected_ms)
                self.assertEqual(
                    ProfileService._serialize_latest_session(
                        row, "Book", now=end_dt
                    )["duration_ms"],
                    expected_ms,
                )
                self.assertEqual(
                    ReadingContentService._summary(row).duration_ms,
                    expected_ms,
                )

        repo = self._repo([(sf_start, sf_end), (fb_start, fb_end)])
        payload = ProgressReportCreate(
            ChildId=CHILD,
            PeriodStart=date(2026, 3, 1),
            PeriodEnd=date(2026, 11, 2),
            Summary={},
        )
        snapshot = await LegacyReportService(repo).create(payload, ACTOR)
        self.assertEqual(snapshot.Summary["completed_sessions"], 2)
        self.assertEqual(snapshot.Summary["reading_duration_ms"], 2 * expected_ms)


if __name__ == "__main__":
    unittest.main()
