import os
import asyncio
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch
from uuid import UUID, uuid4

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import inspect
from sqlalchemy.dialects import postgresql
from sqlalchemy.exc import MissingGreenlet
from sqlalchemy.orm import make_transient_to_detached

from app.api.deps import get_current_parent_id, get_db
from app.api.routes import sentence_shooter as sentence_shooter_routes
from app.models import Book, ChildProfile, GameAttempt, GameRound, GameSession
from app.repositories.sentence_shooter_repository import SentenceShooterRepository
from app.schemas.sentence_shooter import SentenceShooterSessionCreate
from app.services.games.scoring import stars_for_round
from app.services.games.sentence_extraction import (
    extract_verified_sentences,
    normalize_token,
)
from app.services.games.sentence_shooter_service import SentenceShooterService
from app.services.games.sentence_shuffling import shuffle_token_ids


PARENT_ID = UUID("11111111-1111-4111-8111-111111111111")
CHILD_ID = UUID("22222222-2222-4222-8222-222222222222")
OTHER_CHILD_ID = UUID("99999999-9999-4999-8999-999999999999")
BOOK_ID = UUID("33333333-3333-4333-8333-333333333333")
PAGE_ID = UUID("44444444-4444-4444-8444-444444444444")
REVISION_ID = UUID("55555555-5555-4555-8555-555555555555")
VERIFIED_TEXT = "Bé đang đọc sách. Bé thích xem truyện."


def source_rows():
    book = SimpleNamespace(
        Id=BOOK_ID,
        Name="Cuốn sách nhỏ",
        Title="Cuốn sách nhỏ",
        Author="Tác giả",
        MinGrade=1,
        MaxGrade=5,
        LifecycleStatus="ACTIVE",
    )
    page = SimpleNamespace(Id=PAGE_ID, BookId=BOOK_ID, PageNumber=1)
    revision = SimpleNamespace(
        Id=REVISION_ID,
        PageId=PAGE_ID,
        VerificationStatus="VERIFIED",
        VerifiedText=VERIFIED_TEXT,
    )
    words = [
        SimpleNamespace(
            Id=uuid4(),
            WordIndex=index,
            LineIndex=0,
            Text=token,
            NormalizedText=normalize_token(token),
        )
        for index, token in enumerate(VERIFIED_TEXT.split())
    ]
    return book, page, revision, words


class FakeSentenceShooterRepository:
    def __init__(self):
        self.book_record, self.page, self.revision, words = source_rows()
        self.rows = [
            (self.book_record, self.page, self.revision, word) for word in words
        ]
        self.child = SimpleNamespace(Id=CHILD_ID, ParentId=PARENT_ID, Grade=2)
        self.sessions: list[GameSession] = []
        self.rounds_by_session: list[GameRound] = []
        self.attempts: list[GameAttempt] = []

    async def profile_role(self, profile_id):
        return "parent" if profile_id == PARENT_ID else None

    async def child_owned_by(self, child_id, parent_id):
        if child_id == self.child.Id and parent_id == self.child.ParentId:
            return self.child
        return None

    async def verified_word_rows(self, grade, book_id=None, *, parent_id=None):
        if book_id is not None and book_id != BOOK_ID:
            return []
        return self.rows if 1 <= grade <= 5 else []

    async def book(self, book_id):
        return self.book_record if book_id == BOOK_ID else None

    async def book_for_session(self, book_id, *, parent_id=None):
        return self.book_record if book_id == BOOK_ID else None

    async def session_for_parent(self, session_id, parent_id, *, lock=False):
        session = next(
            (row for row in self.sessions if row.Id == session_id),
            None,
        )
        if session is None or session.ChildProfileId != self.child.Id:
            return None
        return session if parent_id == self.child.ParentId else None

    async def game_round(self, session_id, round_id, *, lock=False):
        return next(
            (
                row
                for row in self.rounds_by_session
                if row.GameSessionId == session_id and row.Id == round_id
            ),
            None,
        )

    async def rounds(self, session_id):
        return sorted(
            [row for row in self.rounds_by_session if row.GameSessionId == session_id],
            key=lambda row: row.RoundNumber,
        )

    async def attempt(self, session_id, request_id):
        return next(
            (
                row
                for row in self.attempts
                if row.GameSessionId == session_id and row.RequestId == request_id
            ),
            None,
        )

    def add(self, row):
        if isinstance(row, GameSession):
            self.sessions.append(row)
        elif isinstance(row, GameRound):
            self.rounds_by_session.append(row)
        elif isinstance(row, GameAttempt):
            self.attempts.append(row)

    def add_all(self, rows):
        for row in rows:
            self.add(row)

    async def flush(self):
        return None

    async def commit(self):
        return None

    async def rollback(self):
        return None


class CommitExpiringSentenceShooterRepository(FakeSentenceShooterRepository):
    """Simulate SQLAlchemy expiration to guard response construction after commit."""

    def __init__(self):
        super().__init__()
        self.expire_on_next_commit = False

    async def commit(self):
        if not self.expire_on_next_commit:
            return None
        self.expire_on_next_commit = False
        for row in [*self.sessions, *self.rounds_by_session]:
            make_transient_to_detached(row)
            state = inspect(row)
            for attribute in state.mapper.column_attrs:
                state.dict.pop(attribute.key, None)
                state.expired_attributes.add(attribute.key)


