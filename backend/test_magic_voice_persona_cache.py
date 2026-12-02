"""Generation dedupe must preserve the child's current teacher persona."""
from __future__ import annotations

import os
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from test_magic_word_quest import _build_fake_repo
from app.schemas.magic_word_quest import MagicQuestGenerateRequest
from app.schemas.magic_rhythm_chant import MagicRhythmChantGenerateRequest
from app.services.magic_word_quest_service import MagicWordQuestService, clear_magic_quest_caches
from app.services.magic_rhythm_chant_service import MagicRhythmChantService, clear_magic_chant_caches


class MagicVoicePersonaCacheTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        clear_magic_quest_caches()
        clear_magic_chant_caches()

    async def test_quest_cache_separates_teacher_gender_but_reuses_same_persona(self) -> None:
        child_id, parent_id = uuid4(), uuid4()
        child = SimpleNamespace(Id=child_id, Grade=2, Alias="Bé Na", Settings={})
        service = MagicWordQuestService(_build_fake_repo(child=child))

        async def generated(**kwargs):
            specs = service._deterministic_specs(kwargs["round_targets"], kwargs["child_grade"])
            pronoun = "thầy" if kwargs["teacher_gender"] == "male" else "cô"
            for spec in specs:
                spec["prompt_hint_vi"] = f"Đọc cùng {pronoun} nhé!"
            return specs, "GEMINI"

        with patch.dict(os.environ, {"VIREAD_QUEST_HMAC_SECRET": "fixture-only"}), patch.object(service, "_generate_or_fallback_specs", AsyncMock(side_effect=generated)) as generate:
            await service.generate_quest(child_id, parent_id, MagicQuestGenerateRequest(teacher_gender="female"))
            male = await service.generate_quest(child_id, parent_id, MagicQuestGenerateRequest(teacher_gender="male"))
            again = await service.generate_quest(child_id, parent_id, MagicQuestGenerateRequest(teacher_gender="male"))
        self.assertEqual(generate.await_count, 2)
        self.assertTrue(all("thầy" in item.prompt_hint_vi for item in male.rounds))
        self.assertNotEqual(male.quest_id, again.quest_id)

    async def test_chant_cache_separates_teacher_gender_but_reuses_same_persona(self) -> None:
        child_id, parent_id = uuid4(), uuid4()
        child = SimpleNamespace(Id=child_id, Grade=2, Alias="Bé Na", Settings={})
        service = MagicRhythmChantService(_build_fake_repo(child=child))

        async def generated(**kwargs):
            specs = service._deterministic_specs(kwargs["line_targets"], kwargs["child_grade"])
            pronoun = "thầy" if kwargs["teacher_gender"] == "male" else "cô"
            return f"Đồng dao của {pronoun}", specs, "GEMINI"

        with patch.dict(os.environ, {"VIREAD_QUEST_HMAC_SECRET": "fixture-only"}), patch.object(service, "_generate_or_fallback_specs", AsyncMock(side_effect=generated)) as generate:
            await service.generate_chant(child_id, parent_id, MagicRhythmChantGenerateRequest(teacher_gender="female"))
            male = await service.generate_chant(child_id, parent_id, MagicRhythmChantGenerateRequest(teacher_gender="male"))
            again = await service.generate_chant(child_id, parent_id, MagicRhythmChantGenerateRequest(teacher_gender="male"))
        self.assertEqual(generate.await_count, 2)
        self.assertIn("thầy", male.title_vi)
        self.assertNotEqual(male.chant_id, again.chant_id)
