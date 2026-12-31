"""Phase 7: real PostgreSQL locks, replays and API load in a disposable schema.

Only the dedicated loopback database created for this phase is accepted. No
application DATABASE_URL, provider credentials, storage or historical rows are
used. Each test removes only its own random schema.
"""
from __future__ import annotations

import asyncio
import hashlib
from io import BytesIO
from datetime import datetime, timezone
import json
from math import ceil
import os
from pathlib import Path
import time
from statistics import median
import tracemalloc
import unittest
from unittest.mock import AsyncMock, patch
from uuid import UUID, uuid4

import httpx
from PIL import Image
from fastapi import FastAPI, HTTPException
from sqlalchemy import func, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.api.deps import get_current_parent_id, get_db
from app.api.router import api_router
from tests.page_review_fixtures import bind_reviewed_fixture
from app.database.session import Base
from app.models import (
    AdminAiWorkflow, AuditLog, Book, BookPage, ChildProfile, PageRevision,
    PageRevisionWord, ParentBookModerationRequest, ParentBookPageSubmission,
    Profile, ReadingEvent, ReadingSession, ReadingSessionPage, LearningSkillEvidence,
    BookPresentationAsset, PageOcrExtraction, ReadingPresenceAlert, ProgressReport,
)
from app.models.difficult_word_practice import DifficultWordPracticeAttempt
from app.models.reading_comparison_report import ReadingComparisonReport
from app.repositories.reading_content_repository import ReadingContentRepository
from app.repositories.reading_comparison_repository import ReadingComparisonRepository
from app.repositories.book_content_quality_repository import BookContentQualityRepository
from app.services.book_content_quality_service import BookContentQualityService
from app.services.phoneme_garden_service import PhonemeGardenService
from app.policies.book_approval import BOOK_APPROVAL_POLICY_VERSION
from app.schemas.reading import (
    CompareReadingRequest, ReadingEventCreate, ReadingPageNavigationCreate,
)
from app.services.reading_assessment import aggregate_assessment
from app.services.reading_comparison_service import ReadingComparisonService
from app.services.reading_content_service import ReadingContentService

TEST_URL = os.getenv("VIREAD_PHASE7_TEST_DATABASE_URL")