class SentenceExtractionTests(unittest.TestCase):
    def make_words(self, text: str):
        return [
            SimpleNamespace(
                Id=uuid4(),
                WordIndex=index,
                LineIndex=0,
                Text=token,
                NormalizedText=normalize_token(token),
            )
            for index, token in enumerate(text.split())
        ]

    def test_extracts_sentences_and_keeps_punctuation_attached(self):
        text = "Bé đang đọc sách. Bé thích xem truyện!"
        words = self.make_words(text)

        sentences = extract_verified_sentences(text, words)

        self.assertEqual([item.text for item in sentences], [
            "Bé đang đọc sách.",
            "Bé thích xem truyện!",
        ])
        self.assertEqual(sentences[0].tokens[-1].text, "sách.")
        self.assertNotEqual(sentences[0].tokens[0].token_id, sentences[1].tokens[0].token_id)

    def test_unicode_normalization_preserves_tone_marks(self):
        composed = "má"
        decomposed = "ma\u0301"
        self.assertEqual(normalize_token(composed), normalize_token(decomposed))
        self.assertNotEqual(normalize_token("ma"), normalize_token("má"))

    def test_inconsistent_or_missing_verified_word_data_is_rejected(self):
        text = "Bé đang đọc sách."
        words = self.make_words(text)
        words[2].Text = "viết"

        self.assertEqual(extract_verified_sentences(text, words), [])
        self.assertEqual(extract_verified_sentences(text, []), [])

    def test_short_sentences_are_not_returned(self):
        text = "Bé đi."
        self.assertEqual(
            extract_verified_sentences(text, self.make_words(text)),
            [],
        )

    def test_dialogue_and_detached_punctuation_are_not_game_words(self):
        text = "– Bé đọc sách !\n“ Mèo con ngủ … ”"
        for rows_text in (text, "Bé đọc sách Mèo con ngủ"):
            with self.subTest(rows_text=rows_text):
                words = self.make_words(rows_text)
                result = extract_verified_sentences(text, words, min_tokens=3, max_tokens=3)
                self.assertEqual(len(result), 2)
                self.assertEqual([len(s.tokens) for s in result], [3, 3])
                self.assertEqual(result[0].text, "– Bé đọc sách!")
                self.assertEqual(result[1].text, "“Mèo con ngủ…”")
                self.assertEqual(
                    [t.token_id for s in result for t in s.tokens],
                    [row.Id for row in words if any(c.isalpha() for c in row.Text)],
                )

    def test_only_the_unaligned_sentence_is_excluded(self):
        text = "Bé đi học. Mẹ tưới hoa. Chim hót vang."
        for bad_sentence in ("Mẹ hoa.", "Mẹ tưới lá.", "Mẹ đang tưới hoa."):
            with self.subTest(bad_sentence=bad_sentence):
                words = self.make_words(f"Bé đi học. {bad_sentence} Chim hót vang.")
                result = extract_verified_sentences(text, words)
                self.assertEqual([s.text for s in result], ["Bé đi học.", "Chim hót vang."])
                self.assertEqual(result[1].tokens[0].token_id, words[-3].Id)

    def test_never_accept_duplicate_row_ids_or_unverified_words(self):
        words = self.make_words("Hoa hồng nở.")
        words[1].Id = words[0].Id
        self.assertEqual(extract_verified_sentences("Hoa hồng nở.", words), [])
        self.assertEqual(extract_verified_sentences("Hoa hồng nở.", self.make_words("Hoa hông nở.")), [])

    def test_newline_is_a_fallback_boundary_without_sentence_punctuation(self):
        text = "Bé đang đọc sách\nBé thích xem truyện"
        sentences = extract_verified_sentences(text, self.make_words(text))
        self.assertEqual(len(sentences), 2)

    def test_verified_word_index_takes_precedence_over_noisy_line_geometry(self):
        text = "Bé ôm mèo. Mẹ đọc sách."
        words = self.make_words(text)
        for row, line in zip(words, [0, 2, 0, 1, 3, 1], strict=True):
            row.LineIndex = line
        sentences = extract_verified_sentences(text, reversed(words))
        self.assertEqual([s.text for s in sentences], ["Bé ôm mèo.", "Mẹ đọc sách."])
        self.assertEqual(
            [token.token_id for sentence in sentences for token in sentence.tokens],
            [row.Id for row in words],
        )

    def test_legacy_line_relative_word_indices_still_follow_line_order(self):
        text = "Bé ôm mèo. Mẹ đọc sách."
        words = self.make_words(text)
        for index, row in enumerate(words):
            row.LineIndex, row.WordIndex = divmod(index, 3)
        sentences = extract_verified_sentences(text, reversed(words))
        self.assertEqual([s.text for s in sentences], ["Bé ôm mèo.", "Mẹ đọc sách."])

    def test_shuffle_preserves_every_unique_token_and_changes_order(self):
        class NoOpRandom:
            def shuffle(self, values):
                return None

            def randrange(self, start, stop=None):
                return start

        token_ids = [uuid4(), uuid4(), uuid4(), uuid4()]
        shuffled = shuffle_token_ids(token_ids, rng=NoOpRandom())

        self.assertCountEqual(shuffled, token_ids)
        self.assertNotEqual(shuffled, token_ids)

    def test_scoring_never_removes_all_stars(self):
        self.assertEqual(stars_for_round(0, 0), 3)
        self.assertEqual(stars_for_round(1, 0), 2)
        self.assertEqual(stars_for_round(1, 1), 1)
        self.assertEqual(stars_for_round(20, 20), 1)


