"""Tests for AI tutor comprehension questions generated after a reading session."""

import asyncio
import json
import os
import unittest
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import patch
from uuid import UUID, uuid4

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.api.deps import get_current_parent_id, get_db
from app.api.routes import tutor_question as tutor_routes
from app.models import ComprehensionAnswer, ComprehensionQuestion
from app.services.tutor_question_service import TutorQuestionService
from app.services.tutor_questions import (
    SourcePage,
    TutorQuestionConfig,
    TutorQuestionGenerator,
)
from app.services.tutor_questions.providers import (
    GeminiQuestionProvider,
    GroqQuestionProvider,
)
from app.services.tutor_questions.rule_based import generate_rule_based
from app.services.tutor_questions.text_utils import normalize_text
from app.services.tutor_questions.types import QuestionProviderError
from app.services.tutor_questions.validators import validate_draft, validate_drafts

PARENT_ID = UUID("11111111-1111-4111-8111-111111111111")
OTHER_PARENT_ID = UUID("22222222-2222-4222-8222-222222222222")
TEXT = (
    "Bé Na có một chú mèo nhỏ. Chú mèo thích nằm bên cửa sổ. "
    "Mỗi sáng bé Na cho mèo ăn cá. Mèo kêu meo meo rất vui."
)


def make_page(page_number=1, text=TEXT) -> SourcePage:
    return SourcePage(
        page_id=uuid4(),
        revision_id=uuid4(),
        page_number=page_number,
        text=text,
        tokens=tuple(text.split()),
    )


def good_item(**overrides):
    item = {
        "type": "FACTUAL",
        "prompt": "Chú mèo thích nằm ở đâu?",
        "choices": ["Bên cửa sổ", "Trên mái nhà", "Dưới gầm bàn"],
        "correct_index": 0,
        "page_number": 1,
        "evidence": "Chú mèo thích nằm bên cửa sổ",
        "difficulty": "EASY",
    }
    item.update(overrides)
    return item


def run(coro):
    return asyncio.run(coro)


class ValidatorTests(unittest.TestCase):
    def test_correct_option_must_be_in_the_evidence_and_hidden_in_the_prompt(self):
        page = make_page()
        self.assertIsNone(validate_draft(good_item(correct_index=1), [page], "x"))
        self.assertIsNone(validate_draft(good_item(prompt="Mèo nằm bên cửa sổ phải không?"), [page], "x"))

    def test_accepts_grounded_question_and_maps_word_span(self):
        page = make_page()
        draft = validate_draft(good_item(), [page], "seed")
        self.assertIsNotNone(draft)
        self.assertEqual(draft.correct_answer, "Bên cửa sổ")
        self.assertEqual(len(draft.choices), 3)
        self.assertEqual(draft.page_id, page.page_id)
        # "Chú mèo thích nằm bên cửa sổ" starts at word 7 (zero based) and has 7 words.
        self.assertEqual(
            (draft.start_word_index, draft.end_word_index_exclusive), (7, 14)
        )

    def test_rejects_evidence_that_is_not_in_the_text(self):
        item = good_item(evidence="Chú chó thích chạy ngoài vườn")
        self.assertIsNone(validate_draft(item, [make_page()], "seed"))

    def test_rejects_malformed_output(self):
        page = make_page()
        for bad in (
            good_item(choices=["a", "b"]),
            good_item(choices=["Một", "Một", "Hai"]),
            good_item(correct_index=7),
            good_item(correct_index=True),
            good_item(prompt=""),
            good_item(type="ESSAY"),
            good_item(type="CLOZE"),  # a cloze prompt needs the ____ marker
            "not a dict",
        ):
            self.assertIsNone(validate_draft(bad, [page], "seed"), bad)

    def test_unknown_difficulty_falls_back_to_easy(self):
        draft = validate_draft(good_item(difficulty="EXPERT"), [make_page()], "seed")
        self.assertEqual(draft.difficulty, "EASY")

    def test_shuffle_is_stable_and_keeps_the_right_answer(self):
        page = make_page()
        first = validate_draft(good_item(), [page], "same")
        second = validate_draft(good_item(), [page], "same")
        self.assertEqual(first.choices, second.choices)
        self.assertEqual(first.correct_answer, "Bên cửa sổ")

    def test_drafts_are_deduplicated_and_capped(self):
        page = make_page()
        payload = {"questions": [good_item(), good_item(), good_item(prompt="Bé Na cho mèo ăn gì?",
            choices=["Cá", "Thịt", "Cơm"], evidence="bé Na cho mèo ăn cá")]}
        drafts = validate_drafts(payload, [page], count=5, seed="s")
        self.assertEqual(len(drafts), 2)
        self.assertEqual(len(validate_drafts(payload, [page], count=1, seed="s")), 1)
        self.assertEqual(validate_drafts("garbage", [page], count=3, seed="s"), [])


class RuleBasedTests(unittest.TestCase):
    def test_builds_cloze_questions_only_from_the_text(self):
        page = make_page()
        questions = generate_rule_based([page], count=3, seed="seed")
        self.assertGreaterEqual(len(questions), 1)
        words = {normalize_text(token) for token in page.tokens}
        for question in questions:
            self.assertEqual(question.type, "CLOZE")
            self.assertIn("____", question.prompt)
            self.assertIn(normalize_text(question.correct_answer), words)
            self.assertEqual(len({normalize_text(c) for c in question.choices}), len(question.choices))

    def test_is_deterministic(self):
        page = make_page()
        a = generate_rule_based([page], count=3, seed="x")
        b = generate_rule_based([page], count=3, seed="x")
        self.assertEqual([q.prompt for q in a], [q.prompt for q in b])

    def test_short_passages_with_two_choices_still_support_a_cloze(self):
        for text in ("Mèo ngủ.", "Gió! Mưa?", "Cá bơi."):
            with self.subTest(text=text):
                page = make_page(text=text)
                question, = generate_rule_based([page], count=3, seed="x")
                self.assertIn("____", question.prompt)
                self.assertEqual(
                    {normalize_text(choice) for choice in question.choices},
                    {normalize_text(word) for word in page.tokens},
                )

    def test_empty_punctuation_or_one_distinct_word_has_no_safe_choices(self):
        for text in ("", "… ?!", "Mèo, mèo!"):
            self.assertEqual(generate_rule_based([make_page(text=text)], count=3, seed="x"), [])

    def test_prioritizes_a_misread_word_in_long_unpunctuated_text(self):
        page = replace(make_page(text=TEXT.replace(".", "")), review_targets=("cửa",))
        question, = generate_rule_based([page], count=1, seed="x")
        self.assertEqual(question.correct_answer.lower(), "cửa")



