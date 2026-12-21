"""Tests for Admin Karaoke One-File Simple Mode (ID3v2, LRC, Groq Whisper, Safe Publish)."""
import os
import asyncio

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from email.parser import BytesParser
from email.policy import default as email_policy
from io import BytesIO
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from mutagen.id3 import APIC, ID3, SYLT, TBPM, TCOM, TIT2, TPE1, TXXX, USLT
from PIL import Image

from app.api.deps import require_admin_id
from app.api.routes.karaoke_simple_import import (
    get_karaoke_simple_import_service,
    router as simple_import_router,
)
from app.core.karaoke_processing_config import KaraokeProcessingConfig
from app.models.karaoke import utcnow
from app.schemas.karaoke import Lyrics
from app.schemas.karaoke_processing import JobRead
from app.services.karaoke_lyrics import timing_issues
from app.services.karaoke_media_service import (
    clean_filename_title,
    extract_mp3_metadata,
    parse_lrc_text,
)
from app.services.karaoke_simple_import_service import (
    KaraokeSimpleImportService,
    map_whisper_verbose_json,
    resolve_simple_lifecycle_state,
    transcribe_with_groq_whisper,
    verify_imported_lyrics,
)
from app.services.karaoke_processing_review import fingerprint
from test_karaoke import ADMIN, MemoryRepository, MemoryStorage, PARENT, mp3_fixture


def _png_bytes(width: int = 32, height: int = 32) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (width, height), (40, 140, 220)).save(buf, format="PNG")
    return buf.getvalue()


async def _recognized_embedded_fixture(audio_bytes, filename, duration_ms):
    return extract_mp3_metadata(audio_bytes, filename)["synced_lyrics"], []


def _mp3_with_id3(
    *,
    frames: int = 200,
    title: str | None = None,
    artist: str | None = None,
    bpm: str | None = None,
    composer: str | None = None,
    cover_bytes: bytes | None = None,
    cover_mime: str = "image/png",
    uslt_text: str | None = None,
    custom_text: dict[str, str] | None = None,
    sylt_entries: list[tuple[str, int]] | None = None,
) -> bytes:
    raw_mp3 = mp3_fixture(frames=frames)
    tags = ID3()
    if bpm is not None:
        tags.add(TBPM(encoding=3, text=[bpm]))
    if title is not None:
        tags.add(TIT2(encoding=3, text=[title]))
    if artist is not None:
        tags.add(TPE1(encoding=3, text=[artist]))
    if composer is not None:
        tags.add(TCOM(encoding=3, text=[composer]))
    if cover_bytes is not None:
        tags.add(
            APIC(
                encoding=3,
                mime=cover_mime,
                type=3,
                desc="Cover",
                data=cover_bytes,
            )
        )
    for field, value in (custom_text or {}).items():
        tags.add(TXXX(encoding=3, desc=field, text=[value]))
    if uslt_text is not None:
        tags.add(USLT(encoding=3, lang="vie", desc="", text=uslt_text))
    if sylt_entries is not None:
        tags.add(
            SYLT(
                encoding=3,
                lang="vie",
                format=2,
                type=1,
                desc="Synced",
                text=sylt_entries,
            )
        )
    header = BytesIO()
    tags.save(header, v2_version=3)
    return header.getvalue() + raw_mp3


class Mp3MetadataAndLrcTests(unittest.TestCase):
    def test_single_mp3_recovers_custom_lyrics_tags_without_copying_file_notes(self):
        for field in ("LYRICS", "UNSYNCEDLYRICS", "Synced Lyrics", "LRC"):
            with self.subTest(field=field):
                lyrics = "[ti:Chiếc lá]\n[ar:ViRead]\n[00:00.50]Một chiếc lá\n[00:02.25]Bay trong gió"
                data = _mp3_with_id3(custom_text={field: lyrics, "COMMENT": "Do not show me"})
                meta = extract_mp3_metadata(data, "track.mp3")
                self.assertEqual(meta["title"], "Chiếc lá")
                self.assertEqual(meta["author"], "ViRead")
                self.assertEqual(meta["synced_lyrics_source"], "TXXX_LRC")
                self.assertEqual([line["start_ms"] for line in meta["synced_lyrics"]["lines"]], [500, 2250])
                self.assertEqual([line["text"] for line in meta["synced_lyrics"]["lines"]],
                                 ["Một chiếc lá", "Bay trong gió"])
        plain = extract_mp3_metadata(_mp3_with_id3(custom_text={"LYRICS": "Mùa thu\nLá rơi"}))
        self.assertEqual(plain["unsynced_lyrics"], "Mùa thu\nLá rơi")
        unknown = extract_mp3_metadata(_mp3_with_id3(custom_text={
            "COMMENT": "[00:01]Ghi chú", "Lyrics URL": "https://example.invalid/lyrics",
            "LYRICS": "https://example.invalid/lyrics",
        }))
        self.assertIsNone(unknown["unsynced_lyrics"])
        self.assertIsNone(unknown["synced_lyrics"])

    def test_standard_tags_take_precedence_over_unrelated_custom_lyrics(self):
        result = extract_mp3_metadata(_mp3_with_id3(
            uslt_text="[00:00.50]Mưa rơi", custom_text={"LRC": "[00:01.50]Chữ khác"},
        ))
        self.assertEqual(result["synced_lyrics_source"], "USLT_LRC")
        self.assertEqual(result["synced_lyrics"]["lines"][0]["text"], "Mưa rơi")
        self.assertEqual(result["synced_lyrics"]["lines"][0]["start_ms"], 500)

    def test_clean_filename_strips_extension_track_prefix_and_noise(self):
        self.assertEqual(
            clean_filename_title("01_Chau_Len_Ba_(Official_Audio)_[320kbps].mp3"),
            "Chau Len Ba",
        )
        self.assertEqual(
            clean_filename_title("C:\\music\\02 - Con Cò Bé Bé (Karaoke).mp3"),
            "Con Cò Bé Bé",
        )

    def test_extract_mp3_metadata_reads_tit2_tpe1_apic_uslt_sylt(self):
        data = _mp3_with_id3(
            frames=240,
            title="Cháu lên ba",
            artist="Phạm Tuyên",
            cover_bytes=_png_bytes(),
            uslt_text="Cháu lên ba\nCháu đi mẫu giáo",
            sylt_entries=[
                ("Cháu lên ba", 400),
                ("Cháu đi mẫu giáo", 2800),
            ],
        )
        meta = extract_mp3_metadata(data, "fallback_name.mp3")
        self.assertEqual(meta["title"], "Cháu lên ba")
        self.assertEqual(meta["author"], "Phạm Tuyên")
        self.assertGreater(meta["duration_ms"], 5000)
        self.assertEqual(meta["cover_mime"], "image/webp")
        self.assertIsNotNone(meta["cover_bytes"])
        with Image.open(BytesIO(meta["cover_bytes"])) as img:
            self.assertEqual(img.format, "WEBP")
        self.assertIn("Cháu lên ba", meta["unsynced_lyrics"])

        synced = meta["synced_lyrics"]
        self.assertIsNotNone(synced)
        self.assertEqual(synced["format_version"], 1)
        self.assertEqual(len(synced["lines"]), 2)
        self.assertEqual(synced["lines"][0]["text"], "Cháu lên ba")
        self.assertEqual(synced["lines"][0]["start_ms"], 400)
        self.assertEqual(synced["lines"][0]["end_ms"], 2800)
        validated = Lyrics.model_validate(synced)
        self.assertEqual(timing_issues(validated, meta["duration_ms"]), [])

    def test_extract_mp3_metadata_parses_lrc_inside_uslt_and_tcom_fallback(self):
        lrc = (
            "[ti:Bắc Kim Thang]\n"
            "[00:00.50]Bắc kim thang cà lang bí rợ\n"
            "[00:03.20]Cột qua kèo là kèo qua cột\n"
        )
        data = _mp3_with_id3(
            frames=240,
            composer="Dân ca Nam Bộ",
            cover_bytes=b"not-a-valid-image",
            uslt_text=lrc,
        )
        meta = extract_mp3_metadata(data, "03_Bac_Kim_Thang_[HQ].mp3")
        self.assertEqual(meta["title"], "Bắc Kim Thang")
        self.assertEqual(meta["author"], "Dân ca Nam Bộ")
        # Corrupt APIC must be ignored safely without failing MP3 import.
        self.assertIsNone(meta["cover_bytes"])
        self.assertIsNone(meta["cover_mime"])
        self.assertEqual(meta["synced_lyrics_source"], "USLT_LRC")
        synced = meta["synced_lyrics"]
        self.assertIsNotNone(synced)
        self.assertEqual(synced["format_version"], 1)
        self.assertEqual(len(synced["lines"]), 2)
        self.assertEqual(synced["lines"][0]["start_ms"], 500)
        self.assertEqual(synced["lines"][1]["start_ms"], 3200)

    def test_lrc_artist_and_tempo_belong_to_the_uploaded_recording(self):
        data = _mp3_with_id3(
            bpm="114", uslt_text="[ti:Đi học]\n[ar:Bùi Đình Thảo]\n[00:01.00]Hôm qua em tới trường"
        )
        meta = extract_mp3_metadata(data, "track_001.mp3")
        self.assertEqual((meta["title"], meta["author"], meta["bpm"]), ("Đi học", "Bùi Đình Thảo", 114))
        self.assertIsNone(extract_mp3_metadata(_mp3_with_id3(bpm="NaN"))["bpm"])

    def test_parse_lrc_text_returns_syllable_timed_lyrics_with_honest_confidence(self):
        lrc = (
            "[ar:Phạm Tuyên]\n"
            "[offset:100]\n"
            "[00:01.00]Em yêu trường em\n"
            "[00:04.50]Với bao bạn thân\n"
        )
        parsed = parse_lrc_text(lrc, duration_ms=9000)
        self.assertEqual(parsed["format_version"], 2)
        self.assertEqual(parsed["line_count"], 2)
        self.assertEqual(parsed["confidence"]["overall"], "HIGH")
        self.assertEqual(parsed["confidence"]["line_starts"], "EXACT_LRC")
        self.assertEqual(parsed["confidence"]["syllables"], "PROPORTIONAL_ESTIMATE")
        validated = Lyrics.model_validate(parsed["lyrics"])
        self.assertEqual(timing_issues(validated, 9000), [])
        self.assertEqual(validated.lines[0].start_ms, 1100)
        self.assertEqual(validated.lines[0].end_ms, 4600)
        self.assertEqual(
            [s.text for s in validated.lines[0].syllables],
            ["Em", "yêu", "trường", "em"],
        )