class SentenceShooterServiceTests(unittest.IsolatedAsyncioTestCase):
    def make_service(self):
        repository = FakeSentenceShooterRepository()
        return SentenceShooterService(repository), repository

    async def start(self, service, total_rounds=2):
        return await service.create_session(
            PARENT_ID,
            SentenceShooterSessionCreate(
                child_id=CHILD_ID,
                book_id=BOOK_ID,
                difficulty="easy",
                total_rounds=total_rounds,
            ),
        )

    async def test_book_list_only_includes_books_with_enough_verified_sentences(self):
        service, _ = self.make_service()

        books = await service.list_books(PARENT_ID, CHILD_ID, "easy", total_rounds=2)
        unavailable = await service.list_books(
            PARENT_ID,
            CHILD_ID,
            "easy",
            total_rounds=3,
        )

        self.assertEqual(len(books), 1)
        self.assertEqual(books[0].available_rounds, 2)
        self.assertEqual(unavailable, [])

    async def test_owned_books_are_visible_from_lobby_through_result(self):
        service, repo = self.make_service()
        repo.book_record.VisibilityScope = "PARENT_PRIVATE"

        async def owned_rows(grade, book_id=None, *, parent_id=None):
            return repo.rows if parent_id == PARENT_ID and grade == 2 else []

        repo.verified_word_rows = owned_rows
        books = await service.list_books(PARENT_ID, CHILD_ID, "easy", 1)
        self.assertEqual([book.id for book in books], [BOOK_ID])
        self.assertEqual(books[0].visibility_scope, "PARENT_PRIVATE")
        session = await self.start(service, total_rounds=1)
        self.assertEqual(session.book.visibility_scope, "PARENT_PRIVATE")
        result = await service.result(PARENT_ID, session.session_id)
        self.assertEqual(result.book.visibility_scope, "PARENT_PRIVATE")

    async def test_opt_in_shorter_game_or_another_difficulty_is_actually_playable(self):
        service, repo = self.make_service()
        for requested in ("easy", "medium", "challenge"):
            options = await service.list_books(
                PARENT_ID, CHILD_ID, requested, 3, include_alternatives=True
            )
            self.assertEqual(len(options), 1)
            option = options[0]
            self.assertEqual((option.suggested_difficulty, option.available_rounds), ("easy", 2))
            session = await service.create_session(PARENT_ID, SentenceShooterSessionCreate(
                child_id=CHILD_ID, book_id=option.id, difficulty=option.suggested_difficulty,
                total_rounds=min(3, option.available_rounds),
            ))
            self.assertEqual(session.total_rounds, 2)
        repo.rows = []
        self.assertEqual(await service.list_books(
            PARENT_ID, CHILD_ID, "easy", 3, include_alternatives=True
        ), [])

    async def test_lobby_prioritizes_the_closest_level_and_prefers_easier_books_on_a_tie(self):
        service, repo = self.make_service()
        repo.book_record.Title = "Z"

        def add_book(title, sentence):
            book, page, revision, _ = source_rows()
            book.Title = title
            book.Id = page.BookId = uuid4()
            page.Id = revision.PageId = uuid4()
            revision.Id = uuid4()
            revision.VerifiedText = sentence
            repo.rows.extend(
                (book, page, revision, SimpleNamespace(
                    Id=uuid4(), WordIndex=i, LineIndex=0, Text=token,
                ))
                for i, token in enumerate(sentence.split())
            )

        add_book("A", "Bé đang đọc một cuốn sách rất hay ở trong vườn.")
        offers = await service.list_books(
            PARENT_ID, CHILD_ID, "medium", 3, include_alternatives=True
        )
        self.assertEqual([book.suggested_difficulty for book in offers], ["easy", "challenge"])

        add_book("M", "Bé cùng mẹ đi dạo công viên.")
        for requested, expected in (
            ("easy", ["easy", "medium", "challenge"]),
            ("medium", ["medium", "easy", "challenge"]),
            ("challenge", ["challenge", "medium", "easy"]),
        ):
            offers = await service.list_books(
                PARENT_ID, CHILD_ID, requested, 3, include_alternatives=True
            )
            self.assertEqual([book.suggested_difficulty for book in offers], expected)

    async def test_shared_sentences_in_distinct_books_remain_selectable_by_autoplay(self):
        service, repo = self.make_service()
        other_book, other_page, other_revision, words = source_rows()
        other_book.Id = other_page.BookId = uuid4()
        other_page.Id = other_revision.PageId = uuid4()
        other_revision.Id = uuid4()
        repo.rows.extend((other_book, other_page, other_revision, word) for word in words)
        session = await service.create_session(PARENT_ID, SentenceShooterSessionCreate(
            child_id=CHILD_ID, book_id=other_book.Id, auto_select_book=True,
            difficulty="easy", total_rounds=2,
        ))
        self.assertEqual(session.book.id, other_book.Id)

    async def test_start_returns_shuffled_tokens_without_answer_order(self):
        service, repository = self.make_service()

        response = await self.start(service)
        saved_round = repository.rounds_by_session[0]

        self.assertEqual(response.round.token_count, 4)
        self.assertCountEqual(
            [str(token.id) for token in response.round.tokens],
            saved_round.ExpectedTokenIds,
        )
        self.assertNotIn("expected_token_ids", response.round.model_dump())
        self.assertNotIn("sentence", response.model_dump())

    async def test_child_attributes_are_snapshotted_before_verified_read_rollback(self):
        service, repository = self.make_service()

        class ExpiringChild:
            ParentId = PARENT_ID

            def __init__(self):
                self.expired = False

            @property
            def Id(self):
                if self.expired:
                    raise MissingGreenlet("expired child id attempted implicit async I/O")
                return CHILD_ID

            @property
            def Grade(self):
                if self.expired:
                    raise MissingGreenlet("expired child grade attempted implicit async I/O")
                return 2

        child = ExpiringChild()
        repository.child = child

        async def rows_after_rollback(_grade, book_id=None, *, parent_id=None):
            child.expired = True
            return repository.rows if book_id == BOOK_ID else []

        repository.verified_word_rows = rows_after_rollback
        response = await self.start(service)

        self.assertEqual(response.session_id, repository.sessions[0].Id)
        self.assertEqual(response.book.id, BOOK_ID)

    async def test_create_session_response_does_not_read_expired_rows_after_commit(self):
        repository = CommitExpiringSentenceShooterRepository()
        repository.expire_on_next_commit = True
        service = SentenceShooterService(repository)

        response = await self.start(service)

        self.assertIsInstance(response.session_id, UUID)
        self.assertEqual(len(repository.sessions), 1)
        self.assertEqual(response.total_rounds, 2)
        self.assertEqual(response.round.token_count, 4)

    async def test_hint_response_does_not_read_expired_rows_after_commit(self):
        repository = CommitExpiringSentenceShooterRepository()
        service = SentenceShooterService(repository)
        session = await self.start(service)
        expected_token_id = UUID(repository.rounds_by_session[0].ExpectedTokenIds[0])
        repository.expire_on_next_commit = True

        response = await service.hint(
            PARENT_ID,
            session.session_id,
            session.round.round_id,
        )

        self.assertEqual(response.target_token_id, expected_token_id)
        self.assertEqual(response.hint_count, 1)

    async def test_abandon_response_does_not_read_expired_rows_after_commit(self):
        repository = CommitExpiringSentenceShooterRepository()
        service = SentenceShooterService(repository)
        session = await self.start(service, total_rounds=1)
        repository.expire_on_next_commit = True

        response = await service.abandon(PARENT_ID, session.session_id)

        self.assertEqual(response.session_id, session.session_id)
        self.assertEqual(response.status, "ABANDONED")

    async def test_create_session_rejects_missing_child_without_database_exception(self):
        service, _ = self.make_service()
        payload = SentenceShooterSessionCreate(
            child_id=OTHER_CHILD_ID,
            book_id=BOOK_ID,
            difficulty="easy",
            total_rounds=2,
        )

        with self.assertRaises(HTTPException) as raised:
            await service.create_session(PARENT_ID, payload)

        self.assertEqual(raised.exception.status_code, 404)

    async def test_create_session_rejects_grade_inconsistent_with_verified_rows(self):
        service, repository = self.make_service()
        repository.book_record.MinGrade = 3
        repository.verified_word_rows = lambda _grade, _book_id=None, **kwargs: asyncio.sleep(0, result=[])

        with self.assertRaises(HTTPException) as raised:
            await self.start(service)

        self.assertEqual(raised.exception.status_code, 404)

    async def test_create_session_rejects_unknown_book(self):
        service, repository = self.make_service()
        repository.verified_word_rows = lambda _grade, _book_id=None, **kwargs: asyncio.sleep(0, result=[])
        payload = SentenceShooterSessionCreate(
            child_id=CHILD_ID,
            book_id=OTHER_CHILD_ID,
            difficulty="easy",
            total_rounds=2,
        )

        with self.assertRaises(HTTPException) as raised:
            await service.create_session(PARENT_ID, payload)

        self.assertEqual(raised.exception.status_code, 404)

    async def test_create_session_returns_conflict_for_valid_book_without_content(self):
        service, repository = self.make_service()
        repository.verified_word_rows = lambda _grade, _book_id=None, **kwargs: asyncio.sleep(0, result=[])

        with self.assertRaises(HTTPException) as raised:
            await self.start(service)

        self.assertEqual(raised.exception.status_code, 409)
        self.assertEqual(raised.exception.detail, "INSUFFICIENT_CONTENT")

    async def test_wrong_shot_is_not_consumed_and_duplicate_request_is_idempotent(self):
        service, repository = self.make_service()
        session = await self.start(service)
        game_round = repository.rounds_by_session[0]
        expected_first = game_round.ExpectedTokenIds[0]
        wrong_token_id = next(
            UUID(token_id)
            for token_id in game_round.ShuffledTokenIds
            if token_id != expected_first
        )
        request_id = uuid4()

        first = await service.shoot(
            PARENT_ID,
            session.session_id,
            session.round.round_id,
            wrong_token_id,
            request_id,
        )
        duplicate = await service.shoot(
            PARENT_ID,
            session.session_id,
            session.round.round_id,
            wrong_token_id,
            request_id,
        )

        self.assertFalse(first.is_correct)
        self.assertEqual(first.next_expected_position, 0)
        self.assertEqual(first.mistakes_total, 1)
        self.assertEqual(duplicate, first)
        self.assertEqual(len(repository.attempts), 1)

    async def test_correct_shot_cannot_be_used_twice_and_session_finishes(self):
        service, repository = self.make_service()
        repository.rows = repository.rows[:4]
        repository.revision.VerifiedText = "Bé đang đọc sách."
        session = await self.start(service, total_rounds=1)
        game_round = repository.rounds_by_session[0]
        first_token_id = UUID(game_round.ExpectedTokenIds[0])

        await service.shoot(
            PARENT_ID,
            session.session_id,
            session.round.round_id,
            first_token_id,
            uuid4(),
        )
        with self.assertRaises(HTTPException) as repeated:
            await service.shoot(
                PARENT_ID,
                session.session_id,
                session.round.round_id,
                first_token_id,
                uuid4(),
            )
        self.assertEqual(repeated.exception.status_code, 409)

        for token_id in game_round.ExpectedTokenIds[1:]:
            result = await service.shoot(
                PARENT_ID,
                session.session_id,
                session.round.round_id,
                UUID(token_id),
                uuid4(),
            )
        self.assertTrue(result.round_completed)
        self.assertTrue(result.session_completed)
        self.assertEqual(result.completed_sentence, "Bé đang đọc sách.")

        with self.assertRaises(HTTPException) as completed:
            await service.shoot(
                PARENT_ID,
                session.session_id,
                session.round.round_id,
                UUID(game_round.ExpectedTokenIds[0]),
                uuid4(),
            )
        self.assertEqual(completed.exception.status_code, 409)

    async def test_hint_next_round_and_result_are_saved_server_side(self):
        service, repository = self.make_service()
        session = await self.start(service)
        first_round = repository.rounds_by_session[0]
        hint = await service.hint(PARENT_ID, session.session_id, first_round.Id)
        self.assertEqual(hint.target_token_id, UUID(first_round.ExpectedTokenIds[0]))
        self.assertEqual(repository.sessions[0].HintCount, 1)

        for token_id in first_round.ExpectedTokenIds:
            await service.shoot(
                PARENT_ID,
                session.session_id,
                first_round.Id,
                UUID(token_id),
                uuid4(),
            )
        next_round = await service.next_round(
            PARENT_ID,
            session.session_id,
            first_round.Id,
        )
        self.assertEqual(next_round.round.round_number, 2)

        second_round = repository.rounds_by_session[1]
        for token_id in second_round.ExpectedTokenIds:
            await service.shoot(
                PARENT_ID,
                session.session_id,
                second_round.Id,
                UUID(token_id),
                uuid4(),
            )
        repository.sessions[0].StartedAt = datetime(
            2026, 1, 1, tzinfo=timezone.utc
        )
        repository.sessions[0].CompletedAt = datetime(
            2026, 1, 1, 0, 0, 10, tzinfo=timezone.utc
        )
        result = await service.result(PARENT_ID, session.session_id)
        self.assertEqual(result.status, "COMPLETED")
        self.assertEqual(result.completed_rounds, 2)
        self.assertEqual(result.correct_count, 8)
        self.assertEqual(result.hint_count, 1)
        self.assertGreaterEqual(result.total_stars, 2)
        self.assertEqual(result.started_at.tzinfo, timezone.utc)
        self.assertEqual(result.duration_seconds, 10)

    async def test_abandon_stores_end_time_and_is_idempotent(self):
        service, repository = self.make_service()
        session = await self.start(service, total_rounds=1)
        game_session = repository.sessions[0]
        game_session.StartedAt = datetime(2026, 1, 1, tzinfo=timezone.utc)

        abandoned = await service.abandon(PARENT_ID, session.session_id)
        first_end_time = game_session.CompletedAt
        repeated = await service.abandon(PARENT_ID, session.session_id)
        result = await service.result(PARENT_ID, session.session_id)

        self.assertEqual(abandoned.status, "ABANDONED")
        self.assertEqual(repeated.status, "ABANDONED")
        self.assertIsNotNone(first_end_time)
        self.assertEqual(game_session.CompletedAt, first_end_time)
        self.assertEqual(
            result.duration_seconds,
            int((first_end_time - game_session.StartedAt).total_seconds()),
        )

    async def test_parent_cannot_start_for_another_parents_child(self):
        service, _ = self.make_service()

        with self.assertRaises(HTTPException) as error:
            await service.list_books(PARENT_ID, OTHER_CHILD_ID, "easy")
        self.assertEqual(error.exception.status_code, 404)


