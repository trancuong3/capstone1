from pydantic import BaseModel, Field, ConfigDict, field_validator, model_validator
from typing import Optional, Dict, Any, List, Literal
from datetime import datetime
from uuid import UUID

# --- BOOK ---
class BookBase(BaseModel):
    Name: str | None = Field(default=None, max_length=250)
    Title: str = Field(..., min_length=1)
    Author: Optional[str] = None
    MinGrade: int = Field(..., ge=1, le=5)
    MaxGrade: int = Field(..., ge=1, le=5)
    LifecycleStatus: Literal["ACTIVE", "RETIRED"] = Field(
        ..., json_schema_extra={"example": "ACTIVE"}
    )

    @field_validator("Name")
    @classmethod
    def normalize_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        if not normalized:
            raise ValueError("Vui lòng nhập tên sách.")
        return normalized

    @field_validator("Title")
    @classmethod
    def normalize_title(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError("Title must not be blank")
        return normalized

    @model_validator(mode="after")
    def validate_grade_range(self):
        if self.MinGrade > self.MaxGrade:
            raise ValueError("MinGrade must be less than or equal to MaxGrade")
        return self

class BookCreate(BookBase):
    Name: str = Field(..., min_length=1, max_length=250)
    CreatedBy: Optional[UUID] = None

class BookResponse(BookBase):
    Id: UUID
    CreatedBy: Optional[UUID]
    CreatedAt: datetime
    model_config = ConfigDict(from_attributes=True)


class PublicBookResponse(BookBase):
    """Sanitized public catalog book DTO that omits internal admin creator UUIDs."""

    Id: UUID
    CreatedAt: datetime
    model_config = ConfigDict(from_attributes=True)

# --- BOOK PAGE ---
class BookPageBase(BaseModel):
    PageNumber: int = Field(..., gt=0)
    ImagePath: str
    Width: int
    Height: int
    FeaturePath: Optional[str] = None
    ProcessingMeta: Dict[str, Any] = Field(default_factory=dict)
    LifecycleStatus: str = Field(..., json_schema_extra={"example": "ACTIVE"})

class BookPageCreate(BookPageBase):
    BookId: UUID
    CurrentVerifiedRevisionId: Optional[UUID] = None

class BookPageResponse(BookPageBase):
    Id: UUID
    BookId: UUID
    CurrentVerifiedRevisionId: Optional[UUID]
    CreatedAt: datetime
    model_config = ConfigDict(from_attributes=True)

# --- PAGE REVISION ---
class PageRevisionBase(BaseModel):
    RevisionNo: str
    VerificationStatus: str
    VerifiedText: Optional[str] = None
    ContentHash: str
    ProcessingMeta: Dict[str, Any] = Field(default_factory=dict)

class PageRevisionCreate(PageRevisionBase):
    PageId: UUID
    VerifiedBy: Optional[UUID] = None
    VerifiedAt: Optional[datetime] = None

class PageRevisionResponse(PageRevisionBase):
    Id: UUID
    PageId: UUID
    VerifiedBy: Optional[UUID]
    VerifiedAt: Optional[datetime]
    CreatedAt: datetime
    model_config = ConfigDict(from_attributes=True)

# --- PAGE REVISION WORD ---
class PageRevisionWordBase(BaseModel):
    WordIndex: int
    LineIndex: int
    Text: str
    NormalizedText: str
    BoundingBox: Dict[str, Any]
    OCRConfidence: Optional[float] = Field(None, ge=0, le=1)

class PageRevisionWordCreate(PageRevisionWordBase):
    PageRevisionId: UUID

class PageRevisionWordResponse(PageRevisionWordBase):
    Id: UUID
    PageRevisionId: UUID
    model_config = ConfigDict(from_attributes=True)


# Read-only Parent DTOs. Legacy request/response contracts above stay unchanged.
from pydantic import AliasChoices


# Định nghĩa dữ liệu sách dùng cho thư viện, kết quả tìm kiếm và liên kết đến phiên đọc.
class CatalogBookResponse(BaseModel):
    id: UUID = Field(validation_alias=AliasChoices("id", "Id"))
    name: str | None = Field(default=None, validation_alias=AliasChoices("name", "Name"))
    title: str = Field(validation_alias=AliasChoices("title", "Title"))
    author: str | None = Field(validation_alias=AliasChoices("author", "Author"))
    min_grade: int = Field(ge=1, le=5, validation_alias=AliasChoices("min_grade", "MinGrade"))
    max_grade: int = Field(ge=1, le=5, validation_alias=AliasChoices("max_grade", "MaxGrade"))
    lifecycle_status: Literal["ACTIVE", "RETIRED"] = Field(
        validation_alias=AliasChoices("lifecycle_status", "LifecycleStatus")
    )
    visibility_scope: Literal["CATALOG", "PARENT_PRIVATE"] = Field(
        default="CATALOG",
        validation_alias=AliasChoices("visibility_scope", "VisibilityScope"),
    )
    cover_url: str | None = None
    cover_source_type: str | None = None
    model_config = ConfigDict(from_attributes=True)


# Trả metadata và trạng thái sách sau các thao tác tạo, sửa và đổi vòng đời trong kho quản trị.
class AdminBookMetadataResponse(BaseModel):
    """Admin metadata contract tolerates legacy values so invalid rows remain repairable."""

    id: UUID = Field(validation_alias=AliasChoices("id", "Id"))
    name: str | None = Field(default=None, validation_alias=AliasChoices("name", "Name"))
    title: str = Field(validation_alias=AliasChoices("title", "Title"))
    author: str | None = Field(validation_alias=AliasChoices("author", "Author"))
    min_grade: int = Field(validation_alias=AliasChoices("min_grade", "MinGrade"))
    max_grade: int = Field(validation_alias=AliasChoices("max_grade", "MaxGrade"))
    lifecycle_status: Literal["ACTIVE", "RETIRED"] = Field(
        validation_alias=AliasChoices("lifecycle_status", "LifecycleStatus")
    )
    visibility_scope: Literal["CATALOG", "PARENT_PRIVATE"] = Field(
        default="CATALOG",
        validation_alias=AliasChoices("visibility_scope", "VisibilityScope"),
    )
    cover_url: str | None = None
    cover_source_type: str | None = None
    model_config = ConfigDict(from_attributes=True)


class AdminCatalogBookDetailResponse(AdminBookMetadataResponse):
    """Admin-only book detail metadata; includes retired page numbers for safe numbering."""

    next_page_number: int = Field(ge=1)


# Chỉ chuyển các trường cần thiết cho trình xem trước một trang.
class CatalogPagePreviewResponse(BaseModel):
    page_id: UUID
    page_number: int = Field(gt=0)
    lifecycle_status: Literal["ACTIVE"]
    current_verified_revision_id: UUID
    preview_url: str
    tts_audio_url: str | None = None


# Gom thông tin sách với số liệu xử lý trang và trạng thái đủ điều kiện để phụ huynh mở.
class AdminCatalogBookResponse(BaseModel):
    book: AdminBookMetadataResponse
    page_count: int = Field(ge=0)
    processing_count: int = Field(ge=0)
    needs_review_count: int = Field(ge=0)
    verified_count: int = Field(ge=0)
    parent_catalog_eligible: bool


class AdminPageProcessingRead(BaseModel):
    page_id: UUID
    page_revision_id: UUID
    revision_no: int = Field(gt=0)
    verification_status: Literal["PROCESSING", "NEEDS_REVIEW", "VERIFIED"]
    lifecycle_status: Literal["ACTIVE", "RETIRED"]
    ocr_preview_metadata: dict[str, object]
    verified_at: datetime | None
    current_verified_revision_id: UUID | None


class AdminPageListRead(BaseModel):
    book_id: UUID
    page_number: int = Field(gt=0)
    processing: AdminPageProcessingRead
    text_preview: str | None = None


class AdminPageLifecycleRead(BaseModel):
    page_id: UUID
    book_id: UUID
    page_number: int = Field(gt=0)
    lifecycle_status: Literal["RETIRED"]


class AdminPageImageRead(BaseModel):
    page_id: UUID
    page_revision_id: UUID | None = None
    page_number: int = Field(gt=0)
    preview_url: str
    width: int = Field(gt=0)
    height: int = Field(gt=0)


class AdminRevisionSummaryRead(BaseModel):
    page_revision_id: UUID
    revision_no: int = Field(gt=0)
    verification_status: Literal["PROCESSING", "NEEDS_REVIEW", "VERIFIED"]
    created_at: datetime
    is_current_verified: bool


class AdminOcrWordEvidenceRead(BaseModel):
    contract: Literal[
        "dual_engine_agreement_v2",
        "hybrid_ocr_evidence_v3",
        "hybrid_ocr_evidence_v4",
        "tesseract_raw_word_score_v1",
        "ocr_calibrated_word_accuracy_v1",
    ]
    engine_outputs: dict[str, str | None] = Field(default_factory=dict)
    engine_statuses: dict[str, str] = Field(default_factory=dict)
    engine_errors: dict[str, str] = Field(default_factory=dict)
    paddle_token_index: int | None = Field(default=None, ge=0)
    vietocr_token_index: int | None = Field(default=None, ge=0)
    source_text: str | None = None
    alignment: str
    engine_agreement_score: float | None = Field(default=None, ge=0, le=1, allow_inf_nan=False)
    calibrated_word_accuracy: float | None = Field(default=None, ge=0, le=1, allow_inf_nan=False)
    verification_source: Literal["admin", "verified_revision"] | None = None
    reference_text: str | None = None
    reference_alignment: str | None = None
    selected_engine: Literal["paddleocr", "vietocr", "tesseract"] | None = None
    selection_reason: str | None = None
    bbox_quality: str | None = None
    crop_quality: str | None = None
    crop_evidence: dict[str, object] | None = None
    review_reason: str


class AdminRevisionWordRead(BaseModel):
    word_index: int = Field(ge=0)
    line_index: int = Field(ge=0)
    text: str
    normalized_text: str
    bbox: tuple[float, float, float, float]
    ocr_confidence: float | None = Field(ge=0, le=1, allow_inf_nan=False)
    review_color_group: Literal["green", "yellow", "red"] = "yellow"
    # Reported next to the text color and never folded into it: a correct word
    # stays green while its box may still need repair, and vice versa.
    geometry_quality: Literal["good", "weak", "invalid", "not_assessed"] = "not_assessed"
    punctuation_status: Literal[
        "correct", "incorrect", "uncertain", "consistent", "not_assessed"
    ] = "not_assessed"
    ocr_review_status: Literal[
        "matched",
        "suspect",
        "needs_review",
        "engine_agreement",
        "engine_disagreement",
        "reference_match",
        "confirmed_mismatch",
        "verified",
    ] = "needs_review"
    ocr_score_source: Literal[
        "tesseract_raw_word_score_v1",
        "dual_engine_consensus_v1",
        "paddle_line_score_v1",
        "ocr_calibrated_word_accuracy_v1",
    ] | None = None
    ocr_evidence: AdminOcrWordEvidenceRead | None = None


class AdminRevisionDetailRead(BaseModel):
    page_id: UUID
    page_revision_id: UUID
    revision_no: int = Field(gt=0)
    verification_status: Literal["PROCESSING", "NEEDS_REVIEW", "VERIFIED"]
    lifecycle_status: Literal["ACTIVE", "RETIRED"]
    original_ocr_text: str | None = None
    draft_text: str | None
    words: list[AdminRevisionWordRead]
    ocr_metadata: dict[str, object]
    created_at: datetime
    verified_at: datetime | None
    verified_by: UUID | None


class AdminDocumentPageResultRead(BaseModel):
    source_page: int = Field(ge=1, le=30)
    status: Literal["SUCCEEDED", "SKIPPED_EMPTY", "FAILED"]
    page_id: UUID | None = None
    page_number: int | None = Field(default=None, ge=1)
    revision: AdminRevisionDetailRead | None = None
    error_code: str | None = None
    error_message: str | None = None


class AdminDocumentUploadResponse(BaseModel):
    book_id: UUID
    file_name: str
    source_format: Literal["JPEG", "PNG", "WEBP", "BMP", "TIFF", "PDF", "DOCX"]
    total_source_pages: int = Field(ge=1, le=30)
    created_pages_count: int = Field(ge=0)
    skipped_empty_count: int = Field(ge=0)
    failed_pages_count: int = Field(ge=0)
    pages: list[AdminDocumentPageResultRead]