class WhisperMappingTests(unittest.IsolatedAsyncioTestCase):
    def test_one_recognized_word_cannot_verify_two_nearby_refrains(self):
        lines = [{"id": str(uuid4()), "text": "la", "start_ms": n * 1000, "end_ms": (n + 1) * 1000}
                 for n in range(2)]
        actual = {"lines": [{**lines[0], "start_ms": 870, "end_ms": 990}]}
        flags = verify_imported_lyrics({"lines": lines}, actual)
        self.assertEqual([flag.line_index for flag in flags], [1])

    def test_supplied_lyrics_require_matching_words_at_the_correct_time(self):
        lyrics = {"format_version": 1, "lines": [
            {"id": str(uuid4()), "text": "Bé đi học", "start_ms": 0, "end_ms": 3000},
            {"id": str(uuid4()), "text": "Em yêu trường", "start_ms": 6000, "end_ms": 9000},
        ]}
        self.assertEqual(verify_imported_lyrics(lyrics, lyrics), [])
        self.assertEqual(len(verify_imported_lyrics(lyrics, None)), 2)
        recognized = {"lines": [
            {**lyrics["lines"][0], "start_ms": 6000, "end_ms": 9000},
            {**lyrics["lines"][1], "start_ms": 0, "end_ms": 3000},
        ]}
        self.assertEqual(len(verify_imported_lyrics(lyrics, recognized)), 2)
        self.assertEqual(len(verify_imported_lyrics(
            lyrics, lyrics, frozenset([lyrics["lines"][0]["id"]]),
        )), 1)

    async def test_transient_provider_response_is_retried_once(self):
        attempts = []
        def respond(request):
            attempts.append(request)
            if len(attempts) == 1:
                return httpx.Response(503)
            return httpx.Response(200, json={"segments": [{"start": 0, "end": 2, "text": "Bé hát"}]})
        with patch.dict(os.environ, {"GROQ_API_KEY": "test-only", "KARAOKE_ADMIN_GROQ_LYRICS_ENABLED": "true"}):
            async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
                result = await transcribe_with_groq_whisper(b"mp3", "sample.mp3", 2000, http_client=client)
        self.assertIsNotNone(result)
        self.assertEqual(len(attempts), 2)

    def test_confident_promotional_hallucination_is_not_used_as_song_lyrics(self):
        payload = {"segments": [
            {"start": start, "end": start + 29.98,
             "text": "Hãy subscribe cho kênh để không bỏ lỡ những video hấp dẫn",
             "avg_logprob": -0.05, "no_speech_prob": 0}
            for start in (0, 30, 60)
        ]}
        lyrics, flags = map_whisper_verbose_json(payload, 90000)
        self.assertEqual(lyrics["lines"], [])
        self.assertEqual(flags, [])
        # An ordinary lyric about school registration remains available.
        payload["segments"].append({"start": 0, "end": 3, "text": "Em đăng ký học hát"})
        lyrics, _ = map_whisper_verbose_json(payload, 90000)
        self.assertEqual([line["text"] for line in lyrics["lines"]], ["Em đăng ký học hát"])

    async def test_groq_whisper_maps_words_and_flags_low_confidence_segments(self):
        mock_payload = {
            "text": "Cháu lên ba\nĐoạn hát hơi nhỏ\nTiếng ồn nền",
            "segments": [
                {
                    "id": 0,
                    "start": 0.2,
                    "end": 2.4,
                    "text": " Cháu lên ba",
                    "avg_logprob": -0.18,
                    "no_speech_prob": 0.04,
                },
                {
                    "id": 1,
                    "start": 2.4,
                    "end": 4.6,
                    "text": " Đoạn hát hơi nhỏ",
                    "avg_logprob": -0.82,
                    "no_speech_prob": 0.12,
                },
                {
                    "id": 2,
                    "start": 4.7,
                    "end": 6.0,
                    "text": " Tiếng ồn nền",
                    "avg_logprob": -0.35,
                    "no_speech_prob": 0.68,
                },
            ],
            "words": [
                {"word": "Cháu", "start": 0.2, "end": 0.8},
                {"word": "lên", "start": 0.85, "end": 1.4},
                {"word": "ba", "start": 1.45, "end": 2.3},
            ],
        }

        audio = mp3_fixture(frames=240)
        requests = []

        async def receive(request):
            requests.append(request)
            content_type = request.headers["content-type"].encode()
            message = BytesParser(policy=email_policy).parsebytes(
                b"Content-Type: " + content_type + b"\r\n\r\n" + await request.aread()
            )
            parts = list(message.iter_parts())
            granularities = [
                part.get_payload(decode=True) for part in parts
                if part.get_param("name", header="content-disposition") == "timestamp_granularities[]"
            ]
            self.assertCountEqual(granularities, [b"segment", b"word"])
            file_part = next(part for part in parts if part.get_filename())
            self.assertEqual(file_part.get_filename(), "song.mp3")
            self.assertEqual(file_part.get_payload(decode=True), audio)
            return httpx.Response(200, json=mock_payload)

        with patch.dict(
            os.environ,
            {
                "GROQ_API_KEY": "test-groq-key-never-logged",
                "KARAOKE_ADMIN_GROQ_LYRICS_ENABLED": "true",
            },
            clear=False,
        ):
            async with httpx.AsyncClient(transport=httpx.MockTransport(receive)) as client:
                result = await transcribe_with_groq_whisper(
                    audio, "song.mp3", 6200, http_client=client
                )

        self.assertIsNotNone(result)
        lyrics_dict, flagged = result
        self.assertEqual(lyrics_dict["format_version"], 2)
        self.assertEqual(len(lyrics_dict["lines"]), 3)
        validated = Lyrics.model_validate(lyrics_dict)
        self.assertEqual(timing_issues(validated, 6200), [])

        # High-confidence line 0 must NOT be flagged; lines 1 and 2 MUST be flagged NEEDS_REVIEW.
        self.assertEqual(len(flagged), 2)
        self.assertEqual([f.line_index for f in flagged], [1, 2])
        self.assertTrue(all(f.flag == "NEEDS_REVIEW" for f in flagged))
        self.assertAlmostEqual(flagged[0].avg_logprob, -0.82)
        self.assertAlmostEqual(flagged[1].no_speech_prob, 0.68)

        # Verify request hit Groq OpenAI-compatible transcriptions endpoint.
        self.assertEqual(len(requests), 1)
        self.assertEqual(requests[0].url.path, "/openai/v1/audio/transcriptions")

    def test_map_whisper_handles_overlapping_segments_without_timing_errors(self):
        payload = {
            "segments": [
                {"start": 0.0, "end": 2.0, "text": "Câu một", "avg_logprob": -0.2, "no_speech_prob": 0.01},
                {"start": 1.5, "end": 4.0, "text": "Câu hai", "avg_logprob": -0.2, "no_speech_prob": 0.01},
            ]
        }
        lyrics_dict, flagged = map_whisper_verbose_json(payload, 3500)
        self.assertEqual([f.flag for f in flagged], ["NEEDS_TIMING_CHECK"] * 2)
        validated = Lyrics.model_validate(lyrics_dict)
        self.assertEqual(timing_issues(validated, 3500), [])

    def test_partial_word_and_invalid_timestamps_require_review(self):
        payload = {"segments": [{
            "start": 0, "end": 4, "text": "ba mẹ", "words": [
                {"word": "ban", "start": 1.5, "end": 2.2},
                None, {"word": "mẹ", "start": "bad", "end": float("nan")},
            ],
        }]}
        lyrics, flagged = map_whisper_verbose_json(payload, 4000)
        self.assertEqual([flag.flag for flag in flagged], ["NEEDS_TIMING_CHECK"])
        self.assertEqual(lyrics["lines"][0]["syllables"][0]["start_ms"], 0)
        self.assertEqual(timing_issues(Lyrics.model_validate(lyrics), 4000), [])


