"""Comprehensive unit & HTTP tests for ViRead difficult words & word practice."""
from __future__ import annotations

import os
import unittest
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import UUID, uuid4

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from sqlalchemy.dialects import postgresql

from app.api.deps import get_current_parent_id, get_db
from app.api.routes.system import router as system_router
from app.models.difficult_word_practice import DifficultWordPracticeAttempt
from app.providers.elevenlabs_voice_provider import Transcription, VoiceProviderError
from app.repositories.difficult_words_repository import DifficultWordsRepository
from app.schemas.difficult_words import (
    DifficultWordPracticeCompleteRequest,
    DifficultWordPracticeStartRequest,
)
from app.services.difficult_words_service import (
    DifficultWordsService,
    classify_practice_transcript,
    compute_word_practice_progress,
    normalize_vietnamese_practice_word,
)
from app.services.reading_assessment import aggregate_assessment
from app.services.voice_orchestrator import VoiceOrchestrator, VoicePolicyContext

BOOK_1 = UUID("33333333-3333-4333-8333-333333333331")
ACTOR = UUID("11111111-1111-4111-8111-111111111111")
OTHER_PARENT = UUID("99999999-9999-4999-8999-999999999999")
CHILD_A = UUID("22222222-2222-4222-8222-222222222222")
CHILD_B = UUID("22222222-2222-4222-8222-333333333333")
SESSION_1 = UUID("44444444-4444-4444-8444-444444444444")
PAGE_1 = UUID("55555555-5555-4555-8555-555555555555")
REV_1 = UUID("66666666-6666-4666-8666-666666666666")
WORD_1 = UUID("77777777-7777-4777-8777-777777777771")
WORD_2 = UUID("77777777-7777-4777-8777-777777777772")
WORD_3 = UUID("77777777-7777-4777-8777-777777777773")
NOW = datetime(2026, 11, 18, 2, 0, tzinfo=timezone.utc)


def make_access(role: str = "parent", owned_children: set[UUID] | None = None):
    owned = owned_children if owned_children is not None else {CHILD_A}
    access = MagicMock()

    async def require_child(child_id: UUID, actor_id: UUID):
        if role != "parent":
            raise HTTPException(status_code=403, detail="Access denied")
        if actor_id != ACTOR or child_id not in owned:
            raise HTTPException(status_code=404, detail="Resource not found")

    access.require_child = AsyncMock(side_effect=require_child)
    return access


class InMemoryPracticeRepo:
    async def lock_practice_request(self, child_id, request_id):
        pass

    def __init__(self, storage_ready: bool = True):
        self.storage_ready = storage_ready
        self.sessions_rows = []
        self.reports_rows = []
        self.event_rows = []
        self.books_map = {}
        self.pages_map = {}
        self.rev_words_map = {}
        self.saved_report_row = None
        self.attempts: list[DifficultWordPracticeAttempt] = []
        self.retry_events = []

    async def is_practice_storage_ready(self) -> bool:
        return self.storage_ready

    async def saved_progress_report(self, child_id, period_start, period_end, actor_id):
        return self.saved_report_row

    async def reading_sessions(self, child_id, actor_id, since, until_exclusive):
        return [r for r in self.sessions_rows if r.ChildId == child_id]

    async def comparison_reports(self, child_id, actor_id, since, until_exclusive):
        return list(self.reports_rows)

    async def reading_events_with_words(self, child_id, actor_id, since, until_exclusive):
        return list(self.event_rows)

    async def books_by_ids(self, book_ids):
        return {bid: self.books_map[bid] for bid in book_ids if bid in self.books_map}

    async def pages_and_revision_words(self, page_ids, revision_ids):
        pages = {pid: self.pages_map[pid] for pid in page_ids if pid in self.pages_map}
        words = {rid: self.rev_words_map[rid] for rid in revision_ids if rid in self.rev_words_map}
        return pages, words

    async def list_retry_events_for_child(self, child_id, actor_id, *, limit=2000):
        return list(reversed(self.retry_events))[:limit]

    async def find_retry_event_by_request(self, child_id, actor_id, normalized_word, completion_request_id):
        req_str = str(completion_request_id)
        for ev in self.retry_events:
            meta = ev.Metadata if isinstance(ev.Metadata, dict) else {}
            if meta.get("completion_request_id") == req_str:
                return ev
        return None

    async def resolve_retry_target(
        self,
        child_id,
        actor_id,
        *,
        session_id=None,
        page_id=None,
        page_revision_id=None,
        word_id=None,
    ):
        sess = next(
            (s for s in self.sessions_rows if s.ChildId == child_id and (session_id is None or s.Id == session_id)),
            None,
        )
        if sess is None:
            return None
        pid = page_id or (self.reports_rows[0].PageId if self.reports_rows else None)
        rid = page_revision_id or (self.reports_rows[0].PageRevisionId if self.reports_rows else None)
        if pid is None or rid is None:
            return None
        return (sess.Id, pid, rid, word_id)

    async def existing_word_retry_stats(self, session_id, page_id, page_revision_id, word_id):
        matching = [
            ev
            for ev in self.retry_events
            if ev.SessionId == session_id
            and ev.PageId == page_id
            and ev.PageRevisionId == page_revision_id
            and (word_id is None or ev.WordId == word_id)
        ]
        max_att = max(
            (
                ev.Metadata.get("retry_attempt", 0)
                for ev in matching
                if isinstance(ev.Metadata, dict) and isinstance(ev.Metadata.get("retry_attempt"), int)
            ),
            default=0,
        )
        inc = sum(1 for ev in matching if ev.Status == "FAILED")
        return max_att + 1, inc

    async def create_retry_event(self, event):
        if event.Id is None:
            event.Id = uuid4()
        self.retry_events.append(event)
        return event

    async def list_practice_attempts(
        self, child_id, actor_id, *, normalized_word=None, limit=1000
    ):
        rows = [
            a
            for a in self.attempts
            if a.ChildId == child_id
            and a.ParentId == actor_id
            and (normalized_word is None or a.NormalizedWord == normalized_word)
        ]
        rows.sort(key=lambda a: (a.StartedAt, a.AttemptNumber), reverse=True)
        return rows[:limit]

    async def find_practice_attempt_by_request(
        self, child_id, actor_id, normalized_word, request_id
    ):
        for a in self.attempts:
            if (
                a.ChildId == child_id
                and a.ParentId == actor_id
                and a.NormalizedWord == normalized_word
                and a.RequestId == request_id
            ):
                return a
        return None

    async def get_practice_attempt(self, child_id, attempt_id, actor_id):
        for a in self.attempts:
            if a.Id == attempt_id and a.ChildId == child_id and a.ParentId == actor_id:
                return a
        return None

    async def next_attempt_number(self, child_id, normalized_word) -> int:
        nums = [
            a.AttemptNumber
            for a in self.attempts
            if a.ChildId == child_id and a.NormalizedWord == normalized_word
        ]
        return max(nums, default=0) + 1

    async def create_practice_attempt(self, attempt: DifficultWordPracticeAttempt):
        if attempt.Id is None:
            attempt.Id = uuid4()
        self.attempts.append(attempt)
        return attempt

    async def save_practice_attempt(self, attempt: DifficultWordPracticeAttempt):
        return attempt


class VietnameseNormalizationTests(unittest.TestCase):
    def test_incomplete_matching_phrase_is_uncertain_and_keeps_vietnamese_tones(self):
        for fragment in ("lung", "linh", "lung [tiếng nhạc]"):
            with self.subTest(fragment=fragment):
                self.assertEqual(classify_practice_transcript("lung linh", fragment), "UNCERTAIN")
        self.assertEqual(classify_practice_transcript("lung linh", "lưng linh"), "INCORRECT")
        self.assertEqual(classify_practice_transcript("lung linh", "lung linh"), "CORRECT")

    def test_preserves_tones_and_d_and_compound_words(self):
        self.assertEqual(normalize_vietnamese_practice_word("Mèo!"), "mèo")
        self.assertNotEqual(
            normalize_vietnamese_practice_word("mèo"),
            normalize_vietnamese_practice_word("meo"),
        )
        self.assertNotEqual(
            normalize_vietnamese_practice_word("đường"),
            normalize_vietnamese_practice_word("dường"),
        )
        self.assertEqual(
            normalize_vietnamese_practice_word("  Khu Vườn, "),
            "khu vườn",
        )

    def test_classify_transcript_cases(self):
        self.assertEqual(classify_practice_transcript("mèo", "con mèo"), "CORRECT")
        self.assertEqual(classify_practice_transcript("khu vườn", "khu vườn nhỏ"), "CORRECT")
        self.assertEqual(classify_practice_transcript("mèo", "mẹo"), "INCORRECT")
        self.assertEqual(classify_practice_transcript("đường", "dường"), "INCORRECT")
        self.assertEqual(classify_practice_transcript("có", "cò"), "INCORRECT")
        self.assertEqual(classify_practice_transcript("có", "Có."), "CORRECT")
        self.assertEqual(classify_practice_transcript("có", "[tiếng đập]"), "NO_CLEAR_AUDIO")
        self.assertEqual(classify_practice_transcript("có", "có [tiếng đập]"), "CORRECT")
        self.assertEqual(classify_practice_transcript("dạy", "Dạy. Dạy. Dạy. Dạy. Dạy."), "CORRECT")
        self.assertEqual(classify_practice_transcript("mèo", "   "), "NO_CLEAR_AUDIO")
        self.assertEqual(
            classify_practice_transcript("mèo", "một hai ba bốn năm sáu"),
            "UNCERTAIN",
        )


