"""Business logic for Musical Karaoke practice persistence, evidence & profiles."""

from datetime import datetime, timezone
import inspect
import json
from statistics import median
from typing import Any
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

from fastapi import HTTPException

from app.models.entertainment_v4 import (
    KaraokePracticeSession,
    LearningSkillEvidence,
)
from app.repositories.karaoke_practice_repository import (
    KaraokePracticeRepository,
    KaraokePracticeTableUnavailable,
)
from app.schemas.karaoke_practice import (
    KaraokePracticeHistoryResponse,
    KaraokePracticeSessionCreate,
    KaraokePracticeSessionRead,
    MusicalProfileRead,
    PitchContourPointRead,
)
from app.services.karaoke_service import _match_song_difficult_words


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


# Suy mốc luyện nhịp và cửa sổ câu từ timing lời hiện có, bỏ timing estimated.
# BPM suy ra là dữ liệu hỗ trợ luyện, không thay cho giai điệu mẫu đo từ audio.
def derive_musical_profile_from_lyrics(
    lyrics_json: dict[str, Any] | None,
) -> tuple[list[int], float | None, list[dict[str, int]]]:
    """Deterministically derive beat grid, BPM, and phrase windows from lyrics timing."""
    if not isinstance(lyrics_json, dict):
        return [], None, []
    lines = lyrics_json.get("lines")
    if not isinstance(lines, list):
        return [], None, []

    beats: list[int] = []
    phrase_windows: list[dict[str, int]] = []

    for line in lines:
        if not isinstance(line, dict):
            continue
        if line.get("timing_basis") == "estimated":
            continue
        start_ms = line.get("start_ms")
        end_ms = line.get("end_ms")
        if (
            isinstance(start_ms, int)
            and isinstance(end_ms, int)
            and 0 <= start_ms < end_ms
        ):
            phrase_windows.append({"start_ms": start_ms, "end_ms": end_ms})

        syllables = line.get("syllables")
        added_syllable_beat = False
        if line.get("timing_basis") != "line" and isinstance(syllables, list) and syllables:
            for syl in syllables:
                if isinstance(syl, dict) and isinstance(syl.get("start_ms"), int):
                    beats.append(syl["start_ms"])
                    added_syllable_beat = True
        if not added_syllable_beat and isinstance(start_ms, int) and isinstance(end_ms, int) and end_ms > start_ms:
            beats.append(start_ms)

    unique_beats = sorted(set(beats))
    if len(unique_beats) < 2:
        return unique_beats, None, phrase_windows

    iois = [
        unique_beats[i] - unique_beats[i - 1]
        for i in range(1, len(unique_beats))
        if 180 <= (unique_beats[i] - unique_beats[i - 1]) <= 1600
    ]
    if not iois:
        return unique_beats, None, phrase_windows

    med_ioi = float(median(iois))
    bpm = 60_000.0 / med_ioi
    while bpm < 72.0:
        bpm *= 2.0
    while bpm > 144.0:
        bpm /= 2.0
    bpm = max(30.0, min(240.0, round(bpm, 1)))
    return unique_beats, bpm, phrase_windows


def _session_to_read(
    row: KaraokePracticeSession,
    *,
    persisted: bool = True,
    storage_notice: str | None = None,
) -> KaraokePracticeSessionRead:
    return KaraokePracticeSessionRead(
        id=row.Id,
        child_id=row.ChildId,
        song_id=row.SongId,
        song_version_id=row.SongVersionId,
        practice_mode=row.PracticeMode,
        scoring_mode=row.ScoringMode,
        playback_rate=float(row.PlaybackRate),
        headphone_mode=bool(row.HeadphoneMode),
        overall_score=row.OverallScore,
        rhythm_score=row.RhythmScore,
        pitch_score=row.PitchScore,
        lyrics_score=row.LyricsScore,
        fluency_score=row.FluencyScore,
        stars=int(row.Stars),
        segment_start_ms=row.SegmentStartMs,
        segment_end_ms=row.SegmentEndMs,
        report_payload=row.ReportPayload or {},
        created_at=row.CreatedAt or _utcnow(),
        persisted=persisted,
        storage_notice=storage_notice,
    )