class FakeProcessingRepo:
    """In-memory stand-in for KaraokeProcessingRepository (status, ledger, stale)."""

    def __init__(self):
        self.jobs = {}
        self.ops = {}

    @asynccontextmanager
    async def read(self):
        yield

    async def latest_summaries(self, song_ids):
        out = {}
        for sid in song_ids:
            matching = [j for j in self.jobs.values() if j.song_id == sid]
            if matching:
                matching.sort(key=lambda j: j.created_at, reverse=True)
                out[sid] = matching[0]
        return out

    async def get(self, job_id, song_id):
        job = self.jobs.get(job_id)
        if job is not None and job.song_id == song_id:
            return job
        return None

    async def operations(self, job_id):
        return list(self.ops.get(job_id, []))

    async def outstanding(self, draft_version_id, *, lock=False):
        for job in self.jobs.values():
            if job.draft_version_id == draft_version_id and job.status in {"QUEUED", "RUNNING"}:
                return job
        return None

    @staticmethod
    def stale(job):
        job.status = "STALE"


class FakeProcessingService:
    """Non-blocking pipeline stand-in mirroring KaraokeProcessingService contracts."""

    def __init__(self, karaoke_repo, karaoke_service):
        self.karaoke_repo = karaoke_repo
        self.karaoke = karaoke_service
        self.repository = FakeProcessingRepo()
        self.replayed = False
        self._intents = {}
        self.started_requests = []

    @staticmethod
    def _dto(job):
        return JobRead(
            id=job.id,
            song_id=job.song_id,
            draft_version_id=job.draft_version_id,
            base_revision=job.base_revision,
            mode=job.mode,
            source_kind=job.source_kind,
            status=job.status,
            stage=job.stage,
            input_fingerprint=job.input_fingerprint,
            created_at=job.created_at,
            updated_at=job.updated_at,
            finished_at=job.finished_at,
            applied_at=job.applied_at,
            applied_revision=job.applied_revision,
            safe_error_code=job.safe_error_code,
            retry_policy=job.retry_policy,
            can_apply=job.status in {"READY", "NEEDS_REVIEW"},
            quality_flags=[],
        )

    async def start(self, actor_id, song_id, req, *, auto_apply=False):
        intent_key = (song_id, req.draft_version_id, req.idempotency_key)
        if intent_key in self._intents:
            self.replayed = True
            return self._dto(self.repository.jobs[self._intents[intent_key]])
        state = await self.karaoke_repo.state(song_id)
        if not state or not state.draft or state.draft.id != req.draft_version_id:
            raise HTTPException(409, "STALE_INPUT")
        if state.song.revision != req.expected_revision:
            raise HTTPException(409, "REVISION_CONFLICT")
        lyrics = Lyrics.model_validate(state.draft.lyrics)
        if (lyrics.lines or not auto_apply) and (
            lyrics.format_version != 2 or not lyrics.lines or any(not line.syllables for line in lyrics.lines)
        ):
            raise HTTPException(422, "INVALID_LYRICS")

        now = utcnow()
        job = SimpleNamespace(
            id=uuid4(),
            song_id=song_id,
            draft_version_id=req.draft_version_id,
            base_revision=req.expected_revision,
            mode=req.mode,
            source_kind=req.source_kind,
            status="QUEUED",
            stage="QUEUED",
            input_fingerprint="a" * 64,
            created_at=now,
            updated_at=now,
            finished_at=None,
            applied_at=None,
            applied_revision=None,
            safe_error_code=None,
            retry_policy="SAFE_RETRY",
            provenance={"simple_auto_apply": auto_apply, "pitch_contour": [{"t_ms": 500, "midi": 64.0}]},
            lyrics_result=state.draft.lyrics,
            result_audio_duration_ms=state.draft.duration_ms,
            input_duration_ms=state.draft.duration_ms,
            error_code=None,
        )
        self.repository.jobs[job.id] = job
        self._intents[intent_key] = job.id
        self.replayed = False
        self.started_requests.append(req)
        return self._dto(job)

    async def get(self, actor_id, song_id, job_id):
        job = await self.repository.get(job_id, song_id)
        if job is None:
            raise HTTPException(404, "JOB_NOT_FOUND")
        return self._dto(job)

    async def apply_result(self, actor_id, song_id, job_id, req):
        async with self.karaoke_repo.write():
            state = await self.karaoke_repo.state(song_id, lock=True)
            if not state or not state.draft or state.draft.id != req.draft_version_id:
                raise HTTPException(409, "STALE_INPUT")
            if state.song.revision != req.expected_revision:
                raise HTTPException(409, "REVISION_CONFLICT")
            job = await self.repository.get(job_id, song_id)
            if job is None:
                raise HTTPException(404, "JOB_NOT_FOUND")
            state.draft.requires_processing_review = True
            state.draft.reviewed_at = None
            state.draft.origin_job_id = job_id
            await self.karaoke_repo.bump(state.song, req.expected_revision)
            now = utcnow()
            job.status = "APPLIED"
            job.stage = "COMPLETE"
            job.updated_at = now
            job.finished_at = now
            job.applied_at = now
            job.applied_revision = state.song.revision
        return await self.karaoke.detail(actor_id, song_id)