def gemini_body(items):
    return {"candidates": [{"content": {"parts": [{"text": json.dumps({"questions": items})}]}}]}


def groq_body(items):
    return {"choices": [{"message": {"content": json.dumps({"questions": items})}}]}


class ProviderTests(unittest.TestCase):
    def test_gemini_parses_structured_json_and_sends_key_in_header_only(self):
        seen = {}

        def handler(request: httpx.Request) -> httpx.Response:
            seen["url"] = str(request.url)
            seen["key"] = request.headers.get("x-goog-api-key")
            seen["body"] = request.content.decode()
            return httpx.Response(200, json=gemini_body([good_item()]))

        provider = GeminiQuestionProvider(
            name="gemini-primary", model="m", api_key="SECRET", timeout_seconds=5,
            transport=httpx.MockTransport(handler),
        )
        payload = run(provider.generate(pages=[make_page()], count=3, max_chars=1000))
        self.assertEqual(payload["questions"][0]["type"], "FACTUAL")
        self.assertEqual(seen["key"], "SECRET")
        self.assertNotIn("SECRET", seen["url"])
        self.assertNotIn("SECRET", seen["body"])
        # Only book text is sent: no child or session identifiers.
        self.assertIn("Bé Na có một chú mèo", seen["body"])

    def test_http_errors_are_classified_without_vendor_details(self):
        for status_code, code in ((401, "PROVIDER_AUTHENTICATION"), (429, "PROVIDER_QUOTA"), (503, "PROVIDER_UNAVAILABLE")):
            provider = GeminiQuestionProvider(
                name="g", model="m", api_key="k", timeout_seconds=5,
                transport=httpx.MockTransport(lambda r, s=status_code: httpx.Response(s, text="vendor secret detail")),
            )
            with self.assertRaises(QuestionProviderError) as raised:
                run(provider.generate(pages=[make_page()], count=3, max_chars=1000))
            self.assertEqual(raised.exception.code, code)
            self.assertNotIn("vendor", str(raised.exception))

    def test_invalid_json_is_rejected(self):
        provider = GroqQuestionProvider(
            name="groq", model="m", api_key="k", timeout_seconds=5,
            transport=httpx.MockTransport(
                lambda r: httpx.Response(200, json={"choices": [{"message": {"content": "not json"}}]})
            ),
        )
        with self.assertRaises(QuestionProviderError) as raised:
            run(provider.generate(pages=[make_page()], count=3, max_chars=1000))
        self.assertEqual(raised.exception.code, "INVALID_RESPONSE")


