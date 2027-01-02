"""Unit tests for 8-voice regional TTS sync, foreign cache retirement, fair LRU, prosody, and HF voice space."""
from __future__ import annotations

import asyncio
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
import io
import os
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4
import wave

import httpx
from sqlalchemy.dialects import postgresql

BACKEND_DIR = Path(__file__).resolve().parent
REPO_ROOT = BACKEND_DIR.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@localhost:5432/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "test-anon-key")
os.environ.setdefault("APP_ENVIRONMENT", "development")

from app.providers.elevenlabs_voice_provider import (  # noqa: E402
    DEFAULT_VOICE_ID as EL_JESSICA_DEFAULT_VOICE_ID,
    ElevenLabsVoiceProvider,
)
from app.providers.google_voice_provider import GoogleCloudVoiceProvider  # noqa: E402
from app.providers.local_voice_provider import (  # noqa: E402
    LOCAL_TTS_MODEL_VERSION,
    LocalPhonicsSpeech,
    LocalPhonicsStepTiming,
    LocalSynthesizedAudio,
    LocalTimedSpeech,
    LocalTimedWord,
    LocalVoiceTechnicalError,
)
from app.repositories.tts_audio_cache_repository import TtsAudioCacheRepository  # noqa: E402
from app.services import cron_dispatch_service  # noqa: E402
from app.services import tts_audio_cache_service as cache_mod  # noqa: E402
from app.services.tts_audio_cache_service import (  # noqa: E402
    CANONICAL_LOCAL_VOICE_IDS,
    DEFAULT_TTS_CACHE_MAX_BYTES,
    DEFAULT_TTS_GLOBAL_ACTIVE_MAX_BYTES,
    ResolvedCacheTarget,
    TtsAudioCacheService,
    canonical_phonics_key,
    canonical_phonics_unit_key,
    canonical_tts_sha256,
    is_coaching_text_allowlisted,
)
from app.services.vietnamese_tts_normalizer import (  # noqa: E402
    normalize_tokens_with_mapping,
    normalize_vietnamese_tts_text,
    number_to_vietnamese_words,
    project_chunk_spans_to_surface_words,
)
from app.services.voice_orchestrator import (  # noqa: E402
    PEDAGOGICAL_PHONICS_PAUSE_MAX_MS,
    PEDAGOGICAL_PHONICS_PAUSE_MIN_MS,
    VoiceOrchestrator,
    VoicePolicyContext,
    _assemble_mp3_phonics_steps,
)
from scripts import precompute_book_tts_cache as precompute_mod  # noqa: E402


def _make_wav_bytes(*, duration_ms: int = 120, sample_rate: int = 16000) -> bytes:
    nframes = max(1, int(round(sample_rate * (duration_ms / 1000.0))))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(b"\x10\x00" * nframes)
    return buf.getvalue()


def _make_mp3_mpeg2_24k_bytes(*, num_frames: int = 5) -> bytes:
    """Build valid silent-payload MPEG-2 Layer-III 24 kHz 64 kbps mono frames (576 samples = 24 ms each)."""
    # MPEG-2 (ver=2 -> bits 10), Layer III (layer=1 -> bits 01), no CRC (1): b1 = 0xF3
    # Bitrate idx 8 (64 kbps for MPEG-2 L3 = 0x80), SR idx 1 (24000 Hz = 0x04), pad=0: b2 = 0x84
    # Mono (channel_mode=3 = 0xC0): b3 = 0xC0
    # frame_len = (72000 * 64) // 24000 = 192 bytes
    header = bytes((0xFF, 0xF3, 0x84, 0xC0))
    frame = header + (b"\x01" * (192 - 4))
    return frame * num_frames


class _InMemoryFairQuotaRepo:
    """Minimal in-memory repository matching real TtsAudioCacheRepository eviction contracts."""

    def __init__(self, entries: list[SimpleNamespace]) -> None:
        self.entries: dict[UUID, SimpleNamespace] = {e.Id: e for e in entries}

    async def total_active_bytes(self, *, scopes=None, owner_parent_id=None) -> int:
        return sum(
            int(e.ByteSize)
            for e in self.entries.values()
            if e.Status == "ACTIVE"
            and (scopes is None or e.Scope in scopes)
            and (owner_parent_id is None or e.OwnerParentId == owner_parent_id)
        )

    async def active_bytes_by_voice(self, *, scopes=None, owner_parent_id=None) -> dict[str, int]:
        counts: dict[str, int] = {}
        for e in self.entries.values():
            if e.Status != "ACTIVE":
                continue
            if scopes is not None and e.Scope not in scopes:
                continue
            if owner_parent_id is not None and e.OwnerParentId != owner_parent_id:
                continue
            counts[e.VoiceId] = counts.get(e.VoiceId, 0) + int(e.ByteSize)
        return counts

    async def list_lru_eviction_candidates(
        self,
        *,
        exclude_ids=(),
        scopes=None,
        owner_parent_id=None,
        voice_ids=None,
        exclude_voice_ids=None,
        limit: int = 100,
    ):
        excluded = set(exclude_ids or ())
        allowed_voices = set(voice_ids) if voice_ids else None
        blocked_voices = set(exclude_voice_ids) if exclude_voice_ids else set()
        rows = [
            e
            for e in self.entries.values()
            if e.Status == "ACTIVE"
            and e.Id not in excluded
            and (scopes is None or e.Scope in scopes)
            and (owner_parent_id is None or e.OwnerParentId == owner_parent_id)
            and (allowed_voices is None or e.VoiceId in allowed_voices)
            and e.VoiceId not in blocked_voices
        ]
        rows.sort(key=lambda e: (e.LastAccessedAt, e.CreatedAt))
        return rows[:limit]

    async def mark_entries_status(self, entry_ids, *, status: str, expected_object=None) -> int:
        updated = 0
        for eid in entry_ids:
            row = self.entries.get(eid)
            if row and (expected_object is None or (row.StorageBucket, row.StoragePath) == expected_object):
                self.entries[eid].Status = status
                updated += 1
        return updated


