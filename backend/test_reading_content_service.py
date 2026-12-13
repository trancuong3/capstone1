import os
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import UUID

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from fastapi import HTTPException
from sqlalchemy.dialects import postgresql

from app.repositories.reading_content_repository import ReadingContentRepository

from app.schemas.reading import (
    FluencyAssessmentCreate,
    ReadingEventCreate,
    ReadingSessionCreate,
    ReadingPageNavigationCreate,
)
from app.services.reading_content_service import ReadingContentService


PARENT_ID = UUID("11111111-1111-4111-8111-111111111111")
CHILD_ID = UUID("22222222-2222-4222-8222-222222222222")
BOOK_ID = UUID("33333333-3333-4333-8333-333333333333")
PAGE_ID = UUID("44444444-4444-4444-8444-444444444444")
REVISION_ID = UUID("55555555-5555-4555-8555-555555555555")


class ReadingContentServiceTests(unittest.IsolatedAsyncioTestCase):
    def make_service(self):
        page = SimpleNamespace(
            Id=PAGE_ID,
            BookId=BOOK_ID,
            PageNumber=1,
            CurrentVerifiedRevisionId=REVISION_ID,
            LifecycleStatus="ACTIVE",
        )
        revision = SimpleNamespace(
            Id=REVISION_ID,
            PageId=PAGE_ID,
            VerificationStatus="VERIFIED",
            VerifiedText="Chú",
        )
        repo = SimpleNamespace(
            db=SimpleNamespace(rollback=AsyncMock()),
            profile_role=AsyncMock(return_value="parent"),
            sessions_for_parent=AsyncMock(return_value=[]),
            child_belongs_to_parent=AsyncMock(return_value=True),
            book_is_eligible=AsyncMock(return_value=True),
            verified_page=AsyncMock(return_value=page),
            all_pages_between_numbers=AsyncMock(return_value=[page]),
            verified_pages_between_numbers=AsyncMock(return_value=[page]),
            first_verified_page=AsyncMock(),
            verified_revision=AsyncMock(return_value=revision),
            revision_words=AsyncMock(
                return_value=[
                    SimpleNamespace(
                        Text="Chú",
                        BoundingBox=[0.1, 0.2, 0.12, 0.04],
                    )
                ]
            ),
            create_session=AsyncMock(side_effect=lambda session, page_rows=None: session),
            save_session=AsyncMock(side_effect=lambda session: session),
            save_session_progress=AsyncMock(side_effect=lambda session, rows: session),
            update_session_state=MagicMock(
                side_effect=lambda session, *, state, ended_at: (
                    setattr(session, "State", state),
                    setattr(session, "EndedAt", ended_at),
                )
            ),
            session=AsyncMock(),
            report_session=AsyncMock(return_value=None),
            session_for_update=AsyncMock(),
            session_page_rows=AsyncMock(return_value=[]),
            session_page=AsyncMock(),
            page_by_id=AsyncMock(),
            revision_snapshot=AsyncMock(),
            revision_word_exists=AsyncMock(return_value=True),
            create_reading_event=AsyncMock(side_effect=lambda row: row),
            create_fluency_assessment=AsyncMock(side_effect=lambda row: row),
            events_for_session=AsyncMock(return_value=[]),
            comparison_reports=AsyncMock(return_value=[]),
            initial_word_status=AsyncMock(return_value="OMISSION"),
        )
        repo.session_for_update.side_effect = lambda session_id: repo.session.return_value
        repo.retry_event_for_attempt = AsyncMock(return_value=None)
        repo.retry_events_for_word = AsyncMock(return_value=[])
        return ReadingContentService(repo), repo

    async def test_saved_unfinished_phrase_is_not_reoffered_after_reload(self):
        service, repo = self.make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        word_id = UUID("88888888-8888-4888-8888-888888888888")
        repo.session.return_value = SimpleNamespace(ChildId=CHILD_ID, BookId=BOOK_ID)
        repo.page_by_id.return_value = SimpleNamespace(BookId=BOOK_ID, PageNumber=1)
        repo.revision_words.return_value = [SimpleNamespace(Id=word_id)]
        repo.comparison_reports.return_value = [SimpleNamespace(
            SessionId=session_id, PageId=PAGE_ID, PageRevisionId=REVISION_ID, Transcript="càng",
            Summary={"assessment_version": 1, "initial_assessment": [
                {"word_id": word_id, "word_index": 0, "text": "cành", "status": "MISPRONUNCIATION"},
            ]},
        )]
        repo.events_for_session.return_value = [SimpleNamespace(
            SessionId=session_id, PageId=PAGE_ID, PageRevisionId=REVISION_ID,
            WordId=word_id, Type="WORD_RETRY", Status="FAILED",
            Metadata={"retry_attempt": 1, "resolution_status": "UNRESOLVED"},
        )]

        practice = await service.get_practice_state(session_id, PARENT_ID)

        self.assertEqual(practice.words[0].resolution_status, "UNRESOLVED")
        self.assertEqual(practice.words[0].incorrect_retry_count, 1)
        self.assertEqual(practice.pages[0].initial_assessment[0].status, "MISPRONUNCIATION")

    async def test_list_sessions_is_scoped_to_authenticated_parent(self):
        service, repo = self.make_service()
        repo.sessions_for_parent.return_value = ["owned-session"]

        result = await service.list_sessions(PARENT_ID)

        self.assertEqual(result, ["owned-session"])
        repo.sessions_for_parent.assert_awaited_once_with(PARENT_ID)

    async def test_completion_summary_checks_parent_ownership(self):
        service, repo = self.make_service()
        session = SimpleNamespace(
            Id=UUID("77777777-7777-4777-8777-777777777777"),
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            SelectedPageId=PAGE_ID,
            StartedAt=datetime(2026, 10, 15, 1, 0, tzinfo=timezone.utc),
            EndedAt=None,
        )
        with self.assertRaises(HTTPException) as raised:
            await service.get_completion_summary(session.Id, PARENT_ID)

        self.assertEqual(raised.exception.status_code, 404)
        repo.report_session.assert_awaited_once_with(session.Id, PARENT_ID)
        repo.comparison_reports.assert_not_awaited()

    async def test_completion_summary_uses_null_for_metrics_not_persisted(self):
        service, repo = self.make_service()
        session = SimpleNamespace(
            Id=UUID("77777777-7777-4777-8777-777777777777"),
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            SelectedPageId=PAGE_ID,
            StartedAt=datetime(2026, 10, 15, 1, 0, tzinfo=timezone.utc),
            EndedAt=None,
        )
        repo.report_session.return_value = session

        result = await service.get_completion_summary(session.Id, PARENT_ID)

        self.assertIsNone(result.duration_minutes)
        self.assertIsNone(result.pages_explored)
        self.assertIsNone(result.practiced_words)
        self.assertIsNone(result.spoken_words)
        self.assertIsNone(result.transcripts)

    async def test_reading_event_requires_owned_session_and_verified_page_revision(self):
        service, repo = self.make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        repo.session.return_value = SimpleNamespace(
            Id=session_id,
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            State="IN_PROGRESS",
        )
        payload = ReadingEventCreate(
            SessionId=session_id,
            PageId=PAGE_ID,
            PageRevisionId=REVISION_ID,
            Type="MISPRONUNCIATION",
            StartMs=100,
            EndMs=200,
            Confidence=0.8,
            Status="DETECTED",
            Metadata={},
        )

        event = await service.create_reading_event(PARENT_ID, payload)

        self.assertEqual(event.SessionId, session_id)
        self.assertEqual(event.PageId, PAGE_ID)
        repo.verified_page.assert_awaited_once_with(PAGE_ID, BOOK_ID)
        repo.verified_revision.assert_awaited_once_with(PAGE_ID, REVISION_ID)
        repo.create_reading_event.assert_awaited_once_with(event)

    async def test_reading_event_cannot_reference_unverified_or_foreign_page(self):
        service, repo = self.make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        repo.session.return_value = SimpleNamespace(
            Id=session_id,
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            State="IN_PROGRESS",
        )
        repo.verified_page.return_value = None
        payload = ReadingEventCreate(
            SessionId=session_id,
            PageId=PAGE_ID,
            PageRevisionId=REVISION_ID,
            Type="MISPRONUNCIATION",
            StartMs=100,
            Status="DETECTED",
            Metadata={},
        )

        with self.assertRaises(HTTPException) as raised:
            await service.create_reading_event(PARENT_ID, payload)

        self.assertEqual(raised.exception.status_code, 409)
        repo.create_reading_event.assert_not_awaited()

    async def test_fluency_assessment_is_written_only_for_owned_session(self):
        service, repo = self.make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        repo.session.return_value = SimpleNamespace(
            Id=session_id,
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
        )
        payload = FluencyAssessmentCreate(
            SessionId=session_id,
            Metrics={"Accuracy": 0.9},
            Score=0.85,
            Uncertainty=0.1,
            ModelVersion="test-v1",
        )

        assessment = await service.create_fluency_assessment(PARENT_ID, payload)

        self.assertEqual(assessment.SessionId, session_id)
        repo.create_fluency_assessment.assert_awaited_once_with(assessment)

    async def test_create_session_references_existing_verified_page_only(self):
        service, repo = self.make_service()
        payload = ReadingSessionCreate(
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            State="CREATED",
            SelectedPageId=PAGE_ID,
            SelectedPageRevisionId=REVISION_ID,
        )

        result = await service.create_session(PARENT_ID, payload)

        self.assertEqual(result.ChildId, CHILD_ID)
        self.assertEqual(result.BookId, BOOK_ID)
        self.assertEqual(result.SelectedPageId, PAGE_ID)
        self.assertEqual(result.SelectedPageRevisionId, REVISION_ID)
        self.assertEqual(result.State, "IN_PROGRESS")
        repo.create_session.assert_awaited_once()
        repo.first_verified_page.assert_not_awaited()

    async def test_navigation_completes_the_previous_page_and_stays_in_range(self):
        service, repo = self.make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        second_page_id = UUID("66666666-6666-4666-8666-666666666666")
        second_revision_id = UUID("77777777-7777-4777-8777-777777777777")
        now = datetime(2026, 10, 21, 7, 0, tzinfo=timezone.utc)
        session = SimpleNamespace(
            Id=session_id,
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            State="IN_PROGRESS",
            CurrentPageId=PAGE_ID,
            StartedAt=now,
            EndedAt=None,
        )
        rows = [
            SimpleNamespace(
                PageId=PAGE_ID, PageRevisionId=REVISION_ID, PageNumber=1,
                PageOrder=0, Status="IN_PROGRESS", StartedAt=now, CompletedAt=None,
            ),
            SimpleNamespace(
                PageId=second_page_id, PageRevisionId=second_revision_id, PageNumber=2,
                PageOrder=1, Status="PENDING", StartedAt=None, CompletedAt=None,
            ),
        ]
        repo.session_for_update.return_value = session
        repo.session.return_value = session
        repo.session_page_rows.return_value = rows

        with self.assertRaises(HTTPException) as stale:
            await service.navigate_session_page(
                session_id,
                PARENT_ID,
                ReadingPageNavigationCreate(
                    target_page_id=second_page_id,
                    expected_current_page_id=second_page_id,
                ),
            )
        self.assertEqual(stale.exception.status_code, 409)
        repo.save_session_progress.assert_not_awaited()

        advance = ReadingPageNavigationCreate(
            target_page_id=second_page_id,
            expected_current_page_id=PAGE_ID,
        )
        progress = await service.navigate_session_page(session_id, PARENT_ID, advance)
        retried = await service.navigate_session_page(session_id, PARENT_ID, advance)

        self.assertEqual(progress.current_page_id, second_page_id)
        self.assertEqual(retried, progress)
        self.assertEqual(progress.current_index, 1)
        self.assertEqual(progress.completed_pages, 1)
        self.assertEqual(rows[0].Status, "COMPLETED")
        self.assertEqual(rows[1].Status, "IN_PROGRESS")
        repo.save_session_progress.assert_awaited_once_with(session, rows)

    async def test_finish_does_not_auto_complete_the_last_page(self):
        service, repo = self.make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        session = SimpleNamespace(
            Id=session_id,
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            State="IN_PROGRESS",
            CurrentPageId=PAGE_ID,
            StartedAt=datetime(2026, 10, 21, 7, 0, tzinfo=timezone.utc),
            EndedAt=None,
        )
        page_row = SimpleNamespace(
            PageId=PAGE_ID,
            PageRevisionId=REVISION_ID,
            PageNumber=1,
            PageOrder=0,
            Status="IN_PROGRESS",
            StartedAt=session.StartedAt,
            CompletedAt=None,
        )
        repo.session_for_update.return_value = session
        repo.session.return_value = session
        repo.session_page_rows.return_value = [page_row]

        await service.finish_session(session_id, PARENT_ID)

        self.assertEqual(page_row.Status, "IN_PROGRESS")
        self.assertIsNone(page_row.CompletedAt)
        repo.save_session_progress.assert_awaited_once_with(session, [page_row])

    async def test_create_session_rejects_reversed_page_range(self):
        service, repo = self.make_service()
        end_id = UUID("66666666-6666-4666-8666-666666666666")
        start_page = SimpleNamespace(
            Id=PAGE_ID, BookId=BOOK_ID, PageNumber=3,
            CurrentVerifiedRevisionId=REVISION_ID, LifecycleStatus="ACTIVE",
        )
        end_page = SimpleNamespace(
            Id=end_id, BookId=BOOK_ID, PageNumber=2,
            CurrentVerifiedRevisionId=REVISION_ID, LifecycleStatus="ACTIVE",
        )

        async def select_page(page_id, book_id=None):
            return start_page if page_id == PAGE_ID else end_page

        repo.verified_page.side_effect = select_page
        payload = ReadingSessionCreate(
            ChildId=CHILD_ID, BookId=BOOK_ID,
            SelectedPageId=PAGE_ID, SelectedPageRevisionId=REVISION_ID,
            end_page_id=end_id,
        )

        with self.assertRaises(HTTPException) as raised:
            await service.create_session(PARENT_ID, payload)

        self.assertEqual(raised.exception.status_code, 422)
        repo.create_session.assert_not_awaited()

    async def test_create_session_rejects_gaps_in_selected_range(self):
        service, repo = self.make_service()
        end_id = UUID("66666666-6666-4666-8666-666666666666")
        start_page = SimpleNamespace(
            Id=PAGE_ID, BookId=BOOK_ID, PageNumber=1,
            CurrentVerifiedRevisionId=REVISION_ID, LifecycleStatus="ACTIVE",
        )
        end_page = SimpleNamespace(
            Id=end_id, BookId=BOOK_ID, PageNumber=3,
            CurrentVerifiedRevisionId=REVISION_ID, LifecycleStatus="ACTIVE",
        )

        async def select_page(page_id, book_id=None):
            return start_page if page_id == PAGE_ID else end_page

        repo.verified_page.side_effect = select_page
        repo.all_pages_between_numbers.return_value = [start_page, end_page]
        repo.verified_pages_between_numbers.return_value = [start_page, end_page]
        payload = ReadingSessionCreate(
            ChildId=CHILD_ID, BookId=BOOK_ID,
            SelectedPageId=PAGE_ID, SelectedPageRevisionId=REVISION_ID,
            end_page_id=end_id,
        )

        with self.assertRaises(HTTPException) as raised:
            await service.create_session(PARENT_ID, payload)

        self.assertEqual(raised.exception.status_code, 409)
        self.assertEqual(raised.exception.detail["code"], "READING_RANGE_NOT_CONTIGUOUS")
        repo.create_session.assert_not_awaited()

    async def test_word_retry_event_is_saved_for_active_session(self):
        service, repo = self.make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        word_id = UUID("66666666-6666-4666-8666-666666666666")

        repo.session.return_value = SimpleNamespace(
            Id=session_id,
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            State="IN_PROGRESS",
        )

        payload = ReadingEventCreate(
            SessionId=session_id,
            PageId=PAGE_ID,
            PageRevisionId=REVISION_ID,
            WordId=word_id,
            Type="WORD_RETRY",
            StartMs=100,
            EndMs=1500,
            Confidence=0.95,
            Status="CONFIRMED",
            Metadata={
                "attempt": 1,
                "original_status": "MISPRONUNCIATION",
            },
        )

        event = await service.create_reading_event(PARENT_ID, payload)

        self.assertEqual(event.Type, "WORD_RETRY")
        self.assertEqual(event.Status, "CONFIRMED")
        self.assertEqual(event.WordId, word_id)
        repo.create_reading_event.assert_awaited_once_with(event)

    async def test_retry_attempt_is_idempotent_under_the_session_lock(self):
        service, repo = self.make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        repo.session.return_value = SimpleNamespace(
            Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID, State="IN_PROGRESS",
        )
        payload = ReadingEventCreate(
            SessionId=session_id, PageId=PAGE_ID, PageRevisionId=REVISION_ID,
            WordId=UUID("66666666-6666-4666-8666-666666666666"),
            Type="WORD_RETRY", StartMs=0, Status="FAILED",
            Metadata={"retry_attempt": 1, "original_status": "OMISSION"},
        )
        existing = SimpleNamespace(**payload.model_dump())
        repo.retry_event_for_attempt.return_value = existing

        result = await service.create_reading_event(PARENT_ID, payload)

        self.assertIs(result, existing)
        repo.session_for_update.assert_awaited_once_with(session_id)
        repo.retry_event_for_attempt.assert_awaited_once_with(
            session_id, PAGE_ID, REVISION_ID, payload.WordId, "WORD_RETRY", 1,
        )
        repo.create_reading_event.assert_not_awaited()

    async def test_retry_cannot_start_without_a_saved_initial_error(self):
        for status in (None, "CORRECT", "UNCERTAIN"):
            service, repo = self.make_service()
            session_id = UUID("77777777-7777-4777-8777-777777777777")
            repo.session.return_value = SimpleNamespace(Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID, State="IN_PROGRESS")
            repo.initial_word_status.return_value = status
            payload = ReadingEventCreate(SessionId=session_id, PageId=PAGE_ID, PageRevisionId=REVISION_ID,
                WordId=UUID("66666666-6666-4666-8666-666666666666"), Type="WORD_RETRY",
                StartMs=0, Status="FAILED", Metadata={"retry_attempt": 1})
            with self.assertRaises(HTTPException) as raised:
                await service.create_reading_event(PARENT_ID, payload)
            self.assertEqual(raised.exception.status_code, 409)
            repo.create_reading_event.assert_not_awaited()

    async def test_lost_response_replay_after_finish_does_not_create_another_attempt(self):
        service, repo = self.make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        repo.session.return_value = SimpleNamespace(Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID, State="COMPLETED")
        payload = ReadingEventCreate(SessionId=session_id, PageId=PAGE_ID, PageRevisionId=REVISION_ID,
            WordId=UUID("66666666-6666-4666-8666-666666666666"), Type="WORD_RETRY",
            StartMs=0, Status="CONFIRMED", Metadata={"retry_attempt": 1})
        existing = SimpleNamespace(**payload.model_dump())
        repo.retry_event_for_attempt.return_value = existing
        self.assertIs(await service.create_reading_event(PARENT_ID, payload), existing)
        repo.create_reading_event.assert_not_awaited()
        repo.initial_word_status.assert_not_awaited()

    async def test_retry_cannot_skip_attempt_numbers_or_falsify_incorrect_count(self):
        for metadata in ({"retry_attempt": 3}, {"retry_attempt": 1, "incorrect_retry_count": 0}):
            service, repo = self.make_service()
            session_id = UUID("77777777-7777-4777-8777-777777777777")
            repo.session.return_value = SimpleNamespace(Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID, State="IN_PROGRESS")
            payload = ReadingEventCreate(SessionId=session_id, PageId=PAGE_ID, PageRevisionId=REVISION_ID,
                WordId=UUID("66666666-6666-4666-8666-666666666666"), Type="WORD_RETRY", StartMs=0,
                Status="FAILED", Metadata=metadata)
            with self.assertRaises(HTTPException):
                await service.create_reading_event(PARENT_ID, payload)
            repo.create_reading_event.assert_not_awaited()

    async def test_retry_without_attempt_cannot_bypass_limit_or_idempotency(self):
        for event_type in ("WORD_RETRY", "SELF_CORRECTION"):
            with self.subTest(event_type=event_type):
                service, repo = self.make_service()
                session_id = UUID("77777777-7777-4777-8777-777777777777")
                repo.session.return_value = SimpleNamespace(
                    Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID, State="IN_PROGRESS",
                )
                repo.retry_events_for_word.return_value = [
                    SimpleNamespace(Status="FAILED", Metadata={"retry_attempt": n}) for n in (1, 2, 3)
                ]
                payload = ReadingEventCreate(
                    SessionId=session_id, PageId=PAGE_ID, PageRevisionId=REVISION_ID,
                    WordId=UUID("66666666-6666-4666-8666-666666666666"),
                    Type=event_type, StartMs=0, Status="FAILED", Metadata={},
                )
                for _ in range(2):
                    with self.assertRaises(HTTPException) as raised:
                        await service.create_reading_event(PARENT_ID, payload)
                    self.assertEqual(raised.exception.status_code, 422)
                repo.create_reading_event.assert_not_awaited()

    async def test_legacy_retry_attempt_is_canonicalized_without_mutating_input_or_history(self):
        service, repo = self.make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        repo.session.return_value = SimpleNamespace(
            Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID, State="IN_PROGRESS",
        )
        payload = ReadingEventCreate(
            SessionId=session_id, PageId=PAGE_ID, PageRevisionId=REVISION_ID,
            WordId=UUID("66666666-6666-4666-8666-666666666666"),
            Type="WORD_RETRY", StartMs=0, Status="FAILED", Metadata={"attempt": 1},
        )
        event = await service.create_reading_event(PARENT_ID, payload)
        self.assertEqual(event.Metadata, {"retry_attempt": 1})
        self.assertEqual(payload.Metadata, {"attempt": 1})
        existing = SimpleNamespace(**payload.model_dump())
        repo.retry_event_for_attempt.return_value = existing
        repo.create_reading_event.reset_mock()
        payload.Metadata = {"retry_attempt": 1}
        self.assertIs(await service.create_reading_event(PARENT_ID, payload), existing)
        self.assertEqual(existing.Metadata, {"attempt": 1})
        repo.create_reading_event.assert_not_awaited()

    async def test_legacy_attempts_count_toward_retry_limit(self):
        service, repo = self.make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        repo.session.return_value = SimpleNamespace(
            Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID, State="IN_PROGRESS",
        )
        repo.retry_events_for_word.return_value = [
            SimpleNamespace(Status="FAILED", Metadata={"attempt": n}) for n in (1, 2, 3)
        ]
        payload = ReadingEventCreate(
            SessionId=session_id, PageId=PAGE_ID, PageRevisionId=REVISION_ID,
            WordId=UUID("66666666-6666-4666-8666-666666666666"),
            Type="WORD_RETRY", StartMs=0, Status="FAILED", Metadata={"attempt": 4},
        )
        with self.assertRaises(HTTPException) as raised:
            await service.create_reading_event(PARENT_ID, payload)
        self.assertEqual(raised.exception.status_code, 409)
        repo.create_reading_event.assert_not_awaited()

    async def test_retry_rejects_conflicting_or_invalid_legacy_attempts(self):
        for metadata in ({"attempt": True}, {"attempt": 0}, {"attempt": "1"}, {"retry_attempt": 1, "attempt": 2}, {"retry_attempt": 1, "attempt": True}):
            with self.subTest(metadata=metadata):
                service, repo = self.make_service()
                session_id = UUID("77777777-7777-4777-8777-777777777777")
                repo.session.return_value = SimpleNamespace(
                    Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID, State="IN_PROGRESS",
                )
                payload = ReadingEventCreate(
                    SessionId=session_id, PageId=PAGE_ID, PageRevisionId=REVISION_ID,
                    WordId=UUID("66666666-6666-4666-8666-666666666666"),
                    Type="WORD_RETRY", StartMs=0, Status="FAILED", Metadata=metadata,
                )
                with self.assertRaises(HTTPException) as raised:
                    await service.create_reading_event(PARENT_ID, payload)
                self.assertEqual(raised.exception.status_code, 422)
                repo.create_reading_event.assert_not_awaited()

    async def test_historical_failed_rows_without_attempts_still_count(self):
        service, repo = self.make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        repo.session.return_value = SimpleNamespace(
            Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID, State="IN_PROGRESS",
        )
        repo.retry_events_for_word.return_value = [
            SimpleNamespace(Status="FAILED", Metadata={}) for _ in range(3)
        ]
        payload = ReadingEventCreate(
            SessionId=session_id, PageId=PAGE_ID, PageRevisionId=REVISION_ID,
            WordId=UUID("66666666-6666-4666-8666-666666666666"),
            Type="WORD_RETRY", StartMs=0, Status="CONFIRMED", Metadata={"retry_attempt": 1},
        )
        with self.assertRaises(HTTPException) as raised:
            await service.create_reading_event(PARENT_ID, payload)
        self.assertEqual(raised.exception.status_code, 409)
        repo.create_reading_event.assert_not_awaited()

    async def test_retry_attempt_cannot_change_a_previously_saved_result(self):
        service, repo = self.make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        repo.session.return_value = SimpleNamespace(
            Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID, State="IN_PROGRESS",
        )
        payload = ReadingEventCreate(
            SessionId=session_id, PageId=PAGE_ID, PageRevisionId=REVISION_ID,
            WordId=UUID("66666666-6666-4666-8666-666666666666"),
            Type="WORD_RETRY", StartMs=0, Status="CONFIRMED",
            Metadata={"retry_attempt": 1},
        )
        repo.retry_event_for_attempt.return_value = SimpleNamespace(
            **{**payload.model_dump(), "Status": "FAILED"},
        )

        with self.assertRaises(HTTPException) as raised:
            await service.create_reading_event(PARENT_ID, payload)

        self.assertEqual(raised.exception.status_code, 409)
        repo.create_reading_event.assert_not_awaited()

    async def test_retry_attempt_requires_a_positive_integer_and_word_identity(self):
        for attempt in (True, 0, -1, "1", 1.5, None):
            with self.subTest(attempt=attempt):
                service, repo = self.make_service()
                session_id = UUID("77777777-7777-4777-8777-777777777777")
                repo.session.return_value = SimpleNamespace(
                    Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID, State="IN_PROGRESS",
                )
                payload = ReadingEventCreate(
                    SessionId=session_id, PageId=PAGE_ID, PageRevisionId=REVISION_ID,
                    WordId=UUID("66666666-6666-4666-8666-666666666666"),
                    Type="WORD_RETRY", StartMs=0, Status="FAILED",
                    Metadata={"retry_attempt": attempt},
                )
                with self.assertRaises(HTTPException) as raised:
                    await service.create_reading_event(PARENT_ID, payload)
                self.assertEqual(raised.exception.status_code, 422)
                repo.create_reading_event.assert_not_awaited()

        service, repo = self.make_service()
        repo.session.return_value = SimpleNamespace(
            Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID, State="IN_PROGRESS",
        )
        payload.WordId = None
        payload.Metadata = {"retry_attempt": 1}
        with self.assertRaises(HTTPException) as raised:
            await service.create_reading_event(PARENT_ID, payload)
        self.assertEqual(raised.exception.status_code, 422)
        repo.create_reading_event.assert_not_awaited()

    async def test_retry_limit_counts_only_saved_incorrect_evaluations(self):
        for failed_count in (0, 2, 3):
            with self.subTest(failed_count=failed_count):
                service, repo = self.make_service()
                session_id = UUID("77777777-7777-4777-8777-777777777777")
                repo.session.return_value = SimpleNamespace(
                    Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID, State="IN_PROGRESS",
                )
                # Technical/empty captures are not evaluated incorrect results.
                repo.retry_events_for_word.return_value = [
                    SimpleNamespace(Status="FAILED", Metadata={"retry_attempt": index + 1})
                    for index in range(failed_count)
                ] + [SimpleNamespace(Status="UNCERTAIN", Metadata={"retry_attempt": 20})]
                payload = ReadingEventCreate(
                    SessionId=session_id, PageId=PAGE_ID, PageRevisionId=REVISION_ID,
                    WordId=UUID("66666666-6666-4666-8666-666666666666"),
                    Type="WORD_RETRY", StartMs=0, Status="CONFIRMED",
                    Metadata={"retry_attempt": 21},
                )
                if failed_count < 3:
                    await service.create_reading_event(PARENT_ID, payload)
                    repo.create_reading_event.assert_awaited_once()
                else:
                    with self.assertRaises(HTTPException) as raised:
                        await service.create_reading_event(PARENT_ID, payload)
                    self.assertEqual(raised.exception.status_code, 409)
                    repo.create_reading_event.assert_not_awaited()

    async def test_saved_attempt_remains_idempotent_after_retry_limit(self):
        service, repo = self.make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        repo.session.return_value = SimpleNamespace(
            Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID, State="IN_PROGRESS",
        )
        payload = ReadingEventCreate(
            SessionId=session_id, PageId=PAGE_ID, PageRevisionId=REVISION_ID,
            WordId=UUID("66666666-6666-4666-8666-666666666666"),
            Type="WORD_RETRY", StartMs=0, Status="FAILED", Metadata={"retry_attempt": 3},
        )
        existing = SimpleNamespace(**payload.model_dump())
        repo.retry_event_for_attempt.return_value = existing
        repo.retry_events_for_word.return_value = [existing] * 3
        self.assertIs(await service.create_reading_event(PARENT_ID, payload), existing)
        repo.create_reading_event.assert_not_awaited()

    async def test_word_retry_event_is_rejected_for_completed_session(self):
        service, repo = self.make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")

        repo.session.return_value = SimpleNamespace(
            Id=session_id,
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            State="COMPLETED",
        )

        payload = ReadingEventCreate(
            SessionId=session_id,
            PageId=PAGE_ID,
            PageRevisionId=REVISION_ID,
            Type="WORD_RETRY",
            StartMs=100,
            Status="FAILED",
            Metadata={"attempt": 1},
        )

        with self.assertRaises(HTTPException) as raised:
            await service.create_reading_event(PARENT_ID, payload)

        self.assertEqual(raised.exception.status_code, 409)
        repo.create_reading_event.assert_not_awaited()

    async def test_create_session_rejects_stale_verified_revision(self):
        service, repo = self.make_service()
        old_revision_id = UUID("99999999-9999-4999-8999-999999999999")
        payload = ReadingSessionCreate(
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            State="CREATED",
            SelectedPageId=PAGE_ID,
            SelectedPageRevisionId=old_revision_id,
        )

        with self.assertRaises(HTTPException) as raised:
            await service.create_session(PARENT_ID, payload)

        self.assertEqual(raised.exception.status_code, 409)
        self.assertEqual(raised.exception.detail["code"], "CONTENT_NOT_READY")
        repo.create_session.assert_not_awaited()

    async def test_create_session_fails_before_persistence_when_verified_revision_has_no_word_boxes(self):
        service, repo = self.make_service()
        repo.revision_words.return_value = []
        payload = ReadingSessionCreate(
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            State="CREATED",
            SelectedPageId=PAGE_ID,
            SelectedPageRevisionId=REVISION_ID,
        )

        with self.assertRaises(HTTPException) as raised:
            await service.create_session(PARENT_ID, payload)

        self.assertEqual(raised.exception.status_code, 409)
        self.assertEqual(raised.exception.detail["code"], "CONTENT_NOT_READY")
        repo.create_session.assert_not_awaited()

    async def test_create_session_fails_before_persistence_when_book_has_no_verified_page(self):
        service, repo = self.make_service()
        repo.verified_page.return_value = None
        payload = ReadingSessionCreate(
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            State="CREATED",
            SelectedPageId=PAGE_ID,
        )

        with self.assertRaises(HTTPException) as raised:
            await service.create_session(PARENT_ID, payload)

        self.assertEqual(raised.exception.status_code, 409)
        self.assertEqual(raised.exception.detail["code"], "CONTENT_NOT_READY")
        repo.create_session.assert_not_awaited()

    async def test_create_session_rejects_child_owned_by_another_parent(self):
        service, repo = self.make_service()
        repo.child_belongs_to_parent.return_value = False
        payload = ReadingSessionCreate(ChildId=CHILD_ID, BookId=BOOK_ID)

        with self.assertRaises(HTTPException) as raised:
            await service.create_session(PARENT_ID, payload)

        self.assertEqual(raised.exception.status_code, 404)
        repo.create_session.assert_not_awaited()
        repo.verified_page.assert_not_awaited()

    async def test_create_session_rejects_non_parent_role(self):
        service, repo = self.make_service()
        repo.profile_role.return_value = "admin"
        payload = ReadingSessionCreate(ChildId=CHILD_ID, BookId=BOOK_ID)

        with self.assertRaises(HTTPException) as raised:
            await service.create_session(PARENT_ID, payload)

        self.assertEqual(raised.exception.status_code, 403)
        repo.child_belongs_to_parent.assert_not_awaited()
        repo.create_session.assert_not_awaited()

    async def test_finish_session_checks_owner_and_persists_session_state(self):
        service, repo = self.make_service()
        session = SimpleNamespace(
            Id=UUID("77777777-7777-4777-8777-777777777777"),
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            State="IN_PROGRESS",
            StartedAt=datetime(2026, 10, 15, 1, 0, tzinfo=timezone.utc),
            EndedAt=None,
        )
        repo.session.return_value = session
        repo.session_for_update.return_value = session

        result = await service.finish_session(
            session.Id,
            PARENT_ID,
        )

        self.assertEqual(result.state, "FINISHED")
        self.assertIsNotNone(result.ended_at)
        repo.update_session_state.assert_called_once()
        repo.save_session.assert_awaited_once_with(session)

    async def test_finish_session_is_idempotent_after_completion(self):
        service, repo = self.make_service()
        ended_at = datetime(2026, 10, 15, 2, 0, tzinfo=timezone.utc)
        session = SimpleNamespace(
            Id=UUID("77777777-7777-4777-8777-777777777777"),
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            State="COMPLETED",
            StartedAt=datetime(2026, 10, 15, 1, 0, tzinfo=timezone.utc),
            EndedAt=ended_at,
        )
        repo.session.return_value = session
        repo.session_for_update.return_value = session

        result = await service.finish_session(session.Id, PARENT_ID)

        self.assertEqual(result.state, "FINISHED")
        self.assertEqual(result.ended_at, ended_at)
        repo.update_session_state.assert_not_called()
        repo.save_session.assert_not_awaited()

    async def test_selected_page_must_belong_to_owned_reading_session_book(self):
        service, repo = self.make_service()
        repo.session.return_value = SimpleNamespace(
            Id=UUID("77777777-7777-4777-8777-777777777777"),
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            SelectedPageId=PAGE_ID,
            SelectedPageRevisionId=REVISION_ID,
        )
        repo.verified_page.return_value = None

        with self.assertRaises(HTTPException) as raised:
            await service.get_page(
                UUID("88888888-8888-4888-8888-888888888888"),
                UUID("77777777-7777-4777-8777-777777777777"),
                PARENT_ID,
            )

        self.assertEqual(raised.exception.status_code, 404)
        repo.verified_page.assert_awaited_once_with(
            UUID("88888888-8888-4888-8888-888888888888"),
            BOOK_ID,
        )

    async def test_selected_page_request_checks_session_ownership_first(self):
        service, repo = self.make_service()
        repo.session.return_value = SimpleNamespace(
            Id=UUID("77777777-7777-4777-8777-777777777777"),
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            SelectedPageId=PAGE_ID,
            SelectedPageRevisionId=REVISION_ID,
        )
        repo.child_belongs_to_parent.return_value = False

        with self.assertRaises(HTTPException) as raised:
            await service.get_page(PAGE_ID, UUID("77777777-7777-4777-8777-777777777777"), PARENT_ID)

        self.assertEqual(raised.exception.status_code, 404)
        repo.verified_page.assert_not_awaited()

    async def test_page_dto_does_not_invent_bounding_boxes(self):
        service, repo = self.make_service()
        page = SimpleNamespace(
            Id=PAGE_ID,
            CurrentVerifiedRevisionId=REVISION_ID,
            PageNumber=1,
            Width=600,
            Height=800,
            ImagePath="books/test/page.png",
        )
        revision = SimpleNamespace(Id=REVISION_ID, VerifiedText="Chú mèo", ProcessingMeta={"paragraph_start_line_indices": [2, 2, -1, "3"], "indented_line_indices": [2]})
        word_row = SimpleNamespace(
            Id=UUID("66666666-6666-4666-8666-666666666666"),
            WordIndex=0,
            LineIndex=3,
            Text="Chú",
            BoundingBox=[0.1, 0.2, 0.12, 0.04],
            OCRConfidence=0.93,
        )
        repo.revision_words.return_value = [word_row]

        from unittest.mock import patch
        with patch(
            "app.services.reading_content_service.create_signed_image_url",
            return_value="https://example.com/signed-page.png",
        ):
            dto = await service._build_page_dto(page, revision)

        self.assertEqual(dto.width, 600)
        self.assertEqual(dto.height, 800)
        self.assertIsNone(dto.confidence)
        self.assertEqual(dto.words[0].bbox, (0.1, 0.2, 0.12, 0.04))
        self.assertEqual(dto.words[0].line_index, 3)
        self.assertEqual(dto.paragraph_start_line_indices, [2])
        self.assertEqual(dto.indented_line_indices, [2])

        repo.revision_words.return_value = []
        with self.assertRaises(HTTPException) as raised:
            await service._build_page_dto(page, revision)
        self.assertEqual(raised.exception.status_code, 409)
        self.assertEqual(raised.exception.detail["code"], "CONTENT_NOT_READY")


