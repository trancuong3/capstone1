"""Feature #6 test suite: Contextual Kids Glossary & PARENT_PRIVATE Vocabulary Notebook.

Compatible with both `pytest` and `python -m unittest`.

Verifies:
1. Grade-band explanation (`GRADE_1_2` ultra-short concrete vs `GRADE_3_5` compound/reduplicative nuance)
   routed via `AiCapabilityRouter`.
2. Shared `word_glossary_cache` hit on repeat `(normalized_word, grade_band)` lookup (0 extra AI calls)
   with zero cross-parent notebook state leakage.
3. Deterministic safe built-in Vietnamese kid-glossary fallback when AI providers are offline or 429 quota-exhausted.
4. `child_safety` guard: blocks unsafe input words (422) AND fails closed when an AI provider emits
   unsafe output (`NOT_RECOMMENDED` / `VIOLENCE` / lexical block), never caching unsafe text and returning
   safe deterministic fallback instead.
5. `PARENT_PRIVATE` CRUD ownership isolation (403/404 across different parents), duplicate prevention,
   cross-parent private `source_book_id` rejection, and mandatory `Cache-Control: private, no-store` headers.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys
from typing import Any
import unittest
from unittest.mock import patch
from uuid import UUID, uuid4

_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

os.environ["APP_ENVIRONMENT"] = "test"
os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")
os.environ.setdefault("VIREAD_LOCAL_VOICE_WORKER_AUTOSTART", "false")

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import httpx
from sqlalchemy.exc import IntegrityError

from app.api.deps import get_current_parent_id, get_db
from app.api.router import api_router
from app.api.routes import vocabulary_notebook as vocab_route
from app.models import (
    Book,
    BookPage,
    ChildFavoriteWord,
    ChildProfile,
    Profile,
    WordGlossaryCache,
)
from app.schemas.vocabulary_notebook import FavoriteWordCreateRequest, WordExplainRequest
from app.services.ai_capability_router import (
    ALL_TEXT_VISION_CAPABILITIES,
    AiCapabilityRouter,
    ProviderSpec,
)
from app.services.kid_glossary_service import KidGlossaryService
from app.services.ocr_ai.child_safety import TARGET, ChildSafetyError, ChildSafetyOrchestrator, content_hash
from app.services.ocr_ai.config import OcrCorrectionConfig
from test_durable_workflows_and_router import FakeStudioAsyncSession, StudioDbState


class _VocabFakeAsyncSession(FakeStudioAsyncSession):
    """Extends FakeStudioAsyncSession with delete + unique constraint checks for Feature #6 tables."""

    async def delete(self, row: Any) -> None:
        cls = type(row)
        rows = self.state.tables.get(cls)
        if rows is not None:
            self.state.tables[cls] = [item for item in rows if item is not row]

    async def commit(self) -> None:
        cache_rows = list(self.state.tables.get(WordGlossaryCache, []))
        seen_cache: set[tuple[str, str]] = set()
        for row in cache_rows:
            key = (str(row.NormalizedWord), str(row.GradeBand))
            if key in seen_cache:
                raise IntegrityError("duplicate word_glossary_cache", params=None, orig=Exception("uq"))
            seen_cache.add(key)

        fav_rows = list(self.state.tables.get(ChildFavoriteWord, []))
        seen_fav: set[tuple[UUID, str]] = set()
        for row in fav_rows:
            key_fav = (row.ChildProfileId, str(row.NormalizedWord))
            if key_fav in seen_fav:
                raise IntegrityError("duplicate child_favorite_words", params=None, orig=Exception("uq"))
            seen_fav.add(key_fav)

        await super().commit()


def _seed_two_households() -> tuple[StudioDbState, dict[str, UUID]]:
    state = StudioDbState()
    parent_a = uuid4()
    parent_b = uuid4()
    child_a_g1 = uuid4()
    child_a_g4 = uuid4()
    child_b_g2 = uuid4()
    private_book_b = uuid4()

    state.tables[Profile] = [
        Profile(Id=parent_a, Role="parent", DisplayName="Parent A", Active=1),
        Profile(Id=parent_b, Role="parent", DisplayName="Parent B", Active=1),
    ]
    state.tables[ChildProfile] = [
        ChildProfile(Id=child_a_g1, ParentId=parent_a, Alias="Bé Na", Grade=1, Settings={}),
        ChildProfile(Id=child_a_g4, ParentId=parent_a, Alias="Anh Minh", Grade=4, Settings={}),
        ChildProfile(Id=child_b_g2, ParentId=parent_b, Alias="Bé Bo", Grade=2, Settings={}),
    ]
    state.tables[Book] = [
        Book(
            Id=private_book_b,
            Title="Sách riêng nhà B",
            MinGrade=1,
            MaxGrade=3,
            LifecycleStatus="PUBLISHED",
            VisibilityScope="PARENT_PRIVATE",
            OwnerParentId=parent_b,
            ModerationStatus="ACTIVE",
            IsDeleted=False,
        )
    ]
    state.tables[BookPage] = []
    state.tables[WordGlossaryCache] = []
    state.tables[ChildFavoriteWord] = []
    return state, {
        "parent_a": parent_a,
        "parent_b": parent_b,
        "child_a_g1": child_a_g1,
        "child_a_g4": child_a_g4,
        "child_b_g2": child_b_g2,
        "private_book_b": private_book_b,
    }


