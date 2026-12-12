"""Comprehensive tests for Musical Karaoke practice persistence & profiles (G07)."""

import os

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

import math
from datetime import datetime, timezone
from types import SimpleNamespace
from uuid import UUID, uuid4
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient


def _approx(expected: float, rel: float = 1e-6, abs_tol: float = 1e-9):
    class _Approx:
        def __eq__(self, other: object) -> bool:
            return isinstance(other, (int, float)) and math.isclose(
                float(other), float(expected), rel_tol=rel, abs_tol=abs_tol
            )

        def __repr__(self) -> str:
            return f"approx({expected!r})"

    return _Approx()

from app.api.deps import get_current_parent_id, get_db, require_parent_id
from app.api.routes.karaoke_practice import get_karaoke_practice_service, require_karaoke_profile, router
from app.models.entertainment_v4 import (
    KaraokeMusicalProfile,
    KaraokePracticeSession,
    LearningSkillEvidence,
)
from app.repositories.karaoke_practice_repository import KaraokePracticeTableUnavailable
from app.services.karaoke_practice_service import (
    KaraokePracticeService,
    derive_musical_profile_from_lyrics,
)

PARENT_A = uuid4()
PARENT_B = uuid4()
CHILD_A = uuid4()
CHILD_B = uuid4()
SONG_ID = uuid4()
VERSION_ID = uuid4()
DRAFT_SONG_ID = uuid4()


def _sample_v2_lyrics():
    return {
        "format_version": 2,
        "lines": [
            {
                "id": str(uuid4()),
                "text": "Bé hát vui ca",
                "start_ms": 1000,
                "end_ms": 3000,
                "syllables": [
                    {"id": str(uuid4()), "text": "Bé", "start_ms": 1000, "end_ms": 1500},
                    {"id": str(uuid4()), "text": "hát", "start_ms": 1500, "end_ms": 2000},
                    {"id": str(uuid4()), "text": "vui", "start_ms": 2000, "end_ms": 2500},
                    {"id": str(uuid4()), "text": "ca", "start_ms": 2500, "end_ms": 3000},
                ],
            },
            {
                "id": str(uuid4()),
                "text": "Nắng mai rực rỡ",
                "start_ms": 3500,
                "end_ms": 5500,
                "syllables": [
                    {"id": str(uuid4()), "text": "Nắng", "start_ms": 3500, "end_ms": 4000},
                    {"id": str(uuid4()), "text": "mai", "start_ms": 4000, "end_ms": 4500},
                    {"id": str(uuid4()), "text": "rực", "start_ms": 4500, "end_ms": 5000},
                    {"id": str(uuid4()), "text": "rỡ", "start_ms": 5000, "end_ms": 5500},
                ],
            },
        ],
    }


