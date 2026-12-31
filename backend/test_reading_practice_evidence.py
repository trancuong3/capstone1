"""A microphone guess is not by itself evidence for coaching or mastery."""

import unittest
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from app.services.child_progress.metrics import ReportRow, SessionRow, compute_window
from app.services.phoneme_garden_service import PhonemeGardenService
from app.services.text_alignment import align_text
from test_reading_skill_evidence import CORRECT, UNCLEAR, snapshot


NOW = datetime(2026, 11, 1, 8, tzinfo=timezone.utc)
WRONG = {"status": "MISPRONUNCIATION"}


def window(summary, text="mả cỏ", heard="mã cỏ"):
    sessions = [SessionRow(uuid4(), uuid4(), "COMPLETED", NOW, NOW) for _ in range(3)]
    reports = [
        ReportRow(session.id, NOW, align_text(text, heard)["alignment"], summary)
        for session in sessions
    ]
    return compute_window(
        start=NOW.date(), end=NOW.date(), sessions=sessions, reports=reports, retries=[], answers=[],
    )


class ParentCoachingTests(unittest.TestCase):
    def test_unclear_or_self_corrected_tone_is_not_a_recurring_error(self):
        for mark in (UNCLEAR, {**CORRECT, "self_corrected": True}):
            with self.subTest(mark=mark):
                metrics = window(snapshot(("mả", mark), ("cỏ", CORRECT)))
                self.assertEqual([], metrics.phonological_patterns)

    def test_confirmed_error_still_counts_after_a_punctuation_gap(self):
        summary = snapshot(("–", UNCLEAR), ("Mả,", WRONG), ("cỏ", CORRECT))
        patterns = window(summary, "– Mả, cỏ", "mã cỏ").phonological_patterns
        self.assertEqual(["TONE:hoi<->nga"], [p["pattern_key"] for p in patterns])
        self.assertEqual(3, patterns[0]["distinct_sessions"])

    def test_repeated_words_do_not_let_a_nearby_error_validate_an_unclear_one(self):
        summary = snapshot(("mả", UNCLEAR), ("mả", WRONG))
        self.assertEqual([], window(summary, "mả mả", "mã mả").phonological_patterns)

    def test_versioned_missing_or_different_word_data_never_infers_a_sound(self):
        for summary in (
            {"assessment_version": 1, "initial_assessment": []},
            {"assessment_version": 2, "initial_assessment": []},
            snapshot(("vẻ", WRONG), ("cỏ", CORRECT)),
        ):
            with self.subTest(summary=summary):
                self.assertEqual([], window(summary).phonological_patterns)

    def test_report_fluency_matches_only_confirmed_signals(self):
        summary = snapshot(
            ("mả", {**UNCLEAR, "repeated": True, "hesitated": True}),
            ("cỏ", {**CORRECT, "repeated": True}),
        )
        summary.update(repeated_count=3, hesitations=[{}, {}])
        metrics = window(summary)
        self.assertEqual((3, 0, 3), (metrics.words_read, metrics.hesitations, metrics.repeated_words))


class GardenDb:
    def __init__(self, events, reports):
        self.batches = iter([[], events, reports])

    @asynccontextmanager
    async def begin_nested(self):
        yield

    async def scalar(self, stmt):
        raise AssertionError("No extra queries expected")

    async def execute(self, stmt):
        return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: next(self.batches)))


class GardenEvidenceTests(unittest.IsolatedAsyncioTestCase):
    async def collect(self, *, events=(), summary=None, alignment=None):
        session_id = uuid4()
        reports = [] if summary is None else [SimpleNamespace(
            SessionId=session_id, PageId=uuid4(), PageRevisionId=uuid4(),
            Summary=summary, CreatedAt=NOW, Alignment=alignment or [],
        )]
        with patch("app.services.phoneme_garden_service.load_unified_weak_word_attempts",
                   new_callable=AsyncMock, return_value=[]):
            rows = await PhonemeGardenService(GardenDb(events, reports))._load_all_phonics_attempts(
                parent_id=uuid4(), child_id=uuid4(), sessions=[SimpleNamespace(Id=session_id)],
            )
        return sorted((row.NormalizedWord, row.AssessmentStatus) for row in rows)

    async def test_raw_match_cannot_replace_unclear_or_helped_words(self):
        summary = snapshot(("Bé", UNCLEAR), ("mèo", {**WRONG, "assisted": True}), ("đọc", CORRECT))
        rows = await self.collect(summary=summary, alignment=[
            {"status": "MATCH", "text": "Bé"}, {"status": "MATCH", "text": "mèo"},
            {"status": "SUBSTITUTE", "text": "đọc"},
        ])
        self.assertEqual([("mèo", "INCORRECT"), ("đọc", "CORRECT")], rows)

    async def test_unique_correct_words_follow_self_correction_and_real_legacy_shape(self):
        summary = snapshot(("Bé", CORRECT), ("bé", CORRECT), ("đọc", {**CORRECT, "self_corrected": True}))
        self.assertEqual([("bé", "CORRECT"), ("đọc", "CORRECT")], await self.collect(summary=summary))
        alignment = align_text("Bé đọc", "Bé vẽ")["alignment"]
        self.assertEqual([("bé", "CORRECT"), ("đọc", "INCORRECT")],
                         await self.collect(summary={}, alignment=alignment))

    async def test_no_audio_or_unscored_practice_does_not_grow_a_bed(self):
        service = PhonemeGardenService(None)
        for status in ("UNCERTAIN", "NO_CLEAR_AUDIO", "ENGINE_ERROR", None):
            with self.subTest(status=status):
                row = SimpleNamespace(
                    NormalizedWord="mả", DisplayText="mả", AssessmentVersion=1,
                    AssessmentStatus=status, CreatedAt=NOW,
                )
                beds, practiced, _, _ = service._build_garden_beds([row])
                self.assertEqual(0, practiced)
                self.assertEqual(0, sum(bed.practiced_words_count for bed in beds))

    async def test_a_scored_attempt_grows_one_bed_and_an_assisted_word_is_not_mastered(self):
        from app.services.reading_assessment import ASSISTED_PRACTICE_VERSION

        service = PhonemeGardenService(None)
        rows = [
            SimpleNamespace(NormalizedWord="mả", DisplayText="mả", AssessmentVersion=version,
                            AssessmentStatus=status, CreatedAt=NOW)
            for version, status in [(1, "INCORRECT"), (ASSISTED_PRACTICE_VERSION, "CORRECT")]
        ]
        _, practiced, mastered, _ = service._build_garden_beds(rows)
        self.assertEqual((1, 0), (practiced, mastered))

    async def test_listening_and_unconfirmed_events_cannot_change_mastery(self):
        def event(word, kind, status, **meta):
            return SimpleNamespace(
                Id=uuid4(), Type=kind, Status=status, WordId=None,
                Metadata={"target_word": word, **meta}, CreatedAt=NOW,
            )
        events = [
            event("sách", "READ_EXAMPLE", "CONFIRMED"),
            event("cá", "MISPRONUNCIATION", "UNCERTAIN"),
            event("mèo", "SUBSTITUTION", "DISMISSED"),
            event("nắng", "OMISSION", "IGNORED_BY_GATE"),
            event("mây", "WORD_RETRY", "CONFIRMED", after_spelling=True),
            event("cầu", "WORD_RETRY", "CONFIRMED"),
            event("đỏ", "WORD_RETRY", "FAILED"),
        ]
        self.assertEqual([("cầu", "CORRECT"), ("đỏ", "INCORRECT")], await self.collect(events=events))