class DifficultWordsAggregationAndPracticeTests(unittest.IsolatedAsyncioTestCase):
    def _sample_evidence(self):
        final_summary = {
            "assessment_version": 1,
            "initial_assessment": [
                {
                    "word_id": str(WORD_1),
                    "word_index": 0,
                    "text": "Mèo",
                    "status": "MISPRONUNCIATION",
                },
                {
                    "word_id": str(WORD_2),
                    "word_index": 1,
                    "text": "ngập",
                    "status": "OMISSION",
                },
                {
                    "word_id": str(WORD_3),
                    "word_index": 2,
                    "text": "xanh",
                    "status": "CORRECT",
                },
            ],
        }
        report = SimpleNamespace(
            SessionId=SESSION_1,
            PageId=PAGE_1,
            PageRevisionId=REV_1,
            CreatedAt=NOW - timedelta(hours=2),
            Transcript="xanh",
            Alignment=[],
            Summary=final_summary,
        )
        # Duplicate OMISSION event for WORD_2 should deduplicate against initial_assessment,
        # while REPETITION on WORD_1 adds distinct repetition difficulty signal.
        events = [
            (
                SimpleNamespace(
                    Id=uuid4(),
                    SessionId=SESSION_1,
                    PageId=PAGE_1,
                    PageRevisionId=REV_1,
                    WordId=WORD_2,
                    Type="OMISSION",
                    Status="CONFIRMED",
                    Metadata={},
                    CreatedAt=NOW - timedelta(hours=1),
                ),
                "ngập",
            ),
            (
                SimpleNamespace(
                    Id=uuid4(),
                    SessionId=SESSION_1,
                    PageId=PAGE_1,
                    PageRevisionId=REV_1,
                    WordId=WORD_1,
                    Type="REPETITION",
                    Status="DETECTED",
                    Metadata={},
                    CreatedAt=NOW - timedelta(hours=1),
                ),
                "Mèo",
            ),
            (
                SimpleNamespace(
                    Id=uuid4(),
                    SessionId=SESSION_1,
                    PageId=PAGE_1,
                    PageRevisionId=REV_1,
                    WordId=WORD_3,
                    Type="LONG_PAUSE",
                    Status="IGNORED_BY_GATE",
                    Metadata={},
                    CreatedAt=NOW - timedelta(hours=1),
                ),
                "xanh",
            ),
        ]
        session = SimpleNamespace(
            Id=SESSION_1,
            ChildId=CHILD_A,
            BookId=BOOK_1,
            StartedAt=NOW - timedelta(hours=3),
        )
        return session, report, events

    async def test_aggregates_real_words_provenance_and_context_without_mock_data(self):
        repo = InMemoryPracticeRepo()
        session, report, events = self._sample_evidence()
        repo.sessions_rows = [session]
        repo.reports_rows = [report]
        repo.event_rows = events
        repo.books_map = {
            BOOK_1: SimpleNamespace(
                Id=BOOK_1, Title="Chào ngày mới", Author="Minh Anh", MinGrade=1, MaxGrade=1,
                VisibilityScope="CATALOG",
            )
        }
        repo.pages_map = {
            PAGE_1: SimpleNamespace(Id=PAGE_1, BookId=BOOK_1, PageNumber=2)
        }
        repo.rev_words_map = {
            REV_1: [
                SimpleNamespace(Id=WORD_1, WordIndex=0, Text="Mèo"),
                SimpleNamespace(Id=WORD_2, WordIndex=1, Text="ngập"),
                SimpleNamespace(Id=WORD_3, WordIndex=2, Text="xanh"),
            ]
        }

        service = DifficultWordsService(repo, make_access(), voice_provider=MagicMock())
        words = await service.list_difficult_words(CHILD_A, ACTOR)

        by_norm = {w.normalized_word: w for w in words}
        self.assertEqual(set(by_norm.keys()), {"mèo", "ngập"})
        self.assertEqual(by_norm["mèo"].mispronunciation_count, 1)
        self.assertEqual(by_norm["mèo"].repetition_count, 1)
        self.assertEqual(by_norm["mèo"].difficulty_score, 3.5)
        self.assertEqual(by_norm["ngập"].omission_count, 1)  # deduplicated
        self.assertEqual(by_norm["ngập"].difficulty_score, 2.0)
        self.assertEqual(words[0].normalized_word, "mèo")  # highest difficulty first
        self.assertTrue(len(by_norm["mèo"].sources) >= 1)
        self.assertEqual(by_norm["mèo"].sources[0].book_title, "Chào ngày mới")
        self.assertEqual(by_norm["mèo"].sources[0].page_number, 2)
        self.assertEqual(by_norm["mèo"].sources[0].context_phrase, "Mèo ngập xanh")
        self.assertEqual(by_norm["mèo"].sources[0].visibility_scope, "CATALOG")

    async def test_practice_preserves_private_and_unknown_book_visibility(self):
        for scope in ("PARENT_PRIVATE", None):
            with self.subTest(scope=scope):
                repo = InMemoryPracticeRepo()
                session, report, events = self._sample_evidence()
                repo.sessions_rows = [session]
                repo.reports_rows = [report]
                repo.event_rows = events
                repo.books_map = {BOOK_1: SimpleNamespace(Id=BOOK_1, VisibilityScope=scope)}
                service = DifficultWordsService(repo, make_access(), voice_provider=MagicMock())
                words = await service.list_difficult_words(CHILD_A, ACTOR)
                self.assertEqual(words[0].sources[0].visibility_scope, scope)

    async def test_ownership_prevents_cross_child_and_non_parent_access(self):
        repo = InMemoryPracticeRepo()
        session, report, events = self._sample_evidence()
        repo.sessions_rows = [session]
        repo.reports_rows = [report]
        repo.event_rows = events

        service = DifficultWordsService(repo, make_access("parent", {CHILD_A}), voice_provider=MagicMock())
        with self.assertRaises(HTTPException) as foreign_exc:
            await service.list_difficult_words(CHILD_B, ACTOR)
        self.assertEqual(foreign_exc.exception.status_code, 404)

        admin_service = DifficultWordsService(repo, make_access("admin", {CHILD_A}), voice_provider=MagicMock())
        with self.assertRaises(HTTPException) as role_exc:
            await admin_service.list_difficult_words(CHILD_A, ACTOR)
        self.assertEqual(role_exc.exception.status_code, 403)

    async def test_unclear_audio_never_writes_a_mastery_or_phonics_score(self):
        from unittest.mock import patch
        from app.services.reading_skill_evidence import emit_difficult_word_skill_evidence

        db = AsyncMock()
        with (patch("app.services.reading_skill_evidence._extract_async_session", return_value=db),
              patch("app.services.reading_skill_evidence.record_skill_evidence_safe", new_callable=AsyncMock) as record):
            for status in ("UNCERTAIN", "NO_CLEAR_AUDIO", "ENGINE_ERROR"):
                await emit_difficult_word_skill_evidence(
                    db, child_id=CHILD_A, parent_id=ACTOR, record_id=uuid4(), normalized_word="ngọn",
                    assessment_status=status,
                )
            record.assert_not_awaited()
            db.commit.assert_not_awaited()
            await emit_difficult_word_skill_evidence(
                db, child_id=CHILD_A, parent_id=ACTOR, record_id=uuid4(), normalized_word="ngọn",
                assessment_status="CORRECT",
            )
            self.assertEqual(record.await_count, 2)

    async def test_modelled_practice_never_retires_a_word_or_creates_independent_evidence(self):
        from unittest.mock import patch
        from app.services.active_weak_words import is_word_mastered_across_contexts

        for storage_ready in (True, False):
            with self.subTest(storage_ready=storage_ready):
                repo = InMemoryPracticeRepo(storage_ready=storage_ready)
                session, report, events = self._sample_evidence()
                repo.sessions_rows, repo.reports_rows, repo.event_rows = [session], [report], events
                service = DifficultWordsService(repo, make_access(), voice_provider=MagicMock())
                kwargs = dict(normalized_word="có", display_text="có", browser_transcript="có",
                              audio_quality_status="BROWSER_WASM_VERIFIED", include_next_recommended=False,
                              session_id=SESSION_1, page_id=PAGE_1, page_revision_id=REV_1, word_id=WORD_1)
                with patch("app.services.reading_skill_evidence.emit_difficult_word_skill_evidence",
                           new_callable=AsyncMock) as emit:
                    for i in range(2):
                        request_id = uuid4()
                        result = await service.evaluate_word_direct(
                            CHILD_A, ACTOR, request_id=request_id, assisted=True, **kwargs,
                        )
                        self.assertEqual(result.assessment_status, "CORRECT")
                        self.assertEqual(result.assessment_version, 3)
                        self.assertFalse(result.resolved_in_session)
                        self.assertNotEqual(result.word_progress.practice_status, "COMPLETED")
                        self.assertEqual(result.word_progress.practice_correct_count, 0)
                        self.assertEqual(result.word_progress.practice_assisted_count, i + 1)
                        self.assertEqual(result.word_progress.consecutive_correct_count, 0)
                        self.assertEqual(repo.retry_events[-1].Metadata["resolution_status"], "ASSISTED")
                        self.assertIs(repo.retry_events[-1].Metadata.get("assisted"), True)
                        replay = await service.evaluate_word_direct(CHILD_A, ACTOR, request_id=request_id, **kwargs)
                        self.assertEqual(replay.attempt_id, result.attempt_id)
                        self.assertEqual(replay.assessment_version, 3)
                        self.assertFalse(replay.resolved_in_session)
                        self.assertEqual(len(repo.retry_events), i + 1)
                    emit.assert_not_awaited()
                    history = await service.practice_history(CHILD_A, ACTOR, normalized_word="có")
                    self.assertEqual([row.assessment_version for row in history.items], [3, 3])
                    self.assertFalse(is_word_mastered_across_contexts(repo.attempts))
                    independent = await service.evaluate_word_direct(CHILD_A, ACTOR, request_id=uuid4(), **kwargs)
                    self.assertEqual(independent.word_progress.practice_status, "COMPLETED")
                    self.assertEqual(independent.word_progress.practice_correct_count, 1)
                    self.assertEqual(independent.word_progress.practice_assisted_count, 2)
                    emit.assert_awaited_once()

    async def test_start_then_evaluate_keeps_a_modelled_match_out_of_independent_mastery(self):
        repo = InMemoryPracticeRepo()
        voice = MagicMock()
        voice.transcribe = AsyncMock(return_value=Transcription(
            text="mèo", language_code="vi", language_probability=0.99,
            words=[{"text": "mèo", "start": 0, "end": 0.5, "logprob": -0.1}],
        ))
        service = DifficultWordsService(repo, make_access(), voice_provider=voice)
        started = await service.start_attempt(
            CHILD_A, ACTOR, DifficultWordPracticeStartRequest(request_id=uuid4(), normalized_word="mèo", display_text="Mèo")
        )
        result = await service.evaluate_audio_attempt(
            CHILD_A, started.attempt_id, ACTOR, completion_request_id=uuid4(), assisted=True,
            audio_bytes=b"audio", filename="p.webm", content_type="audio/webm",
        )
        self.assertEqual(result.assessment_status, "CORRECT")
        self.assertEqual(result.assessment_version, 3)
        self.assertEqual(result.word_progress.practice_assisted_count, 1)
        self.assertEqual(result.word_progress.practice_status, "IN_PROGRESS")

    async def test_practice_mastery_succeeds_on_one_clear_read_and_never_penalizes_uncertain(self):
        repo = InMemoryPracticeRepo()
        session, report, events = self._sample_evidence()
        repo.sessions_rows = [session]
        repo.reports_rows = [report]
        repo.event_rows = events

        voice = MagicMock()
        voice.transcribe = AsyncMock(
            side_effect=[
                # Attempt 1: clear CORRECT read -> immediate COMPLETED!
                Transcription(text="mèo", language_code="vie", language_probability=0.95, words=[{"text": "mèo", "start": 0.0, "end": 0.4, "logprob": -0.1}]),
                # Attempt 2 on "ngập": INCORRECT -> NEEDS_MORE_PRACTICE (streak 0)
                Transcription(text="ngáp", language_code="vie", language_probability=0.95, words=[{"text": "ngáp", "start": 0.0, "end": 0.4, "logprob": -0.1}]),
                # Attempt 3 (ambient non-speech tag "[tiếng đập]") -> NO_CLEAR_AUDIO
                Transcription(text="[tiếng đập]", language_code="vie", language_probability=0.9, words=[]),
                # Attempt 4 on "ngập": clear CORRECT -> COMPLETED!
                Transcription(text="ngập", language_code="vie", language_probability=0.95, words=[{"text": "ngập", "start": 0.0, "end": 0.4, "logprob": -0.1}]),
            ]
        )

        service = DifficultWordsService(repo, make_access(), voice_provider=voice)

        # Snapshot initial first-pass assessment BEFORE any practice
        before_assessment = aggregate_assessment(SESSION_1, [report], [])["assessment"]

        # 1. Start + single clear read completes word immediately (required_consecutive_correct == 1)
        req1 = uuid4()
        a1 = await service.start_attempt(
            CHILD_A, ACTOR, DifficultWordPracticeStartRequest(request_id=req1, normalized_word="mèo", display_text="Mèo", evidence_word_ids=[WORD_1])
        )
        a1_dup = await service.start_attempt(
            CHILD_A, ACTOR, DifficultWordPracticeStartRequest(request_id=req1, normalized_word="mèo", display_text="Mèo")
        )
        self.assertEqual(a1.attempt_id, a1_dup.attempt_id)

        comp1 = uuid4()
        r1 = await service.evaluate_audio_attempt(
            CHILD_A, a1.attempt_id, ACTOR,
            completion_request_id=comp1, audio_bytes=b"webm-audio-1", filename="p.webm", content_type="audio/webm", audio_duration_ms=900,
        )
        self.assertEqual(r1.assessment_status, "CORRECT")
        self.assertEqual(r1.word_progress.practice_status, "COMPLETED")
        self.assertEqual(r1.word_progress.consecutive_correct_count, 1)
        self.assertEqual(r1.word_progress.required_consecutive_correct, 1)
        self.assertEqual(r1.next_recommended_word, "ngập")

        # Duplicate completion idempotency returns same result; conflicting completion raises 409
        r1_dup = await service.evaluate_audio_attempt(
            CHILD_A, a1.attempt_id, ACTOR,
            completion_request_id=comp1, audio_bytes=b"webm-audio-1", filename="p.webm", content_type="audio/webm",
        )
        self.assertEqual(r1_dup.attempt_id, r1.attempt_id)
        with self.assertRaises(HTTPException) as conflict:
            await service.complete_attempt(
                CHILD_A, a1.attempt_id, ACTOR,
                DifficultWordPracticeCompleteRequest(
                    completion_request_id=uuid4(),
                    assessment_status="INCORRECT",
                    recognition_source="SERVER_STT",
                ),
            )
        self.assertEqual(conflict.exception.status_code, 409)

        # 2. Incorrect -> NEEDS_MORE_PRACTICE
        r2 = await service.evaluate_word_direct(
            CHILD_A, ACTOR,
            request_id=uuid4(),
            normalized_word="ngập",
            display_text="ngập",
            audio_bytes=b"webm-audio-2",
            filename="p.webm",
            content_type="audio/webm",
            session_id=SESSION_1,
            page_id=PAGE_1,
            page_revision_id=REV_1,
            word_id=WORD_2,
        )
        self.assertEqual(r2.assessment_status, "INCORRECT")
        self.assertEqual(r2.word_progress.consecutive_correct_count, 0)
        self.assertEqual(r2.word_progress.practice_status, "NEEDS_MORE_PRACTICE")

        # 3. Ambient non-speech tag "[tiếng đập]" -> NO_CLEAR_AUDIO (never INCORRECT!)
        r3 = await service.evaluate_word_direct(
            CHILD_A, ACTOR,
            request_id=uuid4(),
            normalized_word="ngập",
            display_text="ngập",
            audio_bytes=b"webm-noise",
            filename="p.webm",
            content_type="audio/webm",
        )
        self.assertEqual(r3.assessment_status, "NO_CLEAR_AUDIO")
        self.assertEqual(r3.word_progress.practice_incorrect_count, 1)

        # 4. Silence gate -> NO_CLEAR_AUDIO preserves existing attempts without penalty
        a4 = await service.start_attempt(
            CHILD_A, ACTOR, DifficultWordPracticeStartRequest(request_id=uuid4(), normalized_word="mèo", display_text="Mèo")
        )
        r4 = await service.evaluate_audio_attempt(
            CHILD_A, a4.attempt_id, ACTOR,
            completion_request_id=uuid4(), audio_bytes=b"webm-silence", filename="p.webm", content_type="audio/webm",
            audio_quality_status="SILENCE",
        )
        self.assertEqual(r4.assessment_status, "NO_CLEAR_AUDIO")
        self.assertEqual(r4.recognition_source, "AUDIO_QUALITY_GATE")
        self.assertEqual(r4.word_progress.consecutive_correct_count, 1)

        # 5. Clear read of "ngập" -> COMPLETED!
        r5 = await service.evaluate_word_direct(
            CHILD_A, ACTOR,
            request_id=uuid4(),
            normalized_word="ngập",
            display_text="ngập",
            audio_bytes=b"webm-audio-5",
            filename="p.webm",
            content_type="audio/webm",
            session_id=SESSION_1,
            page_id=PAGE_1,
            page_revision_id=REV_1,
            word_id=WORD_2,
        )
        self.assertEqual(r5.assessment_status, "CORRECT")
        self.assertEqual(r5.word_progress.consecutive_correct_count, 1)
        self.assertEqual(r5.word_progress.practice_status, "COMPLETED")
        self.assertTrue(r5.resolved_in_session)

        # Historical first-pass assessment must remain 100% immutable!
        after_assessment = aggregate_assessment(SESSION_1, [report], [])["assessment"]
        self.assertEqual(before_assessment, after_assessment)

    async def test_engine_failure_uses_browser_fallback_or_safe_engine_error(self):
        repo = InMemoryPracticeRepo()
        voice = MagicMock()
        voice.transcribe = AsyncMock(side_effect=VoiceProviderError(503, "STT_QUOTA_EXCEEDED"))
        service = DifficultWordsService(repo, make_access(), voice_provider=voice)

        a1 = await service.start_attempt(
            CHILD_A, ACTOR, DifficultWordPracticeStartRequest(request_id=uuid4(), normalized_word="mèo", display_text="Mèo")
        )
        r1 = await service.evaluate_audio_attempt(
            CHILD_A, a1.attempt_id, ACTOR,
            completion_request_id=uuid4(), audio_bytes=b"audio", filename="p.webm", content_type="audio/webm",
            browser_transcript="mèo", browser_confidence=0.91,
        )
        self.assertEqual(r1.assessment_status, "CORRECT")
        self.assertEqual(r1.recognition_source, "BROWSER_SPEECH")
        voice.transcribe.assert_not_awaited()

        a2 = await service.start_attempt(
            CHILD_A, ACTOR, DifficultWordPracticeStartRequest(request_id=uuid4(), normalized_word="mèo", display_text="Mèo")
        )
        r2 = await service.evaluate_audio_attempt(
            CHILD_A, a2.attempt_id, ACTOR,
            completion_request_id=uuid4(), audio_bytes=b"audio", filename="p.webm", content_type="audio/webm",
        )
        self.assertEqual(r2.assessment_status, "ENGINE_ERROR")
        self.assertEqual(r2.recognition_source, "ENGINE_ERROR")
        self.assertEqual(r2.word_progress.consecutive_correct_count, 1)

    async def test_unguided_short_turns_do_not_grade_a_guess_as_the_childs_voice(self):
        voice = MagicMock()
        voice.transcribe = AsyncMock(side_effect=AssertionError("must remain local"))
        service = DifficultWordsService(InMemoryPracticeRepo(), make_access(), voice_provider=voice)
        for origin in ("BROWSER_WASM_VERIFIED", "ANDROID_NATIVE_STT"):
            for target, heard, phrase, expected in (
                ("giấy", "cưới ông", None, "UNCERTAIN"),
                ("giấy", "bản tin giấy", "Bé gấp máy bay giấy", "UNCERTAIN"),
                ("ngọn", "ngon", None, "UNCERTAIN"),
                ("ngọn", "ngon ngon", None, "UNCERTAIN"),
                ("ngọn", "ngọn", None, "CORRECT"),
                ("giấy", "giấy giấy", None, "CORRECT"),
                ("ngọn", "ngon ngọn", "ngọn núi", "CORRECT"),
                ("giấy", "máy bay giấy", "Bé gấp máy bay giấy", "CORRECT"),
                ("giấy", "bút", None, "INCORRECT"),
            ):
                for audio in (None, b"fake"):
                    with self.subTest(origin=origin, heard=heard, audio=bool(audio)):
                        verdict, _, actual, confidence = await service._evaluate_audio_payload(
                            display_text=target, audio_bytes=audio,
                            filename="word.wav", content_type="audio/wav",
                            audio_quality_status=origin, browser_transcript=heard,
                            browser_confidence=None, context_phrase=phrase,
                        )
                        self.assertEqual(verdict, expected)
                        self.assertEqual(actual, heard)
                        self.assertIsNone(confidence)
        voice.transcribe.assert_not_awaited()

    async def test_unscored_audio_and_browser_cannot_grade_a_tone_or_an_unrelated_sentence(self):
        for heard, words, expected in (
            ("mà", [], "UNCERTAIN"),
            ("mà", [{"text": "mà"}], "UNCERTAIN"),
            ("mà", [{"text": "khác", "logprob": -0.1}], "UNCERTAIN"),
            ("nhà có má", [], "UNCERTAIN"),
            ("nhà có má", [{"text": "má", "logprob": -0.1}], "UNCERTAIN"),
            ("mà má", [], "CORRECT"),
            ("má", [], "CORRECT"),
            ("bút", [], "INCORRECT"),
            ("mà", [{"text": "mà", "logprob": -0.1}], "INCORRECT"),
        ):
            with self.subTest(heard=heard, words=words):
                voice = MagicMock()
                voice.transcribe = AsyncMock(return_value=Transcription(
                    text=heard, language_code="vi", language_probability=0.99, words=words,
                ))
                service = DifficultWordsService(InMemoryPracticeRepo(), make_access(), voice_provider=voice)
                verdict, _, _, _ = await service._evaluate_audio_payload(
                    display_text="má", audio_bytes=b"synthetic", filename="word.wav",
                    content_type="audio/wav", audio_quality_status="SPEECH_DETECTED",
                )
                self.assertEqual(verdict, expected)
                voice.transcribe.assert_awaited_once()
                if words:
                    continue
                for confidence in (None, 0.0):
                    verdict, _, _, _ = await service._evaluate_audio_payload(
                        display_text="má", audio_bytes=None, filename="word.wav",
                        content_type="audio/wav", audio_quality_status="SPEECH_DETECTED",
                        browser_transcript=heard, browser_confidence=confidence,
                    )
                    self.assertEqual(verdict, expected)
                voice.transcribe.assert_awaited_once()

    async def test_one_unscored_tone_in_a_phrase_is_not_a_strike(self):
        for target, heard, expected in (
            ("hai mươi mốt", "hai mươi một", "UNCERTAIN"),
            ("hai mươi mốt", "hai mươi mốt", "CORRECT"),
            ("Hai mươi mốt", "Hai mươi một!", "UNCERTAIN"),
            ("cỏ xanh", "có xanh", "UNCERTAIN"),
            ("cỏ xanh", "cọ xanh", "UNCERTAIN"),
            ("con mèo", "con méo", "UNCERTAIN"),
            ("lung linh", "lưng linh", "INCORRECT"),
            ("quả cam", "quả quýt", "INCORRECT"),
            ("bông hoa", "bông hoa", "CORRECT"),
            ("hai mươi mốt", "hát như một", "INCORRECT"),
        ):
            with self.subTest(target=target, heard=heard):
                voice = MagicMock()
                voice.transcribe = AsyncMock(return_value=Transcription(
                    text=heard, language_code="vi", language_probability=0.99, words=[],
                ))
                service = DifficultWordsService(InMemoryPracticeRepo(), make_access(), voice_provider=voice)
                for origin, blob, transcript in (
                    ("BROWSER_WASM_VERIFIED", None, heard),
                    ("ANDROID_NATIVE_STT", None, heard),
                    ("SPEECH_DETECTED", b"fake", None),
                ):
                    verdict, _, _, _ = await service._evaluate_audio_payload(
                        display_text=target, audio_bytes=blob, filename="word.wav",
                        content_type="audio/wav", audio_quality_status=origin,
                        browser_transcript=transcript, browser_confidence=None,
                        context_phrase="Hai mươi mốt bông hoa.",
                    )
                    self.assertEqual(verdict, expected, origin)
                voice.transcribe.assert_awaited_once()

        # A model that actually scored all three syllables still reports a mismatch.
        voice = MagicMock()
        voice.transcribe = AsyncMock(return_value=Transcription(
            text="hai mươi một", language_code="vi", language_probability=0.99,
            words=[{"text": text, "logprob": -0.1} for text in ("hai", "mươi", "một")],
        ))
        service = DifficultWordsService(InMemoryPracticeRepo(), make_access(), voice_provider=voice)
        verdict, _, _, _ = await service._evaluate_audio_payload(
            display_text="hai mươi mốt", audio_bytes=b"fake", filename="word.wav",
            content_type="audio/wav", audio_quality_status="SPEECH_DETECTED",
        )
        self.assertEqual(verdict, "INCORRECT")

    async def test_unscored_browser_completion_does_not_persist_a_tonal_mistake(self):
        for confidence in (None, 0.0):
            with self.subTest(confidence=confidence):
                repo = InMemoryPracticeRepo()
                session, report, events = self._sample_evidence()
                repo.sessions_rows, repo.reports_rows, repo.event_rows = [session], [report], events
                service = DifficultWordsService(repo, make_access(), voice_provider=MagicMock())
                attempt = await service.start_attempt(
                    CHILD_A, ACTOR, DifficultWordPracticeStartRequest(
                        request_id=uuid4(), normalized_word="mèo", display_text="Mèo",
                    ),
                )
                result = await service.complete_attempt(
                    CHILD_A, attempt.attempt_id, ACTOR, DifficultWordPracticeCompleteRequest(
                        completion_request_id=uuid4(), assessment_status="INCORRECT",
                        recognition_source="BROWSER_SPEECH", spoken_transcript="méo", confidence=confidence,
                    ),
                )
                self.assertEqual(result.assessment_status, "UNCERTAIN")
                self.assertEqual(repo.attempts[-1].AssessmentStatus, "UNCERTAIN")

    async def test_keyterm_word_scores_must_cover_the_recognized_word_and_its_marks(self):
        for target, scored, expected in (
            ("ngọn", [("ngon", -0.04)], "UNCERTAIN"),
            ("ngọn núi", [("ngọn", -0.04)], "UNCERTAIN"),
            ("ngọn núi", [("ngọn", -0.04), ("núi", None)], "UNCERTAIN"),
            ("ngọn núi", [("ngọn", -0.04), ("núi", -0.04)], "CORRECT"),
        ):
            with self.subTest(target=target, scored=scored):
                voice = MagicMock()
                voice.transcribe = AsyncMock(side_effect=[
                    Transcription(text=target, language_code="vi", language_probability=None,
                                  words=[{"text": target, "logprob": -2.0}]),
                    Transcription(text=target, language_code="vi", language_probability=None,
                                  words=[{"text": text, "logprob": score} for text, score in scored]),
                ])
                service = DifficultWordsService(InMemoryPracticeRepo(), make_access(), voice_provider=voice)
                verdict, _, _, _ = await service._evaluate_audio_payload(
                    display_text=target, audio_bytes=b"synthetic", filename="word.wav",
                    content_type="audio/wav", audio_quality_status="SPEECH_DETECTED",
                )
                self.assertEqual(verdict, expected)
                self.assertEqual(voice.transcribe.await_count, 2)

    async def test_a_keyterm_cannot_replace_a_missing_or_conflicting_unprompted_word(self):
        for heard in ("", "ngon", "ngọn"):
            with self.subTest(heard=heard):
                voice = MagicMock()
                voice.transcribe = AsyncMock(side_effect=[
                    Transcription(text=heard, language_code="vi", language_probability=None,
                                  words=[{"text": heard, "logprob": -2.0}]),
                    Transcription(text="ngọn", language_code="vi", language_probability=None,
                                  words=[{"text": "ngọn", "logprob": -0.05}]),
                ])
                service = DifficultWordsService(InMemoryPracticeRepo(), make_access(), voice_provider=voice)
                verdict, _, _, _ = await service._evaluate_audio_payload(
                    display_text="ngọn", audio_bytes=b"synthetic", filename="word.wav",
                    content_type="audio/wav", audio_quality_status="SPEECH_DETECTED",
                )
                self.assertEqual(verdict, "CORRECT" if heard == "ngọn" else "UNCERTAIN")
                self.assertEqual(voice.transcribe.await_count, 2 if heard == "ngọn" else 1)

    async def test_help_is_neutral_and_hints_cannot_manufacture_a_tonal_match(self):
        repo = InMemoryPracticeRepo()
        voice = MagicMock()
        service = DifficultWordsService(repo, make_access(), voice_provider=voice)
        for target, spoken, browser, expected in [
            ("đọc", "Con không biết đọc.", None, "UNCERTAIN"),
            ("một", "Cô ơi, con chưa biết đọc từ này ạ.", None, "UNCERTAIN"),
            ("một", "mốt", "một", "UNCERTAIN"),
            ("một", "một", "mốt", "UNCERTAIN"),
            ("một", "", None, "UNCERTAIN"),
            ("một", "mọt", None, "INCORRECT"),
            ("hôm", "hôn", None, "UNCERTAIN"),
            ("hôm", "hôn", "hôn", "INCORRECT"),
            ("hôm", "hôn", "hôm", "UNCERTAIN"),
            ("hôm", "hôm nay", None, "CORRECT"),
            ("có", "cỏ", None, "INCORRECT"),
            ("có", "Có.", None, "CORRECT"),
            ("một", "1.", None, "CORRECT"),
            ("một", "2.", None, "INCORRECT"),
            ("một", "mốt", None, "INCORRECT"),
            ("một", "01", None, "INCORRECT"),
            ("một", "MỘT".lower(), None, "CORRECT"),
            ("con không biết", "Con không biết!", None, "CORRECT"),
        ]:
            with self.subTest(target=target, spoken=spoken, browser=browser):
                voice.transcribe = AsyncMock(return_value=Transcription(
                    text=spoken, language_code="vi", language_probability=0.99,
                    words=[{"text": token, "logprob": -0.1} for token in spoken.split()],
                ))
                request = dict(
                    request_id=uuid4(), normalized_word=target, audio_bytes=b"audio",
                    filename="test.webm", content_type="audio/webm",
                    browser_transcript=browser, browser_confidence=0.80 if browser else None,
                )
                result = await service.evaluate_word_direct(CHILD_A, ACTOR, **request)
                self.assertEqual(result.assessment_status, expected)
                retry = await service.evaluate_word_direct(CHILD_A, ACTOR, **request)
                self.assertEqual(result.attempt_id, retry.attempt_id)
                voice.transcribe.assert_awaited_once()

    async def test_two_unprompted_exact_matches_confirm_even_with_weak_confidence(self):
        voice = MagicMock()
        voice.transcribe = AsyncMock(side_effect=[
            Transcription(text="Hôm.", language_code="vi", language_probability=0.95,
                          words=[{"text": "Hôm", "start": 0.1, "end": 0.4, "logprob": -1.8}]),
            VoiceProviderError("keyterms unavailable"),
        ])
        service = DifficultWordsService(InMemoryPracticeRepo(), make_access(), voice_provider=voice)
        result = await service.evaluate_word_direct(
            CHILD_A, ACTOR, request_id=uuid4(), normalized_word="hôm",
            audio_bytes=b"audio", filename="test.webm", content_type="audio/webm",
            audio_quality_status="SPEECH_DETECTED", browser_transcript="hôm",
            browser_confidence=0,
        )
        self.assertEqual(result.assessment_status, "CORRECT")
        self.assertEqual(result.word_progress.practice_status, "COMPLETED")
        voice.transcribe.assert_awaited_once()

    async def test_audio_validation_rejects_empty_oversized_and_bad_mime(self):
        repo = InMemoryPracticeRepo()
        service = DifficultWordsService(repo, make_access(), voice_provider=MagicMock())
        a1 = await service.start_attempt(
            CHILD_A, ACTOR, DifficultWordPracticeStartRequest(request_id=uuid4(), normalized_word="mèo", display_text="Mèo")
        )
        with self.assertRaises(HTTPException) as empty_exc:
            await service.evaluate_audio_attempt(
                CHILD_A, a1.attempt_id, ACTOR,
                completion_request_id=uuid4(), audio_bytes=b"", filename="p.webm", content_type="audio/webm",
            )
        self.assertEqual(empty_exc.exception.status_code, 422)

        with self.assertRaises(HTTPException) as large_exc:
            await service.evaluate_audio_attempt(
                CHILD_A, a1.attempt_id, ACTOR,
                completion_request_id=uuid4(), audio_bytes=b"x" * (5 * 1024 * 1024 + 1), filename="p.webm", content_type="audio/webm",
            )
        self.assertEqual(large_exc.exception.status_code, 413)

        with self.assertRaises(HTTPException) as mime_exc:
            await service.evaluate_audio_attempt(
                CHILD_A, a1.attempt_id, ACTOR,
                completion_request_id=uuid4(), audio_bytes=b"bad", filename="p.txt", content_type="text/plain",
            )
        self.assertEqual(mime_exc.exception.status_code, 415)

    async def test_direct_replay_keeps_the_recorded_resolution_and_storage_source(self):
        for table_ready, with_session, assisted, source in (
            (True, True, False, "PRACTICE_TABLE_AND_EVENT"),
            (True, True, True, "PRACTICE_TABLE_AND_EVENT"),
            (True, False, False, "PRACTICE_TABLE"),
            (False, True, False, "READING_EVENT"),
        ):
            with self.subTest(source=source, assisted=assisted):
                repo = InMemoryPracticeRepo(storage_ready=table_ready)
                if with_session:
                    session, report, events = self._sample_evidence()
                    repo.sessions_rows, repo.reports_rows, repo.event_rows = [session], [report], events
                service = DifficultWordsService(repo, make_access(), voice_provider=MagicMock())
                args = dict(
                    normalized_word="mèo", request_id=uuid4(), browser_transcript="mèo",
                    audio_quality_status="ANDROID_NATIVE_STT", assisted=assisted,
                    include_next_recommended=False,
                )
                original = await service.evaluate_word_direct(CHILD_A, ACTOR, **args)
                self.assertEqual(original.persistence_backend, source)
                self.assertEqual(original.resolved_in_session, with_session and not assisted)
                args.update(browser_transcript="bút", assisted=not assisted)
                replay = await service.evaluate_word_direct(CHILD_A, ACTOR, **args)
                self.assertEqual(replay.attempt_id, original.attempt_id)
                self.assertEqual(replay.resolved_in_session, original.resolved_in_session)
                self.assertEqual(replay.persistence_backend, original.persistence_backend)
                self.assertEqual(replay.assessment_status, original.assessment_status)
                self.assertEqual(replay.assessment_version, original.assessment_version)
                self.assertEqual(len(repo.attempts), int(table_ready))
                self.assertEqual(len(repo.retry_events), int(with_session))

    async def test_an_event_replay_is_not_rescored_when_practice_storage_becomes_available(self):
        repo = InMemoryPracticeRepo(storage_ready=False)
        session, report, events = self._sample_evidence()
        repo.sessions_rows, repo.reports_rows, repo.event_rows = [session], [report], events
        service = DifficultWordsService(repo, make_access(), voice_provider=MagicMock())
        args = dict(
            normalized_word="mèo", request_id=uuid4(), browser_transcript="mèo",
            audio_quality_status="SILENCE", include_next_recommended=False,
        )
        first = await service.evaluate_word_direct(CHILD_A, ACTOR, **args)
        self.assertEqual(first.assessment_status, "NO_CLEAR_AUDIO")
        repo.storage_ready = True
        args.update(audio_quality_status="ANDROID_NATIVE_STT")
        replay = await service.evaluate_word_direct(CHILD_A, ACTOR, **args)
        self.assertEqual(replay.attempt_id, first.attempt_id)
        self.assertEqual(replay.assessment_status, "NO_CLEAR_AUDIO")
        self.assertEqual(replay.persistence_backend, "READING_EVENT")
        self.assertEqual(len(repo.retry_events), 1)
        self.assertFalse(repo.attempts)

    async def test_replay_finds_the_requested_event_outside_the_recent_history_window(self):
        repo = InMemoryPracticeRepo(storage_ready=False)
        session, report, events = self._sample_evidence()
        repo.sessions_rows, repo.reports_rows, repo.event_rows = [session], [report], events
        service = DifficultWordsService(repo, make_access(), voice_provider=MagicMock())
        args = dict(
            normalized_word="mèo", request_id=uuid4(), browser_transcript="mèo",
            audio_quality_status="ANDROID_NATIVE_STT", include_next_recommended=False,
        )
        first = await service.evaluate_word_direct(CHILD_A, ACTOR, **args)
        await service.evaluate_word_direct(
            CHILD_A, ACTOR, **{**args, "request_id": uuid4(), "browser_transcript": "bút"}
        )
        repo.list_retry_events_for_child = AsyncMock(return_value=repo.retry_events[-1:])
        again = await service.evaluate_word_direct(CHILD_A, ACTOR, **args)
        self.assertEqual(again.attempt_id, first.attempt_id)
        self.assertEqual(again.assessment_status, "CORRECT")
        self.assertEqual(len(repo.retry_events), 2)

    async def test_ephemeral_game_never_prompts_the_decoder_with_the_missing_syllable(self):
        for partial in ("lung", "linh", ""):
            with self.subTest(partial=partial):
                voice = MagicMock()
                voice.transcribe = AsyncMock(side_effect=[
                    Transcription(text=partial, language_code="vi", language_probability=None, words=[]),
                    Transcription(text="lung linh", language_code="vi", language_probability=None, words=[
                        {"text": "lung", "logprob": -0.1}, {"text": "linh", "logprob": -0.1},
                    ]),
                ])
                service = DifficultWordsService(InMemoryPracticeRepo(), make_access(), voice_provider=voice)
                result = await service.evaluate_word_direct(
                    CHILD_A, ACTOR, request_id=uuid4(), normalized_word="lung linh",
                    audio_bytes=b"audio", filename="game.wav", content_type="audio/wav",
                    audio_quality_status="SPEECH_DETECTED", ephemeral_transcript=True,
                    include_next_recommended=False,
                )
                self.assertIn(result.assessment_status, {"UNCERTAIN", "NO_CLEAR_AUDIO"})
                self.assertNotEqual(result.word_progress.practice_status, "COMPLETED")
                voice.transcribe.assert_awaited_once()
                self.assertNotIn("keyterms", voice.transcribe.await_args.kwargs)

    async def test_ephemeral_game_returns_live_feedback_but_persists_only_progress(self):
        for storage_ready in (True, False):
            with self.subTest(storage_ready=storage_ready):
                repo = InMemoryPracticeRepo(storage_ready=storage_ready)
                session, report, events = self._sample_evidence()
                repo.sessions_rows, repo.reports_rows, repo.event_rows = [session], [report], events
                service = DifficultWordsService(repo, make_access(), voice_provider=MagicMock())
                spoken = "Bé có một bông hoa."
                result = await service.evaluate_word_direct(
                    CHILD_A, ACTOR, request_id=uuid4(), normalized_word="một",
                    browser_transcript=spoken, audio_quality_status="BROWSER_WASM_VERIFIED",
                    context_phrase=spoken, include_next_recommended=False, ephemeral_transcript=True,
                )
                self.assertEqual(result.assessment_status, "CORRECT")
                self.assertEqual(result.spoken_transcript, spoken)
                self.assertEqual(result.word_progress.practice_status, "COMPLETED")
                self.assertEqual(len(repo.attempts), int(storage_ready))
                self.assertEqual(len(repo.retry_events), 1)
                self.assertTrue(all(a.SpokenTranscript is None for a in repo.attempts))
                self.assertIsNone(repo.retry_events[0].Metadata.get("recognized_text"))
                self.assertNotIn(spoken, str(repo.retry_events[0].Metadata))

    async def test_unmigrated_storage_falls_back_to_reading_events_without_503(self):
        repo = InMemoryPracticeRepo(storage_ready=False)
        session, report, events = self._sample_evidence()
        repo.sessions_rows = [session]
        repo.reports_rows = [report]
        repo.event_rows = events

        voice = MagicMock()
        voice.transcribe = AsyncMock(
            return_value=Transcription(
                text="có",
                language_code="vie",
                language_probability=0.98,
                words=[{"text": "có", "start": 0.0, "end": 0.3, "logprob": -0.05}],
            )
        )

        service = DifficultWordsService(repo, make_access(), voice_provider=voice)
        words = await service.list_difficult_words(CHILD_A, ACTOR)
        self.assertEqual(len(words), 2)

        # Even without difficult_word_practice_attempts table, direct practice persists via WORD_RETRY!
        direct_req = uuid4()
        result = await service.evaluate_word_direct(
            CHILD_A,
            ACTOR,
            request_id=direct_req,
            normalized_word="có",
            display_text="có",
            audio_bytes=b"webm-co",
            filename="p.webm",
            content_type="audio/webm",
            audio_duration_ms=700,
            session_id=SESSION_1,
            page_id=PAGE_1,
            page_revision_id=REV_1,
            word_id=WORD_1,
        )
        self.assertEqual(result.assessment_status, "CORRECT")
        self.assertEqual(result.persistence_backend, "READING_EVENT")
        self.assertEqual(result.word_progress.practice_status, "COMPLETED")
        self.assertEqual(len(repo.retry_events), 1)
        self.assertEqual(repo.retry_events[0].Type, "WORD_RETRY")
        self.assertEqual(repo.retry_events[0].Status, "CONFIRMED")

        # Duplicate request_id returns exact idempotent attempt without duplicating events.
        dup_result = await service.evaluate_word_direct(
            CHILD_A,
            ACTOR,
            request_id=direct_req,
            normalized_word="có",
            display_text="có",
            audio_bytes=b"webm-co",
            filename="p.webm",
            content_type="audio/webm",
        )
        self.assertEqual(dup_result.attempt_id, result.attempt_id)
        self.assertEqual(len(repo.retry_events), 1)

        history = await service.practice_history(CHILD_A, ACTOR, normalized_word="có")
        self.assertTrue(history.storage_ready)
        self.assertEqual(len(history.items), 1)
        self.assertEqual(history.items[0].assessment_status, "CORRECT")

        # If neither table nor any ReadingSession provenance exists, fail explicitly with 503.
        empty_repo = InMemoryPracticeRepo(storage_ready=False)
        empty_service = DifficultWordsService(empty_repo, make_access(), voice_provider=voice)
        with self.assertRaises(HTTPException) as exc:
            await empty_service.evaluate_word_direct(
                CHILD_A,
                ACTOR,
                request_id=uuid4(),
                normalized_word="mèo",
                audio_bytes=b"webm-co",
            )
        self.assertEqual(exc.exception.status_code, 503)

    async def test_word_mot_sensitivity_context_phrase_and_false_positive_matrix(self):
        ctx = "Bé có một bông hoa."
        # Accepted inputs (single word, punctuation, ambient tag, echo, short/full context span)
        self.assertEqual(classify_practice_transcript("một", "một"), "CORRECT")
        self.assertEqual(classify_practice_transcript("một", "Một."), "CORRECT")
        self.assertEqual(classify_practice_transcript("một", "[tiếng đập] một"), "CORRECT")
        self.assertEqual(classify_practice_transcript("một", "một một"), "CORRECT")
        self.assertEqual(classify_practice_transcript("một", "một bông hoa"), "CORRECT")
        self.assertEqual(
            classify_practice_transcript("một", "bé có một bông hoa", context_phrase=ctx),
            "CORRECT",
        )

        # Rejected wrong tone/rime/consonant (zero false positives)
        for wrong in ("mốt", "mọt", "bột", "tốt", "hột"):
            with self.subTest(wrong=wrong):
                self.assertEqual(
                    classify_practice_transcript("một", wrong, context_phrase=ctx),
                    "INCORRECT",
                )

        # Unrelated long/counting speech must remain UNCERTAIN even with target word inside
        self.assertEqual(
            classify_practice_transcript("một", "một hai ba bốn năm", context_phrase=ctx),
            "UNCERTAIN",
        )
        self.assertEqual(classify_practice_transcript("một", "[tiếng đập]"), "NO_CLEAR_AUDIO")
        self.assertEqual(classify_practice_transcript("một", ""), "NO_CLEAR_AUDIO")
        self.assertEqual(
            classify_practice_transcript("một", "bé hãy đọc lại từ một nhé"),
            "UNCERTAIN",
        )

        # Soft voice (LOW_VOLUME) must pass through Pass 1 STT; SILENCE is rejected safely
        repo = InMemoryPracticeRepo(storage_ready=False)
        repo.sessions_rows = [
            SimpleNamespace(
                Id=SESSION_1,
                ChildId=CHILD_A,
                BookId=BOOK_1,
                StartedAt=NOW - timedelta(hours=1),
            )
        ]
        repo.reports_rows = [
            SimpleNamespace(
                Id=uuid4(),
                SessionId=SESSION_1,
                PageId=PAGE_1,
                PageRevisionId=REV_1,
                Transcript="bé có một bông hoa",
                Distance=0,
                Alignment=[],
                Summary={},
                CreatedAt=NOW - timedelta(minutes=2),
            )
        ]
        voice = MagicMock()
        voice.transcribe = AsyncMock(
            return_value=Transcription(
                text="bé có một bông hoa",
                language_code="vie",
                language_probability=0.98,
                words=[],
            )
        )
        service = DifficultWordsService(repo, make_access(), voice_provider=voice)

        res_soft = await service.evaluate_word_direct(
            CHILD_A,
            ACTOR,
            request_id=uuid4(),
            normalized_word="một",
            display_text="một",
            context_phrase=ctx,
            audio_bytes=b"webm-soft-mot",
            filename="mot.webm",
            content_type="audio/webm",
            audio_duration_ms=260,
            audio_quality_status="LOW_VOLUME",
            session_id=SESSION_1,
            page_id=PAGE_1,
            page_revision_id=REV_1,
            word_id=WORD_3,
        )
        self.assertEqual(res_soft.assessment_status, "CORRECT")
        self.assertEqual(res_soft.word_progress.practice_status, "COMPLETED")
        self.assertEqual(res_soft.word_progress.consecutive_correct_count, 1)

        res_silence = await service.evaluate_word_direct(
            CHILD_A,
            ACTOR,
            request_id=uuid4(),
            normalized_word="một",
            display_text="một",
            context_phrase=ctx,
            audio_bytes=b"webm-silence",
            filename="silence.webm",
            content_type="audio/webm",
            audio_duration_ms=900,
            audio_quality_status="SILENCE",
            session_id=SESSION_1,
            page_id=PAGE_1,
            page_revision_id=REV_1,
            word_id=WORD_3,
        )
        self.assertEqual(res_silence.assessment_status, "NO_CLEAR_AUDIO")
        self.assertEqual(res_silence.word_progress.practice_status, "COMPLETED")

    async def test_repository_sql_enforces_parent_ownership(self):
        db = MagicMock()
        empty_result = MagicMock()
        empty_result.scalars.return_value.all.return_value = []
        empty_result.all.return_value = []
        db.execute = AsyncMock(return_value=empty_result)
        db.scalar = AsyncMock(return_value=None)

        repo = DifficultWordsRepository(db)
        since = NOW - timedelta(days=90)
        await repo.reading_sessions(CHILD_A, ACTOR, since, NOW)
        await repo.comparison_reports(CHILD_A, ACTOR, since, NOW)
        await repo.reading_events_with_words(CHILD_A, ACTOR, since, NOW)
        await repo.list_practice_attempts(CHILD_A, ACTOR)
        await repo.get_practice_attempt(CHILD_A, uuid4(), ACTOR)

        executed_queries = [call.args[0] for call in db.execute.await_args_list] + [
            call.args[0] for call in db.scalar.await_args_list
        ]
        self.assertEqual(len(executed_queries), 5)
        for query in executed_queries:
            compiled = query.compile(dialect=postgresql.dialect())
            self.assertIn("childprofiles.parentid", str(compiled))
            self.assertIn(ACTOR, compiled.params.values())