class FakePracticeRepository:
    def __init__(self, *, unmigrated: bool = False):
        self.unmigrated = unmigrated
        self.children = {
            (PARENT_A, CHILD_A): SimpleNamespace(Id=CHILD_A, ParentId=PARENT_A, Grade=3, Alias="Bé An"),
            (PARENT_B, CHILD_B): SimpleNamespace(Id=CHILD_B, ParentId=PARENT_B, Grade=2, Alias="Bé Bình"),
        }
        now = datetime.now(timezone.utc)
        published_version = SimpleNamespace(
            id=VERSION_ID,
            song_id=SONG_ID,
            state="PUBLISHED", min_grade=1, max_grade=5,
            lyrics=_sample_v2_lyrics(),
            updated_at=now,
        )
        self.songs = {
            SONG_ID: (
                SimpleNamespace(id=SONG_ID, status="PUBLISHED", published_version_id=VERSION_ID),
                published_version,
            ),
            DRAFT_SONG_ID: (
                SimpleNamespace(id=DRAFT_SONG_ID, status="DRAFT", published_version_id=None),
                None,
            ),
        }
        self.sessions: list[KaraokePracticeSession] = []
        self.evidence: list[LearningSkillEvidence] = []
        self.profiles: dict[UUID, KaraokeMusicalProfile] = {}

    async def get_child_for_parent(self, parent_id: UUID, child_id: UUID, *, lock: bool = False):
        return self.children.get((parent_id, child_id))

    async def get_song_and_published_version(self, song_id: UUID, *, lock: bool = False):
        return self.songs.get(song_id)

    async def find_practice_attempt(self, session_id, parent_id, child_id, song_id, version_id):
        return next(
            (
                row for row in self.sessions
                if (row.Id, row.ParentId, row.ChildId, row.SongId, row.SongVersionId)
                == (session_id, parent_id, child_id, song_id, version_id)
            ),
            None,
        )

    async def create_practice_session(self, session_row, evidence_rows, *, idempotent=False):
        if self.unmigrated:
            raise KaraokePracticeTableUnavailable("table missing")
        if idempotent and any(row.Id == session_row.Id for row in self.sessions):
            return None
        self.sessions.append(session_row)
        self.evidence.extend(evidence_rows)
        return session_row

    async def list_practice_sessions(self, parent_id, child_id, *, song_id=None, limit=10):
        if self.unmigrated:
            raise KaraokePracticeTableUnavailable("table missing")
        matched = [
            s
            for s in self.sessions
            if s.ParentId == parent_id
            and s.ChildId == child_id
            and (song_id is None or s.SongId == song_id)
        ]
        matched.sort(key=lambda s: s.CreatedAt, reverse=True)
        full_song = [
            s
            for s in matched
            if s.PracticeMode == "FULL_SONG"
            and s.ScoringMode != "INSUFFICIENT_EVIDENCE"
            and s.OverallScore is not None
        ]
        best_score = max((s.OverallScore for s in full_song), default=None)
        best_stars = max((s.Stars for s in full_song), default=0)
        return matched[:limit], len(matched), best_score, best_stars

    async def get_musical_profile(self, song_version_id: UUID):
        if self.unmigrated:
            return None
        return self.profiles.get(song_version_id)


def _make_client(repo: FakePracticeRepository, actor_id: UUID = PARENT_A) -> TestClient:
    app = FastAPI()
    app.include_router(router, prefix="/karaoke")
    service = KaraokePracticeService(repo)
    app.dependency_overrides[require_parent_id] = lambda: actor_id
    app.dependency_overrides[require_karaoke_profile] = lambda: actor_id
    app.dependency_overrides[get_karaoke_practice_service] = lambda: service
    return TestClient(app)


def test_musical_profile_requires_an_active_authenticated_account():
    # Chạy guard thật của route, chỉ thay kết quả tra role để mô phỏng hồ sơ đã khóa.
    client = _make_client(FakePracticeRepository())
    overrides = client.app.dependency_overrides
    del overrides[require_karaoke_profile]
    url = f"/karaoke/songs/{SONG_ID}/musical-profile"
    assert client.get(url).status_code == 401
    overrides[get_current_parent_id] = lambda: PARENT_A
    overrides[get_db] = lambda: object()
    with patch("app.api.routes.karaoke_practice.KaraokeRepository.actor", AsyncMock(return_value=("parent", 0))) as lookup:
        assert client.get(url).status_code == 403
        lookup.assert_awaited_once()


def test_practice_requires_the_current_grade_appropriate_publication():
    # Dữ liệu test chỉ đại diện một phiên đã tải hợp lệ; đổi bài/lớp phải chặn trước khi ghi.
    repo = FakePracticeRepository()
    client = _make_client(repo, PARENT_A)
    payload = {"child_id":str(CHILD_A), "song_id":str(SONG_ID), "practice_mode":"FULL_SONG",
               "scoring_mode":"RHYTHM_AND_LYRICS", "overall_score":80, "stars":2}
    for change in ("version", "grade", "hidden"):
        body = dict(payload)
        if change == "version":
            body["song_version_id"] = str(uuid4())
        elif change == "grade":
            repo.songs[SONG_ID][1].max_grade = 1
        else:
            repo.songs[SONG_ID][1].max_grade = 5
            repo.songs[SONG_ID][0].status = "HIDDEN"
        result = client.post("/karaoke/practice-sessions", json=body)
        assert result.status_code == (409 if change == "version" else 404), result.text
        assert not repo.sessions and not repo.evidence