def make_api_client(actor_id: UUID = PARENT_ID) -> TestClient:
    app = FastAPI()
    app.include_router(
        sentence_shooter_routes.router,
        prefix="/games/sentence-shooter",
    )

    async def fake_db():
        return object()

    app.dependency_overrides[get_db] = fake_db
    app.dependency_overrides[get_current_parent_id] = lambda: actor_id
    return TestClient(app)


class SentenceShooterApiTests(unittest.TestCase):
    def test_lobby_can_opt_into_a_shorter_private_book_and_play_its_exact_offer(self):
        repo = FakeSentenceShooterRepository()
        repo.book_record.VisibilityScope = "PARENT_PRIVATE"
        service = SentenceShooterService(repo)
        params = {"child_id": str(CHILD_ID), "difficulty": "challenge", "total_rounds": 5}
        with patch.object(sentence_shooter_routes, "build_service", return_value=service), make_api_client() as client:
            path = "/games/sentence-shooter/books"
            self.assertEqual(client.get(path, params=params).json(), [])
            response = client.get(path, params={**params, "include_alternatives": "true"})
            self.assertEqual(response.status_code, 200)
            offer, = response.json()
            self.assertEqual(offer["available_rounds"], 2)
            self.assertEqual(offer["suggested_difficulty"], "easy")
            self.assertEqual(offer["visibility_scope"], "PARENT_PRIVATE")
            played = client.post("/games/sentence-shooter/sessions", json={
                "child_id": str(CHILD_ID),
                "book_id": offer["id"],
                "difficulty": offer["suggested_difficulty"],
                "total_rounds": offer["available_rounds"],
            })
            self.assertEqual(played.status_code, 201)
            self.assertEqual(played.json()["book"]["visibility_scope"], "PARENT_PRIVATE")
            self.assertEqual(played.json()["total_rounds"], 2)

    def test_create_session_api_does_not_expose_expected_token_order(self):
        service = SentenceShooterService(FakeSentenceShooterRepository())
        with patch.object(
            sentence_shooter_routes,
            "build_service",
            return_value=service,
        ):
            with make_api_client() as client:
                response = client.post(
                    "/games/sentence-shooter/sessions",
                    json={
                        "child_id": str(CHILD_ID),
                        "book_id": str(BOOK_ID),
                        "difficulty": "easy",
                        "total_rounds": 2,
                    },
                )

        self.assertEqual(response.status_code, 201)
        body = response.json()
        self.assertEqual(body["round"]["token_count"], 4)
        self.assertNotIn("expected_token_ids", body["round"])
        self.assertNotIn("sentence", body)

    def test_session_api_requires_the_existing_supabase_auth_dependency(self):
        app = FastAPI()
        app.include_router(
            sentence_shooter_routes.router,
            prefix="/games/sentence-shooter",
        )

        async def fake_db():
            return object()

        app.dependency_overrides[get_db] = fake_db
        with TestClient(app) as client:
            response = client.get(
                "/games/sentence-shooter/books",
                params={"child_id": str(CHILD_ID)},
            )

        self.assertEqual(response.status_code, 401)

    def test_repeated_and_concurrent_book_requests_remain_successful(self):
        class FakeBookListService:
            async def list_books(self, *_args, **_kwargs):
                await asyncio.sleep(0.005)
                return []

        service = FakeBookListService()

        def request_books(_index):
            with make_api_client() as client:
                return client.get(
                    "/games/sentence-shooter/books",
                    params={
                        "child_id": str(CHILD_ID),
                        "difficulty": "easy",
                        "total_rounds": "3",
                    },
                )

        with patch.object(
            sentence_shooter_routes,
            "build_service",
            return_value=service,
        ):
            with ThreadPoolExecutor(max_workers=8) as executor:
                responses = list(executor.map(request_books, range(16)))

        self.assertEqual(len(responses), 16)
        self.assertTrue(all(response.status_code == 200 for response in responses))
        self.assertTrue(all(response.json() == [] for response in responses))

    def test_concurrent_session_creation_preserves_api_contract(self):
        repository = FakeSentenceShooterRepository()
        service = SentenceShooterService(repository)

        def create_session(_index):
            with make_api_client() as client:
                return client.post(
                    "/games/sentence-shooter/sessions",
                    json={
                        "child_id": str(CHILD_ID),
                        "book_id": str(BOOK_ID),
                        "difficulty": "easy",
                        "total_rounds": 2,
                    },
                )

        with patch.object(
            sentence_shooter_routes,
            "build_service",
            return_value=service,
        ):
            with ThreadPoolExecutor(max_workers=8) as executor:
                responses = list(executor.map(create_session, range(16)))

        self.assertEqual(len(responses), 16)
        self.assertTrue(all(response.status_code == 201 for response in responses))
        self.assertEqual(
            len({response.json()["session_id"] for response in responses}),
            16,
        )
        self.assertEqual(len(repository.sessions), 16)