def _build_test_client(
    state: StudioDbState,
    active_actor_holder: dict[str, UUID],
) -> TestClient:
    app = FastAPI()
    app.include_router(api_router)

    async def _override_db():
        yield _VocabFakeAsyncSession(state)

    def _override_current_actor() -> UUID:
        return active_actor_holder["actor_id"]

    app.dependency_overrides[get_db] = _override_db
    app.dependency_overrides[get_current_parent_id] = _override_current_actor
    return TestClient(app)


def _complete_check(text: str) -> dict[str, Any]:
    return {
        "target": TARGET,
        "content_hash": content_hash(text),
        "chunks_total": 1,
        "chunks_completed": 1,
        "all_chunks_completed": True,
        "suitability": "SUITABLE",
        "findings": [],
        "provider_events": [
            {
                "chunk_id": 0,
                "stage": "CHILD_SAFETY_SCANNING",
                "provider": "local-test",
                "model": "fixture",
                "availability": True,
                "http_status": 200,
                "error_code": None,
                "successful_chunks": 1,
                "failed_chunks": 0,
            }
        ],
    }


def _old_explanation(**updates) -> WordGlossaryCache:
    return WordGlossaryCache(**{
        "Id": uuid4(),
        "NormalizedWord": "dũng cảm",
        "GradeBand": "GRADE_1_2",
        "DisplayWord": "dũng cảm",
        "PartOfSpeechVi": "tính từ",
        "DefinitionVi": "Cùng nhau vượt suối.",
        "ExampleSentenceVi": "Em dũng cảm giúp bạn.",
        "SafetySuitability": "SUITABLE",
        "SourceProvider": "fixture",
        **updates,
    })


