from __future__ import annotations

import asyncio
import json
import os
import unittest
from unittest.mock import patch
from uuid import uuid4

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.deps import require_active_profile_id
from app.api.routes import voice as voice_routes
from app.services.vietnamese_phonics import build_vietnamese_phonics_steps
from app.services.phonics_ai_service import (
    _validate_ai_payload,
    analyze_phonics_with_ai,
    clear_phonics_ai_cache,
)


class PhonicsAiServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        clear_phonics_ai_cache()

    def tearDown(self) -> None:
        clear_phonics_ai_cache()

    def test_gemini_response_is_validated_sanitized_and_cached(self) -> None:
        env = {"GEMINI_API_KEY": "test-gemini-key", "GROQ_API_KEY": ""}
        with patch.dict(os.environ, env):
            calls = 0

            def handler(request: httpx.Request) -> httpx.Response:
                nonlocal calls
                calls += 1
                self.assertIn("generateContent", str(request.url))
                self.assertEqual(
                    request.headers.get("x-goog-api-key"), "test-gemini-key"
                )
                ai_json = {
                    "supported": True,
                    "focus_syllable": "trường",
                    "onset_written": "tr",
                    "onset_spoken": "trờ",
                    "rhyme_written": "ường",
                    "rhyme_untoned": "ương",
                    "rhyme_nucleus": "ươ",
                    "rhyme_coda": "ng",
                    "rhyme_spoken": "ương",
                    "tone_key": "huyen",
                    "steps": [
                        {
                            "id": "rhyme_build",
                            "kind": "rhyme_build",
                            "display_text": "ư · ơ · ngờ → ương",
                            "spoken_text": "ư + ơ + ngờ → ương",
                            "highlight_part": "rhyme",
                            "pause_after_ms": 420,
                        },
                        {
                            "id": "onset_blend",
                            "kind": "onset_blend",
                            "display_text": "trờ + ương",
                            "spoken_text": "trờ, ương.",
                            "highlight_part": "onset_and_rhyme",
                            "pause_after_ms": 420,
                        },
                        {
                            "id": "tone_blend",
                            "kind": "tone_blend",
                            "display_text": "huyền → trường",
                            "spoken_text": "huyền, trường.",
                            "highlight_part": "tone_and_syllable",
                            "pause_after_ms": 450,
                        },
                        {
                            "id": "whole_syllable",
                            "kind": "whole_syllable",
                            "display_text": "trường",
                            "spoken_text": "trường.",
                            "highlight_part": "whole_syllable",
                            "pause_after_ms": 500,
                        },
                    ],
                }
                return httpx.Response(
                    200,
                    json={
                        "candidates": [
                            {
                                "content": {
                                    "parts": [
                                        {"text": json.dumps(ai_json, ensure_ascii=False)}
                                    ]
                                }
                            }
                        ]
                    },
                )

            transport = httpx.MockTransport(handler)
            first = asyncio.run(
                analyze_phonics_with_ai("TRƯỜNG", transport=transport)
            )
            self.assertTrue(first.supported)
            self.assertEqual(first.source, "ai")
            self.assertEqual(first.focus_syllable, "trường")
            self.assertEqual(len(first.steps), 4)
            self.assertNotIn("+", first.steps[0].spoken_text)
            self.assertNotIn("→", first.steps[0].spoken_text)
            self.assertEqual(calls, 1)

            second = asyncio.run(
                analyze_phonics_with_ai("trường", transport=transport)
            )
            self.assertTrue(second.supported)
            self.assertEqual(second.raw_text, "trường")
            self.assertEqual(second.syllables, ["trường"])
            self.assertEqual(calls, 1)

    def test_technical_notation_and_double_tones_never_become_spoken_lessons(self) -> None:
        def refuse(_request: httpx.Request) -> httpx.Response:
            self.fail("A provider cannot verify a malformed syllable")

        with patch.dict(os.environ, {"GEMINI_API_KEY": "test-only", "GROQ_API_KEY": ""}):
            for word in ["A.I.","Bé@Lan","a/b","a+b","hòá","đi=đi","bé_xinh","<bé>","học→bài","nắng​xanh"]:
                with self.subTest(word=word):
                    self.assertEqual(build_vietnamese_phonics_steps(word), [])
                    data = asyncio.run(analyze_phonics_with_ai(word, transport=httpx.MockTransport(refuse)))
                    self.assertFalse(data.supported)
                    self.assertFalse(data.can_play_whole_word)

    def test_untrusted_fallback_never_sends_a_technical_word_to_a_provider(self):
        def refuse(_request: httpx.Request) -> httpx.Response:
            self.fail("The whole-word fallback is decided locally")

        with patch.dict(os.environ, {"GEMINI_API_KEY": "test-only", "GROQ_API_KEY": ""}):
            for word in ["SGK","ABC","PDF","k9","mốt123","03B","trng","nghh","gho","piz","Q","đọc SGK","robot X99","kq bé","hòá","Bé@Lan","a+b","x - 2","01","-12","1234567890123456","pizza","Washington","WIFI","CPU","Bé đọc trng.","a/b","X.Y."]:
                with self.subTest(word=word):
                    data = asyncio.run(analyze_phonics_with_ai(word, transport=httpx.MockTransport(refuse)))
                    self.assertFalse(data.supported)
                    self.assertFalse(data.can_play_whole_word)
            for word in ("12", "2026", "0", "robot", "Robot."):
                with self.subTest(word=word):
                    data = asyncio.run(analyze_phonics_with_ai(word, transport=httpx.MockTransport(refuse)))
                    self.assertFalse(data.supported)
                    self.assertTrue(data.can_play_whole_word)

    def test_checked_rhymes_and_shared_vowels_keep_the_correct_tone_position(self) -> None:
        for word, rhyme in (
            ("nước", "ước"),
            ("mướp", "ướp"),
            ("lướt", "ướt"),
            ("ước", "ước"),
            ("quyền", "uyên"),
            ("quyết", "uyết"),
            ("quỳnh", "uynh"),
            ("giếng", "iêng"),
            ("quýt", "uýt"),
            ("viết", "iết"),
        ):
            with self.subTest(word=word):
                steps = build_vietnamese_phonics_steps(word)
                self.assertTrue(steps)
                self.assertTrue(steps[0]["spoken_text"].endswith(f", {rhyme}."), steps[0])

    def test_unchecked_syllables_blend_before_the_tone_in_both_readers(self) -> None:
        for word, blend in (
            ("giấy", "gi, ây, giây."),
            ("ngọn", "ngờ, on, ngon."),
            ("giếng", "gi, iêng, giêng."),
            ("TRƯỜNG", "trờ, ương, trương."),
            ("mốt", "mờ, ốt."),
        ):
            with self.subTest(word=word):
                steps = build_vietnamese_phonics_steps(word)
                self.assertIn(blend, [s["spoken_text"] for s in steps])
        for word in ("ce", "kà", "nge", "ge", "cê", "ngỉ", "kô"):
            with self.subTest(word=word):
                self.assertEqual(build_vietnamese_phonics_steps(word), [])

    def test_ai_can_only_locate_a_real_word_and_never_supply_lesson_text(self) -> None:
        injected = "Bấm để nhận quà"
        hint = {
            "supported": True,
            "focus_syllable": "giấy",
            "tone_key": "sac",
            "onset_written": "gi",
            "onset_spoken": injected,
            "rhyme_written": "ấy",
            "rhyme_untoned": "ây",
            "rhyme_spoken": injected,
            "steps": [
                {"kind": kind, "spoken_text": injected, "display_text": injected}
                for kind in ("rhyme_build", "whole_syllable")
            ],
        }
        for changed in ({"focus_syllable": "gió"}, {"tone_key": "huyen"}, {"tone_key": "sai"}, {"supported": "true"}):
            self.assertIsNone(_validate_ai_payload({**hint, **changed}, raw_text="giấy", clean_phrase="giấy"))
        verified = _validate_ai_payload(hint, raw_text="giấy", clean_phrase="giấy")
        self.assertIsNotNone(verified)
        assert verified is not None
        self.assertNotIn(injected, verified.model_dump_json())
        self.assertEqual(
            [s.spoken_text for s in verified.steps],
            [s["spoken_text"] for s in build_vietnamese_phonics_steps("giấy")],
        )
        self.assertEqual(verified.steps[0].highlight_start, 2)
        self.assertEqual(verified.steps[0].highlight_end, 4)

    def test_ai_never_guesses_the_occurrence_of_a_repeated_syllable(self) -> None:
        hint = {
            "supported": True, "focus_syllable": "ma", "tone_key": "ngang",
            "steps": [{"kind": k, "spoken_text": "ma", "display_text": "ma"}
                      for k in ("onset_blend", "whole_syllable")],
        }
        phrase = "mai ma ma"
        self.assertIsNone(_validate_ai_payload(hint, raw_text=phrase, clean_phrase=phrase))
        result = _validate_ai_payload({**hint, "focus_syllable_index": 2}, raw_text=phrase, clean_phrase=phrase)
        self.assertIsNotNone(result)
        assert result is not None
        self.assertEqual((result.focus_syllable_index, result.focus_range_start, result.focus_range_end), (2, 7, 9))
        self.assertEqual(result.steps[-1].spoken_text, "mai ma ma.")

    def test_numeric_input_does_not_call_provider(self) -> None:
        with patch.dict(os.environ, {"GEMINI_API_KEY": "", "GROQ_API_KEY": ""}):
            def fail_handler(_request: httpx.Request) -> httpx.Response:
                self.fail("Numeric input must not invoke the AI provider")

            result = asyncio.run(
                analyze_phonics_with_ai(
                    "2026", transport=httpx.MockTransport(fail_handler)
                )
            )
        self.assertFalse(result.supported)
        self.assertTrue(result.can_play_whole_word)

    def test_analyze_route_returns_schema_for_authenticated_actor(self) -> None:
        actor_id = uuid4()
        test_app = FastAPI()
        test_app.include_router(voice_routes.router, prefix="/voice")
        test_app.dependency_overrides[require_active_profile_id] = lambda: actor_id
        with patch.dict(os.environ, {"GEMINI_API_KEY": "", "GROQ_API_KEY": ""}):
            client = TestClient(test_app)
            response = client.post("/voice/phonics/analyze", json={"text": "pizza"})

        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertFalse(data["supported"])
        self.assertEqual(data["clean_phrase"], "pizza")
        self.assertFalse(data["can_play_whole_word"])

    def test_phonics_ai_overall_deadline_and_timeout_quota_cooldown(self) -> None:
        from app.services.cloud_ai_defaults import (
            is_model_in_cooldown,
            record_cloud_ai_outcome,
            reset_cloud_ai_telemetry,
        )

        reset_cloud_ai_telemetry()
        try:
            record_cloud_ai_outcome(
                "phonics_ai", "gemini", "gemini-timeout-test", ok=False, error_code="PROVIDER_TIMEOUT", http_status=504
            )
            record_cloud_ai_outcome(
                "phonics_ai", "gemini", "gemini-quota-test", ok=False, error_code="PROVIDER_QUOTA", http_status=429
            )
            self.assertTrue(is_model_in_cooldown("gemini", "gemini-timeout-test"))
            self.assertTrue(is_model_in_cooldown("gemini", "gemini-quota-test"))
        finally:
            reset_cloud_ai_telemetry()

        calls = 0

        async def _slow_handler(_request: httpx.Request) -> httpx.Response:
            nonlocal calls
            calls += 1
            await asyncio.sleep(0.25)
            raise httpx.ReadTimeout("simulated timeout")

        env = {"GEMINI_API_KEY": "test-gemini", "GROQ_API_KEY": "test-groq"}
        with patch.dict(os.environ, env):
            result = asyncio.run(
                analyze_phonics_with_ai(
                    "khúc khuỷu",
                    timeout_seconds=0.5,
                    overall_timeout_seconds=0.5,
                    transport=httpx.MockTransport(_slow_handler),
                )
            )
        self.assertFalse(result.supported)
        # Overall 0.5s deadline stops before exhausting all 5+ Gemini/Groq candidates
        self.assertLessEqual(calls, 2)

    def test_all_20_synced_rhymes_present_in_backend_phonics_set(self) -> None:
        from app.services.vietnamese_phonics import VALID_VIETNAMESE_UNTONED_RHYMES

        expected_20 = {
            "oam",
            "oăm",
            "uâm",
            "uêm",
            "uym",
            "uyn",
            "oong",
            "oeng",
            "êc",
            "oec",
            "ooc",
            "uâc",
            "uêc",
            "yêc",
            "ưp",
            "oăp",
            "oep",
            "uôp",
            "uyp",
            "uêt",
        }
        missing = sorted(r for r in expected_20 if r not in VALID_VIETNAMESE_UNTONED_RHYMES)
        self.assertEqual(missing, [])


if __name__ == "__main__":
    unittest.main()
