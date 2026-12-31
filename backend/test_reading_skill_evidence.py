"""Regression tests for the skill signals derived from an assessed reading."""
import unittest
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from sqlalchemy.ext.asyncio import AsyncSession

from app.schemas.reading import InitialWordAssessment
from app.services.reading_assessment import build_initial_snapshot
from app.services.reading_skill_evidence import emit_reading_comparison_skill_evidence


def snapshot(*marks):
    words = [(uuid4(), index, text) for index, (text, _) in enumerate(marks)]
    evidence = [
        InitialWordAssessment(word_id=word[0], **mark)
        for word, (_, mark) in zip(words, marks)
    ]
    return {"assessment_version": 1, "initial_assessment": build_initial_snapshot(words, evidence)}


CORRECT = {"status": "CORRECT"}
UNCLEAR = {"status": "UNCERTAIN"}
RAW = [
    {"book_index": 0, "book_word": "Bé", "status": "MATCH"},
    {"book_index": 1, "book_word": "mèo", "status": "SUBSTITUTE"},
    {"book_index": 2, "book_word": "đọc", "status": "MATCH"},
]


class ReadingSkillEvidenceTests(unittest.IsolatedAsyncioTestCase):
    async def collect(self, summary, alignment=None):
        db = AsyncMock(spec=AsyncSession)
        report = uuid4()
        with patch("app.services.reading_skill_evidence.record_skill_evidence_safe", new_callable=AsyncMock) as record:
            await emit_reading_comparison_skill_evidence(
                db, child_id=uuid4(), parent_id=uuid4(), report_id=report,
                alignment=RAW if alignment is None else alignment, summary=summary,
            )
        if record.await_count:
            db.commit.assert_awaited_once()
            self.assertEqual(2, record.await_count)
        else:
            db.commit.assert_not_awaited()
        for call in record.await_args_list:
            self.assertEqual(str(report), call.kwargs["source_record_id"])
        return {call.kwargs["skill_key"]: call.kwargs for call in record.await_args_list}

    async def test_uncertain_stt_does_not_reduce_scores_or_recommend_a_word(self):
        summary = snapshot(("Bé", CORRECT), ("mèo", UNCLEAR), ("đọc", CORRECT))
        summary.update(hesitations=[{}], repeated_count=2)
        rows = await self.collect(summary)
        self.assertEqual(2, rows["phonics_decoding"]["metadata_json"]["reached_words"])
        for row in rows.values():
            self.assertEqual(1, row["score_normalized"])
            self.assertEqual([], row["practice_words"])

    async def test_unclear_mic_and_one_scored_word_are_insufficient_for_skill_evidence(self):
        for first in (UNCLEAR, CORRECT):
            with self.subTest(first=first):
                self.assertEqual({}, await self.collect(snapshot(
                    ("Bé", first), ("mèo", UNCLEAR), ("đọc", UNCLEAR),
                )))

    async def test_independent_self_correction_overrules_the_raw_substitution(self):
        rows = await self.collect(snapshot(
            ("Bé", CORRECT), ("mèo", {**CORRECT, "self_corrected": True}), ("đọc", CORRECT),
        ))
        self.assertEqual(1, rows["phonics_decoding"]["score_normalized"])
        self.assertEqual([], rows["phonics_decoding"]["practice_words"])

    async def test_a_corrected_transcript_cannot_erase_an_assisted_first_pass_error(self):
        summary = snapshot(
            ("Bé", CORRECT), ("Mèo,", {"status": "MISPRONUNCIATION", "assisted": True}), ("đọc", CORRECT),
        )
        rows = await self.collect(summary, [{**item, "status": "MATCH"} for item in RAW])
        self.assertAlmostEqual(2 / 3, rows["phonics_decoding"]["score_normalized"])
        self.assertEqual(["mèo"], rows["phonics_decoding"]["practice_words"])

    async def test_fluency_uses_confirmed_markers_and_keeps_omissions(self):
        summary = snapshot(
            ("Bé", {**CORRECT, "repeated": True}), ("mèo", {"status": "OMISSION"}),
            ("đọc", {**CORRECT, "hesitated": True}), ("sách", {**UNCLEAR, "hesitated": True}),
        )
        rows = await self.collect(summary, [])
        self.assertAlmostEqual(2 / 3, rows["phonics_decoding"]["score_normalized"])
        self.assertAlmostEqual(2 / 3 - 0.3, rows["reading_fluency"]["score_normalized"])
        self.assertEqual({"hesitations": 1, "repeated_words": 1}, rows["reading_fluency"]["metadata_json"])

    async def test_an_invalid_or_unknown_snapshot_does_not_fall_back_to_raw_text(self):
        for summary in (
            {"assessment_version": 1, "initial_assessment": []},
            {"assessment_version": 2, "initial_assessment": [{}]},
            {"initial_assessment": [{}]},
        ):
            with self.subTest(summary=summary):
                self.assertEqual({}, await self.collect(summary))

    async def test_legacy_alignment_still_excludes_unreached_trailing_words(self):
        rows = await self.collect({"repeated_count": 1}, RAW + [
            {"book_index": 3, "book_word": "sách", "status": "DELETE"},
        ])
        self.assertAlmostEqual(2 / 3, rows["phonics_decoding"]["score_normalized"])
        self.assertAlmostEqual(0.5, rows["reading_fluency"]["score_normalized"])
        self.assertEqual(["mèo"], rows["phonics_decoding"]["practice_words"])