def test_same_practice_attempt_replays_only_for_the_same_report_and_owner():
    repo = FakePracticeRepository()
    client = _make_client(repo)
    url = "/karaoke/practice-sessions"
    body = {
        "child_id": str(CHILD_A),
        "song_id": str(SONG_ID),
        "song_version_id": str(VERSION_ID),
        "attempt_id": str(uuid4()),
        "scoring_mode": "RHYTHM_AND_LYRICS",
        "overall_score": 80,
        "rhythm_score": 82,
        "stars": 2,
        "report_payload": {"clips": [True, "vui"]},
    }
    assert client.post(url, json={**body, "song_version_id": None}).status_code == 422
    first = client.post(url, json=body)
    assert first.status_code == 201, first.text
    assert client.post(url, json=body).json() == first.json()
    assert client.post(url, json={**body, "overall_score": 81}).status_code == 409
    assert client.post(url, json={**body, "report_payload": {"clips": [1, "vui"]}}).status_code == 409
    assert _make_client(repo, PARENT_B).post(url, json=body).status_code == 404

    song, published = repo.songs[SONG_ID]
    second_version = uuid4()
    published.id = song.published_version_id = second_version
    assert client.post(url, json=body).json() == first.json()
    assert client.post(url, json={**body, "attempt_id": str(uuid4())}).status_code == 409
    assert len(repo.sessions) == len(repo.evidence) == 1


def test_retryable_practice_still_reports_unavailable_storage():
    client = _make_client(FakePracticeRepository(unmigrated=True))
    url = "/karaoke/practice-sessions"
    body = {
        "child_id": str(CHILD_A),
        "song_id": str(SONG_ID),
        "song_version_id": str(VERSION_ID),
        "attempt_id": str(uuid4()),
        "scoring_mode": "RHYTHM_AND_LYRICS",
        "overall_score": 80,
        "stars": 2,
    }
    first = client.post(url, json=body).json()
    second = client.post(url, json=body).json()
    assert first["id"] == second["id"]
    assert first["persisted"] is False and second["persisted"] is False
    assert first["storage_notice"] == "KARAOKE_PRACTICE_STORAGE_UNAVAILABLE"


def test_create_full_musical_session_records_evidence_and_history():
    repo = FakePracticeRepository()
    client = _make_client(repo, PARENT_A)

    res = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "practice_mode": "FULL_SONG",
            "scoring_mode": "FULL_MUSICAL",
            "playback_rate": 1.0,
            "headphone_mode": True,
            "overall_score": 88,
            "rhythm_score": 90,
            "pitch_score": 85,
            "lyrics_score": 92,
            "fluency_score": 84,
            "stars": 3,
            "report_payload": {
                "pitch_basis": "REFERENCE_MELODY",
                "segments": [
                    {
                        "line_index": 0,
                        "start_ms": 1000,
                        "end_ms": 3000,
                        "text": "Bé hát vui ca",
                        "rhythm_score": 90,
                        "pitch_score": 85,
                        "lyrics_score": 92,
                        "status": "GREAT",
                        "tip_vi": "Tuyệt vời!",
                    }
                ],
            },
        },
    )
    assert res.status_code == 201, res.text
    body = res.json()
    assert body["persisted"] is True
    assert body["overall_score"] == 88
    assert body["stars"] == 3
    assert body["song_version_id"] == str(VERSION_ID)

    # Verify learning_skill_evidence recorded for all 3 musical dimensions.
    assert len(repo.evidence) == 3
    skill_map = {e.SkillKey: e for e in repo.evidence}
    assert set(skill_map.keys()) == {"rhythm_timing", "pitch_melody", "lyric_delivery"}
    assert skill_map["rhythm_timing"].ScoreNormalized == _approx(0.90)
    assert skill_map["pitch_melody"].ScoreNormalized == _approx(0.85)
    assert skill_map["lyric_delivery"].ScoreNormalized == _approx(0.92)
    assert all(e.SourceModule == "KARAOKE" for e in repo.evidence)
    assert all(e.EvidenceType == "OBSERVED" for e in repo.evidence)
    assert all(e.DifficultyLevel == 3 for e in repo.evidence)


