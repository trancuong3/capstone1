"""Vietnamese activity content, freshness, and in-process lifetime."""
from __future__ import annotations

import asyncio
import os
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from uuid import uuid4

from fastapi import HTTPException

from app.schemas.magic_rhythm_chant import MagicRhythmChantCompleteRequest, MagicRhythmChantGenerateRequest
from app.schemas.magic_word_quest import MagicQuestCompleteRequest, MagicQuestGenerateRequest
from app.services import magic_rhythm_chant_service as chant
from app.services import magic_word_quest_service as quest
from app.services.active_weak_words import tokenize_focus_phrase
from test_magic_word_quest import _build_fake_repo


class MagicActivityQualityTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.settings = patch.dict(os.environ, {
            "VIREAD_QUEST_HMAC_SECRET": "fixture-only", "GEMINI_API_KEY": "", "GROQ_API_KEY": "",
        })
        self.settings.start()
        self.addCleanup(self.settings.stop)
        for clear in (quest.clear_magic_quest_caches, chant.clear_magic_chant_caches):
            clear()
            self.addCleanup(clear)
        self.parent = uuid4()
        self.child = SimpleNamespace(Id=uuid4(), Grade=2, Alias="Bé", Settings={})
        self.repo = _build_fake_repo(child=self.child)
        self.quests = quest.MagicWordQuestService(self.repo)
        self.chants = chant.MagicRhythmChantService(self.repo)

    def test_bad_provider_fields_do_not_crash_or_show_the_answer_twice(self):
        valid = {
            "sentence_text": "Đèn sao sáng lung linh trong đêm.",
            "target_word": "lung linh", "prompt_hint_vi": "Tìm từ còn thiếu nhé!",
            "distractors": ["ánh trăng", "vườn cây", "bông hoa"],
        }
        validate = self.quests._validate_llm_rounds
        self.assertTrue(validate({"rounds": [valid]}, ["lung linh"], 1))
        for change in (
            {"target_word": "lưng linh"}, {"distractors": 9},
            {"sentence_text": "Đèn lung linh bên hồ lung linh."},
            {"sentence_text": "Đèn sao sáng lung linh\u202e trong đêm."},
            {"sentence_text": "Đèn sao sáng lung linh trong đêm. https://example.org"},
        ):
            with self.subTest(change=change):
                self.assertFalse(validate({"rounds": [{**valid, **change}]}, ["lung linh"], 1))
        self.assertFalse(validate({"rounds": [valid, valid]}, ["lung linh", "lung linh"], 1))
        good_line = {"target_word": "lung linh", "line_text": valid["sentence_text"]}
        self.assertTrue(self.chants._validate_llm_lines({"lines": [good_line]}, ["lung linh"], 1))
        for bad in ({**good_line, "target_word": "khác"}, {**good_line, "line_text": "Trăng lung linh\u202e trên đồi."}):
            self.assertFalse(self.chants._validate_llm_lines({"lines": [bad]}, ["lung linh"], 1))
        self.assertFalse(self.chants._validate_llm_lines({"lines": [good_line] * 2}, ["lung linh"] * 2, 1))

    def test_unsafe_or_answer_revealing_hints_are_replaced(self):
        for hint in ["Xem https://example.org", "Bé chọn lung linh nhé!", "Đọc\u200b từ này!"]:
            rounds = self.quests._materialize_rounds(
                quest_id=uuid4(), child_grade=1, round_entries=[("lung linh", True)],
                raw_specs=[{"sentence_text": "Đèn sao sáng lung linh trong đêm.", "prompt_hint_vi": hint}],
            )
            self.assertNotEqual(rounds[0].prompt_hint_vi, hint)
        self.assertEqual(self.chants._clean_title("Hát\u200b nào", "Đồng dao"), "Đồng dao")

    def test_collisions_and_hyphenated_targets_always_have_one_exact_blank(self):
        for grade in range(1, 6):
            for target in ["ô-tô", "từ", "chữ", "sao", "cú mèo", "mây", "vui", "cây", "chăm chỉ"]:
                with self.subTest(grade=grade, target=target):
                    specs = self.quests._deterministic_specs([target, target], grade)
                    rounds = self.quests._materialize_rounds(
                        quest_id=uuid4(), child_grade=grade,
                        round_entries=[(target, True)] * 2, raw_specs=specs,
                    )
                    self.assertNotEqual(rounds[0].sentence_text, rounds[1].sentence_text)
                    for item in rounds:
                        self.assertEqual(sum(slot.is_blank for slot in item.prompt_slots), 1)
                        self.assertEqual(sum(choice.is_target for choice in item.choices), 1)
                        self.assertEqual(len(item.choices), 4)
                        words = tokenize_focus_phrase(item.sentence_text)
                        wanted = tokenize_focus_phrase(target)
                        self.assertEqual(sum(words[i:i + len(wanted)] == wanted for i in range(len(words))), 1)
                        low, high = quest.GRADE_SENTENCE_WORD_BOUNDS[grade]
                        self.assertTrue(low <= len(words) <= high, item.sentence_text)

    async def test_all_grades_get_contextual_starters_and_a_different_refresh_offline(self):
        for grade in range(1, 6):
            self.child.Grade = grade
            for generate, request, field, label, bounds in [
                (self.quests.generate_quest, MagicQuestGenerateRequest, "rounds", "sentence_text", quest.GRADE_SENTENCE_WORD_BOUNDS),
                (self.chants.generate_chant, MagicRhythmChantGenerateRequest, "lines", "line_text", chant.GRADE_CHANT_SYLLABLE_BOUNDS),
            ]:
                with self.subTest(grade=grade, activity=field):
                    first = await generate(self.child.Id, self.parent, request())
                    again = await generate(self.child.Id, self.parent, request(refresh=True))
                    third = await generate(self.child.Id, self.parent, request(refresh=True, replay_index=2))
                    self.assertEqual(first.target_words, again.target_words)
                    self.assertEqual(first.target_words, third.target_words)
                    for versions in zip(getattr(first, field), getattr(again, field), getattr(third, field)):
                        self.assertEqual(len({getattr(item, label) for item in versions}), 3)
                        for item in versions:
                            text = getattr(item, label)
                            self.assertNotIn("«", text, text)
                            low, high = bounds[grade]
                            self.assertTrue(low <= len(tokenize_focus_phrase(text)) <= high, text)

    def test_no_duplicated_context_when_only_one_example_fits_a_different_grade(self):
        for grade in range(1, 6):
            for word in quest.CURATED_WORD_SENTENCES_VI:
                with self.subTest(grade=grade,word=word):
                    for service, field in ((self.quests, "sentence_text"), (self.chants, "line_text")):
                        for variant in range(3):
                            pair = service._deterministic_specs([word, word], grade, variant)
                            self.assertNotEqual(pair[0][field], pair[1][field])

    async def test_completion_only_discards_verified_childs_generated_content(self):
        other = SimpleNamespace(Id=uuid4(), Grade=2, Alias="Bé khác", Settings={})
        other_repo = _build_fake_repo(child=other)
        with patch.object(self.repo.db, "commit", side_effect=lambda: setattr(self.child, "Id", None)):
            for service, module, request, completion, kind, count in [
                (self.quests, quest, MagicQuestGenerateRequest, MagicQuestCompleteRequest, "quest", "rounds"),
                (self.chants, chant, MagicRhythmChantGenerateRequest, MagicRhythmChantCompleteRequest, "chant", "lines"),
            ]:
                self.child.Id = child_id = uuid4()
                cache = getattr(module, f"_{kind.upper()}_DEDUPE_CACHE")
                await getattr(type(service)(other_repo), f"generate_{kind}")(other.Id, self.parent, request())
                game = await getattr(service, f"generate_{kind}")(child_id, self.parent, request())
                self.assertEqual(len(cache), 2)
                claims = {f"{kind}_{suffix}": getattr(game, f"{kind}_{suffix}") for suffix in ("id", "exp", "sig")}
                payload = completion(**claims, target_words=game.target_words, stars_earned=2, **{
                    f"{count}_completed": 3, f"total_{count}": 3,
                })
                complete = getattr(service, f"complete_{kind}")
                with self.assertRaises(HTTPException):
                    await complete(child_id, self.parent, payload.model_copy(update={"target_words": ["sai"]}))
                self.assertEqual(len(cache), 2)
                result = await complete(child_id, self.parent, payload)
                self.assertEqual(result.child_id, child_id)
                self.assertEqual(len(cache), 1)
                self.assertEqual(next(iter(cache))[1], str(other.Id))

    async def test_idle_cache_releases_lyrics_and_story_without_another_request(self):
        with patch.object(quest, "DEDUPE_TTL_SECONDS", 0.02), patch.object(chant, "DEDUPE_TTL_SECONDS", 0.02):
            await self.quests.generate_quest(self.child.Id, self.parent, MagicQuestGenerateRequest())
            await self.chants.generate_chant(self.child.Id, self.parent, MagicRhythmChantGenerateRequest())
            await asyncio.sleep(0.07)
        self.assertFalse(quest._QUEST_DEDUPE_CACHE)
        self.assertFalse(chant._CHANT_DEDUPE_CACHE)