def _same_practice_attempt(
    saved: KaraokePracticeSession,
    payload: KaraokePracticeSessionCreate,
) -> KaraokePracticeSessionRead:
    result = _session_to_read(saved)
    requested = payload.model_dump(mode="json", exclude={"attempt_id"})
    stored = result.model_dump(mode="json", include=set(requested))
    if json.dumps(stored, sort_keys=True) != json.dumps(requested, sort_keys=True):
        raise HTTPException(status_code=409, detail="Karaoke practice attempt does not match")
    return result


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _filter_lyrics_for_practice(
    published_lyrics: Any,
    report_payload: dict[str, Any] | None,
    segment_start_ms: int | None,
    segment_end_ms: int | None,
) -> dict[str, Any]:
    """Scope lyric lines to what the child actually sang in this practice session."""
    has_segment_window = (
        segment_start_ms is not None
        and segment_end_ms is not None
        and segment_end_ms > segment_start_ms
    )
    lines = published_lyrics.get("lines", []) if isinstance(published_lyrics, dict) else []
    if not isinstance(lines, list):
        return {"lines": []}
    # ID/thứ tự và mốc của bản phát hành là nguồn xác định câu đã luyện.
    scoped = {}
    for index, line in enumerate(lines):
        if not isinstance(line, dict):
            continue
        start, end = line.get("start_ms"), line.get("end_ms")
        if has_segment_window and not (
            _is_number(start) and _is_number(end) and end > segment_start_ms and start < segment_end_ms
        ):
            continue
        scoped[index] = line
    # Nếu báo cáo không có danh sách câu, chỉ dùng phần lời giao với đoạn luyện. Nếu có, đối
    # chiếu lại vị trí và mã câu với bản đã phát hành.
    segments = report_payload.get("segments") if isinstance(report_payload, dict) else None
    if not isinstance(segments, list) or not segments:
        return {"lines": list(scoped.values())}
    selected = {}
    for segment in segments:
        if not isinstance(segment, dict):
            continue
        index = segment.get("line_index")
        line = scoped.get(index) if type(index) is int else None
        if not line or (segment.get("line_id") is not None and segment["line_id"] != line.get("id")):
            continue
        score = segment.get("lyrics_score")
        # Chấp nhận câu có điểm lời từ 60. Chỉ khi thiếu điểm lời mới dùng mức GOOD hoặc GREAT
        # để xét từ đã luyện.
        if (_is_number(score) and score >= 60) or (score is None and segment.get("status") in ("GOOD", "GREAT")):
            selected[index] = line
    return {"lines": list(selected.values())}