def test_segment_practice_never_overwrites_best_full_song_score():
    repo = FakePracticeRepository()
    client = _make_client(repo, PARENT_A)

    # 1. Full song session with 76 points (2 stars).
    r1 = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "practice_mode": "FULL_SONG",
            "scoring_mode": "FULL_MUSICAL",
            "playback_rate": 1.0,
            "overall_score": 76,
            "rhythm_score": 78,
            "pitch_score": 72,
            "lyrics_score": 80,
            "fluency_score": 74,
            "stars": 2,
        },
    )
    assert r1.status_code == 201

    # 2. Segment practice at 0.85x with 99 points (3 stars) MUST NOT overwrite best_full_song_score!
    r2 = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "practice_mode": "SEGMENT",
            "scoring_mode": "FULL_MUSICAL",
            "playback_rate": 0.85,
            "overall_score": 99,
            "rhythm_score": 99,
            "pitch_score": 99,
            "lyrics_score": 99,
            "fluency_score": 99,
            "stars": 3,
            "segment_start_ms": 1000,
            "segment_end_ms": 3000,
        },
    )
    assert r2.status_code == 201

    # 3. Rhythm tap session with 95 points MUST NOT overwrite best_full_song_score!
    r3 = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "practice_mode": "RHYTHM_TAP",
            "scoring_mode": "RHYTHM_AND_LYRICS",
            "playback_rate": 1.0,
            "overall_score": 95,
            "rhythm_score": 96,
            "pitch_score": None,
            "lyrics_score": None,
            "fluency_score": 90,
            "stars": 3,
        },
    )
    assert r3.status_code == 201

    history = client.get(
        f"/karaoke/practice-sessions?child_id={CHILD_A}&song_id={SONG_ID}&limit=10"
    )
    assert history.status_code == 200
    data = history.json()
    assert data["total_sessions"] == 3
    assert data["best_full_song_score"] == 76
    assert data["best_full_song_stars"] == 2
    assert len(data["items"]) == 3


def test_insufficient_evidence_never_writes_skill_evidence():
    repo = FakePracticeRepository()
    client = _make_client(repo, PARENT_A)

    res = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "practice_mode": "FULL_SONG",
            "scoring_mode": "INSUFFICIENT_EVIDENCE",
            "overall_score": None,
            "rhythm_score": None,
            "pitch_score": None,
            "lyrics_score": None,
            "fluency_score": None,
            "stars": 0,
            "report_payload": {"gate_reason": "SILENCE"},
        },
    )
    assert res.status_code == 201
    assert len(repo.sessions) == 1
    assert len(repo.evidence) == 0


def test_rejects_raw_audio_and_conflated_scores():
    repo = FakePracticeRepository()
    client = _make_client(repo, PARENT_A)

    # Extra top-level raw audio field rejected.
    r_extra = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "scoring_mode": "FULL_MUSICAL",
            "overall_score": 80,
            "raw_audio": "AAAA",
        },
    )
    assert r_extra.status_code == 422

    # Nested raw audio key inside report_payload rejected.
    r_nested = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "scoring_mode": "FULL_MUSICAL",
            "overall_score": 80,
            "report_payload": {"debug": {"audio_base64": "UklGRg=="}},
        },
    )
    assert r_nested.status_code == 422

    # LYRICS_ONLY claiming pitch_score rejected.
    r_lyrics = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "scoring_mode": "LYRICS_ONLY",
            "overall_score": 80,
            "pitch_score": 85,
            "lyrics_score": 80,
        },
    )
    assert r_lyrics.status_code == 422

    # RHYTHM_AND_LYRICS claiming pitch_score rejected.
    r_rhythm = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "scoring_mode": "RHYTHM_AND_LYRICS",
            "overall_score": 75,
            "rhythm_score": 75,
            "pitch_score": 70,
        },
    )
    assert r_rhythm.status_code == 422

    # INSUFFICIENT_EVIDENCE claiming overall_score rejected.
    r_insuff = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "scoring_mode": "INSUFFICIENT_EVIDENCE",
            "overall_score": 50,
            "stars": 1,
        },
    )
    assert r_insuff.status_code == 422