class ReadingContentRepositoryQueryTests(unittest.IsolatedAsyncioTestCase):
    async def test_reader_limits_heavy_page_content_to_one_session_snapshot(self):
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        db = MagicMock()
        db.execute = AsyncMock(return_value=MagicMock())
        db.execute.return_value.first.return_value = None
        for requested in (PAGE_ID, None):
            with self.subTest(requested=requested):
                db.execute.reset_mock()
                selected = await ReadingContentRepository(db).session_page_with_content(session_id, requested)
                self.assertIsNone(selected)
                db.execute.assert_awaited_once()
                compiled = db.execute.await_args.args[0].compile(dialect=postgresql.dialect())
                self.assertIn("LIMIT", str(compiled))
                self.assertIn("ORDER BY CASE", str(compiled))
                self.assertIn(1, compiled.params.values())
                self.assertIn(session_id, compiled.params.values())
                self.assertIn(requested or "IN_PROGRESS", compiled.params.values())

    async def test_session_reads_verify_parent_book_and_child_without_an_extra_ownership_query(self):
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        now = datetime(2026, 10, 21, 7, 0, tzinfo=timezone.utc)
        session = SimpleNamespace(
            Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID, State="IN_PROGRESS",
            CurrentPageId=PAGE_ID, StartedAt=now, EndedAt=None,
        )
        row = SimpleNamespace(
            PageId=PAGE_ID, PageRevisionId=REVISION_ID, PageNumber=1,
            PageOrder=0, Status="IN_PROGRESS", StartedAt=now, CompletedAt=None,
        )
        # Historical completion summaries use report_session, which also
        # authorizes archived results without reopening live book access.
        for method in ("get_session_summary", "get_session_progress", "get_practice_state"):
            for owned in (True, False, None):
                with self.subTest(method=method, owned=owned):
                    repo = ReadingContentRepository(MagicMock())
                    repo.profile_role = AsyncMock(return_value="parent")
                    repo.session = AsyncMock(side_effect=AssertionError("redundant session lookup"))
                    repo.child_belongs_to_parent = AsyncMock(side_effect=AssertionError("redundant lookup"))
                    repo.session_with_ownership_and_book = AsyncMock(
                        return_value=None if owned is None else (session, SimpleNamespace(Id=BOOK_ID), owned)
                    )
                    repo.session_page_rows = AsyncMock(return_value=[row])
                    repo.comparison_reports = AsyncMock(return_value=[])
                    repo.events_for_session = AsyncMock(return_value=[])
                    read = getattr(ReadingContentService(repo), method)
                    if owned:
                        self.assertIsNotNone(await read(session_id, PARENT_ID))
                    else:
                        with self.assertRaises(HTTPException) as caught:
                            await read(session_id, PARENT_ID)
                        self.assertEqual(caught.exception.status_code, 404)
                        repo.session_page_rows.assert_not_awaited()
                        repo.comparison_reports.assert_not_awaited()
                        repo.events_for_session.assert_not_awaited()
                    repo.profile_role.assert_awaited_once_with(PARENT_ID)
                    repo.session_with_ownership_and_book.assert_awaited_once_with(session_id, PARENT_ID)

    async def test_event_attempt_query_scopes_every_identity_and_uses_jsonb(self):
        db = MagicMock()
        db.scalar = AsyncMock(return_value=None)
        word_id = UUID("66666666-6666-4666-8666-666666666666")
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        await ReadingContentRepository(db).retry_event_for_attempt(
            session_id, PAGE_ID, REVISION_ID, word_id, "WORD_RETRY", 2,
        )
        statement = db.scalar.await_args.args[0]
        compiled = statement.compile(dialect=postgresql.dialect())
        parameters = list(compiled.params.values())
        for value in (session_id, PAGE_ID, REVISION_ID, word_id, "WORD_RETRY", {"retry_attempt": 2}):
            self.assertIn(value, parameters)
        self.assertIn("@>", str(compiled))
        self.assertIn({"attempt": 2}, parameters)
        self.assertIn("OR", str(compiled))
        self.assertIn("NOT", str(compiled))
        self.assertIn("LIMIT", str(compiled))

    async def test_retry_limit_query_is_word_page_revision_and_session_scoped(self):
        db = MagicMock()
        result = MagicMock()
        result.scalars.return_value.all.return_value = []
        db.execute = AsyncMock(return_value=result)
        word_id = UUID("66666666-6666-4666-8666-666666666666")
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        await ReadingContentRepository(db).retry_events_for_word(session_id, PAGE_ID, REVISION_ID, word_id)
        compiled = db.execute.await_args.args[0].compile(dialect=postgresql.dialect())
        for value in (session_id, PAGE_ID, REVISION_ID, word_id, "WORD_RETRY"):
            self.assertIn(value, compiled.params.values())

    async def test_session_write_lookup_locks_the_same_row_as_completion(self):
        db = MagicMock()
        db.scalar = AsyncMock(return_value=None)
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        await ReadingContentRepository(db).session_for_update(session_id)
        compiled = db.scalar.await_args.args[0].compile(dialect=postgresql.dialect())
        self.assertIn("FOR UPDATE", str(compiled))
        self.assertIn(session_id, compiled.params.values())

    async def test_page_range_query_excludes_retired_rows_with_reused_page_numbers(self):
        db = MagicMock()
        result = MagicMock()
        active_page = SimpleNamespace(PageNumber=2, LifecycleStatus="ACTIVE")
        result.scalars.return_value.all.return_value = [active_page]
        db.execute = AsyncMock(return_value=result)

        rows = await ReadingContentRepository(db).all_pages_between_numbers(
            BOOK_ID, 2, 2
        )

        self.assertEqual(rows, [active_page])
        statement = db.execute.await_args.args[0]
        compiled = statement.compile(dialect=postgresql.dialect())
        self.assertIn("bookpages.lifecyclestatus", str(compiled).lower())
        self.assertIn("ACTIVE", compiled.params.values())
        self.assertIn(BOOK_ID, compiled.params.values())

    async def test_initial_word_status_selects_summary_only_without_alignment_jsonb(self):
        word_id = UUID("66666666-6666-4666-8666-666666666666")
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        db = MagicMock()
        result = MagicMock()
        result.scalars.return_value.all.return_value = [
            {
                "assessment_version": 1,
                "initial_assessment": [{"word_id": str(word_id), "status": "MISPRONUNCIATION"}],
            }
        ]
        db.execute = AsyncMock(return_value=result)

        status_val = await ReadingContentRepository(db).initial_word_status(
            session_id, PAGE_ID, REVISION_ID, word_id
        )
        self.assertEqual(status_val, "MISPRONUNCIATION")
        compiled = db.execute.await_args.args[0].compile(dialect=postgresql.dialect())
        sql_lower = str(compiled).lower()
        self.assertIn("readingcomparisonreports.summary", sql_lower)
        self.assertNotIn("alignment", sql_lower)
        for value in (session_id, PAGE_ID, REVISION_ID):
            self.assertIn(value, compiled.params.values())

    async def test_get_practice_state_batches_pages_revisions_and_words_for_real_repo(self):
        from unittest.mock import patch

        session_id = UUID("77777777-7777-4777-8777-777777777777")
        p1, p2 = PAGE_ID, UUID("44444444-4444-4444-8444-444444444445")
        r1, r2 = REVISION_ID, UUID("55555555-5555-4555-8555-555555555556")
        w1, w2 = UUID("88888888-8888-4888-8888-888888888881"), UUID("88888888-8888-4888-8888-888888888882")

        repo = ReadingContentRepository(MagicMock())
        service = ReadingContentService(repo)
        reports = [
            SimpleNamespace(
                SessionId=session_id,
                PageId=p2,
                PageRevisionId=r2,
                Transcript="cây",
                Summary={
                    "assessment_version": 1,
                    "initial_assessment": [{"word_id": str(w2), "word_index": 0, "text": "cây", "status": "OMISSION"}],
                },
            ),
            SimpleNamespace(
                SessionId=session_id,
                PageId=p1,
                PageRevisionId=r1,
                Transcript="mèo",
                Summary={
                    "assessment_version": 1,
                    "initial_assessment": [{"word_id": str(w1), "word_index": 0, "text": "mèo", "status": "MISPRONUNCIATION"}],
                },
            ),
        ]
        with (
            patch.object(repo, "profile_role", AsyncMock(return_value="parent")),
            patch.object(
                repo,
                "session_with_ownership_and_book",
                AsyncMock(
                    return_value=(
                        SimpleNamespace(Id=session_id, ChildId=CHILD_ID, BookId=BOOK_ID),
                        SimpleNamespace(Id=BOOK_ID),
                        True,
                    )
                ),
            ),
            patch.object(repo, "comparison_reports", AsyncMock(return_value=reports)),
            patch.object(repo, "events_for_session", AsyncMock(return_value=[])),
            patch.object(repo, "session_page_rows", AsyncMock(return_value=[])),
            patch.object(repo, "pages_by_ids", AsyncMock(return_value={
                p1: SimpleNamespace(Id=p1, BookId=BOOK_ID, PageNumber=1),
                p2: SimpleNamespace(Id=p2, BookId=BOOK_ID, PageNumber=2),
            })) as pages_batch,
            patch.object(repo, "revision_snapshots", AsyncMock(return_value={
                (p1, r1): SimpleNamespace(Id=r1, PageId=p1),
                (p2, r2): SimpleNamespace(Id=r2, PageId=p2),
            })) as revs_batch,
            patch.object(repo, "revision_word_ids_by_revisions", AsyncMock(return_value={
                r1: {w1},
                r2: {w2},
            })) as words_batch,
            patch.object(repo, "page_by_id", AsyncMock(side_effect=AssertionError("N+1 page_by_id"))),
            patch.object(repo, "revision_snapshot", AsyncMock(side_effect=AssertionError("N+1 revision_snapshot"))),
            patch.object(repo, "revision_words", AsyncMock(side_effect=AssertionError("N+1 revision_words"))),
        ):
            state = await service.get_practice_state(session_id, PARENT_ID)

        self.assertEqual(len(state.pages), 2)
        self.assertEqual(len(state.words), 2)
        pages_batch.assert_awaited_once()
        revs_batch.assert_awaited_once()
        words_batch.assert_awaited_once()

    async def test_navigate_and_complete_do_not_re_query_session_progress(self):
        service, repo = ReadingContentServiceTests().make_service()
        session_id = UUID("77777777-7777-4777-8777-777777777777")
        second_page_id = UUID("66666666-6666-4666-8666-666666666666")
        now = datetime(2026, 10, 21, 7, 0, tzinfo=timezone.utc)
        session = SimpleNamespace(
            Id=session_id,
            ChildId=CHILD_ID,
            BookId=BOOK_ID,
            State="IN_PROGRESS",
            CurrentPageId=PAGE_ID,
            StartedAt=now,
            EndedAt=None,
        )
        rows = [
            SimpleNamespace(
                PageId=PAGE_ID, PageRevisionId=REVISION_ID, PageNumber=1,
                PageOrder=0, Status="IN_PROGRESS", StartedAt=now, CompletedAt=None,
            ),
            SimpleNamespace(
                PageId=second_page_id, PageRevisionId=REVISION_ID, PageNumber=2,
                PageOrder=1, Status="PENDING", StartedAt=None, CompletedAt=None,
            ),
        ]
        repo.session_for_update = AsyncMock(return_value=session)
        repo.session_page_rows.return_value = rows
        repo.session = AsyncMock(side_effect=AssertionError("must not re-fetch session via get_session_progress"))

        nav = await service.navigate_session_page(
            session_id, PARENT_ID, ReadingPageNavigationCreate(target_page_id=second_page_id)
        )
        self.assertEqual(nav.current_page_id, second_page_id)
        self.assertEqual(nav.completed_pages, 1)
        self.assertEqual(repo.session_page_rows.await_count, 1)

        comp = await service.complete_session_page(session_id, second_page_id, PARENT_ID)
        self.assertEqual(comp.completed_pages, 2)
        self.assertEqual(repo.session_page_rows.await_count, 2)


if __name__ == "__main__":
    unittest.main()