class DifficultWordsHttpTests(unittest.TestCase):
    def setUp(self):
        self.db = MagicMock()
        self.db.scalar = AsyncMock(return_value="admin")
        self.db.execute = AsyncMock()
        self.app = FastAPI()
        self.app.include_router(system_router, prefix="/system")
        self.app.dependency_overrides[get_current_parent_id] = lambda: ACTOR
        self.app.dependency_overrides[get_db] = lambda: self.db
        self.client = TestClient(self.app)

    def test_transcript_only_practice_cannot_turn_unusable_audio_into_a_score(self):
        from unittest.mock import patch

        for quality, heard in (
            ("SILENCE", "mèo"),
            ("SILENCE", "bút"),
            ("NO_AUDIO", "mèo"),
            ("INVALID_AUDIO", "bút"),
            ("AUDIO_TOO_SHORT", "bút"),
            ("AUDIO_TOO_SHORT", "mèo"),
            (" silence ", "mèo"),
        ):
            with self.subTest(quality=quality, heard=heard):
                repo = InMemoryPracticeRepo()
                voice = MagicMock()
                voice.transcribe = AsyncMock()
                service = DifficultWordsService(repo, make_access(), voice_provider=voice)
                with patch("app.api.routes.system._difficult_words_service", return_value=service):
                    response = self.client.post(
                        f"/system/difficult-words/{CHILD_A}/practice/evaluate",
                        data={
                            "normalized_word": "mèo",
                            "request_id": str(uuid4()),
                            "browser_transcript": heard,
                            "browser_confidence": "0.98",
                            "audio_quality_status": quality,
                            "include_next_recommended": "false",
                        },
                    )
                self.assertEqual(response.status_code, 200)
                body = response.json()
                self.assertEqual(body["assessment_status"], "NO_CLEAR_AUDIO")
                self.assertEqual(body["recognition_source"], "AUDIO_QUALITY_GATE")
                self.assertIsNone(body["spoken_transcript"])
                self.assertFalse(body["resolved_in_session"])
                self.assertEqual(body["word_progress"]["practice_correct_count"], 0)
                self.assertEqual(body["word_progress"]["practice_incorrect_count"], 0)
                self.assertIsNone(repo.attempts[-1].SpokenTranscript)
                voice.transcribe.assert_not_awaited()

    def test_requires_parent_role_and_validates_payloads(self):
        self.assertEqual(
            self.client.get(f"/system/difficult-words/{CHILD_A}").status_code, 403
        )
        self.assertEqual(
            self.client.get(f"/system/difficult-words/{CHILD_A}/practice/history").status_code,
            403,
        )
        self.assertEqual(
            self.client.post(
                f"/system/difficult-words/{CHILD_A}/practice/start",
                json={"request_id": str(uuid4()), "normalized_word": "mèo"},
            ).status_code,
            403,
        )
        self.assertEqual(
            self.client.post(
                f"/system/difficult-words/{CHILD_A}/practice/evaluate",
                data={"request_id": str(uuid4()), "normalized_word": "có"},
                files={"file": ("co.webm", b"audio", "audio/webm")},
            ).status_code,
            403,
        )

    def test_requires_auth_token(self):
        del self.app.dependency_overrides[get_current_parent_id]
        self.assertEqual(
            self.client.get(f"/system/difficult-words/{CHILD_A}").status_code, 401
        )
        self.assertEqual(
            self.client.post(
                f"/system/difficult-words/{CHILD_A}/practice/start",
                json={"request_id": str(uuid4()), "normalized_word": "mèo"},
            ).status_code,
            401,
        )
        self.assertEqual(
            self.client.post(
                f"/system/difficult-words/{CHILD_A}/practice/evaluate",
                data={"request_id": str(uuid4()), "normalized_word": "có"},
                files={"file": ("co.webm", b"audio", "audio/webm")},
            ).status_code,
            401,
        )


