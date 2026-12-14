"""Strict karaoke input contracts and explicitly whitelisted public responses."""
import unicodedata
from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, field_validator, model_serializer, model_validator
from app.schemas.karaoke_processing_types import ProcessingReviewRead, ProcessingSummary

MAX_AUDIO_BYTES = 20 * 1024 * 1024
MAX_COVER_BYTES = 2 * 1024 * 1024
MAX_DURATION_MS = 300_000


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", from_attributes=True)


def clean_text(value: str) -> str:
    value = unicodedata.normalize("NFC", value).strip()
    if any(unicodedata.category(char) == "Cc" for char in value):
        raise ValueError("Control characters are not supported")
    return value


# Hợp đồng một câu lời, gồm ID ổn định, văn bản và mốc thời gian có thể còn thiếu ở bản nháp.
class LyricLine(Contract):
    id: UUID
    text: str = Field(min_length=1, max_length=300)
    start_ms: StrictInt | None = Field(default=None, ge=0, le=MAX_DURATION_MS)
    end_ms: StrictInt | None = Field(default=None, ge=0, le=MAX_DURATION_MS)

    @field_validator("text")
    @classmethod
    def text_not_blank(cls, value):
        value = clean_text(value)
        if not value:
            raise ValueError("Lyric text is required")
        return value


# Đơn vị một tiếng dùng để tô lời và chấm; mốc chưa xác định được phép null ở bước biên tập.
class Syllable(LyricLine):
    """A sung unit, including punctuation; never a server-guessed beat."""


# Câu có các tiếng kèm timing_basis để phân biệt timing theo câu với mốc ước lượng.
class SyllableLine(LyricLine):
    syllables: list[Syllable] | None = Field(default=None, max_length=150)
    timing_basis: Literal["line", "estimated"] | None = None


def canonical_lyric_text(value: str) -> str:
    return " ".join(unicodedata.normalize("NFC", value).split())


# Hợp đồng lời v1/v2, kiểm tra ID duy nhất và giới hạn dữ liệu trước khi vào nghiệp vụ.
class Lyrics(Contract):
    format_version: Literal[1, 2] = 1
    lines: list[SyllableLine] = Field(default_factory=list, max_length=300)

    @field_validator("format_version", mode="before")
    @classmethod
    def exact_version(cls, value):
        if type(value) is not int or value not in (1, 2):
            raise ValueError("Unsupported lyric format version")
        return value

    @model_validator(mode="after")
    def unique_and_bounded(self):
        if len({line.id for line in self.lines}) != len(self.lines):
            raise ValueError("Duplicate lyric line ID")
        if sum(len(line.text) for line in self.lines) > 50_000:
            raise ValueError("Lyrics are too long")
        # Câu và tiếng cùng dùng một tập mã. Trình sửa dựa vào mã này để đưa quản trị viên đến
        # đúng vị trí có cảnh báo.
        ids = {line.id for line in self.lines}
        count = 0
        syllable_characters = 0
        for line in self.lines:
            if self.format_version == 1 and "syllables" in line.model_fields_set:
                raise ValueError("Version 1 does not support syllables")
            if self.format_version == 2 and line.syllables is None:
                raise ValueError("Version 2 requires a syllable list per line")
            for syllable in line.syllables or []:
                if syllable.id in ids:
                    raise ValueError("Duplicate lyric ID")
                ids.add(syllable.id)
                count += 1
                syllable_characters += len(syllable.text)
        if count > 10_000:
            raise ValueError("Too many syllables")
        if syllable_characters > 50_000:
            raise ValueError("Syllable text is too long")
        return self

    @model_serializer(mode="wrap")
    def serialize_version(self, handler):
        # Do not add a v2 field to existing v1 JSON when saving a draft.
        result = handler(self)
        for line in result.get("lines", []):
            if line.get("timing_basis") is None:
                line.pop("timing_basis", None)
            if self.format_version == 1:
                line.pop("syllables", None)
        return result