class SentenceShooterRepositoryTests(unittest.IsolatedAsyncioTestCase):
    async def test_owned_child_returns_scalar_projection_not_expirable_orm_entity(self):
        class Result:
            def one_or_none(self):
                return SimpleNamespace(Id=CHILD_ID, Grade=2)

        class FakeDatabase:
            def __init__(self):
                self.statement = None
                self.rollback_calls = 0

            async def execute(self, statement):
                self.statement = statement
                return Result()

            async def rollback(self):
                self.rollback_calls += 1

        db = FakeDatabase()
        child = await SentenceShooterRepository(db).child_owned_by(
            CHILD_ID,
            PARENT_ID,
        )
        await db.rollback()

        self.assertEqual(child.Id, CHILD_ID)
        self.assertEqual(child.Grade, 2)
        self.assertNotIsInstance(child, ChildProfile)
        self.assertEqual(db.rollback_calls, 1)
        sql = str(db.statement.compile(dialect=postgresql.dialect())).lower()
        self.assertIn("select childprofiles.id, childprofiles.grade", sql)
        self.assertIn("childprofiles.parentid", sql)

    async def test_book_for_session_returns_scalar_projection(self):
        class Result:
            def one_or_none(self):
                return SimpleNamespace(
                    Id=BOOK_ID,
                    Name="Story",
                    Title="Story",
                    Author="Author",
                    MinGrade=1,
                    MaxGrade=5,
                    LifecycleStatus="ACTIVE",
                    VisibilityScope="CATALOG",
                )

        class FakeDatabase:
            async def execute(self, statement):
                self.statement = statement
                return Result()

        db = FakeDatabase()
        book = await SentenceShooterRepository(db).book_for_session(BOOK_ID)

        self.assertEqual(book.Id, BOOK_ID)
        self.assertEqual(book.MinGrade, 1)
        self.assertNotIsInstance(book, Book)
        sql = str(db.statement.compile(dialect=postgresql.dialect())).lower()
        self.assertIn("select books.id, books.name", sql)
        self.assertIn("books.lifecyclestatus", sql)

    async def test_verified_word_query_selects_only_game_columns(self):
        from uuid import uuid4

        class Result:
            def __init__(self, rows):
                self._rows = rows

            def all(self):
                return self._rows

        book_id, page_id, revision_id, word_id = (uuid4() for _ in range(4))
        page_row = (
            book_id,
            "Story",
            "Story",
            "Author",
            1,
            5,
            "ACTIVE",
            "CATALOG",
            page_id,
            book_id,
            1,
            revision_id,
            page_id,
            "VERIFIED",
            "BÃ© Ä‘ang Ä‘á»c sÃ¡ch.",
        )
        word_row = (word_id, revision_id, 0, 0, "BÃ©")

        class FakeDatabase:
            def __init__(self):
                self.statements = []
                self.rollback_calls = 0

            async def execute(self, statement):
                self.statements.append(statement)
                return Result([page_row] if len(self.statements) == 1 else [word_row])

            async def rollback(self):
                self.rollback_calls += 1

        db = FakeDatabase()
        rows = await SentenceShooterRepository(db).verified_word_rows(2)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0][0].Title, "Story")
        self.assertEqual(rows[0][1].PageNumber, 1)
        self.assertEqual(rows[0][2].VerificationStatus, "VERIFIED")
        self.assertEqual(rows[0][3].Text, "BÃ©")
        self.assertEqual(db.rollback_calls, 1)
        self.assertEqual(len(db.statements), 2)

        statement_sql = [str(statement).lower() for statement in db.statements]
        sql = "\n".join(statement_sql)
        select_projections = "\n".join(
            statement.split("\nfrom ", 1)[0] for statement in statement_sql
        )
        self.assertIn("currentverifiedrevisionid", sql)
        self.assertIn("verificationstatus", sql)
        self.assertIn("lifecyclestatus", sql)
        for unused_column in ("boundingbox", "ocrconfidence", "imagepath", "drafttext", "processingmeta"):
            self.assertNotIn(unused_column, select_projections)