class Feat6VocabularyNotebookTests(unittest.IsolatedAsyncioTestCase):
    async def test_incomplete_or_unconfirmed_checks_do_not_publish_speak_or_cache_ai(self) -> None:
        def generate(_request):
            payload = {
                "definition_vi": "Cùng nhau vượt suối.",
                "example_sentence_vi": "Em dũng cảm giúp bạn.",
                "part_of_speech_vi": "tính từ",
            }
            content = {"parts": [{"text": json.dumps(payload)}]}
            return httpx.Response(200, json={"candidates": [{"content": content}]})

        cases = {
            "not configured": None,
            "no response": lambda _: None,
            "checker offline": lambda _: ChildSafetyError("PROVIDER_UNAVAILABLE", []),
            "empty": lambda _: {},
            "missing evidence": lambda _: {"suitability": "SUITABLE", "findings": []},
            "missing decision": lambda t: {**_complete_check(t), "suitability": None},
            "missing findings": lambda t: {**_complete_check(t), "findings": None},
            "other text": lambda _: _complete_check("Một bài khác."),
            "partial": lambda t: {**_complete_check(t), "chunks_total": 2},
            "missing provider": lambda t: {**_complete_check(t), "provider_events": []},
            "requires guidance": lambda t: {**_complete_check(t), "suitability": "SUITABLE_WITH_GUIDANCE"},
            "warning": lambda t: {**_complete_check(t), "findings": [{"severity": "LOW"}]},
        }
        for case, outcome in cases.items():
            with self.subTest(case=case):
                state, ids = _seed_two_households()

                async def check(text):
                    report = outcome(text)
                    if isinstance(report, Exception):
                        raise report
                    return report

                env = {"GEMINI_API_KEY": "test-gemini-key"}
                spec = ProviderSpec(
                    provider_id="gemini_primary", family="google", model_id="fixture",
                    capabilities=ALL_TEXT_VISION_CAPABILITIES, enabled=True,
                )
                service = KidGlossaryService(
                    _VocabFakeAsyncSession(state),
                    ai_router=AiCapabilityRouter(providers=[spec], env=env),
                    safety_checker=check if outcome is not None else None,
                    transport=httpx.MockTransport(generate),
                    env=env,
                )
                with patch("app.services.kid_glossary_service.OcrCorrectionConfig.from_environment") as config:
                    config.return_value.gemini_enabled = False
                    config.return_value.groq_enabled = False
                    config.return_value.local_enabled = False
                    result = await service.explain_word(
                        ids["parent_a"], ids["child_a_g1"], WordExplainRequest(word="dũng cảm")
                    )
                self.assertTrue(result.fallback_used)
                self.assertEqual(result.source_provider, "FALLBACK_SAFE")
                self.assertNotIn("vượt suối", result.spoken_tts_text)
                self.assertIn("Mạnh dạn", result.definition_vi)
                self.assertFalse(state.tables[WordGlossaryCache])

    async def test_shared_explanation_must_be_verified_for_its_exact_fields(self) -> None:
        state, ids = _seed_two_households()
        row = _old_explanation()
        state.tables[WordGlossaryCache].append(row)
        calls = []

        async def check(text):
            calls.append(text)
            return _complete_check(text) if len(calls) == 1 else None

        service = KidGlossaryService(
            _VocabFakeAsyncSession(state), ai_router=AiCapabilityRouter(providers=[], env={}),
            safety_checker=check, env={},
        )
        payload = WordExplainRequest(word="dũng cảm")
        first = await service.explain_word(ids["parent_a"], ids["child_a_g1"], payload)
        self.assertTrue(first.cached)
        self.assertIn("vượt suối", first.spoken_tts_text)
        self.assertEqual(len(calls), 1)
        self.assertIn("tính từ", calls[0])
        self.assertIn(row.ExampleSentenceVi, calls[0])
        second = await service.explain_word(ids["parent_b"], ids["child_b_g2"], payload)
        self.assertTrue(second.cached)
        self.assertEqual(len(calls), 1)
        row.PartOfSpeechVi = "từ ghép"
        changed = await service.explain_word(ids["parent_a"], ids["child_a_g1"], payload)
        self.assertTrue(changed.fallback_used)
        self.assertNotIn("vượt suối", changed.spoken_tts_text)
        self.assertEqual(len(calls), 2)

    async def test_untrusted_old_cache_never_fills_an_explanation_or_a_saved_word(self) -> None:
        for edits in (
            {"SafetySuitability": "SUITABLE_WITH_GUIDANCE"},
            {"PartOfSpeechVi": "ma túy"},
            {"ExampleSentenceVi": "Một câu khác chưa được kiểm tra."},
        ):
            with self.subTest(edits=edits):
                state, ids = _seed_two_households()
                state.tables[WordGlossaryCache].append(_old_explanation(**edits))

                async def offline(_text):
                    return None

                service = KidGlossaryService(
                    _VocabFakeAsyncSession(state), ai_router=AiCapabilityRouter(providers=[], env={}),
                    safety_checker=offline, env={},
                )
                parent, child = ids["parent_a"], ids["child_a_g1"]
                result = await service.explain_word(parent, child, WordExplainRequest(word="dũng cảm"))
                self.assertTrue(result.fallback_used)
                self.assertNotIn("vượt suối", result.spoken_tts_text)
                saved, created = await service.save_to_notebook(
                    parent, child, FavoriteWordCreateRequest(word="dũng cảm")
                )
                self.assertTrue(created)
                self.assertIn("Mạnh dạn", saved.definition_vi)
                self.assertNotIn("vượt suối", saved.spoken_tts_text)

    async def test_review_contract_accepts_a_real_orchestrator_only_for_a_completed_decision(self):
        for decision in ("SUITABLE", "SUITABLE_WITH_GUIDANCE", "REVIEW_REQUIRED"):
            with self.subTest(decision=decision):
                state, ids = _seed_two_households()
                row = _old_explanation()
                state.tables[WordGlossaryCache].append(row)
                requests = []

                def respond(request):
                    requests.append(json.loads(request.content))
                    answer = json.dumps({"suitability": decision, "findings": []})
                    return httpx.Response(200, json={"candidates": [{
                        "finishReason": "STOP", "content": {"parts": [{"text": answer}]},
                    }]})

                checker = ChildSafetyOrchestrator(
                    OcrCorrectionConfig(
                        cloud_enabled=True, gemini_api_key="test-gemini-key", local_enabled=False,
                        gemini_primary_model="fixture", gemini_fallback_model="fixture",
                    ),
                    transport=httpx.MockTransport(respond),
                )
                service = KidGlossaryService(
                    _VocabFakeAsyncSession(state), ai_router=AiCapabilityRouter(providers=[], env={}),
                    safety_checker=checker, env={},
                )
                result = await service.explain_word(
                    ids["parent_a"], ids["child_a_g1"], WordExplainRequest(word="dũng cảm")
                )
                self.assertTrue(requests)
                self.assertIn("vượt suối", json.dumps(requests, ensure_ascii=False))
                self.assertEqual(result.cached, decision == "SUITABLE")
                self.assertEqual("vượt suối" in result.spoken_tts_text, decision == "SUITABLE")
                self.assertEqual(result.fallback_used, decision != "SUITABLE")

    async def test_notebook_hides_legacy_flagged_words_and_never_reads_a_flagged_example(self):
        state, ids = _seed_two_households()
        service = KidGlossaryService(
            _VocabFakeAsyncSession(state), ai_router=AiCapabilityRouter(providers=[], env={}), env={},
        )
        parent, child = ids["parent_a"], ids["child_a_g1"]
        payload = FavoriteWordCreateRequest(word="dũng cảm")
        original, _ = await service.save_to_notebook(parent, child, payload)
        await service.save_to_notebook(parent, child, FavoriteWordCreateRequest(word="chăm chỉ"))
        old, other = state.tables[ChildFavoriteWord]
        old.ExampleSentenceVi = "Lời cũ có cụm từ cờ bạc."
        other.Word = other.NormalizedWord = "ma túy"
        listed = await service.list_notebook(parent, child)
        self.assertEqual(listed.total, 1)
        self.assertEqual(listed.storytelling_words, ["dũng cảm"])
        self.assertEqual([item.id for item in listed.items], [original.id])
        duplicate, created = await service.save_to_notebook(parent, child, payload)
        self.assertFalse(created)
        for item in (duplicate, listed.items[0]):
            self.assertNotIn("cờ bạc", item.spoken_tts_text)
            self.assertNotIn("cờ bạc", item.example_sentence_vi)
            self.assertEqual(item.example_sentence_vi, original.example_sentence_vi)
        self.assertIn("cờ bạc", old.ExampleSentenceVi)  # reading must not rewrite stored data
        self.assertEqual(len(state.tables[ChildFavoriteWord]), 2)

    async def test_practice_uses_a_short_target_and_context_even_with_a_generic_cache_hit(self):
        state, ids = _seed_two_households()
        state.tables[WordGlossaryCache].append(WordGlossaryCache(
            Id=uuid4(), NormalizedWord="làm", GradeBand="GRADE_1_2", DisplayWord="làm",
            DefinitionVi="Tạo ra một vật.", ExampleSentenceVi="Em làm diều giấy.",
        ))
        service = KidGlossaryService(
            _VocabFakeAsyncSession(state), ai_router=AiCapabilityRouter(providers=[], env={}), env={},
        )
        for child in ("child_a_g1", "child_a_g4"):
            result = await service.explain_word(
                ids["parent_a"], ids[child],
                WordExplainRequest(word="la\u0300m", context_sentence="...may bị gió làm rách quai nên..."),
            )
            self.assertTrue(result.fallback_used)
            self.assertEqual(result.word, "làm")
            self.assertIn("khiến", result.definition_vi.lower())
            self.assertIn("làm", result.example_sentence_vi.lower())
            self.assertNotIn("may bị", result.spoken_tts_text)
        self.assertEqual(len(state.tables[WordGlossaryCache]), 1)

    async def test_private_lookups_skip_shared_rows_and_never_forward_private_excerpts(self):
        for allow_local in (False, True):
            with self.subTest(local=allow_local):
                state, ids = _seed_two_households()
                state.tables[WordGlossaryCache].append(_old_explanation())
                calls = []

                def generate(request):
                    calls.append((request.url.host, json.loads(request.content)))
                    payload = {
                        "definition_vi": "Dám làm điều đúng dù đang lo sợ.",
                        "example_sentence_vi": "Em dũng cảm nhận lỗi.",
                    }
                    return httpx.Response(200, json={"message": {"content": json.dumps(payload)}})

                providers = [
                    ProviderSpec(provider_id="gemini_primary", family="google", model_id="fixture",
                                 capabilities=ALL_TEXT_VISION_CAPABILITIES, enabled=True, priority_order=1),
                    ProviderSpec(provider_id="ollama_local", family="ollama", model_id="fixture",
                                 capabilities=ALL_TEXT_VISION_CAPABILITIES, enabled=allow_local, is_local=True),
                ]
                env = {"GEMINI_API_KEY": "test-gemini-key"}

                async def check(text):
                    return _complete_check(text)

                service = KidGlossaryService(
                    _VocabFakeAsyncSession(state), ai_router=AiCapabilityRouter(providers=providers, env=env),
                    safety_checker=check, transport=httpx.MockTransport(generate), env=env,
                )
                with patch.object(OcrCorrectionConfig, "private_book_allow_cloud_ai", return_value=False):
                    for word in ("dũng cảm", "can đảm"):
                        result = await service.explain_word(
                            ids["parent_a"], ids["child_a_g1"],
                            WordExplainRequest(
                                word=word, private_source=True, context_sentence="Đoạn riêng của gia đình.",
                            ),
                        )
                        self.assertEqual(result.fallback_used, not allow_local)
                        self.assertNotIn("vượt suối", result.spoken_tts_text)
                        self.assertIn(result.source_provider, ("FALLBACK", "ollama_local"))
                self.assertEqual(len(calls), 2 if allow_local else 0)
                self.assertTrue(all(host == "127.0.0.1" for host, _ in calls))
                self.assertNotIn("Đoạn riêng", json.dumps(calls, ensure_ascii=False))
                self.assertEqual(len(state.tables[WordGlossaryCache]), 1)

    async def test_explanation_still_checks_ownership_when_optional_dictionary_tables_are_missing(self):
        from sqlalchemy.exc import ProgrammingError

        state, ids = _seed_two_households()

        class MissingTableSession(_VocabFakeAsyncSession):
            async def execute(self, statement):
                if any(table in str(statement) for table in ("child_favorite_words", "word_glossary_cache")):
                    error = Exception("missing optional relation")
                    error.sqlstate = "42P01"
                    raise ProgrammingError(str(statement), None, error)
                return await super().execute(statement)

        service = KidGlossaryService(
            MissingTableSession(state), ai_router=AiCapabilityRouter(providers=[], env={}), env={},
        )
        payload = WordExplainRequest(word="quai")
        with self.assertRaises(HTTPException) as forbidden:
            await service.explain_word(ids["parent_b"], ids["child_a_g1"], payload)
        self.assertEqual(forbidden.exception.status_code, 403)
        result = await service.explain_word(ids["parent_a"], ids["child_a_g1"], payload)
        self.assertIn("cầm", result.definition_vi)
        self.assertIn("quai", result.example_sentence_vi)
        self.assertFalse(result.is_saved_in_notebook)

    async def test_grade_band_explanation_and_shared_cache_hit(self) -> None:
        state, ids = _seed_two_households()
        db = _VocabFakeAsyncSession(state)

        gemini_calls: list[str] = []

        def _mock_handler(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content.decode("utf-8"))
            sys_text = body["systemInstruction"]["parts"][0]["text"]
            gemini_calls.append(sys_text)
            if "Lớp 1–2" in sys_text:
                payload = {
                    "part_of_speech_vi": "từ láy",
                    "definition_vi": "Sáng đẹp và rung rinh nhẹ như ánh sao.",
                    "example_sentence_vi": "Đèn lồng của bé sáng lung linh.",
                }
            else:
                payload = {
                    "part_of_speech_vi": "từ láy gợi tả",
                    "definition_vi": "Tỏa ánh sáng dịu nhẹ, huyền ảo và như rung rinh trong đêm.",
                    "example_sentence_vi": "Đêm Trung thu, sân trường rực ánh đèn lồng lung linh.",
                    "nuance_note_vi": "Từ láy âm đầu «l» gợi vẻ đẹp mềm mại của ánh sáng.",
                }
            return httpx.Response(
                200,
                json={"candidates": [{"content": {"parts": [{"text": json.dumps(payload)}]}}]},
            )

        transport = httpx.MockTransport(_mock_handler)
        router = AiCapabilityRouter(
            providers=[
                ProviderSpec(
                    provider_id="gemini_primary",
                    family="google",
                    model_id="gemini-2.5-flash",
                    capabilities=ALL_TEXT_VISION_CAPABILITIES,
                    quota_group="gemini_free_shared",
                    enabled=True,
                )
            ],
            env={"GEMINI_API_KEY": "test-gemini-key"},
        )
        safety_calls: list[str] = []

        async def _safe_checker(text: str) -> dict[str, Any]:
            safety_calls.append(text)
            return _complete_check(text)

        svc = KidGlossaryService(
            db,
            ai_router=router,
            safety_checker=_safe_checker,
            transport=transport,
            env={"GEMINI_API_KEY": "test-gemini-key"},
        )

        # 1. Grade 1 child gets ultra-short concrete GRADE_1_2 explanation (no nuance overload)
        res_g1 = await svc.explain_word(
            ids["parent_a"],
            ids["child_a_g1"],
            WordExplainRequest(word=' "Lung linh!" '),
        )
        self.assertEqual(res_g1.normalized_word, "lung linh")
        self.assertEqual(res_g1.grade_band, "GRADE_1_2")
        self.assertFalse(res_g1.fallback_used)
        self.assertFalse(res_g1.cached)
        self.assertIsNone(res_g1.nuance_note_vi)
        self.assertIn("ánh sao", res_g1.definition_vi)
        self.assertEqual(len(gemini_calls), 1)
        self.assertEqual(len(safety_calls), 1)

        # 2. Grade 4 child gets GRADE_3_5 explanation with reduplicative nuance
        res_g4 = await svc.explain_word(
            ids["parent_a"],
            ids["child_a_g4"],
            WordExplainRequest(word="lung linh"),
        )
        self.assertEqual(res_g4.grade_band, "GRADE_3_5")
        self.assertIsNotNone(res_g4.nuance_note_vi)
        self.assertIn("Từ láy", res_g4.nuance_note_vi or "")
        self.assertEqual(len(gemini_calls), 2)

        # 3. Repeat lookup for Grade 2 child (same GRADE_1_2 band, different household) hits DB cache (0 AI calls)
        res_cached = await svc.explain_word(
            ids["parent_b"],
            ids["child_b_g2"],
            WordExplainRequest(word="lung linh"),
        )
        self.assertEqual(res_cached.grade_band, "GRADE_1_2")
        self.assertTrue(res_cached.cached)
        self.assertEqual(res_cached.source_provider, "CACHE")
        self.assertEqual(res_cached.definition_vi, res_g1.definition_vi)
        self.assertFalse(res_cached.is_saved_in_notebook)
        self.assertEqual(len(safety_calls), 2)
        self.assertEqual(len(gemini_calls), 2)

    async def test_offline_or_quota_exhausted_falls_back_to_safe_builtin_glossary(self) -> None:
        state, ids = _seed_two_households()
        db = _VocabFakeAsyncSession(state)

        def _quota_handler(_request: httpx.Request) -> httpx.Response:
            return httpx.Response(429, json={"error": {"message": "Resource_exhausted quota exceeded"}})

        router = AiCapabilityRouter(
            providers=[
                ProviderSpec(
                    provider_id="gemini_primary",
                    family="google",
                    model_id="gemini-2.5-flash",
                    capabilities=ALL_TEXT_VISION_CAPABILITIES,
                    quota_group="gemini_free_shared",
                    enabled=True,
                )
            ],
            env={"GEMINI_API_KEY": "test-gemini-key"},
        )
        svc = KidGlossaryService(
            db,
            ai_router=router,
            transport=httpx.MockTransport(_quota_handler),
            env={"GEMINI_API_KEY": "test-gemini-key"},
        )

        res_curated = await svc.explain_word(
            ids["parent_a"],
            ids["child_a_g4"],
            WordExplainRequest(word="chăm chỉ"),
        )
        self.assertTrue(res_curated.fallback_used)
        self.assertEqual(res_curated.source_provider, "FALLBACK")
        self.assertEqual(res_curated.grade_band, "GRADE_3_5")
        self.assertIn("Siêng năng", res_curated.definition_vi)
        self.assertIsNotNone(res_curated.nuance_note_vi)
        self.assertIn("chăm chỉ", res_curated.example_sentence_vi.lower())

        res_generic = await svc.explain_word(
            ids["parent_a"],
            ids["child_a_g1"],
            WordExplainRequest(word="xanh biếc"),
        )
        self.assertTrue(res_generic.fallback_used)
        self.assertEqual(res_generic.grade_band, "GRADE_1_2")
        self.assertIn("xanh biếc", res_generic.definition_vi.lower())
        self.assertEqual(len(state.tables[WordGlossaryCache]), 0)

    async def test_child_safety_guard_blocks_unsafe_input_and_fails_closed_on_unsafe_ai_output(
        self,
    ) -> None:
        state, ids = _seed_two_households()
        db = _VocabFakeAsyncSession(state)

        def _unsafe_ai_handler(_request: httpx.Request) -> httpx.Response:
            bad_payload = {
                "part_of_speech_vi": "động từ",
                "definition_vi": "Hành động nguy hiểm đáng sợ.",
                "example_sentence_vi": "Cảnh tượng đâm nhau trong ngõ tối.",
            }
            return httpx.Response(
                200,
                json={"candidates": [{"content": {"parts": [{"text": json.dumps(bad_payload)}]}}]},
            )

        async def _flagging_safety_checker(_text: str) -> dict[str, Any]:
            return {
                "suitability": "NOT_RECOMMENDED",
                "findings": [{"category": "VIOLENCE", "severity": "HIGH"}],
            }

        router = AiCapabilityRouter(
            providers=[
                ProviderSpec(
                    provider_id="gemini_primary",
                    family="google",
                    model_id="gemini-2.5-flash",
                    capabilities=ALL_TEXT_VISION_CAPABILITIES,
                    enabled=True,
                )
            ],
            env={"GEMINI_API_KEY": "test-gemini-key"},
        )
        svc = KidGlossaryService(
            db,
            ai_router=router,
            safety_checker=_flagging_safety_checker,
            transport=httpx.MockTransport(_unsafe_ai_handler),
            env={"GEMINI_API_KEY": "test-gemini-key"},
        )

        # 1. Unsafe AI output is rejected by child_safety, never cached, and replaced by safe fallback
        safe_res = await svc.explain_word(
            ids["parent_a"],
            ids["child_a_g1"],
            WordExplainRequest(word="dũng cảm"),
        )
        self.assertTrue(safe_res.fallback_used)
        self.assertEqual(safe_res.source_provider, "FALLBACK_SAFE")
        self.assertNotIn("đâm nhau", safe_res.example_sentence_vi.lower())
        self.assertIn("Mạnh dạn", safe_res.definition_vi)
        self.assertEqual(len(state.tables[WordGlossaryCache]), 0)

        # 2. Directly unsafe input word is blocked with 422 before calling AI
        with self.assertRaises(HTTPException) as ctx:
            await svc.explain_word(
                ids["parent_a"],
                ids["child_a_g1"],
                WordExplainRequest(word="ma túy"),
            )
        self.assertEqual(ctx.exception.status_code, 422)

    def test_http_routes_crud_duplicate_prevention_ownership_isolation_and_no_store_headers(
        self,
    ) -> None:
        state, ids = _seed_two_households()
        actor_holder = {"actor_id": ids["parent_a"]}
        client = _build_test_client(state, actor_holder)

        offline_router = AiCapabilityRouter(providers=[], env={})
        orig_service = vocab_route.KidGlossaryService
        with patch.object(
            vocab_route,
            "KidGlossaryService",
            side_effect=lambda db: orig_service(db, ai_router=offline_router, env={}),
        ):
            child_a = str(ids["child_a_g1"])
            child_b = str(ids["child_b_g2"])

            # 1. Explain endpoint sets Cache-Control: private, no-store
            r_explain = client.post(
                f"/vocabulary/children/{child_a}/explain",
                json={"word": "ríu rít"},
            )
            self.assertEqual(r_explain.status_code, 200)
            self.assertEqual(r_explain.headers.get("Cache-Control"), "private, no-store")
            explain_body = r_explain.json()
            self.assertEqual(explain_body["normalized_word"], "ríu rít")
            self.assertFalse(explain_body["is_saved_in_notebook"])

            # Màn Luyện từ khó gửi riêng từ cần tra và đoạn trích dài hơn sáu tiếng.
            excerpt = "...may bị gió làm rách quai nên..."
            practice = client.post(
                f"/vocabulary/children/{child_a}/explain",
                json={"word": "làm", "context_sentence": excerpt, "grade_override": 1},
            )
            self.assertEqual(practice.status_code, 200)
            self.assertEqual(practice.json()["word"], "làm")
            self.assertIn("khiến", practice.json()["definition_vi"])
            self.assertIn("làm", practice.json()["example_sentence_vi"])
            self.assertNotIn(excerpt, practice.json()["spoken_tts_text"])
            rejected = client.post(
                f"/vocabulary/children/{child_a}/explain", json={"word": excerpt}
            )
            self.assertEqual(rejected.status_code, 422)

            # 2. Save word to Parent A's child notebook (201 Created, PARENT_PRIVATE)
            r_save_1 = client.post(
                f"/vocabulary/children/{child_a}/notebook",
                json={
                    "word": "Ríu rít",
                    "definition_vi": explain_body["definition_vi"],
                    "example_sentence_vi": explain_body["example_sentence_vi"],
                },
            )
            self.assertEqual(r_save_1.status_code, 201)
            self.assertEqual(r_save_1.headers.get("Cache-Control"), "private, no-store")
            saved_item = r_save_1.json()
            self.assertEqual(saved_item["visibility"], "PARENT_PRIVATE")
            self.assertFalse(saved_item["already_saved"])
            item_id = saved_item["id"]

            # 3. Duplicate save (different case/punctuation) is deduplicated cleanly (200 OK)
            r_save_dup = client.post(
                f"/vocabulary/children/{child_a}/notebook",
                json={"word": ' "ríu   rít!" '},
            )
            self.assertEqual(r_save_dup.status_code, 200)
            self.assertEqual(r_save_dup.json()["id"], item_id)
            self.assertTrue(r_save_dup.json()["already_saved"])

            # 4. Explain again reflects `is_saved_in_notebook: True`
            r_explain_after = client.post(
                f"/vocabulary/children/{child_a}/explain",
                json={"word": "ríu rít"},
            )
            self.assertEqual(r_explain_after.status_code, 200)
            self.assertTrue(r_explain_after.json()["is_saved_in_notebook"])
            self.assertEqual(r_explain_after.json()["notebook_item_id"], item_id)

            # 5. List notebook returns 1 item + storytelling_words
            r_list = client.get(f"/vocabulary/children/{child_a}/notebook")
            self.assertEqual(r_list.status_code, 200)
            self.assertEqual(r_list.headers.get("Cache-Control"), "private, no-store")
            list_body = r_list.json()
            self.assertEqual(list_body["total"], 1)
            self.assertEqual(list_body["storytelling_words"], ["Ríu rít"])

            # 6. Cross-parent private source_book_id probing is rejected with 403
            r_cross_book = client.post(
                f"/vocabulary/children/{child_a}/notebook",
                json={
                    "word": "trong xanh",
                    "source_book_id": str(ids["private_book_b"]),
                },
            )
            self.assertEqual(r_cross_book.status_code, 403)

            # 7. Switch actor to Parent B -> 403 Forbidden on Parent A's child across ALL endpoints!
            actor_holder["actor_id"] = ids["parent_b"]

            self.assertEqual(client.get(f"/vocabulary/children/{child_a}/notebook").status_code, 403)
            self.assertEqual(
                client.post(
                    f"/vocabulary/children/{child_a}/explain",
                    json={"word": "lung linh"},
                ).status_code,
                403,
            )
            self.assertEqual(
                client.post(
                    f"/vocabulary/children/{child_a}/notebook",
                    json={"word": "lung linh"},
                ).status_code,
                403,
            )
            self.assertEqual(
                client.delete(f"/vocabulary/children/{child_a}/notebook/{item_id}").status_code,
                403,
            )
            self.assertEqual(
                client.delete(f"/vocabulary/children/{child_b}/notebook/{item_id}").status_code,
                403,
            )
            self.assertEqual(
                client.get(f"/vocabulary/children/{uuid4()}/notebook").status_code,
                404,
            )

            # 8. Switch back to Parent A -> delete succeeds and empties notebook
            actor_holder["actor_id"] = ids["parent_a"]
            r_del = client.delete(f"/vocabulary/children/{child_a}/notebook/{item_id}")
            self.assertEqual(r_del.status_code, 200)
            self.assertEqual(r_del.headers.get("Cache-Control"), "private, no-store")
            self.assertEqual(r_del.json(), {"deleted": True, "item_id": item_id})

            r_list_empty = client.get(f"/vocabulary/children/{child_a}/notebook")
            self.assertEqual(r_list_empty.status_code, 200)
            self.assertEqual(r_list_empty.json()["total"], 0)

            # 9. Entertainment Hub (limit=20) & Picture Description (limit=12) query params on brand-new child
            for q_limit in (20, 12):
                r_new_child = client.get(
                    f"/vocabulary/children/{ids['child_a_g4']}/notebook?limit={q_limit}"
                )
                self.assertEqual(r_new_child.status_code, 200)
                self.assertEqual(
                    r_new_child.json(),
                    {
                        "child_id": str(ids["child_a_g4"]),
                        "total": 0,
                        "storytelling_words": [],
                        "items": [],
                    },
                )

    async def test_list_notebook_gracefully_returns_empty_on_unmigrated_table_while_keeping_ownership_check(
        self,
    ) -> None:
        from sqlalchemy.exc import ProgrammingError

        state, ids = _seed_two_households()

        class _UnmigratedVocabSession(_VocabFakeAsyncSession):
            def __init__(self, st: StudioDbState) -> None:
                super().__init__(st)
                self.rolled_back = False

            async def execute(self, statement: Any):
                if "child_favorite_words" in str(statement):
                    orig = Exception('relation "child_favorite_words" does not exist')
                    setattr(orig, "sqlstate", "42P01")
                    raise ProgrammingError(str(statement), params=None, orig=orig)
                return await super().execute(statement)

            async def rollback(self) -> None:
                self.rolled_back = True
                await super().rollback()

        db = _UnmigratedVocabSession(state)
        svc = KidGlossaryService(db, ai_router=AiCapabilityRouter(providers=[], env={}), env={})

        # Non-owner still gets 403 Forbidden BEFORE touching child_favorite_words
        with self.assertRaises(HTTPException) as forbidden_ctx:
            await svc.list_notebook(ids["parent_b"], ids["child_a_g1"], limit=20)
        self.assertEqual(forbidden_ctx.exception.status_code, 403)

        # Owner gets clean 200-equivalent empty list after rollback
        empty_res = await svc.list_notebook(ids["parent_a"], ids["child_a_g1"], limit=20)
        self.assertTrue(db.rolled_back)
        self.assertEqual(empty_res.total, 0)
        self.assertEqual(empty_res.items, [])
        self.assertEqual(empty_res.storytelling_words, [])


if __name__ == "__main__":
    unittest.main()