class KaraokePracticeService:
    def __init__(self, repository: KaraokePracticeRepository):
        self.repository = repository

    async def _load_child_difficult_words(
        self,
        parent_id: UUID,
        child_id: UUID,
        *,
        limit: int = 12,
    ) -> list[str]:
        custom_fn = getattr(self.repository, "list_difficult_words", None) or getattr(
            self.repository, "difficult_words", None
        )
        if callable(custom_fn):
            try:
                maybe_words = custom_fn(child_id, parent_id, limit=limit)
                if inspect.isawaitable(maybe_words):
                    maybe_words = await maybe_words
                if isinstance(maybe_words, (list, tuple)):
                    return [str(word) for word in maybe_words if str(word).strip()]
            except Exception:
                return []
        db = getattr(self.repository, "db", None)
        if db is None:
            return []
        try:
            from app.services.child_difficult_word_feed import ChildDifficultWordFeed

            return await ChildDifficultWordFeed(db).list_words(
                child_id,
                parent_id,
                limit=limit,
            )
        except Exception:
            return []

    # Kiểm tra hồ sơ đang hoạt động, role parent và ParentId của trẻ trước khi truy cập lịch sử luyện.
    async def _require_owned_child(self, parent_id: UUID, child_id: UUID, *, lock: bool = False):
        child = await self.repository.get_child_for_parent(parent_id, child_id, lock=lock)
        if child is None:
            raise HTTPException(
                status_code=404,
                detail="Child profile not found",
            )
        return child

    # Nhận báo cáo chấm từ client sau khi xác nhận trẻ và phiên bản bài hợp lệ rồi lưu lượt luyện.
    # Điểm gửi lên là kết quả tính ở client, hàm này không thu lại mic hay tự phiên âm bản ghi của trẻ.
    async def create_practice_session(
        self,
        parent_id: UUID,
        payload: KaraokePracticeSessionCreate,
    ) -> KaraokePracticeSessionRead:
        child = await self._require_owned_child(parent_id, payload.child_id, lock=True)
        # Cùng phụ huynh, bé, bài, phiên bản và mã lượt hát tạo cùng một ID. Tìm lượt đã lưu
        # trước khi kiểm tra bản đang phát hành vì phản hồi cũ có thể bị mất khi mạng yếu.
        if payload.attempt_id is not None and payload.song_version_id is not None:
            session_id = uuid5(
                NAMESPACE_URL,
                f"viread:karaoke-practice:{parent_id}:{payload.child_id}:"
                f"{payload.song_id}:{payload.song_version_id}:{payload.attempt_id}",
            )
            attempt_scope = (session_id, parent_id, payload.child_id, payload.song_id, payload.song_version_id)
            previous = await self.repository.find_practice_attempt(*attempt_scope)
            if previous is not None:
                return _same_practice_attempt(previous, payload)
        else:
            session_id = uuid4()
            attempt_scope = None

        song_bundle = await self.repository.get_song_and_published_version(payload.song_id, lock=True)
        if song_bundle is None:
            raise HTTPException(status_code=404, detail="Karaoke song not found")
        song, published = song_bundle

        # Lượt luyện chỉ thuộc đúng bản đang phát hành cho lớp của bé. Kiểm tra trước khi ghi evidence.
        if (song.status != "PUBLISHED" or published is None or published.state != "PUBLISHED"
                or not published.min_grade <= child.Grade <= published.max_grade):
            raise HTTPException(404, "Karaoke song not found")
        if payload.song_version_id is not None and payload.song_version_id != published.id:
            raise HTTPException(409, "Karaoke published version changed")
        version_id = published.id
        now = _utcnow()

        session_row = KaraokePracticeSession(
            Id=session_id,
            ChildId=payload.child_id,
            ParentId=parent_id,
            SongId=payload.song_id,
            SongVersionId=version_id,
            PracticeMode=payload.practice_mode,
            ScoringMode=payload.scoring_mode,
            PlaybackRate=payload.playback_rate,
            HeadphoneMode=payload.headphone_mode,
            OverallScore=payload.overall_score,
            RhythmScore=payload.rhythm_score,
            PitchScore=payload.pitch_score,
            LyricsScore=payload.lyrics_score,
            FluencyScore=payload.fluency_score,
            Stars=payload.stars,
            SegmentStartMs=payload.segment_start_ms,
            SegmentEndMs=payload.segment_end_ms,
            ReportPayload=payload.report_payload,
            CreatedAt=now,
        )

        evidence_rows: list[LearningSkillEvidence] = []
        practiced_words: list[str] = []
        difficulty = max(1, min(5, int(getattr(child, "Grade", 1) or 1)))
        # Lịch sử có thể giữ một lượt chưa đủ tín hiệu. Chỉ khi đủ dữ liệu mới tạo bằng
        # chứng kỹ năng, và chỉ lấy từ khó xuất hiện trong phần bé vừa luyện.
        if payload.scoring_mode != "INSUFFICIENT_EVIDENCE":
            evidence_type = (
                "OBSERVED"
                if payload.scoring_mode in ("FULL_MUSICAL", "RHYTHM_AND_LYRICS")
                and payload.practice_mode == "FULL_SONG"
                else "ESTIMATED"
            )
            if (
                payload.practice_mode != "RHYTHM_TAP"
                and payload.lyrics_score is not None
            ):
                difficult_words = await self._load_child_difficult_words(
                    parent_id,
                    payload.child_id,
                    limit=12,
                )
                if difficult_words:
                    scoped_lyrics = _filter_lyrics_for_practice(
                        getattr(published, "lyrics", None),
                        payload.report_payload,
                        payload.segment_start_ms,
                        payload.segment_end_ms,
                    )
                    practiced_words = _match_song_difficult_words(
                        scoped_lyrics,
                        difficult_words,
                    )[:6]
            metadata_json = {
                "song_id": str(payload.song_id),
                "practice_mode": payload.practice_mode,
                "scoring_mode": payload.scoring_mode,
                "playback_rate": payload.playback_rate,
                "headphone_mode": payload.headphone_mode,
            }
            # Điểm gửi lên theo thang 100. Mỗi kỹ năng có dữ liệu mới tạo một bản ghi theo thang
            # 0–1, kèm độ tin cậy riêng.
            skill_entries = (
                (
                    "rhythm_timing",
                    payload.rhythm_score,
                    0.85 if payload.headphone_mode else 0.72,
                ),
                (
                    "pitch_melody",
                    payload.pitch_score,
                    0.85 if payload.headphone_mode else 0.70,
                ),
                ("lyric_delivery", payload.lyrics_score, 0.80),
            )
            for skill_key, score_val, confidence in skill_entries:
                if score_val is None:
                    continue
                evidence_rows.append(
                    LearningSkillEvidence(
                        Id=uuid4(),
                        ChildId=payload.child_id,
                        ParentId=parent_id,
                        SkillKey=skill_key,
                        SourceModule="KARAOKE",
                        SourceRecordId=str(session_id),
                        EvidenceType=evidence_type,
                        ScoreNormalized=round(float(score_val) / 100.0, 4),
                        Confidence=confidence,
                        DifficultyLevel=difficulty,
                        PracticeWords=(
                            list(practiced_words)
                            if skill_key == "lyric_delivery"
                            else []
                        ),
                        MetadataJson=dict(metadata_json),
                        CreatedAt=now,
                    )
                )
            if (
                practiced_words
                and payload.practice_mode != "RHYTHM_TAP"
                and payload.lyrics_score is not None
            ):
                evidence_rows.append(
                    LearningSkillEvidence(
                        Id=uuid4(),
                        ChildId=payload.child_id,
                        ParentId=parent_id,
                        SkillKey="difficult_word_mastery",
                        SourceModule="KARAOKE",
                        SourceRecordId=str(session_id),
                        EvidenceType=evidence_type,
                        ScoreNormalized=round(float(payload.lyrics_score) / 100.0, 4),
                        Confidence=0.80,
                        DifficultyLevel=difficulty,
                        PracticeWords=list(practiced_words),
                        MetadataJson=dict(metadata_json),
                        CreatedAt=now,
                    )
                )

        try:
            if attempt_scope is None:
                saved = await self.repository.create_practice_session(session_row, evidence_rows)
            else:
                saved = await self.repository.create_practice_session(
                    session_row, evidence_rows, idempotent=True
                )
            if saved is None:
                # Một yêu cầu khác vừa lưu lượt này. Đọc kết quả theo đúng phạm vi.
                previous = (
                    await self.repository.find_practice_attempt(*attempt_scope)
                    if attempt_scope is not None
                    else None
                )
                if previous is None:
                    raise HTTPException(status_code=409, detail="Karaoke practice attempt is unavailable")
                return _same_practice_attempt(previous, payload)
            # Ghi nhận ôn từ sau khi lưu thành công. Lượt gõ nhịp và lượt thiếu dữ liệu
            # không chứng minh bé đã hát lời. Điểm lời phải đạt từ 55 trở lên.
            # Sau khi lưu lượt hát mới, chỉ chuyển từ sang lịch sử luyện khi có lời đạt ít nhất
            # 55 điểm. Gửi lại lượt đã lưu sẽ trở về sớm ở trên.
            if (
                practiced_words
                and payload.scoring_mode != "INSUFFICIENT_EVIDENCE"
                and payload.practice_mode != "RHYTHM_TAP"
                and payload.lyrics_score is not None
                and payload.lyrics_score >= 55
            ):
                from app.services.active_weak_words import (
                    record_entertainment_vocal_word_practice,
                )

                await record_entertainment_vocal_word_practice(
                    getattr(self.repository, "db", None),
                    child_id=payload.child_id,
                    parent_id=parent_id,
                    words=practiced_words,
                    source_module="KARAOKE",
                    source_record_id=str(session_id),
                    transcript_text=", ".join(practiced_words),
                    confidence=0.80,
                    difficulty_level=difficulty,
                    recognition_source="BROWSER_SPEECH",
                )
            return _session_to_read(saved, persisted=True)
        # Nếu kho lưu lượt hát chưa sẵn sàng, trả kết quả để bé vẫn xem được điểm nhưng đánh
        # dấu chưa lưu để giao diện không báo thành công.
        except KaraokePracticeTableUnavailable:
            return _session_to_read(
                session_row,
                persisted=False,
                storage_notice="KARAOKE_PRACTICE_STORAGE_UNAVAILABLE",
            )

    async def list_practice_sessions(
        self,
        parent_id: UUID,
        child_id: UUID,
        *,
        song_id: UUID | None = None,
        limit: int = 10,
    ) -> KaraokePracticeHistoryResponse:
        await self._require_owned_child(parent_id, child_id)
        try:
            rows, total, best_score, best_stars = (
                await self.repository.list_practice_sessions(
                    parent_id,
                    child_id,
                    song_id=song_id,
                    limit=limit,
                )
            )
            return KaraokePracticeHistoryResponse(
                child_id=child_id,
                song_id=song_id,
                best_full_song_score=best_score,
                best_full_song_stars=best_stars,
                total_sessions=total,
                items=[_session_to_read(row) for row in rows],
                storage_ready=True,
            )
        except KaraokePracticeTableUnavailable:
            return KaraokePracticeHistoryResponse(
                child_id=child_id,
                song_id=song_id,
                best_full_song_score=None,
                best_full_song_stars=0,
                total_sessions=0,
                items=[],
                storage_ready=False,
            )

    # Trả metadata nhịp/giai điệu của phiên bản đang phát hành cho tài khoản đủ quyền.
    async def get_musical_profile(
        self, song_id: UUID, *, expected_version_id: UUID | None = None,
    ) -> MusicalProfileRead:
        song_bundle = await self.repository.get_song_and_published_version(song_id)
        if song_bundle is None:
            raise HTTPException(status_code=404, detail="Karaoke song not found")
        song, published = song_bundle
        if song.status != "PUBLISHED" or published is None or published.state != "PUBLISHED":
            raise HTTPException(
                status_code=404, detail="Published karaoke song not found"
            )

        if expected_version_id is not None and expected_version_id != published.id:
            raise HTTPException(status_code=409, detail="Karaoke published version changed")

        derived_beats, derived_bpm, derived_phrases = derive_musical_profile_from_lyrics(
            published.lyrics if isinstance(published.lyrics, dict) else None
        )
        stored = await self.repository.get_musical_profile(published.id)

        if stored is not None:
            raw_json = stored.ProfileJson if isinstance(stored.ProfileJson, dict) else {}
            raw_beats = raw_json.get("beat_grid_ms")
            beat_grid = (
                [int(t) for t in raw_beats if isinstance(t, (int, float)) and t >= 0]
                if isinstance(raw_beats, list) and raw_beats
                else derived_beats
            )
            raw_contour = raw_json.get("pitch_contour")
            contour: list[PitchContourPointRead] = []
            if isinstance(raw_contour, list):
                for pt in raw_contour:
                    if (
                        isinstance(pt, dict)
                        and isinstance(pt.get("time_ms"), (int, float))
                        and isinstance(pt.get("hz"), (int, float))
                        and pt["hz"] > 0
                    ):
                        contour.append(
                            PitchContourPointRead(
                                time_ms=int(pt["time_ms"]),
                                hz=float(pt["hz"]),
                                midi=float(pt["midi"])
                                if isinstance(pt.get("midi"), (int, float))
                                else None,
                            )
                        )
            raw_phrases = raw_json.get("phrase_windows")
            phrase_windows = (
                raw_phrases if isinstance(raw_phrases, list) and raw_phrases else derived_phrases
            )
            raw_melody = raw_json.get("melody_profile")
            melody_profile = raw_melody if isinstance(raw_melody, dict) else None
            return MusicalProfileRead(
                song_id=song.id,
                song_version_id=published.id,
                bpm=float(stored.Bpm) if stored.Bpm is not None else derived_bpm,
                audio_type=stored.AudioType,
                has_pitch_contour=bool(stored.HasPitchContour or len(contour) > 0),
                has_beat_grid=bool(stored.HasBeatGrid or len(beat_grid) > 0),
                source_method=stored.SourceMethod,
                beat_grid_ms=beat_grid,
                pitch_contour=contour,
                phrase_windows=phrase_windows,
                melody_profile=melody_profile,
                updated_at=stored.UpdatedAt,
            )

        version_melody = None
        if hasattr(self.repository, "get_version_melody_profile"):
            version_melody = await self.repository.get_version_melody_profile(published.id)
        if isinstance(version_melody, dict):
            raw_contour = version_melody.get("pitch_contour")
            contour = [
                PitchContourPointRead(
                    time_ms=int(pt["time_ms"]),
                    hz=float(pt["hz"]),
                    midi=float(pt["midi"]) if isinstance(pt.get("midi"), (int, float)) else None,
                )
                for pt in (raw_contour if isinstance(raw_contour, list) else [])
                if isinstance(pt, dict)
                and isinstance(pt.get("time_ms"), (int, float))
                and isinstance(pt.get("hz"), (int, float))
                and pt["hz"] > 0
            ]
            return MusicalProfileRead(
                song_id=song.id,
                song_version_id=published.id,
                bpm=float(version_melody["bpm"])
                if isinstance(version_melody.get("bpm"), (int, float))
                else derived_bpm,
                audio_type="DUAL_TRACK",
                has_pitch_contour=len(contour) > 0,
                has_beat_grid=len(derived_beats) > 0,
                source_method="AUDIO_DSP",
                beat_grid_ms=derived_beats,
                pitch_contour=contour,
                phrase_windows=derived_phrases,
                melody_profile=version_melody,
                updated_at=published.updated_at,
            )

        return MusicalProfileRead(
            song_id=song.id,
            song_version_id=published.id,
            bpm=derived_bpm,
            audio_type="UNKNOWN",
            has_pitch_contour=False,
            has_beat_grid=len(derived_beats) > 0,
            source_method="LYRICS_TIMING",
            beat_grid_ms=derived_beats,
            pitch_contour=[],
            phrase_windows=derived_phrases,
            melody_profile=None,
            updated_at=published.updated_at,
        )