class GeneratorTests(unittest.TestCase):
    def test_provider_timeouts_and_invalid_responses_still_produce_grounded_questions(self):
        hosts = set()

        def transport(request):
            hosts.add(request.url.host)
            if request.url.host == "generativelanguage.googleapis.com":
                raise httpx.ReadTimeout("fixture timeout", request=request)
            return httpx.Response(200, json={"choices": [{"message": {"content": "{broken"}}]})

        generator = TutorQuestionGenerator(
            TutorQuestionConfig(gemini_api_key="test-gemini", groq_api_key="test-groq"),
            transport=httpx.MockTransport(transport),
        )
        page = make_page(text="Mèo ngủ.")
        result = run(generator.generate([page], seed="timeout"))
        self.assertEqual(result.source, "RULE_BASED")
        self.assertEqual(len(result.questions), 1)
        self.assertEqual(hosts, {"generativelanguage.googleapis.com", "api.groq.com"})
        self.assertTrue(any("PROVIDER_TIMEOUT" in attempt for attempt in result.attempts))
        self.assertTrue(any("INVALID_RESPONSE" in attempt for attempt in result.attempts))

    def test_overall_provider_budget_stops_a_slow_model_and_runs_rules(self):
        async def slow_model(**_kwargs):
            await asyncio.sleep(1)
            return {"questions": [good_item()]}

        generator = TutorQuestionGenerator(
            TutorQuestionConfig(),
            providers=[SimpleNamespace(name="gemini-primary", generate=slow_model)],
        )
        with patch("app.services.tutor_questions.generator.AI_GENERATION_BUDGET_SECONDS", 0.01):
            result = run(generator.generate([make_page()], seed="budget"))
        self.assertEqual(result.source, "RULE_BASED")
        self.assertGreater(len(result.questions), 0)
        self.assertIn("gemini-primary:PROVIDER_TIMEOUT", result.attempts)

    def config(self, **overrides):
        values = dict(gemini_api_key="g", groq_api_key="q")
        values.update(overrides)
        return TutorQuestionConfig(**values)

    def test_falls_back_from_gemini_quota_to_groq_and_skips_other_gemini_model(self):
        calls = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append(request.url.host)
            if "googleapis" in request.url.host:
                return httpx.Response(429)
            return httpx.Response(200, json=groq_body([good_item()]))

        generator = TutorQuestionGenerator(self.config(), transport=httpx.MockTransport(handler))
        result = run(generator.generate([make_page()], seed="s"))
        self.assertEqual((result.source, result.provider), ("AI", "groq"))
        self.assertEqual(calls.count("generativelanguage.googleapis.com"), 1)
        self.assertIn("gemini-fallback:SKIPPED_FAMILY", result.attempts)

    def test_overloaded_primary_model_still_tries_the_fallback_model(self):
        calls = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append(request.url.path.split("/")[-1])
            if len(calls) == 1:
                return httpx.Response(503)
            return httpx.Response(200, json=gemini_body([good_item()]))

        generator = TutorQuestionGenerator(
            self.config(groq_api_key=None), transport=httpx.MockTransport(handler)
        )
        result = run(generator.generate([make_page()], seed="s"))
        self.assertEqual((result.source, result.provider), ("AI", "gemini-fallback"))
        self.assertEqual(len(calls), 2)

    def test_hallucinated_output_falls_back_to_rule_based(self):
        bad = good_item(evidence="Một đoạn không có trong bài đọc")
        generator = TutorQuestionGenerator(
            self.config(),
            transport=httpx.MockTransport(lambda r: httpx.Response(200, json=gemini_body([bad]) if "google" in r.url.host else groq_body([bad]))),
        )
        result = run(generator.generate([make_page()], seed="s"))
        self.assertEqual(result.source, "RULE_BASED")
        self.assertTrue(result.questions)
        self.assertIn("gemini-primary:NO_VALID_QUESTIONS", result.attempts)

    def test_no_keys_or_ai_disabled_uses_rules_without_network(self):
        def forbidden(request):
            raise AssertionError("network must not be used")

        for cfg in (TutorQuestionConfig(), self.config(ai_enabled=False)):
            generator = TutorQuestionGenerator(cfg, transport=httpx.MockTransport(forbidden))
            self.assertEqual(run(generator.generate([make_page()], seed="s")).source, "RULE_BASED")

    def test_empty_text_gives_no_questions(self):
        generator = TutorQuestionGenerator(TutorQuestionConfig())
        self.assertEqual(run(generator.generate([], seed="s")).questions, [])

    def test_question_count_is_random_in_range_and_capped_by_text(self):
        class FixedRng:
            def __init__(self, value):
                self.value = value
                self.bounds = None

            def randint(self, low, high):
                self.bounds = (low, high)
                return self.value

        long_page = make_page(text=" ".join(["mèo"] * 100))
        rng = FixedRng(7)
        generator = TutorQuestionGenerator(TutorQuestionConfig(), rng=rng)
        self.assertEqual(generator.target_count([long_page]), 7)
        self.assertEqual(rng.bounds, (5, 10))

        # Short reading cannot support that many different questions.
        short = make_page(text=" ".join(["mèo"] * 20))
        tiny = make_page(text="Mèo ngủ trên ghế đệm êm.")
        self.assertEqual(generator.target_count([short]), 2)
        self.assertEqual(generator.target_count([tiny]), 1)

        fixed = TutorQuestionGenerator(
            TutorQuestionConfig(min_questions=4, max_questions=4)
        )
        self.assertEqual(fixed.target_count([long_page]), 4)

    def test_default_range_is_five_to_ten_and_varies(self):
        generator = TutorQuestionGenerator(TutorQuestionConfig())
        page = make_page(text=" ".join(["mèo"] * 200))
        counts = {generator.target_count([page]) for _ in range(300)}
        self.assertTrue(counts <= set(range(5, 11)))
        self.assertEqual(min(counts), 5)
        self.assertEqual(max(counts), 10)

    def test_environment_range_is_validated(self):
        with patch.dict(
            os.environ,
            {"TUTOR_QUESTIONS_MIN_COUNT": "7", "TUTOR_QUESTIONS_MAX_COUNT": "3"},
        ):
            cfg = TutorQuestionConfig.from_environment()
        self.assertEqual((cfg.min_questions, cfg.max_questions), (7, 7))
        with patch.dict(
            os.environ,
            {"TUTOR_QUESTIONS_MIN_COUNT": "x", "TUTOR_QUESTIONS_MAX_COUNT": "99"},
        ):
            cfg = TutorQuestionConfig.from_environment()
        self.assertEqual((cfg.min_questions, cfg.max_questions), (5, 10))

    def test_prompt_asks_the_model_for_the_chosen_count(self):
        seen = {}

        def handler(request: httpx.Request) -> httpx.Response:
            seen["body"] = request.content.decode()
            return httpx.Response(200, json=gemini_body([good_item()]))

        class FixedRng:
            def randint(self, low, high):
                return 8

        page = make_page(text=" ".join(["mèo"] * 120) + " " + TEXT)
        generator = TutorQuestionGenerator(
            self.config(), transport=httpx.MockTransport(handler), rng=FixedRng()
        )
        run(generator.generate([page], seed="s"))
        self.assertIn("đúng 8 câu hỏi", json.loads(seen["body"])["contents"][0]["parts"][0]["text"])


class FakeRepository:
    """In-memory stand-in for TutorQuestionRepository."""

    def __init__(self, state="COMPLETED", owner=PARENT_ID):
        self.session = SimpleNamespace(
            Id=uuid4(), BookId=uuid4(), State=state, SelectedPageId=None, SelectedPageRevisionId=None
        )
        self.owner = owner
        self.page = make_page()
        self.rows = [
            SimpleNamespace(
                Id=uuid4(), PageId=self.page.page_id, PageRevisionId=self.page.revision_id,
                PageNumber=1, Status="COMPLETED",
            )
        ]
        self.question_rows = []
        self.reports = []
        self.word_ids = [uuid4() for _ in self.page.tokens]
        self.answer_rows = []
        self.commits = 0
        self.releases = 0

    async def owned_session(self, session_id, parent_id):
        ok = session_id == self.session.Id and parent_id == self.owner
        return self.session if ok else None

    owned_session_for_update = owned_session

    async def session_page_rows(self, session_id):
        return self.rows

    async def revision(self, revision_id):
        return SimpleNamespace(VerifiedText=self.page.text)

    async def verified_source_revision(self, book_id, page_id, revision_id):
        if (book_id, page_id, revision_id) == (self.session.BookId, self.page.page_id, self.page.revision_id):
            return await self.revision(revision_id)
        return None

    async def comparison_reports(self, session_id):
        return self.reports

    async def page_number(self, page_id):
        return 1

    async def revision_word_texts(self, revision_id):
        return list(self.page.tokens)

    async def revision_words(self, revision_id):
        return list(zip(self.word_ids, self.page.tokens))

    async def questions(self, session_id):
        return list(self.question_rows)

    async def question(self, session_id, question_id):
        return next((q for q in self.question_rows if q.Id == question_id), None)

    question_for_update = question

    async def answers(self, question_ids):
        return [a for a in self.answer_rows if a.QuestionId in question_ids]

    def add_questions(self, questions):
        for question in questions:
            question.Id = uuid4()
            question.PageId = question.PageId or self.page.page_id
        self.question_rows.extend(questions)

    def add_answer(self, answer):
        answer.Id = uuid4()
        self.answer_rows.append(answer)

    async def commit(self):
        self.commits += 1

    async def release(self):
        self.releases += 1

    async def refresh(self, instance):
        return None