class SentenceShooterLatencyBundleTests(unittest.IsolatedAsyncioTestCase):
    async def test_round_completion_bundles_next_round_and_idempotent_replay(self):
        repo = FakeSentenceShooterRepository()
        service = SentenceShooterService(repo)
        session = await service.create_session(
            PARENT_ID,
            SentenceShooterSessionCreate(
                child_id=CHILD_ID,
                book_id=BOOK_ID,
                difficulty="easy",
                total_rounds=2,
            ),
        )
        first_round = repo.rounds_by_session[0]
        last_request = uuid4()
        shot = None
        for idx, tok in enumerate(first_round.ExpectedTokenIds):
            req_id = last_request if idx == len(first_round.ExpectedTokenIds) - 1 else uuid4()
            shot = await service.shoot(PARENT_ID, session.session_id, first_round.Id, UUID(tok), req_id)

        assert shot is not None
        self.assertTrue(shot.round_completed)
        self.assertFalse(shot.session_completed)
        self.assertIsNotNone(shot.next_round)
        self.assertEqual(shot.next_round.round_number, 2)

        replay = await service.shoot(
            PARENT_ID,
            session.session_id,
            first_round.Id,
            UUID(first_round.ExpectedTokenIds[-1]),
            last_request,
        )
        self.assertIsNotNone(replay.next_round)
        self.assertEqual(replay.next_round.round_id, shot.next_round.round_id)

    async def test_load_shot_bundle_compiles_single_inner_join_lock_query(self):
        from sqlalchemy.dialects import postgresql

        class Result:
            def first(self):
                return None

        class FakeDatabase:
            def __init__(self):
                self.statement = None

            async def execute(self, statement):
                self.statement = statement
                return Result()

        db = FakeDatabase()
        res = await SentenceShooterRepository(db).load_shot_bundle(
            PARENT_ID, uuid4(), uuid4(), uuid4()
        )
        self.assertIsNone(res)
        sql = str(db.statement.compile(dialect=postgresql.dialect())).lower()
        self.assertIn("for update of gamesessions, gamerounds", sql)
        self.assertIn("duplicate_snapshot", sql)
        self.assertNotIn("left outer join", sql)