class ReadingComparisonSelfCorrectedTests(unittest.IsolatedAsyncioTestCase):
    async def test_list_for_session_returns_self_corrected_word_ids_from_word_retry(self):
        from app.services.reading_comparison_service import ReadingComparisonService

        service = ReadingComparisonService(MagicMock())
        report = SimpleNamespace(
            Id=uuid4(),
            SessionId=SESSION_1,
            PageId=PAGE_1,
            PageRevisionId=REV_1,
            Transcript="xanh",
            Distance=1,
            Alignment=[],
            Summary={
                "assessment_version": 1,
                "initial_assessment": [
                    {"word_id": str(WORD_1), "word_index": 0, "text": "có", "status": "OMISSION"},
                    {"word_id": str(WORD_2), "word_index": 1, "text": "ngập", "status": "MISPRONUNCIATION"},
                    {"word_id": str(WORD_3), "word_index": 2, "text": "xanh", "status": "CORRECT"},
                ],
            },
            CreatedAt=NOW - timedelta(minutes=5),
        )
        events = [
            SimpleNamespace(
                Id=uuid4(),
                SessionId=SESSION_1,
                PageId=PAGE_1,
                PageRevisionId=REV_1,
                WordId=WORD_1,
                Type="WORD_RETRY",
                Status="CONFIRMED",
                Metadata={"retry_attempt": 1},
            ),
            SimpleNamespace(
                Id=uuid4(),
                SessionId=SESSION_1,
                PageId=PAGE_1,
                PageRevisionId=REV_1,
                WordId=WORD_2,
                Type="WORD_RETRY",
                Status="FAILED",
                Metadata={"retry_attempt": 1},
            ),
        ]
        service.content.require_report_session = AsyncMock(return_value=SimpleNamespace(Id=SESSION_1, BookId=BOOK_1))
        service.content.repository.revision_snapshots = AsyncMock(return_value={
            (PAGE_1, REV_1): SimpleNamespace(VerifiedText="có ngập xanh"),
        })
        service.repository.list_for_session = AsyncMock(return_value=[report])
        service.content.repository.events_for_session = AsyncMock(return_value=events)

        res = await service.list_for_session(SESSION_1, ACTOR)
        service.content.require_report_session.assert_awaited_once_with(SESSION_1, ACTOR)
        service.content.repository.revision_snapshots.assert_awaited_once_with(
            [(PAGE_1, REV_1)], actor_id=ACTOR, book_id=BOOK_1,
        )
        self.assertEqual(res.total, 1)
        self.assertEqual(res.reports[0].self_corrected_word_ids, [WORD_1])
        self.assertIsNotNone(res.assessment)
        self.assertEqual(res.assessment.self_corrected_words, 1)

    async def test_word_mot_post_reading_retry_preserves_first_pass_error_and_syncs_green(
        self,
    ):
        from app.services.reading_comparison_service import ReadingComparisonService

        sentence_words = [
            SimpleNamespace(Id=uuid4(), WordIndex=0, Text="Bé", LineIndex=0),
            SimpleNamespace(Id=WORD_1, WordIndex=1, Text="có", LineIndex=0),
            SimpleNamespace(Id=WORD_2, WordIndex=2, Text="một", LineIndex=0),
            SimpleNamespace(Id=WORD_3, WordIndex=3, Text="bông", LineIndex=0),
            SimpleNamespace(Id=uuid4(), WordIndex=4, Text="hoa.", LineIndex=0),
        ]
        initial_assessment = [
            {"word_id": str(w.Id), "word_index": w.WordIndex, "text": w.Text, "status": "MISPRONUNCIATION" if w.Id == WORD_2 else "CORRECT"}
            for w in sentence_words
        ]
        report = SimpleNamespace(
            Id=uuid4(),
            SessionId=SESSION_1,
            PageId=PAGE_1,
            PageRevisionId=REV_1,
            Transcript="Bé có mốt bông hoa.",
            Distance=1,
            Alignment=[
                {"book_word": "Bé", "spoken_word": "Bé", "book_index": 0, "spoken_index": 0, "status": "MATCH"},
                {"book_word": "có", "spoken_word": "có", "book_index": 1, "spoken_index": 1, "status": "MATCH"},
                {"book_word": "một", "spoken_word": "mốt", "book_index": 2, "spoken_index": 2, "status": "SUBSTITUTE"},
                {"book_word": "bông", "spoken_word": "bông", "book_index": 3, "spoken_index": 3, "status": "MATCH"},
                {"book_word": "hoa", "spoken_word": "hoa", "book_index": 4, "spoken_index": 4, "status": "MATCH"},
            ],
            Summary={
                "assessment_version": 1,
                "initial_assessment": initial_assessment,
                "substitutions": [{"book_word": "một", "spoken_word": "mốt", "book_index": 2}],
                "missing_words": [],
                "extra_words": [],
                "repeated_words": [],
                "hesitations": [],
            },
            CreatedAt=NOW - timedelta(minutes=3),
        )
        retry_confirmed_event = SimpleNamespace(
            Id=uuid4(),
            SessionId=SESSION_1,
            PageId=PAGE_1,
            PageRevisionId=REV_1,
            WordId=WORD_2,
            Type="WORD_RETRY",
            Status="CONFIRMED",
            Confidence=0.98,
            EndMs=420,
            Metadata={
                "retry_attempt": 1,
                "resolution_status": "SELF_CORRECTED",
                "target_word": "một",
                "recognized_text": "một",
            },
            CreatedAt=NOW - timedelta(minutes=1),
        )

        # 1) Comparison report highlights 'một' green via self_corrected_word_ids,
        # while first-pass accuracy & mispronounced count remain immutable (4/5 = 80%, 1 error).
        comp_service = ReadingComparisonService(MagicMock())
        comp_service.content.require_report_session = AsyncMock(return_value=SimpleNamespace(Id=SESSION_1, BookId=BOOK_1))
        comp_service.content.repository.revision_snapshots = AsyncMock(return_value={
            (PAGE_1, REV_1): SimpleNamespace(VerifiedText="Bé có một bông hoa."),
        })
        comp_service.repository.list_for_session = AsyncMock(return_value=[report])
        comp_service.content.repository.events_for_session = AsyncMock(
            return_value=[retry_confirmed_event]
        )

        comp_res = await comp_service.list_for_session(SESSION_1, ACTOR)
        comp_service.content.require_report_session.assert_awaited_once_with(SESSION_1, ACTOR)
        self.assertEqual(comp_res.reports[0].self_corrected_word_ids, [WORD_2])
        self.assertIsNotNone(comp_res.assessment)
        self.assertEqual(comp_res.assessment.first_pass_correct, 4)
        self.assertEqual(comp_res.assessment.first_pass_incorrect, 1)
        self.assertEqual(comp_res.assessment.self_corrected_words, 1)
        self.assertEqual(comp_res.assessment.unresolved_words, 0)
        self.assertEqual(comp_res.assessment.retry_attempts, 1)
        first_pass_pct = (
            comp_res.assessment.first_pass_correct
            / (
                comp_res.assessment.first_pass_correct
                + comp_res.assessment.first_pass_incorrect
            )
            * 100
        )
        self.assertAlmostEqual(first_pass_pct, 80.0, places=1)

        # 2) DifficultWordsService retains mispronunciation_count == 1 AND syncs COMPLETED green status.
        repo = InMemoryPracticeRepo(storage_ready=False)
        repo.sessions_rows = [
            SimpleNamespace(
                Id=SESSION_1,
                ChildId=CHILD_A,
                BookId=BOOK_1,
                StartedAt=NOW - timedelta(minutes=10),
            )
        ]
        repo.books_map[BOOK_1] = SimpleNamespace(
            Id=BOOK_1,
            Title="Chào ngày mới",
            Author="Minh Anh",
            MinGrade=1,
            MaxGrade=1,
        )
        repo.pages_map[PAGE_1] = SimpleNamespace(Id=PAGE_1, PageNumber=1)
        repo.rev_words_map[REV_1] = sentence_words
        repo.reports_rows = [report]
        repo.retry_events = [retry_confirmed_event]

        dw_service = DifficultWordsService(repo, make_access())
        difficult_words = await dw_service.list_difficult_words(
            CHILD_A,
            ACTOR,
            period_start=date(2026, 11, 1),
            period_end=date(2026, 11, 18),
        )
        mot_entry = next((item for item in difficult_words if item.normalized_word == "một"), None)
        self.assertIsNotNone(mot_entry)
        self.assertEqual(mot_entry.mispronunciation_count, 1)
        self.assertEqual(mot_entry.practice_status, "COMPLETED")
        self.assertEqual(mot_entry.consecutive_correct_count, 1)
        self.assertEqual(mot_entry.sources[0].context_phrase, "Bé có một bông hoa.")

    def test_display_text_strips_edge_punctuation_preserving_vietnamese_tones_and_d(self):
        from app.services.difficult_words_service import (
            _WordAccumulator,
            clean_difficult_word_display_text,
        )

        self.assertEqual(clean_difficult_word_display_text('“mưa.”'), "mưa")
        self.assertEqual(clean_difficult_word_display_text("Đường!"), "Đường")
        self.assertEqual(clean_difficult_word_display_text("?đồng,"), "đồng")
        self.assertEqual(clean_difficult_word_display_text("  'trời;'  "), "trời")

        acc = _WordAccumulator(normalized_word="đường")
        acc.observe(display_text="“Đường!”", seen_at=NOW)
        self.assertEqual(acc.display_counter.most_common(1)[0][0], "Đường")

    async def test_start_practice_attempt_and_history_sanitize_display_text(self):
        repo = InMemoryPracticeRepo()
        service = DifficultWordsService(repo, make_access())
        attempt = await service.start_attempt(
            CHILD_A,
            ACTOR,
            DifficultWordPracticeStartRequest(
                normalized_word="đường",
                display_text="“Đường,”",
                request_id=uuid4(),
            ),
        )
        self.assertEqual(attempt.display_text, "Đường")

        repo.attempts.append(
            DifficultWordPracticeAttempt(
                Id=uuid4(),
                ChildId=CHILD_A,
                ParentId=ACTOR,
                NormalizedWord="mèo",
                DisplayText="“Mèo.”",
                AttemptNumber=1,
                State="COMPLETED",
                AssessmentStatus="CORRECT",
                RecognitionSource="BROWSER_SPEECH",
                AssessmentVersion=1,
                StartedAt=NOW,
                CompletedAt=NOW,
            )
        )
        history = await service.practice_history(CHILD_A, ACTOR)
        display_by_norm = {item.normalized_word: item.display_text for item in history.items}
        self.assertEqual(display_by_norm["đường"], "Đường")
        self.assertEqual(display_by_norm["mèo"], "Mèo")

    def test_phonics_spelling_hyphenated_words_and_10_mapping(self):
        # 6-token Grade-1 phonics spelling is CORRECT (not UNCERTAIN)
        self.assertEqual(classify_practice_transcript("cá", "cờ a ca sắc cá"), "CORRECT")
        self.assertEqual(classify_practice_transcript("tê", "ê tờ ê tê"), "CORRECT")
        # In-progress phonics spelling is UNCERTAIN (not INCORRECT)
        self.assertEqual(classify_practice_transcript("cá", "cờ a ca"), "UNCERTAIN")
        # Wrong final tone in phonics spelling remains INCORRECT
        self.assertEqual(classify_practice_transcript("cá", "cờ a ca huyền cà"), "INCORRECT")

        # Hyphenated words ("ô-tô", "ba-lô")
        self.assertEqual(classify_practice_transcript("ô-tô", "ô tô"), "CORRECT")
        self.assertEqual(classify_practice_transcript("ba-lô", "ba lô"), "CORRECT")
        self.assertEqual(classify_practice_transcript("ô-tô", "ô tồ"), "INCORRECT")

        # "10" -> "mười" and digits inside phrases; "01" stays strict
        self.assertEqual(classify_practice_transcript("mười", "10"), "CORRECT")
        self.assertEqual(classify_practice_transcript("mười", "10 điểm"), "CORRECT")
        self.assertEqual(classify_practice_transcript("một", "01"), "INCORRECT")

        # Strict 6-tone & đ/d discrimination preserved
        self.assertEqual(classify_practice_transcript("có", "cò"), "INCORRECT")
        self.assertEqual(classify_practice_transcript("một", "mốt"), "INCORRECT")
        self.assertEqual(classify_practice_transcript("đứa", "dứa"), "INCORRECT")

    async def test_empty_first_pass_cannot_be_completed_by_an_answer_hint(self):
        from app.providers.google_voice_provider import GoogleCloudVoiceProvider
        from app.providers.local_voice_provider import LocalTranscription, LocalVoiceProvider

        repo = InMemoryPracticeRepo()
        local = LocalVoiceProvider(base_url="http://127.0.0.1:8010")
        local.transcribe = AsyncMock(  # type: ignore[method-assign]
            side_effect=[
                # Detecting voice activity alone does not identify any syllable.
                LocalTranscription(text="", language_code="vi", language_probability=None, words=None),
                # This plausible answer must never be requested for an empty first pass.
                LocalTranscription(
                    text="có",
                    language_code="vi",
                    language_probability=None,
                    words=[{"text": "có", "start": 0.1, "end": 0.35, "logprob": -0.62}],
                ),
            ]
        )
        google = GoogleCloudVoiceProvider(stt_api_key="test-key")
        orch = VoiceOrchestrator(local_provider=local, google_provider=google)
        service = DifficultWordsService(repo, make_access(), voice_provider=orch)

        res = await service.evaluate_word_direct(
            CHILD_A,
            ACTOR,
            request_id=uuid4(),
            normalized_word="có",
            display_text="có",
            audio_bytes=b"RIFF-fake-wav",
            filename="co.wav",
            content_type="audio/wav",
            audio_quality_status="SPEECH_DETECTED",
            browser_transcript="",
            policy=VoicePolicyContext(provider_mode="local_only", allow_google_stt=False),
        )
        self.assertEqual(res.assessment_status, "UNCERTAIN")
        self.assertEqual(res.recognition_source, "SERVER_STT")
        self.assertEqual(local.transcribe.await_count, 1)
        self.assertNotEqual(res.word_progress.practice_status, "COMPLETED")

    async def test_rank_cache_and_include_next_recommended_false_skip_recomputation(self):
        from app.services.difficult_words_service import clear_difficult_words_rank_cache

        clear_difficult_words_rank_cache()
        self.addCleanup(clear_difficult_words_rank_cache)

        repo = InMemoryPracticeRepo()
        report = SimpleNamespace(
            Id=uuid4(),
            SessionId=SESSION_1,
            PageId=PAGE_1,
            PageRevisionId=REV_1,
            Transcript="chú cò",
            Distance=2,
            Alignment=[],
            Summary={
                "assessment_version": 1,
                "initial_assessment": [
                    {"word_id": str(WORD_1), "word_index": 0, "text": "mèo", "status": "MISPRONUNCIATION"},
                    {"word_id": str(WORD_2), "word_index": 1, "text": "ngập", "status": "OMISSION"},
                ],
            },
            CreatedAt=NOW,
        )
        repo.sessions_rows = [SimpleNamespace(Id=SESSION_1, ChildId=CHILD_A, BookId=BOOK_1, StartedAt=NOW)]
        repo.reports_rows = [report]

        sessions_spy = AsyncMock(side_effect=repo.reading_sessions)
        pages_spy = AsyncMock(side_effect=repo.pages_and_revision_words)
        books_spy = AsyncMock(side_effect=repo.books_by_ids)
        repo.reading_sessions = sessions_spy  # type: ignore[method-assign]
        repo.pages_and_revision_words = pages_spy  # type: ignore[method-assign]
        repo.books_by_ids = books_spy  # type: ignore[method-assign]

        voice = MagicMock()
        voice.transcribe = AsyncMock(
            return_value=Transcription(text="mèo", language_code="vi", language_probability=0.99, words=[])
        )
        service = DifficultWordsService(repo, make_access(), voice_provider=voice)

        # 1. Cold miss on _next_recommended_word skips books_by_ids & pages_and_revision_words (include_context=False)
        first_res = await service.evaluate_word_direct(
            CHILD_A,
            ACTOR,
            request_id=uuid4(),
            normalized_word="mèo",
            display_text="mèo",
            audio_bytes=b"RIFF-audio",
            filename="p.wav",
            content_type="audio/wav",
            include_next_recommended=True,
        )
        self.assertEqual(first_res.next_recommended_word, "ngập")
        self.assertEqual(sessions_spy.await_count, 1)
        pages_spy.assert_not_awaited()
        books_spy.assert_not_awaited()

        # 2. Warm rank cache hit -> 0 additional reading_sessions calls when include_next_recommended=True
        second_res = await service.evaluate_word_direct(
            CHILD_A,
            ACTOR,
            request_id=uuid4(),
            normalized_word="mèo",
            display_text="mèo",
            audio_bytes=b"RIFF-audio",
            filename="p.wav",
            content_type="audio/wav",
            include_next_recommended=True,
        )
        self.assertEqual(second_res.next_recommended_word, "ngập")
        self.assertEqual(sessions_spy.await_count, 1)

        # 3. include_next_recommended=False skips recommendation completely even on cold cache
        clear_difficult_words_rank_cache()
        third_res = await service.evaluate_word_direct(
            CHILD_A,
            ACTOR,
            request_id=uuid4(),
            normalized_word="ngập",
            display_text="ngập",
            audio_bytes=b"RIFF-audio",
            filename="p.wav",
            content_type="audio/wav",
            include_next_recommended=False,
        )
        self.assertIsNone(third_res.next_recommended_word)
        self.assertEqual(sessions_spy.await_count, 1)

    async def test_trusted_client_stt_statuses_skip_server_stt_for_all_outcomes(self):
        voice = MagicMock()
        voice.transcribe = AsyncMock(side_effect=AssertionError("Server STT must not be called"))
        service = DifficultWordsService(InMemoryPracticeRepo(), make_access(), voice_provider=voice)

        cases = [
            ("BROWSER_WASM_VERIFIED", "mèo", "mèo", None, "CORRECT"),
            ("BROWSER_WASM_VERIFIED", "mèo", "mẹo", None, "INCORRECT"),
            ("BROWSER_WASM", "cá", "cờ a ca", None, "UNCERTAIN"),
            ("WASM_VERIFIED", "một", "một bông hoa", "Bé có một bông hoa", "CORRECT"),
            ("ANDROID_NATIVE_STT", "có", "cò", None, "INCORRECT"),
        ]
        for q_status, target, spoken, ctx_phrase, expected in cases:
            with self.subTest(q_status=q_status, target=target, spoken=spoken):
                status_val, source_val, transcript, _ = await service._evaluate_audio_payload(
                    display_text=target,
                    audio_bytes=b"RIFF-wav-bytes",
                    filename="p.wav",
                    content_type="audio/wav",
                    audio_quality_status=q_status,
                    browser_transcript=spoken,
                    browser_confidence=0.85,
                    context_phrase=ctx_phrase,
                )
                self.assertEqual(status_val, expected)
                self.assertEqual(source_val, "BROWSER_SPEECH")
                self.assertEqual(transcript, spoken)
        # Transcript-only (audio_bytes=None) help phrases must remain UNCERTAIN, never INCORRECT
        for q_status in ("BROWSER_WASM_VERIFIED", "ANDROID_NATIVE_STT"):
            with self.subTest(audio_none_help=q_status):
                help_status, help_source, help_text, _ = await service._evaluate_audio_payload(
                    display_text="đọc",
                    audio_bytes=None,
                    filename="p.wav",
                    content_type=None,
                    audio_quality_status=q_status,
                    browser_transcript="Con không biết đọc.",
                    browser_confidence=0.9,
                )
                self.assertEqual(help_status, "UNCERTAIN")
                self.assertEqual(help_source, "BROWSER_SPEECH")
                self.assertEqual(help_text, "Con không biết đọc.")
        voice.transcribe.assert_not_awaited()

    async def test_repository_storage_ready_cache_sql_retry_filter_and_single_commit(self):
        from sqlalchemy.dialects import postgresql
        from app.models import ReadingEvent
        from app.models.difficult_word_practice import DifficultWordPracticeAttempt
        from app.repositories.difficult_words_repository import (
            DifficultWordsRepository,
            clear_practice_storage_ready_cache,
        )

        clear_practice_storage_ready_cache()
        self.addCleanup(clear_practice_storage_ready_cache)

        fake_db = MagicMock()
        fake_db.bind = object()
        fake_db.sync_session = SimpleNamespace(expire_on_commit=False)
        fake_db.scalar = AsyncMock(return_value="difficult_word_practice_attempts")
        res_mock = MagicMock()
        res_mock.scalars.return_value.all.return_value = []
        fake_db.execute = AsyncMock(return_value=res_mock)
        fake_db.add = MagicMock()
        fake_db.flush = AsyncMock()
        fake_db.commit = AsyncMock()
        fake_db.refresh = AsyncMock()
        fake_db.rollback = AsyncMock()
        fake_db.begin_nested = None

        repo = DifficultWordsRepository(fake_db)
        self.assertTrue(await repo.is_practice_storage_ready())
        self.assertTrue(await repo.is_practice_storage_ready())
        self.assertEqual(fake_db.scalar.await_count, 1)

        await repo.list_retry_events_for_child(CHILD_A, ACTOR, normalized_word="mèo")
        compiled_stmt = fake_db.execute.await_args.args[0].compile(dialect=postgresql.dialect())
        self.assertIn("readingevents.metadata ->>", str(compiled_stmt).lower())
        self.assertIn("normalized_word", compiled_stmt.params.values())
        self.assertIn("target_word", compiled_stmt.params.values())

        attempt = DifficultWordPracticeAttempt(
            ChildId=CHILD_A,
            ParentId=ACTOR,
            NormalizedWord="mèo",
            DisplayText="mèo",
            AttemptNumber=1,
            RequestId=uuid4(),
            State="COMPLETED",
        )
        event = ReadingEvent(
            SessionId=SESSION_1,
            PageId=PAGE_1,
            PageRevisionId=REV_1,
            WordId=WORD_1,
            Type="WORD_RETRY",
            StartMs=0,
            Status="CONFIRMED",
            Metadata={"normalized_word": "mèo"},
        )
        saved_a, saved_e = await repo.save_practice_attempt_and_retry_event(attempt, event)
        self.assertIsNotNone(saved_a.Id)
        self.assertIsNotNone(saved_e.Id)
        self.assertEqual(fake_db.commit.await_count, 1)
        fake_db.refresh.assert_not_awaited()

    def test_evaluate_route_forwards_include_next_recommended_and_policy_source(self):
        from unittest.mock import patch
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from app.api.deps import get_current_parent_id, get_db
        from app.api.routes import system as system_routes
        from app.schemas.difficult_words import (
            DifficultWordPracticeAttemptRead,
            DifficultWordProgressSummaryRead,
        )

        captured: dict[str, object] = {}
        sample_read = DifficultWordPracticeAttemptRead(
            attempt_id=uuid4(),
            child_id=CHILD_A,
            normalized_word="mèo",
            display_text="mèo",
            attempt_number=1,
            state="COMPLETED",
            assessment_status="CORRECT",
            recognition_source="BROWSER_SPEECH",
            spoken_transcript="mèo",
            confidence=0.95,
            audio_duration_ms=500,
            assessment_version=1,
            started_at=NOW,
            completed_at=NOW,
            feedback_message="Giỏi lắm!",
            word_progress=DifficultWordProgressSummaryRead(
                normalized_word="mèo",
                practice_status="COMPLETED",
                practice_attempts_count=1,
                practice_correct_count=1,
                practice_incorrect_count=0,
                practice_uncertain_count=0,
                consecutive_correct_count=1,
                required_consecutive_correct=1,
                last_practiced_at=NOW,
                last_practice_status="CORRECT",
            ),
            next_recommended_word=None,
            evidence_count_unchanged=True,
        )

        class _StubService:
            async def evaluate_word_direct(self, child_id, actor_id, **kwargs):
                captured["direct"] = kwargs
                return sample_read

            async def evaluate_audio_attempt(self, child_id, attempt_id, actor_id, **kwargs):
                captured["audio"] = kwargs
                return sample_read

        app = FastAPI()
        app.include_router(system_routes.router, prefix="/system")
        app.dependency_overrides[get_current_parent_id] = lambda: ACTOR
        app.dependency_overrides[get_db] = lambda: object()

        with patch.object(system_routes, "_difficult_words_service", return_value=_StubService()):
            with TestClient(app) as client:
                r1 = client.post(
                    f"/system/difficult-words/{CHILD_A}/practice/evaluate",
                    data={
                        "request_id": str(uuid4()),
                        "normalized_word": "mèo",
                        "browser_transcript": "mèo",
                        "audio_quality_status": "BROWSER_WASM_VERIFIED",
                        "include_next_recommended": "false",
                        "ephemeral_transcript": "true",
                        "assisted": "true",
                    },
                )
                self.assertEqual(r1.status_code, 200)
                self.assertIs(captured["direct"]["include_next_recommended"], False)
                self.assertIs(captured["direct"]["ephemeral_transcript"], True)
                self.assertIs(captured["direct"].get("assisted"), True)
                self.assertEqual(captured["direct"]["policy"].source, "difficult_word_practice")

                r2 = client.post(
                    f"/system/difficult-words/{CHILD_A}/practice/{uuid4()}/evaluate-audio",
                    data={
                        "completion_request_id": str(uuid4()),
                        "provider_mode": "local_with_google_fallback",
                        "allow_google_stt": "true",
                        "assisted": "true",
                    },
                    files={"file": ("p.wav", b"RIFF1234", "audio/wav")},
                )
                self.assertEqual(r2.status_code, 200)
                self.assertIs(captured["audio"].get("assisted"), True)
                self.assertEqual(captured["audio"]["policy"].provider_mode, "local_with_google_fallback")
                self.assertTrue(captured["audio"]["policy"].allow_google_stt)
                self.assertEqual(captured["audio"]["policy"].source, "difficult_word_practice")


if __name__ == "__main__":
    unittest.main()