def make_service(repo, **config_overrides):
    config = TutorQuestionConfig(**config_overrides)
    return TutorQuestionService(repo, TutorQuestionGenerator(config), config)


class ServiceTests(unittest.TestCase):
    def test_generation_requires_a_finished_session(self):
        repo = FakeRepository(state="ACTIVE")
        with self.assertRaises(HTTPException) as raised:
            run(make_service(repo).generate_for_session(repo.session.Id, PARENT_ID))
        self.assertEqual(raised.exception.status_code, 409)

    def test_another_parent_gets_not_found_everywhere(self):
        repo = FakeRepository()
        service = make_service(repo)
        for call in (
            service.generate_for_session(repo.session.Id, OTHER_PARENT_ID),
            service.next_question(repo.session.Id, OTHER_PARENT_ID),
            service.submit_answer(repo.session.Id, uuid4(), OTHER_PARENT_ID, "x"),
        ):
            with self.assertRaises(HTTPException) as raised:
                run(call)
            self.assertEqual(raised.exception.status_code, 404)

    def test_generation_is_idempotent_and_releases_the_db_before_ai(self):
        repo = FakeRepository()
        service = make_service(repo)
        first = run(service.generate_for_session(repo.session.Id, PARENT_ID))
        second = run(service.generate_for_session(repo.session.Id, PARENT_ID))
        self.assertTrue(first.created)
        self.assertFalse(second.created)
        self.assertEqual(first.total, second.total)
        self.assertEqual(len(repo.question_rows), first.total)
        self.assertEqual(first.source, "RULE_BASED")
        self.assertGreaterEqual(repo.releases, 1)

    def test_disabled_feature_creates_nothing(self):
        repo = FakeRepository()
        result = run(make_service(repo, enabled=False).generate_for_session(repo.session.Id, PARENT_ID))
        self.assertEqual((result.total, result.created), (0, False))
        self.assertEqual(result.unavailable_reason, "DISABLED")
        self.assertEqual(repo.question_rows, [])

    def test_opened_but_unread_page_is_insufficient_and_can_be_retried(self):
        repo = FakeRepository()
        repo.rows[0].Status = "IN_PROGRESS"
        service = make_service(repo)
        empty = run(service.generate_for_session(repo.session.Id, PARENT_ID))
        self.assertEqual(empty.unavailable_reason, "INSUFFICIENT_SOURCE")
        self.assertEqual(repo.commits, 0)
        repo.rows[0].Status = "COMPLETED"
        ready = run(service.generate_for_session(repo.session.Id, PARENT_ID))
        self.assertGreater(ready.total, 0)

    def test_pending_page_with_only_unclear_audio_has_no_quiz_source(self):
        from app.services.text_alignment import align_text

        repo = FakeRepository()
        repo.rows[0].Status = "PENDING"
        repo.reports.append(SimpleNamespace(
            PageId=repo.page.page_id,
            PageRevisionId=repo.page.revision_id,
            Transcript=repo.page.text,
            Summary={"assessment_version": 1, "initial_assessment": [
                {"word_id": str(word_id), "word_index": index, "text": token, "status": "UNCERTAIN"}
                for index, (word_id, token) in enumerate(zip(repo.word_ids, repo.page.tokens))
            ]},
            Alignment=align_text(repo.page.text, repo.page.text)["alignment"],
        ))
        result = run(make_service(repo).generate_for_session(repo.session.Id, PARENT_ID))
        self.assertEqual(result.unavailable_reason, "INSUFFICIENT_SOURCE")
        self.assertEqual(repo.question_rows, [])
        self.assertEqual(repo.commits, 0)

    def test_review_uses_saved_partial_page_even_after_retry_navigation(self):
        repo = FakeRepository()
        repo.rows[0].Status = "PENDING"
        touched = [2, 3, 4, 5]
        repo.reports.append(SimpleNamespace(
            PageId=repo.page.page_id,
            PageRevisionId=repo.page.revision_id,
            Transcript="có một chút mèo",
            Summary={"initial_assessment": [
                {"word_id": str(repo.word_ids[index]), "status": "MISPRONUNCIATION" if index == 4 else "CORRECT"}
                for index in touched
            ]},
            Alignment=[],
        ))
        repo.rows.append(SimpleNamespace(
            PageId=uuid4(), PageRevisionId=uuid4(), PageNumber=2, Status="COMPLETED",
        ))
        session_id = repo.session.Id
        result = run(make_service(repo).generate_for_session(session_id, PARENT_ID))
        self.assertEqual(result.total, 1)
        question, = repo.question_rows
        self.assertEqual(question.ExpectedAnswer, "chú")
        self.assertEqual(question.PageRevisionId, repo.page.revision_id)
        self.assertEqual(question.SourceSpan["start_word_index"], 2)
        self.assertEqual(question.SourceSpan["end_word_index_exclusive"], 6)

    def test_idempotency_rechecks_a_committed_set_after_another_request_generates(self):
        repo = FakeRepository()
        service = make_service(repo)
        generate = service.generator.generate

        async def concurrent_generation(pages, *, seed):
            result = await generate(pages, seed=seed)
            if not repo.question_rows:
                service.generator.generate = generate
                await service.generate_for_session(repo.session.Id, PARENT_ID)
            return result

        service.generator.generate = concurrent_generation
        raced = run(service.generate_for_session(repo.session.Id, PARENT_ID))
        self.assertFalse(raced.created)
        self.assertGreater(raced.total, 0)
        self.assertEqual(repo.commits, 1)
        self.assertEqual(len(repo.question_rows), raced.total)

    def test_question_flow_grades_on_the_server_and_never_leaks_the_answer(self):
        repo = FakeRepository()
        service = make_service(repo)
        run(service.generate_for_session(repo.session.Id, PARENT_ID))
        total = len(repo.question_rows)

        seen = 0
        while True:
            nxt = run(service.next_question(repo.session.Id, PARENT_ID))
            if nxt.completed:
                break
            seen += 1
            self.assertEqual(nxt.position, seen)
            self.assertEqual(nxt.progress_label, f"Câu {seen}/{total}")
            nxt_json = json.dumps(nxt.model_dump(mode="json")).lower()
            self.assertNotIn("expected", nxt_json)
            self.assertNotIn("correct_answer", nxt_json)
            question = repo.question_rows[seen - 1]
            wrong = next(c.value for c in nxt.choices if normalize_text(c.value) != normalize_text(question.ExpectedAnswer))
            chosen = wrong if seen % 2 else question.ExpectedAnswer.upper()
            result = run(service.submit_answer(repo.session.Id, nxt.question.id, PARENT_ID, chosen))
            self.assertEqual(result.is_correct, seen % 2 == 0)
            self.assertEqual(result.score, float(seen % 2 == 0))
            self.assertEqual(result.correct_answer, question.ExpectedAnswer)
            self.assertNotIn(normalize_text(question.ExpectedAnswer), normalize_text(result.story_hint or ""))
            if not result.is_correct:
                # Seeing the answer must not allow a later request to earn credit.
                retry = run(service.submit_answer(repo.session.Id, nxt.question.id, PARENT_ID, question.ExpectedAnswer))
                self.assertEqual(retry.answer_id, result.answer_id)
                self.assertEqual(retry.submitted_answer, wrong)
                self.assertFalse(retry.is_correct)
            self.assertEqual(len(repo.answer_rows), seen)
            self.assertLessEqual(seen, total)

        self.assertEqual(seen, total)
        self.assertEqual(len(repo.answer_rows), total)
        self.assertEqual(sum(a.IsCorrect for a in repo.answer_rows), total // 2)

    def test_a_miss_is_final_and_skip_remaining_cannot_replace_it(self):
        repo = FakeRepository()
        service = make_service(repo)
        run(service.generate_for_session(repo.session.Id, PARENT_ID))
        first, second = repo.question_rows[:2]
        run(service.submit_answer(repo.session.Id, first.Id, PARENT_ID, "khác"))
        nxt = run(service.next_question(repo.session.Id, PARENT_ID))
        self.assertEqual(nxt.question.id, second.Id)
        self.assertFalse(nxt.question.answered)
        run(service.skip_remaining(repo.session.Id, PARENT_ID))
        self.assertTrue(run(service.next_question(repo.session.Id, PARENT_ID)).completed)
        self.assertEqual(len(repo.answer_rows), len(repo.question_rows))
        self.assertIs(repo.answer_rows[0].IsCorrect, False)
        self.assertEqual(repo.answer_rows[0].Score, 0)

    def test_skipping_remaining_questions_is_ungraded_and_idempotent(self):
        repo = FakeRepository()
        service = make_service(repo)
        run(service.generate_for_session(repo.session.Id, PARENT_ID))
        first = repo.question_rows[0]
        run(service.submit_answer(repo.session.Id, first.Id, PARENT_ID, first.ExpectedAnswer))
        for _ in range(2):
            run(service.skip_remaining(repo.session.Id, PARENT_ID))
        self.assertTrue(run(service.next_question(repo.session.Id, PARENT_ID)).completed)
        self.assertEqual(len(repo.answer_rows), len(repo.question_rows))
        self.assertTrue(repo.answer_rows[0].IsCorrect)
        for answer in repo.answer_rows[1:]:
            self.assertIsNone(answer.IsCorrect)
            self.assertIsNone(answer.Score)

    def test_submit_answer_uses_row_lock_deduplicates_retries_and_returns_safe_story_hint(self):
        repo = FakeRepository()
        lock_calls = []

        async def tracked_question_for_update(session_id, question_id):
            lock_calls.append((session_id, question_id))
            return await repo.question(session_id, question_id)

        repo.question_for_update = tracked_question_for_update
        service = make_service(repo)
        # Seed a FACTUAL question whose SourceSpan contains ExpectedAnswer ("Bên cửa sổ").
        q_id = uuid4()
        repo.question_rows.append(
            ComprehensionQuestion(
                Id=q_id,
                SessionId=repo.session.Id,
                PageId=repo.page.page_id,
                PageRevisionId=repo.page.revision_id,
                Type="FACTUAL",
                Prompt="Chú mèo thích nằm ở đâu?",
                ExpectedAnswer="Bên cửa sổ",
                AcceptedAnswers=["bên cửa sổ"],
                SourceSpan={
                    "start_word_index": 7,
                    "end_word_index_exclusive": 14,
                    "sentence_index": None,
                    "choices": ["Bên cửa sổ", "Trên mái nhà", "Dưới gầm bàn"],
                },
                Difficulty="EASY",
            )
        )

        # Duplicate wrong retries / concurrent tap+STT submit only 1 row and never leak ExpectedAnswer
        first_wrong = run(service.submit_answer(repo.session.Id, q_id, PARENT_ID, "Trên mái nhà"))
        second_wrong = run(service.submit_answer(repo.session.Id, q_id, PARENT_ID, "trên mái nhà"))
        self.assertEqual(first_wrong.answer_id, second_wrong.answer_id)
        self.assertEqual(len(repo.answer_rows), 1)
        self.assertEqual(len(lock_calls), 2)
        self.assertIsNotNone(first_wrong.story_hint)
        self.assertIn("Chú mèo thích nằm", first_wrong.story_hint)
        self.assertNotIn("cửa sổ", normalize_text(first_wrong.story_hint))
        self.assertEqual(first_wrong.correct_answer, "Bên cửa sổ")
        self.assertEqual(second_wrong.correct_answer, "Bên cửa sổ")

        replay = run(service.submit_answer(repo.session.Id, q_id, PARENT_ID, "Bên cửa sổ"))
        self.assertEqual(replay, first_wrong)
        self.assertEqual(len(repo.answer_rows), 1)

    def test_legacy_questions_without_choices_are_ignored(self):
        repo = FakeRepository()
        repo.question_rows.append(
            SimpleNamespace(Id=uuid4(), SourceSpan=[], Type="FACTUAL", Prompt="p",
                            ExpectedAnswer="secret", AcceptedAnswers=[], Difficulty="EASY", PageRevisionId=uuid4())
        )
        nxt = run(make_service(repo).next_question(repo.session.Id, PARENT_ID))
        self.assertTrue(nxt.completed)
        self.assertEqual(nxt.total, 0)

    def test_release_and_commit_never_read_expired_orm_attributes(self):
        """Regression for real AsyncSession MissingGreenlet after release()/commit()."""

        class _ExpiringProxy:
            def __init__(self, target):
                object.__setattr__(self, "_target", target)
                object.__setattr__(self, "_expired", False)

            def __getattr__(self, name):
                if object.__getattribute__(self, "_expired"):
                    raise RuntimeError(
                        f"MissingGreenlet simulated: accessed expired attribute {name!r}"
                    )
                return getattr(object.__getattribute__(self, "_target"), name)

            def __setattr__(self, name, value):
                setattr(object.__getattribute__(self, "_target"), name, value)

        class ExpiringRepository(FakeRepository):
            def __init__(self):
                super().__init__()
                self._proxies = []

            def _wrap(self, obj):
                if obj is None:
                    return None
                proxy = _ExpiringProxy(obj)
                self._proxies.append(proxy)
                return proxy

            def _expire_all(self):
                for proxy in self._proxies:
                    object.__setattr__(proxy, "_expired", True)

            async def owned_session(self, session_id, parent_id):
                return self._wrap(await super().owned_session(session_id, parent_id))

            async def owned_session_for_update(self, session_id, parent_id):
                return self._wrap(await super().owned_session_for_update(session_id, parent_id))

            async def questions(self, session_id):
                return [self._wrap(q) for q in await super().questions(session_id)]

            async def question(self, session_id, question_id):
                return self._wrap(await super().question(session_id, question_id))

            question_for_update = question

            async def answers(self, question_ids):
                return [self._wrap(a) for a in await super().answers(question_ids)]

            def add_answer(self, answer):
                super().add_answer(answer)

            async def commit(self):
                await super().commit()
                self._expire_all()

            async def release(self):
                await super().release()
                self._expire_all()

            async def refresh(self, instance):
                self._expire_all()
                return None

        repo = ExpiringRepository()
        service = make_service(repo)
        q_id = uuid4()
        repo.question_rows.append(
            ComprehensionQuestion(
                Id=q_id,
                SessionId=repo.session.Id,
                PageId=repo.page.page_id,
                PageRevisionId=repo.page.revision_id,
                Type="FACTUAL",
                Prompt="Chú mèo thích nằm ở đâu?",
                ExpectedAnswer="Bên cửa sổ",
                AcceptedAnswers=["bên cửa sổ"],
                SourceSpan={
                    "start_word_index": 7,
                    "end_word_index_exclusive": 14,
                    "sentence_index": None,
                    "choices": ["Bên cửa sổ", "Trên mái nhà", "Dưới gầm bàn"],
                    "generation": {"source": "RULE_BASED"},
                },
                Difficulty="EASY",
            )
        )

        generated = run(service.generate_for_session(repo.session.Id, PARENT_ID))
        self.assertFalse(generated.created)
        self.assertEqual(generated.total, 1)

        wrong_first = run(service.submit_answer(repo.session.Id, q_id, PARENT_ID, "Trên mái nhà"))
        self.assertFalse(wrong_first.is_correct)
        self.assertEqual(wrong_first.question_id, q_id)
        self.assertEqual(wrong_first.correct_answer, "Bên cửa sổ")

        wrong_dup = run(service.submit_answer(repo.session.Id, q_id, PARENT_ID, "trên mái nhà"))
        self.assertEqual(wrong_dup.answer_id, wrong_first.answer_id)
        self.assertEqual(wrong_dup.correct_answer, "Bên cửa sổ")

        replay = run(service.submit_answer(repo.session.Id, q_id, PARENT_ID, "Bên cửa sổ"))
        self.assertEqual(replay, wrong_first)
        self.assertTrue(run(service.next_question(repo.session.Id, PARENT_ID)).completed)

    def test_story_hint_masks_single_char_kinship_accepted_answers_and_uses_token_anti_leak(self):
        class TokenRepo(FakeRepository):
            def __init__(self, tokens):
                super().__init__()
                self._tokens = tokens

            async def revision_word_texts(self, revision_id):
                return list(self._tokens)

        cases = [
            (
                ["Bé", "cầm", "cái", "ô", "màu", "đỏ", "đi", "học."],
                "Chiếc ô",
                ["chiếc ô"],
                {"start_word_index": 2, "end_word_index_exclusive": 4},
                lambda h: h is not None and "…" in h and " ô " not in f" {normalize_text(h)} ",
            ),
            (
                ["Hôm", "nay", "bà", "kể", "chuyện", "cho", "bé", "nghe."],
                "Bà",
                ["bà"],
                {"start_word_index": 2, "end_word_index_exclusive": 3},
                lambda h: h is not None and "…" in h and " bà " not in f" {normalize_text(h)} ",
            ),
            (
                ["Mèo", "mướp", "trèo", "lên", "cây", "cau", "cao."],
                "Mèo mướp",
                ["mèo mướp", "cây cau"],
                {"start_word_index": 0, "end_word_index_exclusive": 2},
                lambda h: h is not None and "cây" not in normalize_text(h) and "cau" not in normalize_text(h),
            ),
            (
                ["Bé", "nhìn", "thấy", "con", "cò", "trắng", "bay", "qua."],
                "Con cò",
                ["con cò", "con"],
                {"start_word_index": 3, "end_word_index_exclusive": 5},
                lambda h: h is not None and "trắng bay qua" in h,
            ),
            (
                ["Cô", "giáo", "tặng", "bé", "cái", "ô", "xanh."],
                "ô",
                ["ô"],
                {"start_word_index": 5, "end_word_index_exclusive": 6},
                lambda h: h is not None and "Cô giáo" in h and "…" in h,
            ),
        ]
        for tokens, exp, acc, span, check in cases:
            repo = TokenRepo(tokens)
            service = make_service(repo)
            q = ComprehensionQuestion(
                Id=uuid4(),
                SessionId=repo.session.Id,
                PageId=repo.page.page_id,
                PageRevisionId=repo.page.revision_id,
                Type="FACTUAL",
                Prompt="p",
                ExpectedAnswer=exp,
                AcceptedAnswers=acc,
                SourceSpan=span,
                Difficulty="EASY",
            )
            hint = run(service._build_story_hint(q))
            self.assertTrue(check(hint), f"Failed for {exp!r}: got {hint!r}")

    def test_submit_answer_returns_none_correct_answer_when_expected_answer_is_blank(self):
        repo = FakeRepository()
        service = make_service(repo)
        q_id = uuid4()
        repo.question_rows.append(
            SimpleNamespace(
                Id=q_id,
                SessionId=repo.session.Id,
                PageId=repo.page.page_id,
                PageRevisionId=repo.page.revision_id,
                Type="FACTUAL",
                Prompt="Chú mèo thích nằm ở đâu?",
                ExpectedAnswer="   ",
                AcceptedAnswers=[],
                SourceSpan={
                    "start_word_index": 7,
                    "end_word_index_exclusive": 14,
                    "sentence_index": None,
                    "choices": ["Bên cửa sổ", "Trên mái nhà", "Dưới gầm bàn"],
                },
                Difficulty="EASY",
            )
        )
        result = run(service.submit_answer(repo.session.Id, q_id, PARENT_ID, "Trên mái nhà"))
        self.assertFalse(result.is_correct)
        self.assertEqual(result.feedback_code, "TRY_AGAIN")
        self.assertIsNone(result.correct_answer)


class RouteTests(unittest.TestCase):
    def client(self, authenticated=True):
        app = FastAPI()
        app.include_router(tutor_routes.router, prefix="/tutor")
        app.dependency_overrides[get_db] = lambda: None
        if authenticated:
            app.dependency_overrides[get_current_parent_id] = lambda: PARENT_ID
        return TestClient(app)

    def test_all_endpoints_require_authentication(self):
        client = self.client(authenticated=False)
        sid, qid = uuid4(), uuid4()
        self.assertEqual(client.post(f"/tutor/sessions/{sid}/questions/generate").status_code, 401)
        self.assertEqual(client.get(f"/tutor/sessions/{sid}/questions/next").status_code, 401)
        self.assertEqual(client.get(f"/tutor/sessions/{sid}/questions/{qid}/clue").status_code, 401)
        self.assertEqual(client.post(f"/tutor/sessions/{sid}/questions/{qid}/skip").status_code, 401)
        self.assertEqual(
            client.post(f"/tutor/sessions/{sid}/questions/{qid}/answer", json={"answer": "x"}).status_code, 401
        )

    def test_clue_precedes_grading_and_is_limited_to_the_current_reviewed_span(self):
        repo = FakeRepository()
        service = make_service(repo)
        run(service.generate_for_session(repo.session.Id, PARENT_ID))
        first, second = repo.question_rows[:2]
        first.ExpectedAnswer = "Bên cửa sổ"
        first.AcceptedAnswers = ["Bên cửa sổ", "cạnh cửa"]
        first.SourceSpan = {
            "start_word_index": 7, "end_word_index_exclusive": 14,
            "choices": ["Bên cửa sổ", "Trên mái nhà", "Dưới gầm bàn"],
        }
        base = f"/tutor/sessions/{repo.session.Id}/questions"
        url = f"{base}/{first.Id}/clue"
        with patch.object(tutor_routes, "_service", return_value=service):
            client = self.client()
            self.assertEqual(client.get(f"{base}/{second.Id}/clue").status_code, 404)
            repo.owner = OTHER_PARENT_ID
            self.assertEqual(client.get(url).status_code, 404)
            repo.owner = PARENT_ID
            before = repo.commits
            for _ in range(2):
                response = client.get(url)
                self.assertEqual(response.status_code, 200)
                self.assertIn("no-store", response.headers["cache-control"])
                self.assertEqual(response.json(), {
                    "question_id": str(first.Id),
                    "page_revision_id": str(first.PageRevisionId),
                    "clue": "Chú mèo thích nằm …",
                })
            self.assertEqual(repo.commits, before)
            self.assertEqual(repo.answer_rows, [])
            self.assertEqual(client.get(f"{base}/next").json()["question"]["id"], str(first.Id))
            # A stale question row must not make a withdrawn source readable.
            first.PageRevisionId = uuid4()
            self.assertEqual(client.get(url).status_code, 404)
            first.PageRevisionId = repo.page.revision_id
            self.assertEqual(client.post(f"{base}/{first.Id}/skip").status_code, 204)
            self.assertEqual(client.get(url).status_code, 404)

    def test_clue_does_not_guess_a_span_or_use_unverified_tokens(self):
        repo = FakeRepository()
        service = make_service(repo)
        run(service.generate_for_session(repo.session.Id, PARENT_ID))
        first = repo.question_rows[0]
        first.ExpectedAnswer = "Bên cửa sổ"
        first.AcceptedAnswers = ["Bên cửa sổ", "mèo"]
        first.SourceSpan = {
            "choices": ["Bên cửa sổ", "Chú chó", "Dưới gầm bàn"],
            "start_word_index": 7, "end_word_index_exclusive": 14,
        }
        async def stray_words(_revision_id):
            return ["chưa", "duyệt"] * 20
        repo.revision_word_texts = stray_words
        with patch.object(tutor_routes, "_service", return_value=service):
            client = self.client()
            url = f"/tutor/sessions/{repo.session.Id}/questions/{first.Id}/clue"
            self.assertEqual(client.get(url).json()["clue"], "… thích nằm …")
            # Punctuation has its own database position. The clue must not start a word late.
            async def split_punctuation(_revision_id):
                values = list(repo.page.tokens)
                return values[:6] + ["nhỏ", "."] + values[7:]
            repo.revision_word_texts = split_punctuation
            first.SourceSpan.update(start_word_index=8, end_word_index_exclusive=15)
            first.AcceptedAnswers = ["bên cửa sổ"]
            self.assertEqual(client.get(url).json()["clue"], "… mèo thích nằm …")
            first.SourceSpan["choices"][1] = "Trên mái nhà"
            self.assertEqual(client.get(url).json()["clue"], "Chú mèo thích nằm …")
            for start, end in [(None, 14), (-1, 14), (7, 1000), (7, 7), (True, 4), (11, 14), (0, 5)]:
                first.SourceSpan.update(start_word_index=start, end_word_index_exclusive=end)
                self.assertIsNone(client.get(url).json()["clue"])
            self.assertEqual(repo.answer_rows, [])

    def test_skip_one_question_requires_ownership_and_is_ungraded_and_idempotent(self):
        repo = FakeRepository()
        service = make_service(repo)
        run(service.generate_for_session(repo.session.Id, PARENT_ID))
        first, second = repo.question_rows[:2]
        base = f"/tutor/sessions/{repo.session.Id}/questions"
        with patch.object(tutor_routes, "_service", return_value=service):
            client = self.client()
            repo.owner = OTHER_PARENT_ID
            self.assertEqual(client.post(f"{base}/{first.Id}/skip").status_code, 404)
            repo.owner = PARENT_ID
            self.assertEqual(client.post(f"{base}/{uuid4()}/skip").status_code, 404)
            self.assertEqual(len(repo.answer_rows), 0)
            for _ in range(2):
                self.assertEqual(client.post(f"{base}/{first.Id}/skip").status_code, 204)
            self.assertEqual(client.get(f"{base}/next").json()["question"]["id"], str(second.Id))
            self.assertEqual(len(repo.answer_rows), 1)
            self.assertIsNone(repo.answer_rows[0].IsCorrect)
            self.assertIsNone(repo.answer_rows[0].Score)
            answer = client.post(f"{base}/{first.Id}/answer", json={"answer": first.ExpectedAnswer})
            self.assertEqual(answer.status_code, 409)
            run(service.submit_answer(repo.session.Id, second.Id, PARENT_ID, second.ExpectedAnswer))
            self.assertEqual(client.post(f"{base}/{second.Id}/skip").status_code, 204)
            self.assertEqual(len(repo.answer_rows), 2)
            self.assertTrue(repo.answer_rows[1].IsCorrect)

    def test_answer_body_is_validated(self):
        client = self.client()
        url = f"/tutor/sessions/{uuid4()}/questions/{uuid4()}/answer"
        self.assertEqual(client.post(url, json={"answer": "   "}).status_code, 422)
        self.assertEqual(client.post(url, json={"answer": "x" * 201}).status_code, 422)
        self.assertEqual(client.post(url, json={"answer": "x", "is_correct": True}).status_code, 422)
        self.assertEqual(client.post(url, json={}).status_code, 422)

    def test_router_delegates_to_the_service(self):
        repo = FakeRepository()
        service = make_service(repo)
        original = tutor_routes._service
        tutor_routes._service = lambda db: service
        try:
            client = self.client()
            body = client.post(f"/tutor/sessions/{repo.session.Id}/questions/generate").json()
            self.assertTrue(body["created"])
            nxt = client.get(f"/tutor/sessions/{repo.session.Id}/questions/next").json()
            self.assertFalse(nxt["completed"])
            self.assertEqual(set(nxt["question"]), {"id", "type", "prompt", "page_revision_id", "source_span", "difficulty", "answered"})
            self.assertEqual(client.get(f"/tutor/sessions/{uuid4()}/questions/next").status_code, 404)
        finally:
            tutor_routes._service = original

    def test_submit_answer_route_reveals_correct_answer_only_after_submission(self):
        repo = FakeRepository()
        service = make_service(repo)
        q_id = uuid4()
        repo.question_rows.append(
            ComprehensionQuestion(
                Id=q_id,
                SessionId=repo.session.Id,
                PageId=repo.page.page_id,
                PageRevisionId=repo.page.revision_id,
                Type="FACTUAL",
                Prompt="Chú mèo thích nằm ở đâu?",
                ExpectedAnswer="Bên cửa sổ",
                AcceptedAnswers=["bên cửa sổ"],
                SourceSpan={
                    "start_word_index": 7,
                    "end_word_index_exclusive": 14,
                    "sentence_index": None,
                    "choices": ["Bên cửa sổ", "Trên mái nhà", "Dưới gầm bàn"],
                    "generation": {"source": "RULE_BASED"},
                },
                Difficulty="EASY",
            )
        )
        original = tutor_routes._service
        tutor_routes._service = lambda db: service
        try:
            client = self.client()
            nxt_resp = client.get(f"/tutor/sessions/{repo.session.Id}/questions/next")
            self.assertEqual(nxt_resp.status_code, 200)
            nxt_text = nxt_resp.text.lower()
            self.assertNotIn("expected", nxt_text)
            self.assertNotIn("correct_answer", nxt_text)

            wrong_resp = client.post(
                f"/tutor/sessions/{repo.session.Id}/questions/{q_id}/answer",
                json={"answer": "Trên mái nhà"},
            )
            self.assertEqual(wrong_resp.status_code, 200)
            wrong_body = wrong_resp.json()
            self.assertFalse(wrong_body["is_correct"])
            self.assertEqual(wrong_body["feedback_code"], "TRY_AGAIN")
            self.assertEqual(wrong_body["correct_answer"], "Bên cửa sổ")
            self.assertNotIn("cửa sổ", normalize_text(wrong_body.get("story_hint") or ""))

            right_resp = client.post(
                f"/tutor/sessions/{repo.session.Id}/questions/{q_id}/answer",
                json={"answer": "Bên cửa sổ"},
            )
            self.assertEqual(right_resp.status_code, 200)
            self.assertEqual(right_resp.json(), wrong_body)
            self.assertTrue(client.get(f"/tutor/sessions/{repo.session.Id}/questions/next").json()["completed"])
        finally:
            tutor_routes._service = original


if __name__ == "__main__":
    unittest.main()