class RegionalVoiceSyncAndProsodyTests(unittest.IsolatedAsyncioTestCase):
    async def test_repository_local_voice_filters_vieneu_across_all_lookup_methods(self) -> None:
        captured_sql: list[str] = []

        class _ScalarResult:
            def all(self):
                return []

        class _ExecResult:
            def scalar_one_or_none(self):
                return None

            def scalars(self):
                return _ScalarResult()

            def all(self):
                return []

        db = MagicMock()

        async def _record_execute(stmt, *args, **kwargs):
            compiled = stmt.compile(
                dialect=postgresql.dialect(),
                compile_kwargs={"literal_binds": True},
            )
            captured_sql.append(str(compiled))
            return _ExecResult()

        async def _record_scalar(stmt, *args, **kwargs):
            compiled = stmt.compile(
                dialect=postgresql.dialect(),
                compile_kwargs={"literal_binds": True},
            )
            captured_sql.append(str(compiled))
            return None

        async def _record_scalars(stmt, *args, **kwargs):
            compiled = stmt.compile(
                dialect=postgresql.dialect(),
                compile_kwargs={"literal_binds": True},
            )
            captured_sql.append(str(compiled))
            return _ScalarResult()

        db.execute = AsyncMock(side_effect=_record_execute)
        db.scalar = AsyncMock(side_effect=_record_scalar)
        db.scalars = AsyncMock(side_effect=_record_scalars)
        repo = TtsAudioCacheRepository(db)
        sha = "a" * 64
        page_id = uuid4()

        await repo.get_active_entry(
            scope="CATALOG",
            owner_parent_id=None,
            content_sha256=sha,
            voice_id="local_central_ngoc_tran",
            model_version=None,
            speed=0.9,
            audio_formats=["audio/mpeg"],
        )
        await repo.get_nearest_active_entry(
            scope="CATALOG",
            owner_parent_id=None,
            content_sha256=sha,
            voice_id="local_south_thuc_doan",
            model_version=None,
            speed=0.9,
            audio_formats=["audio/mpeg"],
        )
        await repo.get_active_timed_entries_for_page(
            scope="CATALOG",
            page_id=page_id,
            voice_id="local_north_truc_ly",
            model_version=None,
            speed=0.9,
            audio_formats=["audio/mpeg"],
        )
        await repo.get_best_active_entries(
            scope="CATALOG",
            owner_parent_id=None,
            content_sha256=sha,
            folded_sha256=None,
            voice_id="local_south_thai_son",
            model_version=None,
            speed=0.9,
            audio_formats=["audio/mpeg"],
            page_id=page_id,
        )

        self.assertEqual(len(captured_sql), 4)
        for sql in captured_sql:
            self.assertIn(
                "tts_audio_cache_entries.model_version LIKE 'vieneu%'",
                sql.replace("%%", "%"),
            )

        # Non-local ElevenLabs or explicit model_version queries must NOT force vieneu%
        captured_sql.clear()
        await repo.get_active_entry(
            scope="CATALOG",
            owner_parent_id=None,
            content_sha256=sha,
            voice_id=EL_JESSICA_DEFAULT_VOICE_ID,
            model_version=None,
            speed=1.0,
            audio_formats=["audio/mpeg"],
        )
        self.assertEqual(len(captured_sql), 1)
        self.assertNotIn("LIKE 'vieneu%'", captured_sql[0])

    def test_retire_polluted_foreign_tts_cache_migration_is_idempotent_and_accurate(self) -> None:
        migration_path = (
            REPO_ROOT / "supabase" / "migrations" / "20261129140000_retire_polluted_foreign_tts_cache.sql"
        )
        self.assertTrue(migration_path.is_file(), f"Missing migration {migration_path}")
        sql_text = migration_path.read_text(encoding="utf-8")
        lower = sql_text.lower()
        self.assertIn("to_regclass('public.tts_audio_cache_entries')", lower)
        self.assertIn("set status = 'deleted'", lower)
        self.assertIn("where status = 'active'", lower)
        self.assertIn("voice_id like 'local_%'", lower)
        self.assertIn("model_version is null or model_version not like 'vieneu%'", lower)

    async def test_280_mib_quota_and_eight_voice_fair_lru_eviction(self) -> None:
        self.assertEqual(DEFAULT_TTS_CACHE_MAX_BYTES, 280 * 1024 * 1024)
        self.assertGreaterEqual(DEFAULT_TTS_GLOBAL_ACTIVE_MAX_BYTES, DEFAULT_TTS_CACHE_MAX_BYTES)
        self.assertEqual(
            CANONICAL_LOCAL_VOICE_IDS,
            (
                "local_north_truc_ly",
                "local_north_ngoc_linh",
                "local_north_thien_minh",
                "local_central_ngoc_tran",
                "local_central_quang_son",
                "local_south_thuc_doan",
                "local_south_my_duyen",
                "local_south_thai_son",
            ),
        )

        base_t = datetime(2026, 11, 1, tzinfo=timezone.utc)
        entries: list[SimpleNamespace] = []

        # Central & Southern voices have OLD entries within fair quota (100B <= 800 // 8 = 100B)
        for idx, vid in enumerate(
            ("local_central_ngoc_tran", "local_south_my_duyen", "local_south_thai_son")
        ):
            entries.append(
                SimpleNamespace(
                    Id=uuid4(),
                    Scope="CATALOG",
                    OwnerParentId=None,
                    VoiceId=vid,
                    ByteSize=90,
                    Status="ACTIVE",
                    LastAccessedAt=base_t + timedelta(minutes=idx),
                    CreatedAt=base_t + timedelta(minutes=idx),
                    StorageBucket="viread-tts-cache",
                    StoragePath=f"catalog/{vid}/old.mp3",
                )
            )

        # Northern voice flooded cache with newer entries totaling 700B (> 100B quota)
        north_entries: list[SimpleNamespace] = []
        for idx in range(7):
            e = SimpleNamespace(
                Id=uuid4(),
                Scope="CATALOG",
                OwnerParentId=None,
                VoiceId="local_north_truc_ly",
                ByteSize=100,
                Status="ACTIVE",
                LastAccessedAt=base_t + timedelta(hours=1, minutes=idx),
                CreatedAt=base_t + timedelta(hours=1, minutes=idx),
                StorageBucket="viread-tts-cache",
                StoragePath=f"catalog/north/{idx}.mp3",
            )
            entries.append(e)
            north_entries.append(e)

        repo = _InMemoryFairQuotaRepo(entries)
        svc = TtsAudioCacheService(MagicMock())
        svc.repo = repo  # type: ignore[assignment]

        # Total = 270 (central+south) + 700 (north) = 970 > 800; excess = 170 => must evict 200B from North!
        await svc._enforce_lru_quota(
            max_bytes=800,
            keep_entry_id=north_entries[-1].Id,
            scope="CATALOG",
            owner_parent_id=None,
        )

        for e in entries[:3]:
            self.assertEqual(e.Status, "ACTIVE", f"Under-quota voice {e.VoiceId} must stay protected")
        evicted_north = [e for e in north_entries if e.Status == "DELETED"]
        self.assertEqual(len(evicted_north), 2)
        self.assertLessEqual(await repo.total_active_bytes(scopes=("CATALOG", "COACHING")), 800)

        # Atomic phonics unit allowlisting check
        self.assertTrue(is_coaching_text_allowlisted("phonics_unit:ngờ"))
        self.assertTrue(is_coaching_text_allowlisted("phonics_unit:uyên"))
        self.assertFalse(is_coaching_text_allowlisted("phonics_unit:https://evil.example"))

    async def test_prohibit_local_fallback_to_jessica_and_george_elevenlabs(self) -> None:
        george_id = "JBFqnCBsd6RMkjVDRZzb"
        fake_local = MagicMock()
        fake_local.synthesize = AsyncMock(side_effect=LocalVoiceTechnicalError(code="LOCAL_TTS_UNAVAILABLE"))
        fake_local.synthesize_timed = AsyncMock(side_effect=LocalVoiceTechnicalError(code="LOCAL_TTS_UNAVAILABLE"))
        fake_local.synthesize_phonics = AsyncMock(side_effect=LocalVoiceTechnicalError(code="LOCAL_TTS_UNAVAILABLE"))

        fake_google = MagicMock(spec=GoogleCloudVoiceProvider)
        fake_google.is_tts_configured.return_value = True
        fake_google.is_tts_in_cooldown.return_value = False
        fake_google.synthesize = AsyncMock(
            return_value=LocalSynthesizedAudio(
                content=b"google-vn-audio",
                content_type="audio/mpeg",
                resolved_voice_id="google_vi_vn_neural2_a",
                region="north",
                model_version="google_tts",
                provider="google",
            )
        )
        fake_google.synthesize_timed = AsyncMock(
            return_value=LocalTimedSpeech(
                audio=b"google-vn-timed",
                content_type="audio/mpeg",
                duration_seconds=0.8,
                words=[LocalTimedWord(index=0, start=0.0, end=0.8)],
                resolved_voice_id="google_vi_vn_neural2_a",
                region="north",
                model_version="google_tts",
                provider="google",
            )
        )
        fake_google.synthesize_phonics = AsyncMock(
            return_value=LocalPhonicsSpeech(
                audio=b"google-vn-phonics",
                content_type="audio/mpeg",
                duration_seconds=1.1,
                step_timings=[LocalPhonicsStepTiming(id="word", index=0, start=0.0, end=1.1)],
                resolved_voice_id="google_vi_vn_neural2_a",
                region="north",
                model_version="google_tts",
                provider="google",
            )
        )

        # Scenario 1: Female local voice when EL resolves to Jessica default -> blocked!
        fake_el_jessica = MagicMock(spec=ElevenLabsVoiceProvider)
        fake_el_jessica.is_configured.return_value = True
        fake_el_jessica.get_voice_id_for_gender.return_value = EL_JESSICA_DEFAULT_VOICE_ID
        fake_el_jessica.synthesize = AsyncMock(side_effect=AssertionError("Jessica fallback must be blocked"))
        fake_el_jessica.synthesize_timed = AsyncMock(side_effect=AssertionError("Jessica fallback must be blocked"))
        fake_el_jessica.synthesize_phonics = AsyncMock(side_effect=AssertionError("Jessica fallback must be blocked"))

        orch_j = VoiceOrchestrator(
            local_provider=fake_local,
            google_provider=fake_google,
            elevenlabs_provider=fake_el_jessica,
        )
        policy_fallback = VoicePolicyContext(
            provider_mode="local_with_google_fallback",
            allow_google_tts=True,
        )
        self.assertIsNone(orch_j._resolve_elevenlabs_tts_voice(policy_fallback, "local_north_truc_ly"))
        out = await orch_j.synthesize(
            text="Xin chào bé.",
            requested_voice_id="local_central_ngoc_tran",
            policy=policy_fallback,
        )
        self.assertEqual(out.provider, "google")
        fake_el_jessica.synthesize.assert_not_awaited()

        # Scenario 2: Male local voice when EL resolves to George -> blocked!
        fake_el_george = MagicMock(spec=ElevenLabsVoiceProvider)
        fake_el_george.is_configured.return_value = True
        fake_el_george.get_voice_id_for_gender.return_value = george_id
        fake_el_george.synthesize = AsyncMock(side_effect=AssertionError("George fallback must be blocked"))
        fake_el_george.synthesize_timed = AsyncMock(side_effect=AssertionError("George fallback must be blocked"))
        fake_el_george.synthesize_phonics = AsyncMock(side_effect=AssertionError("George fallback must be blocked"))

        orch_g = VoiceOrchestrator(
            local_provider=fake_local,
            google_provider=fake_google,
            elevenlabs_provider=fake_el_george,
        )
        self.assertIsNone(orch_g._resolve_elevenlabs_tts_voice(policy_fallback, "local_south_thai_son"))
        timed_out = await orch_g.synthesize_timed(
            words=["chào", "bé"],
            requested_voice_id="local_south_thai_son",
            policy=policy_fallback,
        )
        self.assertEqual(timed_out.provider, "google")
        fake_el_george.synthesize_timed.assert_not_awaited()

        phonics_out = await orch_g.synthesize_phonics(
            steps=[{"id": "word", "spoken_text": "cá", "pause_after_ms": 420}],
            requested_voice_id="local_central_quang_son",
            policy=policy_fallback,
        )
        self.assertEqual(phonics_out.provider, "google")
        fake_el_george.synthesize_phonics.assert_not_awaited()

    async def test_atomic_phonics_unit_assembly_across_eight_voices_with_pedagogical_pauses(self) -> None:
        unit_wav_short = _make_wav_bytes(duration_ms=100, sample_rate=16000)
        unit_wav_word = _make_wav_bytes(duration_ms=140, sample_rate=16000)

        steps = [
            {"id": "onset", "spoken_text": "b", "pause_after_ms": 40},        # clamped up to the minimum
            {"id": "rhyme", "spoken_text": "a", "pause_after_ms": 900},       # clamped down to 450ms
            {"id": "word", "spoken_text": "ba", "pause_after_ms": 420},
        ]
        whole_key, _ = canonical_phonics_key(steps)

        class _FakeCacheSvc:
            def __init__(self, voice_id: str) -> None:
                self.voice_id = voice_id

            async def lookup_cached_audio(self, *, target, normalized_text, voice_id, **kwargs):
                if normalized_text == whole_key:
                    return None
                if target.scope != "COACHING":
                    return None
                if normalized_text == canonical_phonics_unit_key("bờ"):
                    return cache_mod.CachedTtsHit(
                        content=unit_wav_short,
                        content_type="audio/wav",
                        resolved_voice_id=voice_id,
                        model_version=LOCAL_TTS_MODEL_VERSION,
                        duration_seconds=None,
                        word_timings_json=None,
                        scope="COACHING",
                        storage_bucket="viread-tts-cache",
                        storage_path=f"coaching/{voice_id}/bo.wav",
                        cached_speed=0.9,
                    )
                if normalized_text == canonical_phonics_unit_key("a"):
                    return cache_mod.CachedTtsHit(
                        content=unit_wav_short,
                        content_type="audio/wav",
                        resolved_voice_id=voice_id,
                        model_version=LOCAL_TTS_MODEL_VERSION,
                        duration_seconds=None,
                        word_timings_json=None,
                        scope="COACHING",
                        storage_bucket="viread-tts-cache",
                        storage_path=f"coaching/{voice_id}/a.wav",
                        cached_speed=0.9,
                    )
                if normalized_text == canonical_phonics_unit_key("ba"):
                    return cache_mod.CachedTtsHit(
                        content=unit_wav_word,
                        content_type="audio/wav",
                        resolved_voice_id=voice_id,
                        model_version=LOCAL_TTS_MODEL_VERSION,
                        duration_seconds=None,
                        word_timings_json=None,
                        scope="COACHING",
                        storage_bucket="viread-tts-cache",
                        storage_path=f"coaching/{voice_id}/ba.wav",
                        cached_speed=0.9,
                    )
                return None

        fake_local = MagicMock()
        fake_local.synthesize_phonics = AsyncMock(
            side_effect=AssertionError("Must assemble from cached phonics_unit:* without worker call")
        )
        orch = VoiceOrchestrator(local_provider=fake_local)

        for vid in CANONICAL_LOCAL_VOICE_IDS:
            with patch.object(
                orch,
                "_resolve_cache_target",
                new=AsyncMock(
                    return_value=(
                        _FakeCacheSvc(vid),
                        ResolvedCacheTarget("COACHING", None, None, None, None, False),
                    )
                ),
            ):
                speech = await orch.synthesize_phonics(
                    steps=steps,
                    requested_voice_id=vid,
                    speed=0.9,
                    policy=VoicePolicyContext(provider_mode="local_only"),
                    db=object(),
                )
            self.assertEqual(speech.provider, "precomputed_cache")
            self.assertTrue(speech.cache_hit)
            self.assertEqual(speech.resolved_voice_id, vid)
            self.assertEqual(speech.content_type, "audio/wav")
            self.assertEqual(len(speech.step_timings), 3)
            gap_0_1_ms = round((speech.step_timings[1].start - speech.step_timings[0].end) * 1000)
            gap_1_2_ms = round((speech.step_timings[2].start - speech.step_timings[1].end) * 1000)
            self.assertEqual(gap_0_1_ms, PEDAGOGICAL_PHONICS_PAUSE_MIN_MS)
            self.assertEqual(gap_1_2_ms, PEDAGOGICAL_PHONICS_PAUSE_MAX_MS)

        # Also validate pure-Python MP3 splice assembly respects the pause bounds.
        mp3_clip = _make_mp3_mpeg2_24k_bytes(num_frames=5)
        mp3_res = _assemble_mp3_phonics_steps(
            [
                (
                    {"id": "onset", "spoken_text": "ngờ", "pause_after_ms": 420},
                    cache_mod.CachedTtsHit(
                        content=mp3_clip,
                        content_type="audio/mpeg",
                        resolved_voice_id="local_south_thuc_doan",
                        model_version=LOCAL_TTS_MODEL_VERSION,
                        duration_seconds=None,
                        word_timings_json=None,
                        scope="COACHING",
                        storage_bucket="viread-tts-cache",
                        storage_path="coaching/local_south_thuc_doan/ngo.mp3",
                    ),
                ),
                (
                    {"id": "word", "spoken_text": "ngà", "pause_after_ms": 420},
                    cache_mod.CachedTtsHit(
                        content=mp3_clip,
                        content_type="audio/mpeg",
                        resolved_voice_id="local_south_thuc_doan",
                        model_version=LOCAL_TTS_MODEL_VERSION,
                        duration_seconds=None,
                        word_timings_json=None,
                        scope="COACHING",
                        storage_bucket="viread-tts-cache",
                        storage_path="coaching/local_south_thuc_doan/nga.mp3",
                    ),
                ),
            ]
        )
        self.assertIsNotNone(mp3_res)
        assert mp3_res is not None
        mp3_bytes, mp3_ct, mp3_dur, mp3_timings = mp3_res
        self.assertEqual(mp3_ct, "audio/mpeg")
        self.assertGreater(len(mp3_bytes), len(mp3_clip) * 2)
        gap_mp3_ms = round((mp3_timings[1].start - mp3_timings[0].end) * 1000)
        self.assertGreaterEqual(gap_mp3_ms, PEDAGOGICAL_PHONICS_PAUSE_MIN_MS)
        self.assertLessEqual(gap_mp3_ms, PEDAGOGICAL_PHONICS_PAUSE_MAX_MS)
        self.assertGreater(mp3_dur, mp3_timings[1].start)

    def test_vietnamese_normalizer_preserves_numbers_spans_and_adds_prosody_controls(self) -> None:
        # 1. Existing number_to_vietnamese_words preserved
        self.assertEqual(number_to_vietnamese_words(0), "không")
        self.assertEqual(number_to_vietnamese_words(21), "hai mươi mốt")
        self.assertEqual(number_to_vietnamese_words(24), "hai mươi tư")
        self.assertEqual(number_to_vietnamese_words(105), "một trăm linh năm")

        # 2. redact_quiz_blanks=False preserves natural pauses on narrative ellipses
        narrative = normalize_vietnamese_tts_text("Mẹ ơi… con về rồi.")
        self.assertNotIn("chỗ trống", narrative)
        self.assertIn("Mẹ ơi, con về rồi.", narrative)

        narrative_dots = normalize_vietnamese_tts_text("Gió thổi nhẹ... rất êm.")
        self.assertNotIn("chỗ trống", narrative_dots)
        self.assertIn("Gió thổi nhẹ, rất êm.", narrative_dots)

        # redact_quiz_blanks=True explicitly verbalizes blanks
        quiz_text = normalize_vietnamese_tts_text('Con điền "…" vào ô nhé.', redact_quiz_blanks=True)
        self.assertIn("chỗ trống", quiz_text)

        # 3. preserve_line_breaks=True keeps poetry/title '\n' pauses
        poem = normalize_vietnamese_tts_text(
            "BÀI THƠ NHỎ\r\nMùa xuân về trên phố\nCành đào nở hoa."
        )
        self.assertEqual(poem.count("\n"), 2)
        self.assertEqual(poem, "Bài thơ nhỏ\nMùa xuân về trên phố\nCành đào nở hoa.")

        collapsed = normalize_vietnamese_tts_text(
            "Dòng một\nDòng hai",
            preserve_line_breaks=False,
        )
        self.assertEqual(collapsed, "Dòng một Dòng hai")

        # 4. Gentle micro-pause framing around quoted target words in speech normalization
        quoted = normalize_vietnamese_tts_text('Bé đánh vần chữ "mèo" nhé.')
        self.assertEqual(quoted, "Bé đánh vần chữ, mèo, nhé.")
        curly_quoted = normalize_vietnamese_tts_text("Từ “hoa sen” đẹp quá.")
        self.assertEqual(curly_quoted, "Từ, hoa sen, đẹp quá.")
        self.assertEqual(normalize_vietnamese_tts_text("“Xin chào!”"), "Xin chào!")

        # 5. project_chunk_spans_to_surface_words untouched & unpolluted by quote commas
        surface = ["Bé", "đọc", '"mèo"', "21", "lần."]
        mapping = normalize_tokens_with_mapping(surface)
        self.assertNotIn(",", "".join(mapping.normalized_tokens))
        c1_text = normalize_vietnamese_tts_text("Bé đọc", frame_quoted_targets=False)
        c2_text = normalize_vietnamese_tts_text('"mèo" 21 lần.', frame_quoted_targets=False)
        projected = project_chunk_spans_to_surface_words(
            surface,
            [(c1_text, 0.05, 0.50), (c2_text, 0.90, 1.85)],
            duration_seconds=2.0,
        )
        self.assertEqual(len(projected), len(surface))
        self.assertTrue(all(projected[i]["end"] >= projected[i]["start"] for i in range(len(surface))))
        self.assertLessEqual(projected[1]["end"], 0.51)
        self.assertGreaterEqual(projected[2]["start"], 0.89)

    async def test_precompute_round_robin_interleaves_all_eight_voices_fairly(self) -> None:
        fake_page_id = uuid4()
        fake_book_id = uuid4()
        sample_pages = [
            {
                "scope": "CATALOG",
                "owner_parent_id": None,
                "book_id": fake_book_id,
                "page_id": fake_page_id,
                "page_revision_id": uuid4(),
                "verified_text": "Mèo con đi học.",
                "tokens": ["mèo", "con", "đi", "học"],
            }
        ]
        synth_calls: list[tuple[str, str]] = []
        stored_records: list[tuple[str, str]] = []

        class _FakeLocal:
            async def synthesize(self, *, text, voice_id, speed, word_sample, **kwargs):
                synth_calls.append((voice_id, text))
                return LocalSynthesizedAudio(
                    content=b"ID3\x04\x00test-mp3",
                    content_type="audio/mpeg",
                    resolved_voice_id=voice_id,
                    region="north",
                    model_version=LOCAL_TTS_MODEL_VERSION,
                )

            async def synthesize_timed(self, *, words, voice_id, speed, **kwargs):
                synth_calls.append((voice_id, " ".join(words)))
                return LocalTimedSpeech(
                    audio=b"ID3\x04\x00test-timed-mp3",
                    content_type="audio/mpeg",
                    duration_seconds=0.9,
                    words=[LocalTimedWord(index=i, start=i * 0.2, end=(i + 1) * 0.2) for i in range(len(words))],
                    resolved_voice_id=voice_id,
                    region="north",
                    model_version=LOCAL_TTS_MODEL_VERSION,
                )

            async def synthesize_phonics(self, *, steps, voice_id, speed, **kwargs):
                synth_calls.append((voice_id, f"phonics:{len(steps)}"))
                return LocalPhonicsSpeech(
                    audio=b"ID3\x04\x00test-phonics-mp3",
                    content_type="audio/mpeg",
                    duration_seconds=0.8,
                    step_timings=[LocalPhonicsStepTiming(id=s["id"], index=i, start=i * 0.3, end=(i + 1) * 0.3) for i, s in enumerate(steps)],
                    resolved_voice_id=voice_id,
                    region="north",
                    model_version=LOCAL_TTS_MODEL_VERSION,
                )

        class _FakeOrch:
            def __init__(self) -> None:
                self.local = _FakeLocal()

        class _FakeDbCM:
            async def __aenter__(self):
                return MagicMock()

            async def __aexit__(self, *args):
                return False

        async def _fake_store(self, *, target, normalized_text, voice_id, **kwargs):
            stored_records.append((voice_id, normalized_text))
            return True

        with (
            patch.object(precompute_mod, "_current_cache_bytes", new=AsyncMock(return_value=0)),
            patch.object(precompute_mod, "_collect_page_targets", new=AsyncMock(return_value=sample_pages)),
            patch.object(
                precompute_mod,
                "_collect_difficult_words",
                new=AsyncMock(return_value=[("nghiêng", fake_book_id)]),
            ),
            patch.object(precompute_mod, "_load_existing_cache_keys", side_effect=lambda **kwargs: {}),
            patch.object(precompute_mod, "VoiceOrchestrator", _FakeOrch),
            patch.object(precompute_mod, "AsyncSessionLocal", _FakeDbCM),
            patch.object(precompute_mod, "transcode_to_mp3_64k", side_effect=lambda b, c: (b, c)),
            patch.object(TtsAudioCacheService, "store_cached_audio", _fake_store),
            patch.object(precompute_mod, "get_tts_cache_max_bytes", return_value=208),
        ):
            res = await precompute_mod.run_precompute_round_robin(
                scope="catalog",
                limit=1,
                include_words=True,
                include_coaching=True,
                include_phonics=True,
                include_phonics_units=True,
                include_difficult_words=True,
            )

        self.assertEqual(list(res["voices"]), list(CANONICAL_LOCAL_VOICE_IDS))
        # First 8 synthesized items must cover ALL 8 canonical voices on item #0 before moving to item #1!
        first_8_voices = [v for v, _ in synth_calls[:8]]
        self.assertEqual(first_8_voices, list(CANONICAL_LOCAL_VOICE_IDS))
        # Atomic unit tts text must be the unit ("sắc"), while cache normalized_text is "phonics_unit:sắc"!
        self.assertEqual(synth_calls[0][1], precompute_mod.ATOMIC_PHONICS_UNITS[0])
        self.assertEqual(
            stored_records[0][1],
            canonical_phonics_unit_key(precompute_mod.ATOMIC_PHONICS_UNITS[0]),
        )
        # All 8 voices receive equal synthesized count before quota cap fills (round-robin fairness)!
        synthesized_per_voice = {v: res["per_voice"][v]["synthesized"] for v in CANONICAL_LOCAL_VOICE_IDS}
        self.assertEqual(len(set(synthesized_per_voice.values())), 1)
        self.assertEqual(next(iter(synthesized_per_voice.values())), 2)
        self.assertGreater(res["skipped_quota"], 0)

    def test_vieneu_turbo_uses_the_same_compatible_tokenizer_on_both_install_paths(self) -> None:
        # A successful model constructor is insufficient. The first call to
        # infer() in VieNeu 3.8.5 needs Tokenizer.encode, removed in 1.x.
        for installer in (
            REPO_ROOT / "scripts" / "windows" / "Download-ViReadVoiceModels.ps1",
            REPO_ROOT / "scripts" / "hf_voice_space" / "Dockerfile",
        ):
            with self.subTest(installer=installer.name):
                instructions = installer.read_text(encoding="utf-8")
                self.assertIn('"vieneu==3.8.5"', instructions)
                self.assertIn('"tokenizers==0.23.3"', instructions)
                self.assertIn(".infer(", instructions)

    def test_windows_voice_installer_warms_the_precisions_needed_offline(self) -> None:
        installer = REPO_ROOT / "scripts" / "windows" / "Download-ViReadVoiceModels.ps1"
        source = installer.read_text(encoding="utf-8")
        self.assertIn('[string]$TtsPrecision = "hybrid"', source)
        bootstrap = source.split('Write-Host "[4/4]', 1)[1].split("@'", 1)[1].split("'@", 1)[0]
        for mode, expected in (("hybrid", ["fp32", "int8"]), ("int8", ["int8"]), ("fp32", ["fp32"])):
            with self.subTest(mode=mode):
                builds: list[str] = []
                checks: list[str] = []

                def create(*, mode: str, backend: str, precision: str, threads: int):
                    self.assertEqual((mode, backend), ("v3turbo", "onnx"))
                    builds.append(precision)
                    return SimpleNamespace(
                        infer=lambda text, **kw: checks.append(precision) if text.strip() else None,
                        list_preset_voices=lambda: ["Trúc Ly"],
                    )

                with (
                    patch.dict(sys.modules, {"vieneu": SimpleNamespace(Vieneu=create)}),
                    patch.object(sys, "argv", ["-", mode]),
                    patch("builtins.print"),
                ):
                    exec(compile(bootstrap, str(installer), "exec"), {})
                self.assertEqual(builds, expected)
                self.assertEqual(checks, expected)

    async def test_hf_voice_space_packaging_and_cron_warm_ping_order(self) -> None:
        space_dir = REPO_ROOT / "scripts" / "hf_voice_space"
        dockerfile = (space_dir / "Dockerfile").read_text(encoding="utf-8")
        readme = (space_dir / "README.md").read_text(encoding="utf-8")

        self.assertIn("EXPOSE 7860", dockerfile)
        self.assertIn("VIREAD_VOICE_WORKER_PORT=7860", dockerfile)
        self.assertIn("USER 1000", dockerfile)
        self.assertIn("vieneu==3.8.5", dockerfile)
        self.assertIn("sherpa-onnx==2.0.2", dockerfile)
        self.assertIn("scripts/windows/voice_worker.py", dockerfile)
        self.assertIn("sha256sum -c", dockerfile)
        self.assertIn("sdk: docker", readme)
        self.assertIn("app_port: 7860", readme)
        self.assertIn("LOCAL_VOICE_WORKER_URL", readme)

        # SSRF blocks loopback / metadata URLs cleanly
        with patch.dict(os.environ, {"LOCAL_VOICE_WORKER_URL": "http://127.0.0.1:8010"}, clear=False):
            self.assertFalse(await cron_dispatch_service.maybe_ping_local_voice_worker_health())
        with patch.dict(os.environ, {"LOCAL_VOICE_WORKER_URL": "http://169.254.169.254/latest"}, clear=False):
            self.assertFalse(await cron_dispatch_service.maybe_ping_local_voice_worker_health())

        # Valid remote HF Space URL emits GET /health with optional HF_TOKEN bearer header
        seen_urls: list[str] = []

        class _FakeHttpxClient:
            def __init__(self, *args, **kwargs):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

            async def get(self, url, headers=None):
                seen_urls.append(url)
                return SimpleNamespace(status_code=200)

        with (
            patch.dict(
                os.environ,
                {"LOCAL_VOICE_WORKER_URL": "https://viread-voice.hf.space", "HF_TOKEN": "hf_test_tok"},
                clear=False,
            ),
            patch.object(cron_dispatch_service.httpx, "AsyncClient", _FakeHttpxClient),
        ):
            self.assertTrue(await cron_dispatch_service.maybe_ping_local_voice_worker_health())
        self.assertEqual(seen_urls, ["https://viread-voice.hf.space/health"])

        # Call order inside run_scheduled_cron_dispatch: DB sweeps & heartbeat batch BEFORE /health ping!
        call_order: list[str] = []

        async def _fake_ocr_leases_sweep(*args, **kwargs):
            call_order.append("db_sweep")
            return (0, 0, 0)

        async def _fake_persist_heartbeats(items):
            call_order.append("persist_heartbeats_batch")

        async def _fake_voice_ping(*, timeout_seconds: float = 4.0):
            call_order.append("voice_worker_health_ping")
            return True

        patches = [
            patch.dict(os.environ, {"LOCAL_VOICE_WORKER_URL": "https://viread-voice.hf.space"}, clear=False),
            patch.object(cron_dispatch_service, "_sweep_ocr_leases_and_heartbeats", side_effect=_fake_ocr_leases_sweep),
            patch.object(
                cron_dispatch_service,
                "reconcile_orphaned_parent_submissions",
                new=AsyncMock(return_value={"reclaimed_count": 0, "failed_count": 0}),
            ),
            patch.object(cron_dispatch_service, "_sweep_parent_post_ocr", new=AsyncMock(return_value=(0, False))),
            patch.object(cron_dispatch_service, "_sweep_admin_ai_workflows", new=AsyncMock(return_value=0)),
            patch.object(cron_dispatch_service, "_sweep_book_quality_scans", new=AsyncMock(return_value=0)),
            patch.object(cron_dispatch_service, "_sweep_viread_ocr_outbox", new=AsyncMock(return_value=0)),
            patch.object(
                cron_dispatch_service,
                "_sweep_viread_ocr_training_maintenance",
                new=AsyncMock(return_value=(False, 0)),
            ),
            patch.object(cron_dispatch_service, "_cleanup_expired_local_scans", new=AsyncMock(return_value=0)),
            patch.object(cron_dispatch_service, "_sweep_phase1_db_pruning", new=AsyncMock(return_value={})),
            patch.object(cron_dispatch_service, "_sweep_abandoned_dead_letter_ocr_pages", new=AsyncMock(return_value=0)),
            patch.object(cron_dispatch_service, "maybe_keep_warm_hf_space_from_cron", new=AsyncMock(return_value=False)),
            patch.object(cron_dispatch_service, "_persist_cron_heartbeats_batch", side_effect=_fake_persist_heartbeats),
            patch.object(cron_dispatch_service, "_count_pending_smart_studio_jobs", new=AsyncMock(return_value=0)),
            patch.object(cron_dispatch_service, "maybe_ping_local_voice_worker_health", side_effect=_fake_voice_ping),
        ]
        with ExitStack() as stack:
            for ctx in patches:
                stack.enter_context(ctx)
            summary = await cron_dispatch_service.run_scheduled_cron_dispatch(
                run_remote_sweeps=True,
                reminders_runner=AsyncMock(return_value=0),
                alerts_runner=AsyncMock(return_value=0),
                engagement_runner=None,
                temp_cleanup_runner=AsyncMock(return_value=0),
            )

        self.assertTrue(summary["voice_worker_keepwarm_pinged"])
        self.assertEqual(summary["sweep_errors"], [])
        self.assertLess(call_order.index("db_sweep"), call_order.index("persist_heartbeats_batch"))
        self.assertLess(call_order.index("persist_heartbeats_batch"), call_order.index("voice_worker_health_ping"))


if __name__ == "__main__":
    unittest.main()
