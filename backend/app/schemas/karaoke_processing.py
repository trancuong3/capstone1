"""Strict, admin-only automatic karaoke contracts. No Storage paths are public."""
from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import Field, StrictBool, model_validator

from app.schemas.karaoke import Contract, DraftRequest, Lyrics
from app.schemas.karaoke_processing_types import (
    ProcessingMode, ProcessingStage, ProcessingStatus, QualityFlag,
    ProcessingReviewRead, ProcessingSummary, RetryPolicy, SafeError, SourceKind,
)

# Yêu cầu tạo job gắn với bản nháp/revision, chế độ audio và khóa idempotency.
class ProcessingStart(DraftRequest):
    idempotency_key: UUID
    mode: ProcessingMode = "VOCAL_TRACK"
    source_kind: SourceKind = "DRAFT_AUDIO"


# Ý định thử lại có khóa riêng và xác nhận trường hợp thao tác ngoài có thể đã tính phí.
class ProcessingRetry(DraftRequest):
    idempotency_key: UUID
    acknowledge_possible_charge: StrictBool = False


class ProcessingCancel(Contract):
    draft_version_id: UUID


# Xác nhận đã nghe và các cảnh báo đã kiểm tra cho fingerprint cụ thể của bản hiện tại.
class ProcessingReview(DraftRequest):
    content_fingerprint: str = Field(pattern=r"^[0-9a-f]{64}$")
    confirmed_listened: StrictBool
    acknowledged_flag_ids: list[UUID] = Field(default_factory=list, max_length=301)

    @model_validator(mode="after")
    def unique_acknowledgments(self):
        if len(set(self.acknowledged_flag_ids)) != len(self.acknowledged_flag_ids):
            raise ValueError("Duplicate flag IDs")
        return self


class ProcessingLimits(Contract):
    max_audio_bytes: int
    max_duration_ms: int
    max_lyric_lines: int = 300
    max_lyric_characters: int = 50000


class ProcessingCapabilities(Contract):
    enabled: bool
    configured: bool
    supported_modes: list[ProcessingMode]
    unavailable_reason: Literal["DISABLED", "PROVIDER_NOT_CONFIGURED"] | None
    limits: ProcessingLimits
    queue_warning_after_seconds: int


# Dữ liệu job trả UI, giới hạn thông tin trạng thái/lỗi an toàn và kết quả xử lý.
class JobRead(Contract):
    id: UUID
    song_id: UUID
    draft_version_id: UUID
    base_revision: int = Field(gt=0)
    mode: ProcessingMode
    source_kind: SourceKind
    status: ProcessingStatus
    stage: ProcessingStage
    progress_pct: float = Field(default=0.0, ge=0.0, le=100.0)
    input_fingerprint: str = Field(pattern=r"^[0-9a-f]{64}$")
    created_at: datetime
    updated_at: datetime
    finished_at: datetime | None = None
    applied_at: datetime | None = None
    applied_revision: int | None = None
    safe_error_code: SafeError | None = None
    retry_policy: RetryPolicy
    # Màn hình chỉ bật thao tác áp dụng khi máy chủ còn cho phép với nháp hiện tại, kể cả khi
    # tiến độ đã đạt 100%.
    can_apply: bool
    quality_flags: list[QualityFlag] = Field(default_factory=list, max_length=301)


class JobList(Contract):
    items: list[JobRead]
    total: int
    limit: int
    offset: int


# Nguồn nghe thử sản phẩm job trước bước áp dụng vào bản nháp.
class ProcessingPreview(Contract):
    job_id: UUID
    song_id: UUID
    draft_version_id: UUID
    base_revision: int
    input_fingerprint: str
    title: str
    author: str
    duration_ms: int
    audio_url: str
    audio_url_expires_at: datetime
    cover_url: str | None
    reference_audio_url: str | None
    reference_audio_url_expires_at: datetime | None
    lyrics: Lyrics
    quality_flags: list[QualityFlag]


class DraftReferencePreview(Contract):
    song_id: UUID
    draft_version_id: UUID
    revision: int
    content_fingerprint: str
    reference_audio_url: str
    reference_audio_url_expires_at: datetime