class SentenceShooterV4LearningModesTests(unittest.IsolatedAsyncioTestCase):
    async def test_privatized_game_queries_keep_owner_moderation_and_page_restrictions(self):
        from unittest.mock import AsyncMock, MagicMock

        db = MagicMock()
        db.execute = AsyncMock(return_value=SimpleNamespace(all=lambda: [], first=lambda: None))
        db.scalar = AsyncMock(return_value=None)
        db.rollback = AsyncMock()
        repo = SentenceShooterRepository(db)
        await repo.verified_word_rows(2, parent_id=PARENT_ID)
        await repo.session_for_parent(uuid4(), PARENT_ID)
        await repo.load_shot_bundle(PARENT_ID, uuid4(), uuid4(), uuid4())
        await repo.load_result_bundle(PARENT_ID, uuid4())
        queries = [call.args[0] for call in [*db.execute.await_args_list, *db.scalar.await_args_list]]
        self.assertEqual(len(queries), 4)
        for query in queries:
            compiled = query.compile(dialect=postgresql.dialect())
            sql = str(compiled).lower()
            self.assertIn("books.owner_parent_id =", sql)
            self.assertIn("books.moderation_status =", sql)
            self.assertIn("books.is_deleted is false", sql)
            self.assertIn(PARENT_ID, compiled.params.values())
            if "gamesessions" in sql:
                # A second, still readable page must not authorize a snapshot
                # of a private page that has since been withdrawn.
                self.assertIn("bookpages.id = gamerounds.bookpageid", sql)
                self.assertIn("pagerevisions.id = gamerounds.pagerevisionid", sql)
        # The book-level condition alone does not exclude a second page from a held batch.
        self.assertGreaterEqual(str(queries[0]).count("parent_submission_batch_id") +
                                str(queries[0]).count("batch_total_pages"), 2)

    def make_rich_repository(
        self,
        text: str = (
            "Bé đang đọc sách. "
            "Mèo nhỏ ngủ ngon. "
            "Lan thích xem truyện tranh! "
            "Bạn có đi học không?"
        ),
        active_difficult: list[str] | None = None,
    ):
        repo = FakeSentenceShooterRepository()
        repo.revision.VerifiedText = text
        words = [
            SimpleNamespace(
                Id=uuid4(),
                WordIndex=index,
                LineIndex=0,
                Text=token,
                NormalizedText=normalize_token(token),
            )
            for index, token in enumerate(text.split())
        ]
        repo.rows = [(repo.book_record, repo.page, repo.revision, word) for word in words]
        repo.difficult_words_list = list(active_difficult or [])
        repo.evidence_records = []

        async def _active_difficult_words(_child_id, *, limit=12):
            return repo.difficult_words_list[:limit]

        async def _record_learning_evidence(entries):
            repo.evidence_records.extend(entries)
            return len(entries)

        repo.active_difficult_words = _active_difficult_words
        repo.record_learning_evidence = _record_learning_evidence
        return repo

    async def test_word_order_mode_remains_backward_compatible_and_records_evidence(self):
        repo = self.make_rich_repository()
        service = SentenceShooterService(repo)
        session = await service.create_session(
            PARENT_ID,
            SentenceShooterSessionCreate(
                child_id=CHILD_ID,
                book_id=BOOK_ID,
                difficulty="easy",
                total_rounds=1,
            ),
        )
        self.assertEqual(session.learning_mode, "WORD_ORDER")
        self.assertEqual(session.round.learning_mode, "WORD_ORDER")
        self.assertEqual(session.round.prompt_slots, [])
        game_round = repo.rounds_by_session[0]

        shot = None
        for idx, tok in enumerate(game_round.ExpectedTokenIds):
            shot = await service.shoot(
                PARENT_ID,
                session.session_id,
                game_round.Id,
                UUID(tok),
                uuid4(),
                client_shot_id=f"wo-shot-{idx}",
            )

        assert shot is not None
        self.assertTrue(shot.round_completed)
        self.assertTrue(shot.session_completed)
        self.assertGreater(shot.score, 0)
        self.assertEqual(shot.client_shot_id, f"wo-shot-{len(game_round.ExpectedTokenIds) - 1}")
        self.assertEqual([entry["skill_key"] for entry in repo.evidence_records], ["sentence_ordering"])

    async def test_fill_blank_mode_creates_blanks_and_distractors_and_validates_shots(self):
        repo = self.make_rich_repository(
            text="Bé đang đọc sách hay mỗi buổi sáng. Mèo con chạy nhảy vui vẻ ngoài sân."
        )
        service = SentenceShooterService(repo)
        session = await service.create_session(
            PARENT_ID,
            SentenceShooterSessionCreate(
                child_id=CHILD_ID,
                book_id=BOOK_ID,
                difficulty="medium",
                total_rounds=1,
                learning_mode="FILL_BLANK",
                focus_words=["sách"],
            ),
        )
        self.assertEqual(session.learning_mode, "FILL_BLANK")
        self.assertEqual(session.round.learning_mode, "FILL_BLANK")
        self.assertEqual(session.round.token_count, 2)
        self.assertGreater(len(session.round.tokens), session.round.token_count)
        blanks = [slot for slot in session.round.prompt_slots if slot.is_blank]
        fixed = [slot for slot in session.round.prompt_slots if not slot.is_blank]
        self.assertEqual(len(blanks), 2)
        self.assertGreater(len(fixed), 0)
        self.assertTrue(all(slot.text is None for slot in blanks))
        self.assertTrue(all(slot.text for slot in fixed))

        game_round = repo.rounds_by_session[0]
        expected_set = set(game_round.ExpectedTokenIds)
        distractor_id = next(
            UUID(tid) for tid in game_round.ShuffledTokenIds if tid not in expected_set
        )
        wrong = await service.shoot(
            PARENT_ID,
            session.session_id,
            game_round.Id,
            distractor_id,
            uuid4(),
            client_shot_id="fb-wrong",
        )
        self.assertFalse(wrong.is_correct)
        self.assertEqual(wrong.next_expected_position, 0)
        self.assertIsNone(wrong.grammar_tip)

        final_shot = None
        for idx, tid in enumerate(game_round.ExpectedTokenIds):
            final_shot = await service.shoot(
                PARENT_ID,
                session.session_id,
                game_round.Id,
                UUID(tid),
                uuid4(),
                client_shot_id=f"fb-ok-{idx}",
            )
        assert final_shot is not None
        self.assertTrue(final_shot.round_completed)
        self.assertIsNotNone(final_shot.completed_sentence)
        self.assertTrue(bool(final_shot.grammar_tip))
        self.assertIn("sentence_cloze", [e["skill_key"] for e in repo.evidence_records])
        self.assertIn("difficult_word_mastery", [e["skill_key"] for e in repo.evidence_records])

    async def test_grammar_focus_mode_provides_vietnamese_grammar_tip_only_after_completion(self):
        repo = self.make_rich_repository(
            text="Lan thích xem truyện tranh! Bạn có đi học không?"
        )
        service = SentenceShooterService(repo)
        session = await service.create_session(
            PARENT_ID,
            SentenceShooterSessionCreate(
                child_id=CHILD_ID,
                book_id=BOOK_ID,
                difficulty="easy",
                total_rounds=1,
                learning_mode="GRAMMAR_FOCUS",
            ),
        )
        self.assertEqual(session.learning_mode, "GRAMMAR_FOCUS")
        self.assertEqual(session.round.token_count, 1)
        self.assertGreaterEqual(len(session.round.tokens), 3)
        self.assertNotIn("grammar_tip", session.round.model_dump())

        game_round = repo.rounds_by_session[0]
        target_id = UUID(game_round.ExpectedTokenIds[0])
        shot = await service.shoot(
            PARENT_ID,
            session.session_id,
            game_round.Id,
            target_id,
            uuid4(),
            client_shot_id="gram-1",
        )
        self.assertTrue(shot.is_correct)
        self.assertTrue(shot.round_completed)
        self.assertIsNotNone(shot.grammar_tip)
        self.assertIn("Dấu", shot.grammar_tip)
        self.assertEqual([e["skill_key"] for e in repo.evidence_records], ["grammar_awareness"])

    async def test_difficult_word_prioritization_selects_matching_sentences_and_exposes_words(self):
        repo = self.make_rich_repository(
            text=(
                "Mèo nhỏ ngủ ngon. "
                "Chim xanh hót vang. "
                "Bé đang đọc truyện. "
                "Nắng vàng rực rỡ."
            ),
            active_difficult=["truyện"],
        )
        service = SentenceShooterService(repo)
        session = await service.create_session(
            PARENT_ID,
            SentenceShooterSessionCreate(
                child_id=CHILD_ID,
                book_id=BOOK_ID,
                difficulty="easy",
                total_rounds=1,
                learning_mode="WORD_ORDER",
            ),
        )
        self.assertEqual(session.practiced_difficult_words, ["truyện"])
        self.assertEqual(session.round.practiced_difficult_words, ["truyện"])
        self.assertEqual(repo.rounds_by_session[0].SentenceSnapshot, "Bé đang đọc truyện.")
        flagged = [t.text for t in session.round.tokens if t.is_difficult_word]
        self.assertEqual(flagged, ["truyện."])

        result = await service.result(PARENT_ID, session.session_id)
        self.assertEqual(result.practiced_difficult_words, ["truyện"])

    async def test_duplicate_client_shot_id_never_double_scores_even_with_different_request_id(self):
        repo = self.make_rich_repository(text="Bé đang đọc sách.")
        service = SentenceShooterService(repo)
        session = await service.create_session(
            PARENT_ID,
            SentenceShooterSessionCreate(
                child_id=CHILD_ID,
                book_id=BOOK_ID,
                difficulty="easy",
                total_rounds=1,
            ),
        )
        game_round = repo.rounds_by_session[0]
        first_token = UUID(game_round.ExpectedTokenIds[0])

        first = await service.shoot(
            PARENT_ID,
            session.session_id,
            game_round.Id,
            first_token,
            uuid4(),
            client_shot_id="client-shot-dedupe-001",
        )
        duplicate = await service.shoot(
            PARENT_ID,
            session.session_id,
            game_round.Id,
            first_token,
            uuid4(),
            client_shot_id="client-shot-dedupe-001",
        )
        self.assertTrue(first.is_correct)
        self.assertEqual(duplicate, first)
        self.assertEqual(repo.sessions[0].CorrectCount, 1)
        self.assertEqual(game_round.NextExpectedPosition, 1)
        self.assertEqual(len(repo.attempts), 1)

    def test_api_accepts_client_shot_id_without_request_id_and_preserves_legacy_contract(self):
        repo = self.make_rich_repository(text="Bé đang đọc sách.")
        service = SentenceShooterService(repo)
        with patch.object(sentence_shooter_routes, "build_service", return_value=service):
            with make_api_client() as client:
                created = client.post(
                    "/games/sentence-shooter/sessions",
                    json={
                        "child_id": str(CHILD_ID),
                        "book_id": str(BOOK_ID),
                        "difficulty": "easy",
                        "total_rounds": 1,
                        "learning_mode": "FILL_BLANK",
                        "focus_words": ["sách"],
                    },
                )
                self.assertEqual(created.status_code, 201)
                body = created.json()
                self.assertEqual(body["learning_mode"], "FILL_BLANK")
                self.assertEqual(body["practiced_difficult_words"], ["sách"])

                round_id = body["round"]["round_id"]
                expected_tok = repo.rounds_by_session[0].ExpectedTokenIds[0]
                shot_1 = client.post(
                    f"/games/sentence-shooter/sessions/{body['session_id']}/shots",
                    json={
                        "round_id": round_id,
                        "token_id": expected_tok,
                        "client_shot_id": "retry-key-42",
                    },
                )
                shot_2 = client.post(
                    f"/games/sentence-shooter/sessions/{body['session_id']}/shots",
                    json={
                        "round_id": round_id,
                        "token_id": expected_tok,
                        "client_shot_id": "retry-key-42",
                    },
                )
                self.assertEqual(shot_1.status_code, 200)
                self.assertEqual(shot_2.status_code, 200)
                self.assertEqual(shot_1.json(), shot_2.json())
                self.assertEqual(repo.sessions[0].TotalStars, shot_1.json()["total_stars"])

    async def test_repository_gracefully_handles_missing_v4_tables(self):
        class BrokenTableDatabase:
            def __init__(self):
                self.rollbacks = 0

            async def execute(self, _statement):
                raise RuntimeError("relation does not exist")

            def add(self, _row):
                return None

            async def commit(self):
                raise RuntimeError("relation learning_skill_evidence does not exist")

            async def rollback(self):
                self.rollbacks += 1

        db = BrokenTableDatabase()
        repo = SentenceShooterRepository(db)
        words = await repo.active_difficult_words(CHILD_ID)
        self.assertEqual(words, [])
        saved = await repo.record_learning_evidence(
            [
                {
                    "child_id": CHILD_ID,
                    "parent_id": PARENT_ID,
                    "skill_key": "sentence_ordering",
                    "source_record_id": str(uuid4()),
                    "score_normalized": 1.0,
                }
            ]
        )
        self.assertEqual(saved, 0)
        self.assertGreaterEqual(db.rollbacks, 2)