# Thông tin bài được chuẩn hóa và kiểm tra khoảng lớp phù hợp học sinh tiểu học.
class Metadata(Contract):
    title: str = Field(default="", max_length=200)
    author: str = Field(default="", max_length=200)
    min_grade: StrictInt = Field(default=1, ge=1, le=5)
    max_grade: StrictInt = Field(default=5, ge=1, le=5)
    source_note: str = Field(default="", max_length=1000)
    usage_note: str = Field(default="", max_length=1000)

    @field_validator("title", "author", "source_note", "usage_note")
    @classmethod
    def normalize(cls, value):
        return clean_text(value)

    @model_validator(mode="after")
    def grade_range(self):
        if self.min_grade > self.max_grade:
            raise ValueError("Invalid grade range")
        return self


AudioRole = Literal["VOCAL_GUIDE", "INSTRUMENTAL"]
AudioLayout = Literal["VOCAL_GUIDE", "INSTRUMENTAL", "PAIR", "PAIR_REVIEWED"]


class SongCreate(Metadata):
    creation_request_id: UUID | None = None


# Client phải gửi revision đã đọc để server nhận biết thao tác đang dựa trên bản cũ.
class RevisionRequest(Contract):
    expected_revision: StrictInt = Field(ge=1)


# Ngoài revision, chỉ rõ draft_version_id để thao tác không áp dụng nhầm một bản nháp mới.
class DraftRequest(RevisionRequest):
    draft_version_id: UUID


# Hai xác nhận độc lập: nghe nguồn chính và đối chiếu timing của nguồn thứ hai.
class PublishRequest(DraftRequest):
    confirmed_listened: StrictBool = False
    confirmed_shared_timing: StrictBool = False


class DraftWrite(Metadata, DraftRequest):
    lyrics: Lyrics = Field(default_factory=Lyrics)


class VisibilityRequest(RevisionRequest):
    visible: StrictBool


class VersionRead(Metadata):
    id: UUID
    version_no: int
    state: Literal["DRAFT", "PUBLISHED", "SUPERSEDED"]
    has_audio: bool
    has_cover: bool
    audio_sha256: str | None = None
    audio_layout: AudioLayout | None = None
    has_reference_audio: bool = False
    reference_audio_sha256: str | None = None
    duration_ms: int | None
    audio_size_bytes: int | None
    lyrics: Lyrics
    created_at: datetime
    updated_at: datetime
    published_at: datetime | None


class AdminDetail(Contract):
    song_id: UUID
    status: Literal["DRAFT", "PUBLISHED", "HIDDEN"]
    revision: int
    draft: VersionRead | None
    published: VersionRead | None
    created_at: datetime
    updated_at: datetime
    processing_summary: ProcessingSummary | None = None
    processing_review: ProcessingReviewRead = Field(default_factory=ProcessingReviewRead)


class AdminSongSummary(Contract):
    song_id: UUID
    status: Literal["DRAFT", "PUBLISHED", "HIDDEN"]
    revision: int
    title: str
    author: str
    min_grade: int
    max_grade: int
    duration_ms: int | None
    draft_version_id: UUID | None
    published_version_id: UUID | None
    has_audio: bool
    has_cover: bool
    cover_url: str | None = None
    created_at: datetime
    updated_at: datetime
    processing_summary: ProcessingSummary | None = None


class AdminList(Contract):
    items: list[AdminSongSummary]
    total: int
    limit: int
    offset: int


IssueCode = Literal[
    "TITLE_REQUIRED", "SOURCE_REQUIRED", "USAGE_REQUIRED", "AUDIO_REQUIRED",
    "LYRICS_REQUIRED", "TIMING_REQUIRED", "TIMING_INVALID", "TIMING_OVERLAP",
    "TIMING_OUT_OF_RANGE", "TIMING_AUDIO_MISMATCH", "MEDIA_UNAVAILABLE",
    "CONTENT_INVALID", "SYLLABLES_REQUIRED", "SYLLABLE_TEXT_MISMATCH",
    "PROCESSING_IN_PROGRESS", "PROCESSING_REVIEW_REQUIRED",
    "KARAOKE_DUPLICATE_AUDIO_SOURCES", "GUIDE_MEDIA_UNAVAILABLE", "GUIDE_TIMING_INVALID",
]