def test_idor_blocks_access_to_foreign_child():
    repo = FakePracticeRepository()
    client = _make_client(repo, PARENT_A)

    r_post = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_B),
            "song_id": str(SONG_ID),
            "scoring_mode": "LYRICS_ONLY",
            "overall_score": 85,
            "lyrics_score": 85,
            "stars": 3,
        },
    )
    assert r_post.status_code == 404

    r_get = client.get(f"/karaoke/practice-sessions?child_id={CHILD_B}")
    assert r_get.status_code == 404


def test_graceful_degradation_when_v4_tables_unmigrated():
    repo = FakePracticeRepository(unmigrated=True)
    client = _make_client(repo, PARENT_A)

    r_post = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "scoring_mode": "FULL_MUSICAL",
            "overall_score": 82,
            "rhythm_score": 84,
            "pitch_score": 80,
            "lyrics_score": 82,
            "fluency_score": 80,
            "stars": 2,
        },
    )
    assert r_post.status_code == 201
    assert r_post.json()["persisted"] is False
    assert r_post.json()["storage_notice"] == "KARAOKE_PRACTICE_STORAGE_UNAVAILABLE"

    r_get = client.get(f"/karaoke/practice-sessions?child_id={CHILD_A}")
    assert r_get.status_code == 200
    assert r_get.json()["storage_ready"] is False
    assert r_get.json()["items"] == []

    # Musical profile still works deterministically from lyrics!
    r_prof = client.get(f"/karaoke/songs/{SONG_ID}/musical-profile")
    assert r_prof.status_code == 200
    prof = r_prof.json()
    assert prof["source_method"] == "LYRICS_TIMING"
    assert prof["has_beat_grid"] is True
    assert prof["beat_grid_ms"] == [1000, 1500, 2000, 2500, 3500, 4000, 4500, 5000]
    assert prof["bpm"] == _approx(120.0)


def test_musical_profile_returns_stored_profile_or_404_for_draft():
    repo = FakePracticeRepository()
    repo.profiles[VERSION_ID] = KaraokeMusicalProfile(
        SongVersionId=VERSION_ID,
        Bpm=108.5,
        AudioType="DUAL_TRACK",
        HasPitchContour=True,
        HasBeatGrid=True,
        SourceMethod="AUDIO_DSP",
        ProfileJson={
            "beat_grid_ms": [1000, 1553, 2106, 2659],
            "pitch_contour": [
                {"time_ms": 1000, "hz": 261.63, "midi": 60.0},
                {"time_ms": 1553, "hz": 293.66, "midi": 62.0},
            ],
        },
        UpdatedAt=datetime.now(timezone.utc),
    )
    client = _make_client(repo, PARENT_A)

    res = client.get(f"/karaoke/songs/{SONG_ID}/musical-profile")
    assert res.status_code == 200
    data = res.json()
    assert data["bpm"] == _approx(108.5)
    assert data["audio_type"] == "DUAL_TRACK"
    assert data["has_pitch_contour"] is True
    assert data["source_method"] == "AUDIO_DSP"
    assert len(data["pitch_contour"]) == 2
    assert data["pitch_contour"][0]["hz"] == _approx(261.63)

    profile_url = f"/karaoke/songs/{SONG_ID}/musical-profile"
    pinned = client.get(profile_url, params={"expected_version_id": str(VERSION_ID)})
    assert pinned.status_code == 200
    assert pinned.json()["song_version_id"] == str(VERSION_ID)
    assert client.get(profile_url, params={"expected_version_id": str(uuid4())}).status_code == 409

    # Draft/unpublished song returns 404.
    r_draft = client.get(
        f"/karaoke/songs/{DRAFT_SONG_ID}/musical-profile",
        params={"expected_version_id": str(VERSION_ID)},
    )
    assert r_draft.status_code == 404