class SimpleImportAndPublishApiTests(unittest.TestCase):
    def _build_client(
        self,
        *,
        actor_id=ADMIN,
        transcriber=None,
        processing_service=None,
        processing_config=None,
        worker_online_probe=None,
    ):
        repo = MemoryRepository()
        storage = MemoryStorage(repo)
        service = KaraokeSimpleImportService(
            repo,
            storage,
            transcriber=transcriber or AsyncMock(return_value=None),
            processing_service=processing_service,
            processing_config=processing_config,
            worker_online_probe=worker_online_probe,
        )
        if processing_service is not None:
            service.karaoke.processing = processing_service.repository
        app = FastAPI()
        app.include_router(simple_import_router, prefix="/api/v1/karaoke")
        app.dependency_overrides[require_admin_id] = lambda: actor_id

        async def _override_service():
            yield service

        app.dependency_overrides[get_karaoke_simple_import_service] = _override_service
        return TestClient(app), repo, storage, service

    def test_failed_storage_and_commit_leave_no_song_or_partial_media(self):
        mp3 = _mp3_with_id3(cover_bytes=_png_bytes(), uslt_text="Bé hát")
        for failure in ("cover", "commit"):
            with self.subTest(failure=failure):
                client, repo, storage, _ = self._build_client()
                def fail_after_upload():
                    if failure == "cover" and len(storage.objects) == 2:
                        raise HTTPException(503, "Storage timeout")
                storage.on_upload = fail_after_upload
                repo.fail_commit = failure == "commit"
                with TestClient(client.app, raise_server_exceptions=False) as http:
                    response = http.post(
                        "/api/v1/karaoke/admin/songs/simple-import",
                        files={"audio": ("audio.mp3", mp3, "audio/mpeg")},
                    )
                self.assertGreaterEqual(response.status_code, 500)
                self.assertEqual(repo.songs, {})
                self.assertEqual(repo.versions, {})
                self.assertEqual(storage.objects, {})

    def test_missing_schema_is_distinguished_from_other_database_failures(self):
        from app.api.deps import get_db
        from sqlalchemy.exc import ProgrammingError
        from unittest.mock import MagicMock
        app = FastAPI()
        app.include_router(simple_import_router, prefix="/karaoke")
        app.dependency_overrides[require_admin_id] = lambda: ADMIN
        db = MagicMock()
        db.rollback = AsyncMock()
        app.dependency_overrides[get_db] = lambda: db
        # Kiểm tra contract khi thiếu bảng/cột và giữ kín nội dung lỗi SQL gốc.
        for code, expected in [("42P01", 424), ("42703", 424), ("08006", 503)]:
            error = RuntimeError("private SQL diagnostic")
            error.sqlstate = code
            with patch.object(KaraokeSimpleImportService, "simple_import",
                              new=AsyncMock(side_effect=ProgrammingError(None,None,error))):
                res = TestClient(app).post("/karaoke/admin/songs/simple-import",
                    files={"audio":("track.mp3",mp3_fixture(),"audio/mpeg")})
            self.assertEqual(res.status_code, expected)
            self.assertNotIn("private SQL diagnostic", res.text)
        self.assertEqual(db.rollback.await_count,3)

    def test_simple_import_embedded_id3_cover_and_sylt_then_safe_publish(self):
        client, _, storage, _ = self._build_client()
        mp3_bytes = _mp3_with_id3(
            frames=240,
            title="Con cò bé bé",
            artist="Xuân Mai",
            cover_bytes=_png_bytes(),
            sylt_entries=[
                ("Con cò bé bé", 300),
                ("Nó đậu cành tre", 2600),
            ],
        )

        resp = client.post(
            "/api/v1/karaoke/admin/songs/simple-import",
            files={"audio": ("con_co.mp3", mp3_bytes, "audio/mpeg")},
            data={"audio_type": "VOCAL_FULL", "bpm": "116"},
        )
        self.assertEqual(resp.status_code, 201, resp.text)
        body = resp.json()
        self.assertEqual(body["title"], "Con cò bé bé")
        self.assertEqual(body["author"], "Xuân Mai")
        self.assertTrue(body["has_cover"])
        self.assertEqual(body["lyrics_source"], "EMBEDDED_SYNCED")
        self.assertEqual(body["lyrics_line_count"], 2)
        self.assertEqual(len(body["flagged_lines"]), 2)
        self.assertTrue(all(line["flag"] == "NEEDS_REVIEW" for line in body["flagged_lines"]))
        self.assertFalse(body["requires_lyrics_input"])
        self.assertFalse(body["ready_to_publish"])
        self.assertIn("RIGHTS_CONFIRMATION_REQUIRED", body["missing_checks"])
        self.assertIn("CHILD_SAFE_CONFIRMATION_REQUIRED", body["missing_checks"])
        self.assertEqual(len(storage.objects), 2)  # MP3 + WebP cover

        song_id = body["song_id"]
        version_id = body["version_id"]
        revision = body["revision"]

        # Publish MUST be blocked if checkboxes are unchecked!
        blocked_rights = client.post(
            f"/api/v1/karaoke/admin/songs/{song_id}/simple-publish",
            json={
                "expected_revision": revision,
                "draft_version_id": version_id,
                "rights_confirmed": False,
                "child_safe_confirmed": True,
                "confirmed_listened": True,
                "source_note": "Nhạc thiếu nhi dân gian",
                "usage_note": "Giáo dục lớp 1-5",
            },
        )
        self.assertEqual(blocked_rights.status_code, 422)

        blocked_safe = client.post(
            f"/api/v1/karaoke/admin/songs/{song_id}/simple-publish",
            json={
                "expected_revision": revision,
                "draft_version_id": version_id,
                "rights_confirmed": True,
                "child_safe_confirmed": False,
                "confirmed_listened": True,
                "source_note": "Nhạc thiếu nhi dân gian",
                "usage_note": "Giáo dục lớp 1-5",
            },
        )
        self.assertEqual(blocked_safe.status_code, 422)

        # Publish MUST be blocked if source_note or usage_note is empty!
        blocked_notes = client.post(
            f"/api/v1/karaoke/admin/songs/{song_id}/simple-publish",
            json={
                "expected_revision": revision,
                "draft_version_id": version_id,
                "rights_confirmed": True,
                "child_safe_confirmed": True,
                "confirmed_listened": True,
                "source_note": "",
                "usage_note": "Giáo dục lớp 1-5",
            },
        )
        self.assertEqual(blocked_notes.status_code, 422)

        # Thiếu xác nhận nghe phải dừng trước khi ghi metadata hoặc tăng revision.
        for consent in ({}, {"confirmed_listened": False}):
            blocked = client.post(f"/api/v1/karaoke/admin/songs/{song_id}/simple-publish", json={
                "expected_revision": revision, "draft_version_id": version_id, "title": "Chưa duyệt",
                "rights_confirmed": True, "child_safe_confirmed": True, **consent,
            })
            self.assertEqual(blocked.status_code, 422)
            self.assertIn("listening", blocked.json()["detail"])

        # Đủ các xác nhận, API có thể xuất bản ở đúng revision ban đầu.
        ok_pub = client.post(
            f"/api/v1/karaoke/admin/songs/{song_id}/simple-publish",
            json={
                "expected_revision": revision,
                "draft_version_id": version_id,
                "rights_confirmed": True,
                "child_safe_confirmed": True,
                "confirmed_listened": True,
                "source_note": "Nhạc thiếu nhi dân gian",
                "usage_note": "Giáo dục lớp 1-5",
            },
        )
        self.assertEqual(ok_pub.status_code, 200, ok_pub.text)
        published = ok_pub.json()
        self.assertEqual(published["status"], "PUBLISHED")
        self.assertIsNone(published["draft"])
        self.assertEqual(published["published"]["title"], "Con cò bé bé")
        self.assertEqual(published["published"]["source_note"], "Nhạc thiếu nhi dân gian")

    def test_simple_import_instrumental_never_calls_whisper_and_guides_admin(self):
        transcriber = AsyncMock()
        client, _, _, _ = self._build_client(transcriber=transcriber)
        mp3_bytes = mp3_fixture(frames=200)

        resp = client.post(
            "/api/v1/karaoke/admin/songs/simple-import",
            files={"audio": ("nhac_nen_beat.mp3", mp3_bytes, "audio/mpeg")},
            data={
                "audio_type": "INSTRUMENTAL_ONLY",
                "auto_transcribe": "true",
            },
        )
        self.assertEqual(resp.status_code, 201, resp.text)
        body = resp.json()
        transcriber.assert_not_called()
        self.assertEqual(body["audio_type"], "INSTRUMENTAL_ONLY")
        self.assertIsNone(body["song"]["draft"]["audio_layout"])
        self.assertEqual(body["lyrics_source"], "NONE")
        self.assertTrue(body["requires_lyrics_input"])
        self.assertFalse(body["ready_to_publish"])
        self.assertIn("LYRICS_REQUIRED", body["missing_checks"])

        # Attempting to publish instrumental draft with empty lyrics MUST be blocked by KaraokeService.publish!
        blocked = client.post(
            f"/api/v1/karaoke/admin/songs/{body['song_id']}/simple-publish",
            json={
                "expected_revision": body["revision"],
                "draft_version_id": body["version_id"],
                "rights_confirmed": True,
                "child_safe_confirmed": True,
                "confirmed_listened": True,
                "source_note": "Beat nội bộ",
                "usage_note": "Giáo dục lớp 1-5",
            },
        )
        self.assertEqual(blocked.status_code, 422)

    def test_explicit_instrumental_selection_preserves_the_backing_role(self):
        client, _, _, _ = self._build_client()
        response = client.post(
            "/api/v1/karaoke/admin/songs/simple-import",
            files={"audio": ("beat.mp3", mp3_fixture(frames=200), "audio/mpeg")},
            data={"audio_type": "INSTRUMENTAL_ONLY", "confirmed_instrumental": "true"},
        )
        self.assertEqual(response.status_code, 201, response.text)
        self.assertEqual(response.json()["song"]["draft"]["audio_layout"], "INSTRUMENTAL")

    def test_upload_always_waits_for_listening_review_even_with_trusted_timing(self):
        client, _, _, _ = self._build_client(
            worker_online_probe=lambda: False, transcriber=_recognized_embedded_fixture,
        )
        synced = _mp3_with_id3(
            frames=240, title="Con cò", sylt_entries=[("Con cò", 300), ("Đi chơi", 2600)]
        )
        consent = {"auto_publish": "true", "rights_confirmed": "true",
                   "child_safe_confirmed": "true", "source_note": "Thư viện trường",
                   "usage_note": "Dùng cho lớp 1"}
        for audio, overrides, expected in [
            (synced, {}, False),
            (synced, {"auto_publish": "false"}, False),
            (synced, {"rights_confirmed": "false"}, False),
            (synced, {"child_safe_confirmed": "false"}, False),
            (synced, {"source_note": ""}, False),
            (synced, {"usage_note": ""}, False),
            (mp3_fixture(frames=240), {"lyrics_text": "Con cò\nĐi chơi"}, False),
            (_mp3_with_id3(sylt_entries=[("Con cò", 120000)]), {}, False),
            (mp3_fixture(frames=240), {"lyrics_text": "[02:00.00]Con cò"}, False),
        ]:
            with self.subTest(overrides=overrides):
                response = client.post(
                    "/api/v1/karaoke/admin/songs/simple-import",
                    files={"audio": ("con-co.mp3", audio, "audio/mpeg")},
                    data={**consent, **overrides},
                )
                self.assertEqual(response.status_code, 201, response.text)
                body = response.json()
                self.assertEqual(body["published"], expected)
                self.assertEqual(body["song"]["published"] is not None, expected)
                self.assertEqual(body["song"]["draft"] is None, expected)

    def test_browser_estimate_is_only_used_when_bpm_is_missing(self):
        client, _, _, _ = self._build_client(worker_online_probe=lambda: False)
        for tag, explicit, expected in [("108", None, 108), (None, None, 96), ("108", "120", 120)]:
            response = client.post(
                "/api/v1/karaoke/admin/songs/simple-import",
                files={"audio": ("track.mp3", _mp3_with_id3(bpm=tag, uslt_text="Bé hát"), "audio/mpeg")},
                data={"estimated_bpm": "96", **({"bpm": explicit} if explicit else {})},
            )
            self.assertEqual(response.status_code, 201, response.text)
            self.assertEqual(response.json()["bpm"], expected)

    def test_exact_recording_recovers_published_lyrics_without_copying_consent(self):
        transcriber = AsyncMock(return_value=None)
        client, _, _, _ = self._build_client(
            transcriber=transcriber, worker_online_probe=lambda: False,
        )
        audio = mp3_fixture(frames=240)
        first = client.post(
            "/api/v1/karaoke/admin/songs/simple-import",
            files={"audio": ("recording.mp3", audio, "audio/mpeg")},
            data={"title": "Bài của bé", "lyrics_text": "[00:00.50]Bé đi học",
                  "auto_publish": "true", "rights_confirmed": "true",
                  "child_safe_confirmed": "true", "source_note": "Thư viện",
                  "usage_note": "Lớp một", "audio_type": "INSTRUMENTAL_ONLY"},
        )
        self.assertEqual(first.status_code, 201, first.text)
        imported = first.json()
        self.assertFalse(imported["published"])
        published = client.post(f"/api/v1/karaoke/admin/songs/{imported['song_id']}/simple-publish",
            json={"expected_revision": imported["revision"], "draft_version_id": imported["version_id"],
                  "rights_confirmed": True, "child_safe_confirmed": True, "confirmed_listened": True})
        self.assertEqual(published.status_code, 200, published.text)
        second = client.post(
            "/api/v1/karaoke/admin/songs/simple-import",
            files={"audio": ("unknown.mp3", audio, "audio/mpeg")},
        )
        self.assertEqual(second.status_code, 201, second.text)
        self.assertEqual(second.json()["lyrics_source"], "MATCHED_RECORDING")
        self.assertEqual(second.json()["title"], "Bài của bé")
        self.assertFalse(second.json()["published"])
        self.assertIn("RIGHTS_CONFIRMATION_REQUIRED", second.json()["missing_checks"])
        self.assertEqual(second.json()["song"]["draft"]["source_note"], "")
        transcriber.assert_not_called()
        third = client.post(
            "/api/v1/karaoke/admin/songs/simple-import",
            files={"audio": ("unknown.mp3", mp3_fixture(frames=241), "audio/mpeg")},
        )
        self.assertEqual(third.status_code, 201, third.text)
        self.assertEqual(third.json()["lyrics_source"], "NONE")
        transcriber.assert_awaited_once()

    def test_handoff_or_publish_failure_returns_the_committed_draft(self):
        audio = _mp3_with_id3(
            frames=240, title="Con cò", sylt_entries=[("Con cò", 300), ("Đi chơi", 2600)]
        )
        for stage, expected_check in [
            ("queue", "PROCESSING_UNAVAILABLE"), ("publish", "LYRICS_REVIEW_REQUIRED")
        ]:
            with self.subTest(stage=stage):
                client, repo, _, service = self._build_client(
                    transcriber=_recognized_embedded_fixture,
                    worker_online_probe=lambda: stage == "queue",
                    processing_service=SimpleNamespace(
                        repository=None, start=AsyncMock(side_effect=HTTPException(503))
                    ),
                )
                with patch.object(service, "simple_publish", side_effect=HTTPException(503)) as publish:
                    response = client.post(
                        "/api/v1/karaoke/admin/songs/simple-import",
                        files={"audio": ("con-co.mp3", audio, "audio/mpeg")},
                        data={"auto_publish": "true", "enable_background_processing": "true",
                              "rights_confirmed": "true", "child_safe_confirmed": "true",
                              "source_note": "Thư viện trường", "usage_note": "Dùng cho lớp 1"},
                    )
                self.assertEqual(response.status_code, 201, response.text)
                body = response.json()
                self.assertEqual(len(repo.songs), 1)
                self.assertFalse(body["published"])
                self.assertFalse(body["ready_to_publish"])
                self.assertEqual(body["song"]["draft"]["id"], body["version_id"])
                self.assertIn(expected_check, body["missing_checks"])
                publish.assert_not_awaited()

    def test_simple_import_groq_whisper_flags_low_confidence_for_review(self):
        async def fake_transcriber(audio_bytes, filename, duration_ms):
            return map_whisper_verbose_json(
                {
                    "segments": [
                        {
                            "start": 0.2,
                            "end": 2.0,
                            "text": "Một con vịt xòe ra hai cái cánh",
                            "avg_logprob": -0.2,
                            "no_speech_prob": 0.05,
                        },
                        {
                            "start": 2.1,
                            "end": 4.2,
                            "text": "Nó kêu rằng quác quác",
                            "avg_logprob": -0.95,
                            "no_speech_prob": 0.1,
                        },
                    ]
                },
                duration_ms,
            )

        client, _, _, _ = self._build_client(transcriber=fake_transcriber)
        mp3_bytes = mp3_fixture(frames=200)
        resp = client.post(
            "/api/v1/karaoke/admin/songs/simple-import",
            files={"audio": ("mot_con_vit.mp3", mp3_bytes, "audio/mpeg")},
            data={"audio_type": "VOCAL_FULL", "auto_transcribe": "true"},
        )
        self.assertEqual(resp.status_code, 201, resp.text)
        body = resp.json()
        self.assertEqual(body["lyrics_source"], "GROQ_WHISPER")
        self.assertEqual(body["lyrics_line_count"], 2)
        self.assertEqual(
            [(line["line_index"], line["flag"]) for line in body["flagged_lines"]],
            [(0, "NEEDS_TIMING_CHECK"), (1, "NEEDS_REVIEW")],
        )

    def test_simple_import_plain_lyrics_flags_timing_check_and_rejects_non_admin(self):
        # Non-admin actor is rejected with 403.
        non_admin_client, _, _, _ = self._build_client(actor_id=PARENT)
        forbidden = non_admin_client.post(
            "/api/v1/karaoke/admin/songs/simple-import",
            files={"audio": ("song.mp3", mp3_fixture(frames=200), "audio/mpeg")},
        )
        self.assertEqual(forbidden.status_code, 403)

        # Lời TXT vào bản nháp chưa có mốc; mỗi câu phải qua bước căn timing.
        admin_client, _, _, _ = self._build_client(actor_id=ADMIN)
        resp = admin_client.post(
            "/api/v1/karaoke/admin/songs/simple-import",
            files={"audio": ("song.mp3", mp3_fixture(frames=200), "audio/mpeg")},
            data={"lyrics_text": "Ba thương con vì con giống mẹ\nMẹ thương con vì con giống ba"},
        )
        self.assertEqual(resp.status_code, 201, resp.text)
        body = resp.json()
        self.assertEqual(body["lyrics_source"], "ADMIN_TEXT")
        self.assertEqual(body["lyrics_line_count"], 2)
        self.assertTrue(all(line["start_ms"] is None and line["end_ms"] is None for line in body["song"]["draft"]["lyrics"]["lines"]))
        self.assertEqual(len(body["flagged_lines"]), 2)
        self.assertTrue(
            all(f["flag"] == "NEEDS_TIMING_CHECK" for f in body["flagged_lines"])
        )

    def test_one_mp3_aligns_embedded_plain_lyrics_without_retyping_or_manual_taps(self):
        # The singer repeats the same line. Each occurrence needs its own evidence,
        # even when the transcription engine returns both in one segment.
        heard = map_whisper_verbose_json({"segments": [{
            "text": "bé đi học bé đi học", "start": 0.3, "end": 4.1,
            "words": [{"word": word, "start": start, "end": start + 0.3}
                      for word, start in zip("bé đi học bé đi học".split(), (0.3, 0.8, 1.3, 2.8, 3.3, 3.8))],
        }]}, 5000)
        for deferred in (True, False):
            with self.subTest(deferred=deferred):
                client, _, _, service = self._build_client(
                    transcriber=AsyncMock(return_value=heard), worker_online_probe=lambda: False,
                )
                key = uuid4()
                url = "/api/v1/karaoke/admin/songs/simple-import"
                mp3 = _mp3_with_id3(uslt_text="Bé đi học!\nBé đi học.")
                with patch("app.api.routes.karaoke_simple_import.finish_karaoke_import", new_callable=AsyncMock):
                    response = client.post(url, files={"audio": ("song.mp3", mp3, "audio/mpeg")},
                                           data={"creation_request_id": str(key)} if deferred else {})
                    self.assertEqual(response.status_code, 201, response.text)
                    result = response.json()
                    if deferred:
                        original = result["song"]["draft"]["lyrics"]["lines"]
                        asyncio.run(service.imports.finish(ADMIN, key))
                        result = client.post(f"{url}/{key}/resume").json()
                        self.assertEqual([line["id"] for line in result["song"]["draft"]["lyrics"]["lines"]],
                                         [line["id"] for line in original])
                self.assertEqual(result["lyrics_source"], "EMBEDDED_UNSYNCED")
                lyrics = result["song"]["draft"]["lyrics"]
                self.assertEqual([(line["text"], line["start_ms"], line["end_ms"]) for line in lyrics["lines"]],
                                 [("Bé đi học!", 300, 1600), ("Bé đi học.", 2800, 4100)])
                self.assertEqual(lyrics["format_version"], 2)
                self.assertEqual(lyrics["lines"][1]["syllables"][1]["start_ms"], 3300)
                self.assertEqual(timing_issues(Lyrics.model_validate(lyrics), result["duration_ms"]), [])
                self.assertEqual(result["flagged_lines"], [])
                self.assertFalse(result["published"])
                service.transcriber.assert_awaited_once()

    def test_auto_alignment_requires_complete_reliable_timing_in_original_order(self):
        from app.services.karaoke_simple_import_service import align_untimed_lyrics, untimed_lyrics
        original, _ = untimed_lyrics("Bé cười\nChim hót")
        heard = {"format_version": 1, "lines": [
            {"id": str(uuid4()), "text": "bé cười", "start_ms": 200, "end_ms": 1000},
            {"id": str(uuid4()), "text": "chim hót", "start_ms": 1900, "end_ms": 3200},
        ]}
        aligned = align_untimed_lyrics(original, heard, 4000)
        self.assertEqual([(line["start_ms"], line["end_ms"]) for line in aligned["lines"]],
                         [(200, 1000), (1900, 3200)])
        self.assertTrue(all(line["timing_basis"] == "line" for line in aligned["lines"]))
        self.assertIsNone(align_untimed_lyrics(original, heard, 2500))
        self.assertIsNone(align_untimed_lyrics(original, heard, 4000, frozenset([heard["lines"][0]["id"]])))
        self.assertIsNone(align_untimed_lyrics(aligned, heard, 4000))
        for changed in ("Bé cười", "Chim hót\nBé cười", "Be cười\nChim hót", "Bé cười\nBé cười"):
            other, _ = untimed_lyrics(changed)
            self.assertIsNone(align_untimed_lyrics(other, heard, 4000))
        heard["lines"][1]["start_ms"] = 900
        self.assertIsNone(align_untimed_lyrics(original, heard, 4000))
        self.assertTrue(all(line["start_ms"] is None for line in original["lines"]))

    def test_single_vocal_mp3_without_lyrics_is_queued_without_waiting_for_cloud_asr(self):
        transcribe = AsyncMock(side_effect=AssertionError("Must run after draft creation"))
        client, repo, _, service = self._build_client(
            transcriber=transcribe, worker_online_probe=lambda: True,
        )
        proc = FakeProcessingService(repo, service.karaoke)
        service._explicit_processing_service = proc
        service.karaoke.processing = proc.repository
        response = client.post(
            "/api/v1/karaoke/admin/songs/simple-import",
            files={"audio": ("untagged.mp3", mp3_fixture(frames=200), "audio/mpeg")},
            data={"audio_type": "VOCAL_FULL"},
        )
        self.assertEqual(response.status_code, 201, response.text)
        result = response.json()
        self.assertTrue(result["processing_queued"])
        self.assertFalse(result["requires_lyrics_input"])
        self.assertEqual(result["lifecycle_state"], "QUEUED")
        self.assertTrue(result["song"]["draft"]["has_audio"])
        self.assertEqual(result["song"]["draft"]["audio_layout"], "VOCAL_GUIDE")
        self.assertFalse(result["published"])
        transcribe.assert_not_awaited()

    def test_recover_upload_after_lost_response_and_fill_original_draft_once(self):
        lyrics, flags = map_whisper_verbose_json({"segments": [
            {"text": "Bé đi học", "start": 0.2, "end": 2.1},
        ]}, 4000)
        transcribe = AsyncMock(return_value=(lyrics, flags))
        client, repo, storage, service = self._build_client(transcriber=transcribe, worker_online_probe=lambda: False)
        key = uuid4()
        url = "/api/v1/karaoke/admin/songs/simple-import"
        form = {"creation_request_id": str(key)}
        files = {"audio": ("one.mp3", mp3_fixture(frames=200), "audio/mpeg")}
        with patch("app.api.routes.karaoke_simple_import.finish_karaoke_import", new_callable=AsyncMock):
            first = client.post(url, files=files, data=form)
            self.assertEqual(first.status_code, 201, first.text)
            self.assertTrue(first.json()["pending_analysis"])
            transcribe.assert_not_awaited()
            second = client.post(url, files=files, data=form)
            self.assertEqual(second.json()["song_id"], first.json()["song_id"])
            self.assertEqual(len(repo.songs), 1)
            self.assertEqual(len(storage.objects), 1)
            conflict = client.post(url, files=files, data={**form, "title": "Different request"})
            self.assertEqual(conflict.status_code, 409)
            asyncio.run(service.imports.finish(ADMIN, key))
            asyncio.run(service.imports.finish(ADMIN, key))
            transcribe.assert_awaited_once()
            recovered = client.post(f"{url}/{key}/resume")
            self.assertEqual(recovered.status_code, 200, recovered.text)
            data = recovered.json()
            self.assertFalse(data["pending_analysis"])
            self.assertEqual(data["lyrics_source"], "GROQ_WHISPER")
            self.assertEqual(data["song"]["draft"]["lyrics"]["lines"][0]["text"], "Bé đi học")
            self.assertEqual(data["revision"], first.json()["revision"] + 1)

    def test_receipt_only_allows_device_transcription_on_unchanged_opted_in_uploads(self):
        for enabled, audio_type, allowed in [(True, "UNKNOWN", True), (False, "VOCAL_FULL", False),
                                             (True, "INSTRUMENTAL_ONLY", False)]:
            with self.subTest(enabled=enabled, audio_type=audio_type):
                client, repo, _, service = self._build_client(
                    transcriber=AsyncMock(return_value=None), worker_online_probe=lambda: False,
                )
                key = uuid4()
                with patch("app.api.routes.karaoke_simple_import.finish_karaoke_import", new_callable=AsyncMock):
                    result = client.post("/api/v1/karaoke/admin/songs/simple-import",
                        files={"audio": ("sample.mp3", mp3_fixture(frames=200), "audio/mpeg")},
                        data={"creation_request_id": str(key), "auto_transcribe": str(enabled),
                              "audio_type": audio_type}).json()
                if result["pending_analysis"]:
                    self.assertFalse(result["browser_transcription_allowed"])
                    asyncio.run(service.imports.finish(ADMIN, key))
                self.assertEqual(asyncio.run(service.imports.read(ADMIN, key)).browser_transcription_allowed, allowed)
                next(iter(repo.songs.values())).revision += 1
                self.assertFalse(asyncio.run(service.imports.read(ADMIN, key)).browser_transcription_allowed)

    def test_edited_draft_fences_late_cloud_transcription(self):
        client, repo, _, service = self._build_client(worker_online_probe=lambda: False)
        key = uuid4()
        with patch("app.api.routes.karaoke_simple_import.finish_karaoke_import", new_callable=AsyncMock):
            result = client.post("/api/v1/karaoke/admin/songs/simple-import",
                files={"audio": ("sample.mp3", mp3_fixture(frames=200), "audio/mpeg")},
                data={"creation_request_id": str(key)}).json()
        from uuid import UUID
        song = repo.songs[UUID(result["song_id"])]
        async def edit_during_asr(*args):
            song.revision += 1
            repo.versions[UUID(result["version_id"])].title = "Tên admin vừa sửa"
            return map_whisper_verbose_json({"segments": [{"text": "Bé đi học", "start": 0, "end": 2}]}, 4000)
        service.transcriber = edit_during_asr
        asyncio.run(service.imports.finish(ADMIN, key))
        data = asyncio.run(service.imports.read(ADMIN, key))
        self.assertFalse(data.pending_analysis)
        self.assertEqual(data.title, "Tên admin vừa sửa")
        self.assertEqual(data.lyrics_line_count, 0)

    def test_simple_import_auto_queues_background_job_when_worker_online(self):
        client, repo, _, service = self._build_client(
            worker_online_probe=lambda: True,
        )
        proc = FakeProcessingService(repo, service.karaoke)
        service._explicit_processing_service = proc
        service.karaoke.processing = proc.repository

        mp3_bytes = _mp3_with_id3(
            frames=240,
            title="Cháu lên ba",
            artist="Xuân Mai",
            sylt_entries=[("Cháu lên ba", 300), ("Cháu đi mẫu giáo", 2600)],
        )
        resp = client.post(
            "/api/v1/karaoke/admin/songs/simple-import",
            files={"audio": ("chau_len_ba.mp3", mp3_bytes, "audio/mpeg")},
            data={"audio_type": "VOCAL_FULL", "bpm": "112"},
        )
        self.assertEqual(resp.status_code, 201, resp.text)
        body = resp.json()
        self.assertTrue(body["worker_online"])
        self.assertTrue(body["processing_queued"])
        self.assertIsNotNone(body["processing_job_id"])
        self.assertEqual(body["bpm"], 112.0)
        self.assertEqual(body["lifecycle_state"], "QUEUED")
        self.assertIn("PROCESSING_IN_PROGRESS", body["missing_checks"])
        self.assertFalse(body["ready_to_publish"])

        song_id = body["song_id"]
        version_id = body["version_id"]
        job_id = body["processing_job_id"]
        from uuid import UUID as _UUID

        job_obj = proc.repository.jobs[_UUID(job_id)]
        self.assertTrue(job_obj.provenance["simple_auto_apply"])

        # This repository double does not store musical profiles. The two true
        # line starts remain useful, but they cannot establish tempo by themselves.
        status_queued = client.get(f"/api/v1/karaoke/admin/songs/{song_id}/simple-processing")
        self.assertEqual(status_queued.status_code, 200, status_queued.text)
        q_data = status_queued.json()
        self.assertEqual(q_data["lifecycle_state"], "QUEUED")
        self.assertTrue(q_data["has_beat_grid"])
        self.assertIsNone(q_data["bpm"])

        # Simulate worker progress: SEPARATING_AUDIO -> ALIGNING_LYRICS -> ANALYZING_MELODY -> READY
        job_obj.status = "RUNNING"
        job_obj.stage = "PREPARING_AUDIO"
        proc.repository.ops[job_obj.id] = [SimpleNamespace(step_key="SEPARATE_STEMS", state="SUBMITTED")]
        self.assertEqual(
            client.get(f"/api/v1/karaoke/admin/songs/{song_id}/simple-processing").json()["lifecycle_state"],
            "SEPARATING_AUDIO",
        )

        job_obj.stage = "ALIGNING_LYRICS"
        proc.repository.ops[job_obj.id] = [SimpleNamespace(step_key="ALIGN_PROVIDED_LYRICS", state="SUBMITTED")]
        self.assertEqual(
            client.get(f"/api/v1/karaoke/admin/songs/{song_id}/simple-processing").json()["lifecycle_state"],
            "ALIGNING_LYRICS",
        )

        job_obj.stage = "VALIDATING_RESULT"
        job_obj.provenance = {"analysis_phase": "MELODY", "pitch_contour": [{"t_ms": 500, "midi": 65.0}]}
        proc.repository.ops[job_obj.id] = [SimpleNamespace(step_key="ANALYZE_MELODY", state="PREPARED")]
        self.assertEqual(
            client.get(f"/api/v1/karaoke/admin/songs/{song_id}/simple-processing").json()["lifecycle_state"],
            "ANALYZING_MELODY",
        )

        job_obj.status = "READY"
        job_obj.stage = "COMPLETE"
        ready_data = client.get(f"/api/v1/karaoke/admin/songs/{song_id}/simple-processing").json()
        self.assertEqual(ready_data["lifecycle_state"], "READY_FOR_REVIEW")
        self.assertTrue(ready_data["can_apply"])

        # Apply processing result to draft -> review stays required (no publish bypass)
        applied = client.post(
            f"/api/v1/karaoke/admin/songs/{song_id}/simple-processing/apply",
            json={
                "expected_revision": ready_data["revision"],
                "draft_version_id": version_id,
                "job_id": job_id,
                "audio_type": "VOCAL_FULL",
                "bpm": 112.0,
            },
        )
        self.assertEqual(applied.status_code, 200, applied.text)
        applied_data = applied.json()
        self.assertTrue(applied_data["review_required"])
        self.assertFalse(applied_data["reviewed"])
        self.assertTrue(applied_data["has_pitch_contour"])
        self.assertEqual(applied_data["lifecycle_state"], "NEEDS_REVIEW")

    def test_simple_import_opt_out_and_instrumental_skip_background_queue(self):
        client, repo, _, service = self._build_client(worker_online_probe=lambda: True)
        proc = FakeProcessingService(repo, service.karaoke)
        service._explicit_processing_service = proc
        service.karaoke.processing = proc.repository

        mp3_bytes = _mp3_with_id3(
            frames=240,
            title="Opt-out song",
            sylt_entries=[("Dòng một", 200), ("Dòng hai", 2200)],
        )
        resp_opt_out = client.post(
            "/api/v1/karaoke/admin/songs/simple-import",
            files={"audio": ("opt_out.mp3", mp3_bytes, "audio/mpeg")},
            data={"enable_background_processing": "false", "audio_type": "VOCAL_FULL"},
        )
        self.assertEqual(resp_opt_out.status_code, 201, resp_opt_out.text)
        d1 = resp_opt_out.json()
        self.assertFalse(d1["processing_queued"])
        self.assertIsNone(d1["processing_job_id"])
        self.assertEqual(d1["lifecycle_state"], "NEEDS_REVIEW")

        resp_inst = client.post(
            "/api/v1/karaoke/admin/songs/simple-import",
            files={"audio": ("inst.mp3", mp3_fixture(frames=200), "audio/mpeg")},
            data={"audio_type": "INSTRUMENTAL_ONLY", "auto_transcribe": "false"},
        )
        self.assertEqual(resp_inst.status_code, 201, resp_inst.text)
        d2 = resp_inst.json()
        self.assertFalse(d2["processing_queued"])
        self.assertEqual(d2["lifecycle_state"], "UPLOADED")

    def test_manual_simple_processing_auth_offline_503_and_v1_to_v2_replay(self):
        online_flag = {"online": False}
        client, repo, _, service = self._build_client(
            worker_online_probe=lambda: online_flag["online"],
        )
        proc = FakeProcessingService(repo, service.karaoke)
        service._explicit_processing_service = proc
        service.karaoke.processing = proc.repository

        async def _no_whisper(*_args, **_kwargs):
            return None

        service.transcriber = _no_whisper
        imp = client.post(
            "/api/v1/karaoke/admin/songs/simple-import",
            files={"audio": ("plain.mp3", mp3_fixture(frames=240), "audio/mpeg")},
            data={
                "audio_type": "VOCAL_FULL",
                "lyrics_text": "Dòng một\nDòng hai",
            },
        )
        self.assertEqual(imp.status_code, 201, imp.text)
        imp_data = imp.json()
        song_id = imp_data["song_id"]
        version_id = imp_data["version_id"]
        revision = imp_data["revision"]
        self.assertFalse(imp_data["worker_online"])
        self.assertFalse(imp_data["processing_queued"])

        # Offline manual trigger fails honestly with 503 WORKER_OFFLINE.
        idem = str(uuid4())
        offline_start = client.post(
            f"/api/v1/karaoke/admin/songs/{song_id}/simple-processing",
            json={
                "expected_revision": revision,
                "draft_version_id": version_id,
                "idempotency_key": idem,
            },
        )
        self.assertEqual(offline_start.status_code, 503)

        # Non-admin must be denied with 403.
        non_admin_client, _, _, _ = self._build_client(
            actor_id=PARENT,
            worker_online_probe=lambda: True,
        )
        self.assertEqual(
            non_admin_client.get(f"/api/v1/karaoke/admin/songs/{song_id}/simple-processing").status_code,
            403,
        )
        self.assertEqual(
            non_admin_client.post(
                f"/api/v1/karaoke/admin/songs/{song_id}/simple-processing",
                json={"expected_revision": revision, "draft_version_id": version_id},
            ).status_code,
            403,
        )

        # Turn worker online and trigger with untimed format_version=1 lyrics -> upgrades to v2 and returns 202.
        online_flag["online"] = True
        start_resp = client.post(
            f"/api/v1/karaoke/admin/songs/{song_id}/simple-processing",
            json={
                "expected_revision": revision,
                "draft_version_id": version_id,
                "idempotency_key": idem,
                "audio_type": "VOCAL_FULL",
                "bpm": 108,
                "lyrics": {
                    "format_version": 1,
                    "lines": [
                        {"id": str(uuid4()), "text": "Câu thứ nhất", "start_ms": None, "end_ms": None},
                        {"id": str(uuid4()), "text": "Câu thứ hai", "start_ms": None, "end_ms": None},
                    ],
                },
            },
        )
        self.assertEqual(start_resp.status_code, 202, start_resp.text)
        started = start_resp.json()
        self.assertEqual(started["lifecycle_state"], "QUEUED")
        self.assertEqual(started["song"]["draft"]["lyrics"]["format_version"], 2)

        # Idempotent replay with updated revision returns 200 without duplicating jobs.
        replay_resp = client.post(
            f"/api/v1/karaoke/admin/songs/{song_id}/simple-processing",
            json={
                "expected_revision": started["revision"],
                "draft_version_id": version_id,
                "idempotency_key": idem,
            },
        )
        self.assertEqual(replay_resp.status_code, 200, replay_resp.text)
        self.assertEqual(len(proc.repository.jobs), 1)