@unittest.skipUnless(TEST_URL, "Set VIREAD_PHASE7_TEST_DATABASE_URL to the dedicated Phase 7 loopback database")
class Phase7PostgresTests(unittest.IsolatedAsyncioTestCase):
    # A fixture for several errors must also include correctly read words.
    # A wholly unrelated three-word recording is intentionally unscored.
    page_tokens = ("Bé", "mèo", "đọc")

    async def asyncSetUp(self):
        url = make_url(TEST_URL)
        if (url.host != "127.0.0.1" or url.port != 55439
                or url.database != "viread_phase7_test" or url.username != "phase7"):
            raise RuntimeError("Refusing any database except the disposable Phase 7 database")
        self.schema = "phase7_" + uuid4().hex
        self.admin = create_async_engine(TEST_URL, poolclass=NullPool)
        async with self.admin.begin() as connection:
            await connection.execute(text(f'CREATE SCHEMA "{self.schema}"'))
        self.engine = create_async_engine(TEST_URL, poolclass=NullPool, connect_args={
            "server_settings": {"search_path": self.schema, "application_name": "viread_phase7"},
        })
        self.addAsyncCleanup(self.cleanup_schema)
        tables = [model.__table__ for model in (
            Profile, ChildProfile, Book, BookPage, PageRevision, PageRevisionWord,
            ParentBookPageSubmission, ParentBookModerationRequest,
            ReadingSession, ReadingSessionPage, ReadingEvent, ReadingComparisonReport,
            AdminAiWorkflow, AuditLog, LearningSkillEvidence, DifficultWordPracticeAttempt,
            # The browser also fetches optional illustrations, layout, presence
            # and progress. Exercise the real queries, not missing-table fallbacks.
            BookPresentationAsset, PageOcrExtraction, ReadingPresenceAlert, ProgressReport,
        )]
        async with self.engine.begin() as connection:
            await connection.run_sync(lambda sync: Base.metadata.create_all(sync, tables=tables))
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        self.actor = UUID("11111111-1111-4111-8111-111111111111")
        self.foreign_actor = UUID("11111111-1111-4111-8111-111111111112")
        self.admin_actor = UUID("11111111-1111-4111-8111-111111111113")
        self.child = UUID("22222222-2222-4222-8222-222222222222")
        self.book = UUID("33333333-3333-4333-8333-333333333333")
        self.pages = [UUID(f"55555555-5555-4555-8555-{number:012d}") for number in (555555555555, 555555555556)]
        self.revisions = [UUID(f"66666666-6666-4666-8666-{number:012d}") for number in (666666666666, 666666666667)]
        self.page_images = []
        for paper in ("#fffaf2", "#ffffff"):
            buffer = BytesIO()
            Image.new("RGB", (600, 800), paper).save(buffer, "PNG")
            self.page_images.append(buffer.getvalue())
        approved_text = " ".join(self.page_tokens)
        step = min(0.2, 0.84 / len(self.page_tokens))
        self.words = [
            [UUID(f"90000000-0000-4000-8000-{index*10+position+1:012d}") for position in range(len(self.page_tokens))]
            for index in range(2)
        ]
        async with self.sessions() as db:
            db.add_all([
                Profile(Id=self.actor, Role="parent"),
                Profile(Id=self.foreign_actor, Role="parent"),
                Profile(Id=self.admin_actor, Role="admin"),
            ])
            await db.flush()
            db.add(ChildProfile(Id=self.child, ParentId=self.actor, Alias="Phase 7 fixture", Grade=2))
            db.add(Book(Id=self.book, Title="Phase 7 fixture", MinGrade=1, MaxGrade=3, LifecycleStatus="ACTIVE"))
            await db.flush()
            for index in range(2):
                db.add(BookPage(Id=self.pages[index], BookId=self.book, PageNumber=index+1,
                                ImagePath=f"books/phase7/{index}.png", Width=600, Height=800, LifecycleStatus="ACTIVE"))
            await db.flush()
            for index in range(2):
                db.add(PageRevision(Id=self.revisions[index], PageId=self.pages[index], RevisionNo="1",
                                    VerificationStatus="VERIFIED", VerifiedText=approved_text, ContentHash="phase7-fixture"))
            await db.flush()
            for index in range(2):
                page = await db.get(BookPage, self.pages[index])
                page.CurrentVerifiedRevisionId = self.revisions[index]
                for position, token in enumerate(self.page_tokens):
                    db.add(PageRevisionWord(Id=self.words[index][position], PageRevisionId=self.revisions[index],
                                            WordIndex=position, LineIndex=0, Text=token, NormalizedText=token.lower(),
                                            BoundingBox=[0.1+position*step, 0.1, 0.75*step, 0.1]))
            # The real catalog now requires both per-page Admin safety sign-off
            # and a current book-level approval snapshot. Build exactly that
            # evidence in this disposable test schema rather than bypassing
            # production authorization or changing reading service behavior.
            approved_hash = hashlib.sha256(approved_text.encode("utf-8")).hexdigest()
            approval_time = datetime.now(timezone.utc)
            book = await db.get(Book, self.book)
            for index in range(2):
                page = await db.get(BookPage, self.pages[index])
                revision = await db.get(PageRevision, self.revisions[index])
                workflow_id = uuid4()
                revision.ProcessingMeta = {
                    "admin_ai_workflow": {
                        "workflow_id": str(workflow_id),
                        "candidate_hash": approved_hash,
                        "safety_input_hash": approved_hash,
                    }
                }
                workflow = AdminAiWorkflow(
                    Id=workflow_id, PageId=self.pages[index],
                    BookId=self.book, PageRevisionId=self.revisions[index],
                    ActorId=self.admin_actor, IdempotencyKey=uuid4(),
                    OriginalText=approved_text, InputText=approved_text,
                    ImagePath=f"books/phase7/{index}.png", Findings=[],
                    OriginalOcrHash=approved_hash, AdminInputHash=approved_hash,
                    CandidateText=approved_text, CandidateHash=approved_hash,
                    SafetyInputHash=approved_hash,
                    FinalApprovedTextHash=approved_hash,
                    Status="READY_FOR_ADMIN_REVIEW",
                    SafetyStatus="CONFIRMED", Suitability="SUITABLE",
                    SafetyConfirmedAt=approval_time, SafetyConfirmedBy=self.admin_actor,
                    OcrApprovedAt=approval_time, OcrApprovedBy=self.admin_actor,
                )
                workflow.SourceImageSha256 = hashlib.sha256(self.page_images[index]).hexdigest()
                bind_reviewed_fixture(book, page, revision, workflow, self.admin_actor)
                db.add(workflow)
            await db.flush()
            # Use the production snapshot builder so its fingerprint format
            # stays identical to the eligibility predicate (no test-only bypass).
            rows = await BookContentQualityRepository(db).book_assessment_rows(self.book)
            snapshot = BookContentQualityService._page_snapshot(rows)
            self.assertEqual(len(snapshot), 2)
            db.add(AuditLog(
                Id=uuid4(), ActorId=self.admin_actor,
                Action="book.children.approved", ResourceType="book",
                ResourceId=self.book, RequestId="phase7-disposable-fixture",
                Metadata={
                    "policy": BOOK_APPROVAL_POLICY_VERSION,
                    "page_snapshot": snapshot,
                },
            ))
            await db.commit()
        self.session_id = await self.new_session(UUID("44444444-4444-4444-8444-444444444444"))

    async def cleanup_schema(self):
        await self.engine.dispose()
        async with self.admin.begin() as connection:
            await connection.execute(text(f'DROP SCHEMA "{self.schema}" CASCADE'))
        await self.admin.dispose()

    async def new_session(self, session_id=None):
        session_id = session_id or uuid4()
        async with self.sessions() as db:
            db.add(ReadingSession(Id=session_id, ChildId=self.child, BookId=self.book,
                                 SelectedPageId=self.pages[0], SelectedPageRevisionId=self.revisions[0],
                                 StartPageId=self.pages[0], EndPageId=self.pages[1], CurrentPageId=self.pages[0],
                                 State="IN_PROGRESS", Mode="realtime"))
            await db.flush()
            for index in range(2):
                db.add(ReadingSessionPage(SessionId=session_id, PageId=self.pages[index],
                                         PageRevisionId=self.revisions[index], PageNumber=index+1,
                                         PageOrder=index, Status="IN_PROGRESS" if index == 0 else "PENDING"))
            await db.commit()
        return session_id

    def comparison(self, *, correct=False):
        return CompareReadingRequest(
            transcript="Bé mèo đọc" if correct else "Bé chó đọc",
            page_id=self.pages[0], page_revision_id=self.revisions[0], finalize=True,
            initial_assessment=[{"word_id": word, "status": "MISPRONUNCIATION" if index == 1 and not correct else "CORRECT"}
                                for index, word in enumerate(self.words[0])],
        )

    async def compare(self, payload=None, session_id=None):
        async with self.sessions() as db:
            return await ReadingComparisonService(db).compare(session_id or self.session_id, self.actor,
                                                               payload or self.comparison())

    def retry_payload(self, attempt=1, status="CONFIRMED"):
        return ReadingEventCreate(SessionId=self.session_id, PageId=self.pages[0], PageRevisionId=self.revisions[0],
                                  WordId=self.words[0][1], Type="WORD_RETRY", StartMs=0, Status=status,
                                  Metadata={"retry_attempt": attempt, "incorrect_retry_count": attempt if status == "FAILED" else attempt-1})

    async def save_retry(self, payload):
        async with self.sessions() as db:
            return await ReadingContentService(ReadingContentRepository(db)).create_reading_event(self.actor, payload)

    async def reports_and_events(self):
        async with self.sessions() as db:
            reports = list((await db.scalars(select(ReadingComparisonReport))).all())
            events = list((await db.scalars(select(ReadingEvent))).all())
            return reports, events

    async def test_original_page_route_rechecks_every_page_and_the_actor_after_storage(self):
        app = FastAPI()
        app.include_router(api_router)

        async def database():
            async with self.sessions() as db:
                yield db

        app.dependency_overrides[get_db] = database
        app.dependency_overrides[get_current_parent_id] = lambda: self.foreign_actor
        path = f"/books/catalog/{self.book}/pages/{self.pages[0]}/image"
        live = path + f"?revision_id={self.revisions[0]}"
        image = self.page_images[0]

        async def withdraw_second_page(*args, **kwargs):
            async with self.sessions.begin() as db:
                other = await db.get(PageRevision, self.revisions[1])
                other.VerifiedText = "Bản đã thay đổi."
            return image

        with patch("app.services.storage_service.download_object_async", new_callable=AsyncMock) as download:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://phase7.test",
            ) as client:
                self.assertEqual((await client.get(path)).status_code, 422)
                wrong = await client.get(path + f"?revision_id={self.revisions[1]}")
                self.assertEqual(wrong.status_code, 404)
                download.assert_not_awaited()
                download.return_value = image
                response = await client.get(live)
                self.assertEqual(response.status_code, 200, response.text[:80] if not response.is_success else "")
                self.assertEqual(response.content, image)
                self.assertEqual(response.headers["x-viread-page-revision"], str(self.revisions[0]))
                self.assertEqual(response.headers["x-viread-image-sha256"], hashlib.sha256(image).hexdigest())
                async with self.sessions.begin() as db:
                    profile = await db.get(Profile, self.foreign_actor)
                    profile.Active = 0
                self.assertEqual((await client.get(live)).status_code, 404)
                download.assert_awaited_once()
                app.dependency_overrides[get_current_parent_id] = lambda: self.actor
                download.side_effect = withdraw_second_page
                self.assertEqual((await client.get(live)).status_code, 404)
                self.assertEqual(download.await_count, 2)
                self.assertEqual((await client.get(live)).status_code, 404)
                self.assertEqual(download.await_count, 2)

    async def test_private_page_restricts_the_exact_image_to_the_active_family(self):
        from app.services.book_service import CatalogService
        from app.services.parent_private_book_service import ParentPrivateBookService

        path = f"private-books/{self.actor}/{self.book}/page-1.png"
        async with self.sessions.begin() as db:
            book = await db.get(Book, self.book)
            book.VisibilityScope, book.OwnerParentId = "PARENT_PRIVATE", self.actor
            page = await db.get(BookPage, self.pages[0])
            page.ImagePath = path
            rev = await db.get(PageRevision, self.revisions[0])
            rev.ProcessingMeta = {**rev.ProcessingMeta, "source_image_path": path}
        args = self.book, self.pages[0], self.revisions[0]
        with patch("app.services.storage_service.download_object_async", new_callable=AsyncMock,
                   return_value=self.page_images[0]) as download:
            async with self.sessions() as db:
                catalog = CatalogService(db)
                for other in (self.foreign_actor, self.admin_actor):
                    with self.assertRaises(HTTPException) as denied:
                        await catalog.reviewed_page_image(other, *args)
                    self.assertEqual(denied.exception.status_code, 404)
                download.assert_not_awaited()
                self.assertEqual(await catalog.reviewed_page_image(self.actor, *args),
                                 (self.page_images[0], "image/png"))
                async def retire_during_download():
                    async with self.sessions.begin() as writer:
                        other = await writer.get(PageRevision, self.revisions[1])
                        other.ProcessingMeta = {}

                loop = asyncio.get_running_loop()
                def read_while_retiring(*args, **kwargs):
                    # The older management route also reads committed originals.
                    asyncio.run_coroutine_threadsafe(retire_during_download(), loop).result(timeout=20)
                    return self.page_images[0]

                with patch("app.services.parent_private_book_service.download_object",
                           side_effect=read_while_retiring) as storage:
                    with self.assertRaises(HTTPException) as denied:
                        await ParentPrivateBookService(db).read_owner_page_image(
                            self.actor, self.book, self.pages[0], revision_id=self.revisions[0],
                        )
                    self.assertEqual(denied.exception.status_code, 404)
                    storage.assert_called_once()
                with self.assertRaises(HTTPException) as denied:
                    await catalog.reviewed_page_image(self.actor, *args)
                self.assertEqual(denied.exception.status_code, 404)
                download.assert_awaited_once()

    async def test_earlier_model_reading_is_not_independent_mastery_in_old_retries(self):
        """Older clients saved the example and the retry as separate events."""
        from datetime import timedelta
        from app.repositories.difficult_words_repository import DifficultWordsRepository
        from app.services.active_weak_words import load_unified_weak_word_attempts
        from app.services.difficult_words_service import DifficultWordsService
        from app.services.phoneme_garden_service import PhonemeGardenService
        from app.services.reading_assessment import ASSISTED_PRACTICE_VERSION

        other = await self.new_session()
        now = datetime.now(timezone.utc) - timedelta(seconds=30)

        def event(session_id, kind, seconds, *, index=1, status="CONFIRMED"):
            return ReadingEvent(
                Id=uuid4(), SessionId=session_id, PageId=self.pages[0], PageRevisionId=self.revisions[0],
                WordId=self.words[0][index], Type=kind, StartMs=0, Status=status,
                Metadata={"target_word": self.page_tokens[index], "retry_attempt": 1},
                CreatedAt=now + timedelta(seconds=seconds),
            )

        helped = event(self.session_id, "WORD_RETRY", 2)
        independent = event(other, "WORD_RETRY", 3)
        different_word = event(self.session_id, "WORD_RETRY", 3, index=2)
        unsuccessful = event(self.session_id, "WORD_RETRY", 1, status="FAILED")
        helped.Metadata = {"target_word": "mèo", "retry_attempt": 2}
        # Report practice references the original word, but is a separate activity.
        later_practice = event(self.session_id, "WORD_RETRY", 10)
        later_practice.Metadata = {
            "target_word": "mèo", "retry_attempt": 3, "practice_origin": "DIFFICULT_WORDS_REPORT",
        }
        async with self.sessions() as writer:
            writer.add_all([
                event(self.session_id, "READ_EXAMPLE", 0), unsuccessful, helped,
                independent, event(other, "READ_EXAMPLE", 5), different_word, later_practice,
            ])
            await writer.commit()

        async with self.sessions() as db:
            unified = await load_unified_weak_word_attempts(db, self.child, parent_id=self.actor)
            garden = await PhonemeGardenService(db)._load_all_phonics_attempts(
                parent_id=self.actor, child_id=self.child,
                sessions=[ReadingSession(Id=sid) for sid in (self.session_id, other)],
            )
            service = DifficultWordsService(DifficultWordsRepository(db), None, voice_provider=object())
            _, _, history = await service._load_merged_attempts(self.child, self.actor, storage_ready=False)
            for name, rows in (("review", unified), ("garden", garden)):
                with self.subTest(source=name):
                    self.assertEqual(
                        {
                            independent.Id: "CORRECT", different_word.Id: "CORRECT",
                            later_practice.Id: "CORRECT", unsuccessful.Id: "INCORRECT",
                        },
                        {row.Id: row.AssessmentStatus for row in rows},
                    )
            versions = {row.Id: row.AssessmentVersion for row in history}
            self.assertEqual(ASSISTED_PRACTICE_VERSION, versions[helped.Id])
            self.assertNotEqual(ASSISTED_PRACTICE_VERSION, versions[independent.Id])
            self.assertNotEqual(ASSISTED_PRACTICE_VERSION, versions[different_word.Id])
            self.assertNotEqual(ASSISTED_PRACTICE_VERSION, versions[later_practice.Id])
            self.assertNotEqual(ASSISTED_PRACTICE_VERSION, versions[unsuccessful.Id])

    async def test_reused_reader_queries_recheck_ownership_and_withdrawal(self):
        async with self.sessions() as db:
            content = ReadingContentRepository(db)
            comparisons = ReadingComparisonRepository(db)
            # A shared book may be readable by both parents. The child is not.
            first = await content.session_with_ownership_and_book(self.session_id, self.actor)
            second = await content.session_with_ownership_and_book(self.session_id, self.foreign_actor)
            self.assertIsNotNone(first)
            self.assertTrue(first[2])
            self.assertTrue(second is None or not second[2])
            pages = await content.session_pages_with_content(self.session_id)
            self.assertEqual(self.revisions, [rev.Id for _, _, rev in pages])
            self.assertIsNotNone(await comparisons.lock_session(self.session_id, actor_id=self.actor))
            await db.commit()

        async with self.sessions() as writer:
            revision = await writer.get(PageRevision, self.revisions[1])
            revision.VerificationStatus = "DRAFT"
            await writer.commit()

        async with self.sessions() as db:
            content = ReadingContentRepository(db)
            comparisons = ReadingComparisonRepository(db)
            pages = await content.session_pages_with_content(self.session_id)
            self.assertIsNone(pages[1][2])
            self.assertIsNone(await content.session_with_ownership_and_book(self.session_id, self.actor))
            self.assertIsNone(await comparisons.lock_session(self.session_id, actor_id=self.actor))

    async def test_unclear_microphone_never_creates_a_practice_word_or_penalty_on_replay(self):
        def comparison(statuses):
            return CompareReadingRequest(
                transcript="Bé chó đọc", page_id=self.pages[0],
                page_revision_id=self.revisions[0], finalize=True,
                initial_assessment=[
                    {"word_id": word_id, "status": mark}
                    for word_id, mark in zip(self.words[0], statuses)
                ],
            )

        unclear_middle = comparison(["CORRECT", "UNCERTAIN", "CORRECT"])
        await self.compare(unclear_middle)
        await self.compare(unclear_middle)
        silent_session = await self.new_session()
        await self.compare(comparison(["UNCERTAIN"] * 3), session_id=silent_session)

        async with self.sessions() as db:
            rows = (await db.scalars(select(LearningSkillEvidence))).all()
            self.assertEqual(2, len(rows))
            self.assertEqual({"phonics_decoding", "reading_fluency"}, {row.SkillKey for row in rows})
            self.assertEqual(1, len({row.SourceRecordId for row in rows}))
            for row in rows:
                self.assertEqual(self.child, row.ChildId)
                self.assertEqual(self.actor, row.ParentId)
                self.assertEqual(1, row.ScoreNormalized)
                self.assertEqual([], row.PracticeWords)
                if row.SkillKey == "phonics_decoding":
                    self.assertEqual({"correct_words": 2, "reached_words": 2}, row.MetadataJson)

            # The garden combines two loaders. Neither a listen button nor an
            # uncertain substitution should leak back in through the second loader.
            for kind, status in (("READ_EXAMPLE", "CONFIRMED"), ("SUBSTITUTION", "UNCERTAIN")):
                db.add(ReadingEvent(
                    SessionId=silent_session, PageId=self.pages[0], PageRevisionId=self.revisions[0],
                    WordId=self.words[0][1], Type=kind, Status=status, StartMs=0,
                ))
            await db.commit()
            session_rows = (await db.scalars(select(ReadingSession))).all()
            garden = await PhonemeGardenService(db)._load_all_phonics_attempts(
                parent_id=self.actor, child_id=self.child, sessions=list(session_rows),
            )
            self.assertEqual(
                [("bé", "CORRECT"), ("đọc", "CORRECT")],
                sorted((attempt.NormalizedWord, attempt.AssessmentStatus) for attempt in garden),
            )

    async def test_twenty_simultaneous_finalizations_persist_one_immutable_snapshot(self):
        results = await asyncio.gather(*(self.compare() for _ in range(20)))
        self.assertEqual(len({row.report_id for row in results}), 1)
        reports, events = await self.reports_and_events()
        self.assertEqual(len(reports), 1)
        self.assertEqual(reports[0].Transcript, "Bé chó đọc")
        self.assertEqual(aggregate_assessment(self.session_id, reports, events)["assessment"].first_pass_incorrect, 1)

    async def test_conflicting_finalizations_have_one_winner_and_one_conflict(self):
        results = await asyncio.gather(self.compare(), self.compare(self.comparison(correct=True)), return_exceptions=True)
        errors = [value for value in results if isinstance(value, Exception)]
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], HTTPException)
        self.assertEqual(errors[0].status_code, 409)
        reports, _ = await self.reports_and_events()
        self.assertEqual(len(reports), 1)
        winning = next(value for value in results if not isinstance(value, Exception))
        self.assertEqual(reports[0].Transcript, winning.transcript)

    async def test_parallel_retry_replays_are_counted_once_and_do_not_improve_first_pass(self):
        await self.compare()
        results = await asyncio.gather(*(self.save_retry(self.retry_payload()) for _ in range(10)))
        self.assertEqual(len({event.Id for event in results}), 1)
        reports, events = await self.reports_and_events()
        self.assertEqual(len(events), 1)
        assessed = aggregate_assessment(self.session_id, reports, events)
        self.assertEqual(assessed["score"], 67)
        self.assertEqual(assessed["assessment"].first_pass_incorrect, 1)
        self.assertEqual(assessed["assessment"].self_corrected_words, 1)
        self.assertEqual(assessed["assessment"].retry_attempts, 1)

    async def test_simultaneous_third_failure_does_not_create_a_fourth_attempt(self):
        await self.compare()
        for attempt in (1, 2):
            await self.save_retry(self.retry_payload(attempt, "FAILED"))
        results = await asyncio.gather(*(self.save_retry(self.retry_payload(3, "FAILED")) for _ in range(10)))
        self.assertEqual(len({event.Id for event in results}), 1)
        with self.assertRaises(HTTPException) as caught:
            await self.save_retry(self.retry_payload(4, "FAILED"))
        self.assertEqual(caught.exception.status_code, 409)
        reports, events = await self.reports_and_events()
        self.assertEqual(len(events), 3)
        assessed = aggregate_assessment(self.session_id, reports, events)["assessment"]
        self.assertEqual(assessed.retry_attempts, 3)
        self.assertEqual(assessed.skipped_after_retry_limit, 1)

    async def test_stale_identity_map_cannot_write_retry_after_another_client_finishes(self):
        await self.compare()
        async with self.sessions() as stale_db:
            stale_repository = ReadingContentRepository(stale_db)
            stale = await stale_repository.session(self.session_id)
            self.assertEqual(stale.State, "IN_PROGRESS")
            async with self.sessions() as other_db:
                await ReadingContentService(ReadingContentRepository(other_db)).finish_session(self.session_id, self.actor)
            with self.assertRaises(HTTPException) as caught:
                await ReadingContentService(stale_repository).create_reading_event(self.actor, self.retry_payload())
            self.assertEqual(caught.exception.status_code, 409)
        self.assertEqual((await self.reports_and_events())[1], [])

    async def test_committed_retry_response_can_be_replayed_after_session_finish(self):
        await self.compare()
        event = await self.save_retry(self.retry_payload())
        async with self.sessions() as db:
            await ReadingContentService(ReadingContentRepository(db)).finish_session(self.session_id, self.actor)
        replay = await self.save_retry(self.retry_payload())
        self.assertEqual(event.Id, replay.Id)
        self.assertEqual(len((await self.reports_and_events())[1]), 1)

    async def test_parallel_navigation_completes_the_previous_page_once(self):
        async def navigate():
            async with self.sessions() as db:
                return await ReadingContentService(ReadingContentRepository(db)).navigate_session_page(
                    self.session_id, self.actor, ReadingPageNavigationCreate(target_page_id=self.pages[1]))
        results = await asyncio.gather(*(navigate() for _ in range(10)))
        self.assertTrue(all(result.current_page_id == self.pages[1] and result.completed_pages == 1 for result in results))
        async with self.sessions() as db:
            rows = list((await db.scalars(select(ReadingSessionPage).where(ReadingSessionPage.SessionId == self.session_id))).all())
            self.assertEqual(len(rows), 2)
            self.assertEqual(sum(row.Status == "COMPLETED" for row in rows), 1)

    async def test_real_api_database_load_at_one_five_ten_twenty_sessions(self):
        app = FastAPI()
        app.include_router(api_router)
        async def database():
            async with self.sessions() as db:
                yield db
        app.dependency_overrides[get_db] = database
        app.dependency_overrides[get_current_parent_id] = lambda: self.actor
        metrics = []
        try:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://phase7.test") as client:
                # Ownership is still checked by the real service and database.
                app.dependency_overrides[get_current_parent_id] = lambda: self.foreign_actor
                denied = await client.post(f"/reading/sessions/{self.session_id}/compare", json=self.comparison().model_dump(mode="json"))
                self.assertIn(denied.status_code, (403, 404))
                app.dependency_overrides[get_current_parent_id] = lambda: self.actor
                for concurrency in (1, 5, 10, 20):
                    ids = [await self.new_session() for _ in range(concurrency)]
                    samples = []
                    async def request(session_id):
                        started = time.perf_counter()
                        response = await client.post(f"/reading/sessions/{session_id}/compare", json=self.comparison().model_dump(mode="json"))
                        samples.append((time.perf_counter()-started)*1000)
                        self.assertEqual(response.status_code, 200, response.text)
                        self.assertEqual(response.json()["summary"]["initial_assessment"][1]["status"], "MISPRONUNCIATION")
                    for _ in range(3):
                        await asyncio.gather(*(request(session_id) for session_id in ids))
                    ordered = sorted(samples)
                    # Measure memory separately: tracing allocations inside the
                    # timed batch distorts SQLAlchemy/asyncio latency severely.
                    tracemalloc.start()
                    try:
                        memory_response = await client.post(f"/reading/sessions/{ids[0]}/compare", json=self.comparison().model_dump(mode="json"))
                        self.assertEqual(memory_response.status_code, 200)
                        current, peak = tracemalloc.get_traced_memory()
                    finally:
                        tracemalloc.stop()
                    metrics.append({"sessions": concurrency, "requests": len(samples), "errors": 0,
                                    "p50_ms": median(ordered), "p95_ms": ordered[ceil(len(ordered)*0.95)-1],
                                    "memory_sample_requests": 1, "python_heap_bytes": current, "python_heap_peak_bytes": peak})
                async with self.sessions() as db:
                    count = await db.scalar(select(func.count()).select_from(ReadingComparisonReport))
                    self.assertEqual(count, 36)
            target = os.getenv("VIREAD_PHASE7_METRICS_PATH")
            if target:
                Path(target).write_text(json.dumps({"scope": "real FastAPI routes + PostgreSQL 17; synthetic auth identity; ASGI in-process; no provider/audio/storage/network HTTP latency", "measurements": metrics}, indent=2), encoding="utf-8")
        finally:
            tracemalloc.stop()