def test_derive_musical_profile_handles_v1_line_only_lyrics():
    beats, bpm, phrases = derive_musical_profile_from_lyrics(
        {
            "format_version": 1,
            "lines": [
                {"id": "l1", "text": "Một hai ba bốn", "start_ms": 0, "end_ms": 2000},
                {"id": "l2", "text": "Năm sáu bảy tám", "start_ms": 2000, "end_ms": 4000},
            ],
        }
    )
    assert beats == [0, 2000]
    assert bpm is None
    assert len(phrases) == 2
    assert derive_musical_profile_from_lyrics({"lines": [{
        "text": "Một hai", "timing_basis": "estimated", "start_ms": 0, "end_ms": 1000,
        "syllables": [{"start_ms": 0}, {"start_ms": 500}],
    }]}) == ([], None, [])


def test_karaoke_practice_closes_difficult_word_mastery_loop():
    repo = FakePracticeRepository()
    # Provide child difficult words that match line 1 ("Bé hát vui ca") and line 2 ("Nắng mai rực rỡ")
    repo.difficult_words = lambda _child_id, _parent_id, limit=12: ["hát", "rực rỡ", "không có"]  # type: ignore[attr-defined]
    client = _make_client(repo, PARENT_A)

    # 1. Full song with high lyric score on line 1 ("hát") and low lyric score on line 2 ("rực rỡ")
    res = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "practice_mode": "FULL_SONG",
            "scoring_mode": "FULL_MUSICAL",
            "playback_rate": 1.0,
            "headphone_mode": True,
            "overall_score": 84,
            "rhythm_score": 86,
            "pitch_score": 82,
            "lyrics_score": 85,
            "fluency_score": 80,
            "stars": 3,
            "report_payload": {
                "segments": [
                    {
                        "line_index": 0,
                        "start_ms": 1000,
                        "end_ms": 3000,
                        "text": "Bé hát vui ca",
                        "lyrics_score": 90,
                        "status": "GREAT",
                    },
                    {
                        "line_index": 1,
                        "start_ms": 3500,
                        "end_ms": 5500,
                        "text": "Nắng mai rực rỡ",
                        "lyrics_score": 20,
                        "status": "PRACTICE",
                    },
                ],
            },
        },
    )
    assert res.status_code == 201, res.text
    by_skill = {e.SkillKey: e for e in repo.evidence}
    assert "difficult_word_mastery" in by_skill
    assert by_skill["difficult_word_mastery"].PracticeWords == ["hát"]
    assert by_skill["difficult_word_mastery"].ScoreNormalized == _approx(0.85)
    assert by_skill["lyric_delivery"].PracticeWords == ["hát"]
    assert by_skill["rhythm_timing"].PracticeWords == []

    # Từ khó và lời do client tự gửi không được thêm vào bằng chứng của trẻ.
    repo.evidence.clear()
    response = client.post("/karaoke/practice-sessions", json={
        "child_id": str(CHILD_A), "song_id": str(SONG_ID), "practice_mode": "FULL_SONG",
        "scoring_mode": "FULL_MUSICAL", "lyrics_score": 85, "overall_score": 85, "stars": 3,
        "report_payload": {"matched_difficult_words": ["không có"], "segments": [
            {"line_index": 0, "line_id": str(uuid4()), "text": "không có", "lyrics_score": 90}
        ]},
    })
    assert response.status_code == 201
    assert all(not row.PracticeWords for row in repo.evidence)

    # 2. RHYTHM_TAP must NOT emit difficult_word_mastery
    repo.evidence.clear()
    res_tap = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "practice_mode": "RHYTHM_TAP",
            "scoring_mode": "RHYTHM_AND_LYRICS",
            "playback_rate": 1.0,
            "overall_score": 90,
            "rhythm_score": 90,
            "lyrics_score": None,
            "stars": 3,
        },
    )
    assert res_tap.status_code == 201
    assert all(e.SkillKey != "difficult_word_mastery" for e in repo.evidence)

    # 3. Segment practice without segments payload matches only overlapping lines [3500..5500]
    repo.evidence.clear()
    res_seg = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "practice_mode": "SEGMENT",
            "scoring_mode": "LYRICS_ONLY",
            "playback_rate": 0.85,
            "overall_score": 82,
            "lyrics_score": 82,
            "stars": 2,
            "segment_start_ms": 3500,
            "segment_end_ms": 5500,
        },
    )
    assert res_seg.status_code == 201
    seg_by_skill = {e.SkillKey: e for e in repo.evidence}
    assert seg_by_skill["difficult_word_mastery"].PracticeWords == ["rực rỡ"]
    assert seg_by_skill["difficult_word_mastery"].ScoreNormalized == _approx(0.82)

    # 4. Segments without per-segment lyrics_score still exclude unsung PRACTICE lines via status
    repo.evidence.clear()
    res_status_only = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "practice_mode": "FULL_SONG",
            "scoring_mode": "FULL_MUSICAL",
            "playback_rate": 1.0,
            "overall_score": 82,
            "rhythm_score": 85,
            "pitch_score": 80,
            "lyrics_score": 80,
            "fluency_score": 80,
            "stars": 2,
            "report_payload": {
                "segments": [
                    {
                        "line_index": 0,
                        "start_ms": 1000,
                        "end_ms": 3000,
                        "text": "Bé hát vui ca",
                        "lyrics_score": None,
                        "status": "GREAT",
                    },
                    {
                        "line_index": 1,
                        "start_ms": 3500,
                        "end_ms": 5500,
                        "text": "Nắng mai rực rỡ",
                        "lyrics_score": None,
                        "status": "PRACTICE",
                    },
                ],
            },
        },
    )
    assert res_status_only.status_code == 201
    status_by_skill = {e.SkillKey: e for e in repo.evidence}
    assert status_by_skill["difficult_word_mastery"].PracticeWords == ["hát"]

    # Tra câu theo chỉ số trong đúng đoạn đã luyện, ngay cả khi báo cáo thiếu text.
    repo.evidence.clear()
    res_textless = client.post(
        "/karaoke/practice-sessions",
        json={
            "child_id": str(CHILD_A),
            "song_id": str(SONG_ID),
            "practice_mode": "SEGMENT",
            "scoring_mode": "LYRICS_ONLY",
            "playback_rate": 0.85,
            "overall_score": 84,
            "lyrics_score": 84,
            "stars": 2,
            "segment_start_ms": 3500,
            "segment_end_ms": 5500,
            "report_payload": {
                "segments": [{"line_index": 1, "status": "GREAT"}],
            },
        },
    )
    assert res_textless.status_code == 201
    textless_by_skill = {e.SkillKey: e for e in repo.evidence}
    assert textless_by_skill["difficult_word_mastery"].PracticeWords == ["rực rỡ"]