class SimplePipelineLifecycleUnitTests(unittest.TestCase):
    def test_resolve_simple_lifecycle_state_covers_all_10_states(self):
        self.assertEqual(
            resolve_simple_lifecycle_state(
                has_audio=True, lyrics_line_count=0, requires_lyrics_input=True
            ),
            "UPLOADED",
        )
        self.assertEqual(
            resolve_simple_lifecycle_state(
                has_audio=True,
                lyrics_line_count=2,
                job=SimpleNamespace(status="QUEUED", stage="QUEUED"),
            ),
            "QUEUED",
        )
        self.assertEqual(
            resolve_simple_lifecycle_state(
                has_audio=True,
                lyrics_line_count=2,
                job=SimpleNamespace(status="RUNNING", stage="PREPARING_AUDIO"),
                operations=[SimpleNamespace(step_key="SEPARATE_STEMS", state="SUBMITTED")],
            ),
            "SEPARATING_AUDIO",
        )
        self.assertEqual(
            resolve_simple_lifecycle_state(
                has_audio=True, lyrics_line_count=0, transcribing_active=True
            ),
            "TRANSCRIBING_LYRICS",
        )
        self.assertEqual(
            resolve_simple_lifecycle_state(
                has_audio=True,
                lyrics_line_count=2,
                job=SimpleNamespace(status="RUNNING", stage="ALIGNING_LYRICS"),
                operations=[SimpleNamespace(step_key="ALIGN_PROVIDED_LYRICS", state="SUBMITTED")],
            ),
            "ALIGNING_LYRICS",
        )
        self.assertEqual(
            resolve_simple_lifecycle_state(
                has_audio=True,
                lyrics_line_count=2,
                job=SimpleNamespace(status="RUNNING", stage="VALIDATING_RESULT", provenance={}),
                operations=[SimpleNamespace(step_key="ANALYZE_RHYTHM", state="PREPARED")],
            ),
            "ANALYZING_RHYTHM",
        )
        self.assertEqual(
            resolve_simple_lifecycle_state(
                has_audio=True,
                lyrics_line_count=2,
                job=SimpleNamespace(
                    status="RUNNING",
                    stage="VALIDATING_RESULT",
                    provenance={"analysis_phase": "MELODY"},
                ),
            ),
            "ANALYZING_MELODY",
        )
        self.assertEqual(
            resolve_simple_lifecycle_state(
                has_audio=True,
                lyrics_line_count=2,
                flagged_count=0,
                job=SimpleNamespace(
                    status="READY",
                    stage="COMPLETE",
                    lyrics_result={"format_version": 2, "lines": []},
                    result_audio_duration_ms=4000,
                    input_duration_ms=4000,
                    error_code=None,
                ),
            ),
            "READY_FOR_REVIEW",
        )
        self.assertEqual(
            resolve_simple_lifecycle_state(
                has_audio=True,
                lyrics_line_count=2,
                job=SimpleNamespace(status="NEEDS_REVIEW", stage="COMPLETE"),
            ),
            "NEEDS_REVIEW",
        )
        self.assertEqual(
            resolve_simple_lifecycle_state(
                has_audio=True,
                lyrics_line_count=2,
                job=SimpleNamespace(status="FAILED", stage="FAILED"),
            ),
            "FAILED",
        )

    def test_is_worker_online_respects_config_and_env(self):
        from pathlib import Path
        import tempfile

        repo = MemoryRepository()
        storage = MemoryStorage(repo)
        svc_off = KaraokeSimpleImportService(
            repo, storage, processing_config=KaraokeProcessingConfig(enabled=False)
        )
        self.assertFalse(asyncio.run(svc_off.is_worker_online()))

        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            py_exe = root / "python.exe"
            py_exe.write_text("", encoding="utf-8")
            eng = root / "engine.py"
            eng.write_text("", encoding="utf-8")
            model_dir = root / "model"
            model_dir.mkdir()
            (model_dir / "pytorch_model.bin").write_bytes(b"ok")
            (model_dir / "config.json").write_text("{}", encoding="utf-8")
            stem_dir = root / "stem"
            stem_dir.mkdir()
            (stem_dir / "955717e8-8726e21a.th").write_bytes(b"ok")

            cfg_on = KaraokeProcessingConfig(
                enabled=True,
                worker_enabled=True,
                pipeline_version="v1",
                alignment_provider="local_ctc",
                stem_provider="demucs",
                python_path=str(py_exe),
                engine_script=str(eng),
                model_path=str(model_dir),
                stem_model_path=str(stem_dir),
                temp_dir=str(root),
                reserved_minutes_admin_day=10,
                reserved_minutes_global_day=60,
            )
            self.assertTrue(cfg_on.configured)
            svc_on = KaraokeSimpleImportService(repo, storage, processing_config=cfg_on)
            with patch.dict("os.environ", {"KARAOKE_PROCESSING_WORKER_ONLINE": "false"}):
                self.assertFalse(asyncio.run(svc_on.is_worker_online()))
            with patch.dict("os.environ", {"KARAOKE_PROCESSING_WORKER_ONLINE": "true"}):
                self.assertTrue(asyncio.run(svc_on.is_worker_online()))

    def test_worker_liveness_requires_recent_heartbeat_for_this_pipeline(self):
        repo = MemoryRepository()
        repo.db = object()
        config = SimpleNamespace(enabled=True, configured=True, heartbeat_seconds=20,
                                 pipeline_version="local-v5")
        service = KaraokeSimpleImportService(repo, MemoryStorage(repo), processing_config=config)
        now = datetime.now(timezone.utc)
        source = fingerprint(config.pipeline_version)
        cases = [
            (now, source, None, True),
            (now - timedelta(seconds=61), source, None, False),
            (now + timedelta(minutes=1), source, None, False),
            (now, fingerprint("old-version"), None, False),
            (now, source, "WORKER_UNAVAILABLE", False),
            (None, source, None, False),
        ]
        with patch.dict("os.environ", {"KARAOKE_PROCESSING_WORKER_ONLINE": ""}), patch(
            "app.services.karaoke_simple_import_service.get_worker_telemetry", return_value={}
        ):
            for timestamp, version, error, expected in cases:
                with self.subTest(timestamp=timestamp, version=version, error=error), patch(
                    "app.services.karaoke_simple_import_service.read_persisted_worker_heartbeats",
                    new=AsyncMock(return_value={"karaoke_processing": {
                        "last_success_at": timestamp.isoformat() if timestamp else None,
                        "last_source": version, "last_error_code": error,
                    }}),
                ):
                    self.assertEqual(asyncio.run(service.is_worker_online()), expected)


if __name__ == "__main__":
    unittest.main()