class SentenceShooterV41DifficultWordTests(unittest.IsolatedAsyncioTestCase):
    async def test_list_books_auto_select_and_fill_blank_prioritize_difficult_words(self):
        book_a_id = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        book_b_id = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
        book_a = SimpleNamespace(
            Id=book_a_id,
            Name="Sách A",
            Title="Chú mèo con",
            Author="Tác giả A",
            MinGrade=1,
            MaxGrade=5,
            LifecycleStatus="ACTIVE",
        )
        book_b = SimpleNamespace(
            Id=book_b_id,
            Name="Sách B",
            Title="Vườn hoa hướng dương",
            Author="Tác giả B",
            MinGrade=1,
            MaxGrade=5,
            LifecycleStatus="ACTIVE",
        )
        text_a = "Mèo con ngủ trưa trên ghế gỗ êm ái."
        text_b = "Bông hoa hướng dương nở vàng rực ngoài vườn."

        def _build_rows(book, text):
            page = SimpleNamespace(Id=uuid4(), BookId=book.Id, PageNumber=1)
            revision = SimpleNamespace(
                Id=uuid4(),
                PageId=page.Id,
                VerificationStatus="VERIFIED",
                VerifiedText=text,
            )
            return [
                (
                    book,
                    page,
                    revision,
                    SimpleNamespace(
                        Id=uuid4(),
                        WordIndex=idx,
                        LineIndex=0,
                        Text=tok,
                        NormalizedText=normalize_token(tok),
                    ),
                )
                for idx, tok in enumerate(text.split())
            ]

        rows_a = _build_rows(book_a, text_a)
        rows_b = _build_rows(book_b, text_b)

        class MultiBookRepo(FakeSentenceShooterRepository):
            def __init__(self):
                super().__init__()
                self.books_map = {book_a_id: book_a, book_b_id: book_b}
                self.all_rows = [*rows_a, *rows_b]
                self.evidence_records = []

            async def verified_word_rows(self, grade, book_id=None, *, parent_id=None):
                if book_id is not None:
                    return [r for r in self.all_rows if r[0].Id == book_id]
                return list(self.all_rows) if 1 <= grade <= 5 else []

            async def book(self, book_id):
                return self.books_map.get(book_id)

            async def book_for_session(self, book_id, *, parent_id=None):
                return self.books_map.get(book_id)

            async def active_difficult_words(self, _child_id, _parent_id=None, *, limit=12):
                return ["hướng dương"][:limit]

            async def recent_reading_book_ids(self, _child_id, _parent_id=None, *, limit=12):
                return [book_b_id][:limit]

            async def record_learning_evidence(self, entries):
                self.evidence_records.extend(entries)
                return len(entries)

        repo = MultiBookRepo()
        service = SentenceShooterService(repo)

        books = await service.list_books(PARENT_ID, CHILD_ID, "medium", total_rounds=1)
        self.assertEqual([b.id for b in books], [book_b_id, book_a_id])
        self.assertEqual(books[0].matched_difficult_words, ["hướng dương"])
        self.assertEqual(books[1].matched_difficult_words, [])

        session = await service.create_session(
            PARENT_ID,
            SentenceShooterSessionCreate(
                child_id=CHILD_ID,
                book_id=None,
                auto_select_book=True,
                difficulty="medium",
                total_rounds=1,
                learning_mode="FILL_BLANK",
            ),
        )
        self.assertEqual(session.book.id, book_b_id)
        self.assertEqual(session.practiced_difficult_words, ["hướng dương"])

        game_round = repo.rounds_by_session[0]
        expected_ids = {UUID(tok) for tok in game_round.ExpectedTokenIds}
        expected_tokens = [tok for tok in session.round.tokens if tok.id in expected_ids]
        expected_norms = {normalize_token(tok.text) for tok in expected_tokens}
        self.assertTrue({"hướng", "dương"}.issubset(expected_norms))
        self.assertTrue(all(tok.is_difficult_word for tok in expected_tokens if normalize_token(tok.text) in {"hướng", "dương"}))

        for idx, tok_id in enumerate(game_round.ExpectedTokenIds):
            await service.shoot(
                PARENT_ID,
                session.session_id,
                game_round.Id,
                UUID(tok_id),
                uuid4(),
                client_shot_id=f"v41-shot-{idx}",
            )
        skills = [entry["skill_key"] for entry in repo.evidence_records]
        self.assertIn("difficult_word_mastery", skills)