class ValidationIssue(Contract):
    code: IssueCode
    field: str
    line_id: UUID | None = None
    syllable_id: UUID | None = None


class ValidationRead(Contract):
    valid: bool
    revision: int
    draft_version_id: UUID
    issues: list[ValidationIssue]


class SongCard(Contract):
    song_id: UUID
    version_id: UUID
    title: str
    author: str
    min_grade: int
    max_grade: int
    duration_ms: int
    cover_url: str | None
    matched_difficult_words: list[str] = Field(default_factory=list)


class SongList(Contract):
    items: list[SongCard]
    total: int
    limit: int
    offset: int


class MelodyNoteRead(Contract):
    start_ms: int = Field(ge=0, le=MAX_DURATION_MS)
    end_ms: int = Field(gt=0, le=MAX_DURATION_MS)
    midi: float = Field(ge=24.0, le=108.0)
    hz: float = Field(gt=0.0, le=4000.0)
    confidence: float = Field(default=0.8, ge=0.0, le=1.0)
    voiced: bool = True
    syllable_id: str | None = None
    line_id: str | None = None
    text: str | None = None


class MelodyContourPointRead(Contract):
    time_ms: int = Field(ge=0, le=MAX_DURATION_MS)
    hz: float = Field(gt=0.0, le=4000.0)
    midi: float = Field(ge=24.0, le=108.0)
    confidence: float = Field(default=0.8, ge=0.0, le=1.0)


class MelodyProfileRead(Contract):
    melody_version: int = Field(default=1, ge=1)
    hop_ms: int = Field(default=40, ge=10, le=200)
    duration_ms: int = Field(ge=0, le=MAX_DURATION_MS)
    min_midi: float = Field(ge=24.0, le=108.0)
    max_midi: float = Field(ge=24.0, le=108.0)
    median_midi: float = Field(ge=24.0, le=108.0)
    bpm: float | None = Field(default=None, ge=30.0, le=240.0)
    notes: list[MelodyNoteRead] = Field(default_factory=list, max_length=1500)
    pitch_contour: list[MelodyContourPointRead] = Field(default_factory=list, max_length=3000)


class MelodyExtractResponse(Contract):
    song_id: UUID
    version_id: UUID
    source_audio: Literal["reference_audio", "audio"]
    melody_profile: MelodyProfileRead | None = None
    persisted: bool = False
    storage_ready: bool = True


class DraftPreview(Contract):
    song_id: UUID
    version_id: UUID
    revision: int
    title: str
    author: str
    duration_ms: int
    audio_url: str
    audio_role: AudioRole | None = None
    guide_url: str | None = None
    guide_duration_ms: int | None = None
    guide_unavailable: bool = False
    audio_url_expires_at: datetime
    cover_url: str | None
    lyrics: Lyrics
    melody_profile: MelodyProfileRead | None = None


class TimedLine(SyllableLine):
    start_ms: StrictInt = Field(ge=0, le=MAX_DURATION_MS)
    end_ms: StrictInt = Field(ge=0, le=MAX_DURATION_MS)


class TimedLyrics(Lyrics):
    lines: list[TimedLine] = Field(min_length=1, max_length=300)


class Playback(Contract):
    song_id: UUID
    version_id: UUID
    title: str
    author: str
    duration_ms: int
    audio_url: str
    audio_role: AudioRole | None = None
    guide_url: str | None = None
    guide_duration_ms: int | None = None
    guide_unavailable: bool = False
    audio_url_expires_at: datetime
    cover_url: str | None
    lyrics: TimedLyrics
    melody_profile: MelodyProfileRead | None = None