import unittest


class KaraokePracticeUnittestBridge(unittest.TestCase):
    """Allows standard `python -m unittest` / `scripts/run_ci_tests.py` to execute all tests."""

    def test_01_full_musical_session(self):
        test_create_full_musical_session_records_evidence_and_history()

    def test_02_segment_never_overwrites_full_song_best(self):
        test_segment_practice_never_overwrites_best_full_song_score()

    def test_03_insufficient_evidence_no_skill_write(self):
        test_insufficient_evidence_never_writes_skill_evidence()

    def test_04_rejects_raw_audio_and_conflation(self):
        test_rejects_raw_audio_and_conflated_scores()

    def test_05_idor_blocks_foreign_child(self):
        test_idor_blocks_access_to_foreign_child()

    def test_06_graceful_degradation_unmigrated(self):
        test_graceful_degradation_when_v4_tables_unmigrated()

    def test_07_musical_profile_endpoint(self):
        test_musical_profile_returns_stored_profile_or_404_for_draft()

    def test_08_v1_lyrics_profile_derivation(self):
        test_derive_musical_profile_handles_v1_line_only_lyrics()

    def test_09_difficult_word_mastery_loop(self):
        test_karaoke_practice_closes_difficult_word_mastery_loop()

    def test_retry_replays_only_the_same_report(self):
        test_same_practice_attempt_replays_only_for_the_same_report_and_owner()

    def test_retry_returns_unavailable_storage(self):
        test_retryable_practice_still_reports_unavailable_storage()

    def test_published_profile_requires_active_account(self):
        test_musical_profile_requires_an_active_authenticated_account()
