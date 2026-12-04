import re

from pydantic import BaseModel, Field, ConfigDict, EmailStr, field_validator, model_validator
from typing import Optional, Dict, Any, List, Literal
from datetime import datetime
from uuid import UUID


# ==========================================
# 1. SCHEMAS CHO HỒ SƠ BÉ (CHILD PROFILE)
# ==========================================

# Dữ liệu tạo hồ sơ trẻ; ParentId lấy từ phiên đã xác thực ở server, không nhận quyền sở hữu do client gán.
class ChildProfileCreate(BaseModel):
    alias: str
    grade: int = Field(..., ge=1, le=5)
    settings: Dict[str, Any] = Field(default_factory=dict)

    @field_validator("alias")
    @classmethod
    def validate_alias(cls, value: str) -> str:
        value = value.strip()

        if not value:
            raise ValueError("alias must not be empty")

        return value


class ChildProfileResponse(BaseModel):
    id: UUID = Field(
        validation_alias="Id",
        serialization_alias="id",
    )

    parent_id: UUID = Field(
        validation_alias="ParentId",
        serialization_alias="parent_id",
    )

    alias: str = Field(
        validation_alias="Alias",
        serialization_alias="alias",
    )

    grade: int = Field(
        validation_alias="Grade",
        serialization_alias="grade",
    )

    settings: Dict[str, Any] = Field(
        validation_alias="Settings",
        serialization_alias="settings",
    )

    created_at: datetime = Field(
        validation_alias="CreatedAt",
        serialization_alias="created_at",
    )

    avatar_url: Optional[str] = None

    model_config = ConfigDict(
        from_attributes=True,
        populate_by_name=True,
    )


class ChildProfileUpdate(BaseModel):
    alias: str
    grade: int = Field(..., ge=1, le=5)

    @field_validator("alias")
    @classmethod
    def validate_alias(cls, value: str) -> str:
        value = value.strip()

        if not value:
            raise ValueError("alias must not be empty")

        return value


_KNOWN_MALE_VOICE_MARKERS = (
    "thien_minh",
    "quang_son",
    "thai_son",
    "neural2_d",
    "wavenet_b",
    "_male",
)
_KNOWN_FEMALE_VOICE_MARKERS = (
    "truc_ly",
    "ngoc_linh",
    "ngoc_tran",
    "thuc_doan",
    "my_duyen",
    "neural2_a",
    "wavenet_c",
    "_female",
)


class ChildVoicePreferencesUpdate(BaseModel):
    """Strict validated AI teacher voice preferences persisted in childprofiles.settings."""

    voice_id: str = Field(..., min_length=1, max_length=100, pattern=r"^[A-Za-z0-9_-]{1,100}$")
    gender: Literal["female", "male"]
    region: Literal["north", "central", "south"]
    speed: float = Field(default=0.9, ge=0.7, le=1.2)
    updated_at: Optional[int] = Field(default=None, ge=0)

    model_config = ConfigDict(extra="forbid")

    @field_validator("speed")
    @classmethod
    def normalize_speed(cls, value: float) -> float:
        return round(float(value), 2)

    @model_validator(mode="after")
    def validate_voice_gender_consistency(self):
        lower = self.voice_id.lower()
        is_known_male = any(marker in lower for marker in _KNOWN_MALE_VOICE_MARKERS)
        is_known_female = any(marker in lower for marker in _KNOWN_FEMALE_VOICE_MARKERS)
        if is_known_male and self.gender != "male":
            raise ValueError("voice_id gender conflicts with gender='female'")
        if is_known_female and self.gender != "female":
            raise ValueError("voice_id gender conflicts with gender='male'")
        return self


# ==========================================
# 2. SCHEMAS CHO PHỤ HUYNH (PROFILE)
# ==========================================

class ProfileBase(BaseModel):
    Role: str
    DisplayName: Optional[str] = None


class ProfileCreate(ProfileBase):
    pass


# Dùng cho PUT (Cập nhật toàn bộ hồ sơ)
# Hợp đồng cũ còn chứa Role kế thừa; luồng cập nhật hiện tại chỉ sử dụng displayname.
# Service cập nhật hồ sơ của chủ tài khoản không thay đổi quyền truy cập.
class ProfileUpdate(ProfileBase):
    displayname: str


# ==========================================
# 3. RESPONSE CHO CURRENT PARENT PROFILE
# ==========================================

class ParentProfileChildResponse(BaseModel):
    """Safe child summary exposed on the authenticated parent's profile page."""

    id: UUID
    alias: str
    grade: int = Field(ge=1, le=5)
    created_at: datetime
    avatar_url: Optional[str] = None

    model_config = ConfigDict(extra="forbid")


class ContactPhoneUpdateRequest(BaseModel):
    """Request to change only the current user's unverified contact phone."""

    contact_phone: Optional[str] = Field(default=..., min_length=9, max_length=16)

    @field_validator("contact_phone")
    @classmethod
    def validate_contact_phone(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        if not re.fullmatch(r"\+[1-9]\d{7,14}", normalized):
            raise ValueError(
                "contact_phone must be in international E.164 format"
            )
        return normalized

    model_config = ConfigDict(extra="forbid")


class ParentProfileResponse(BaseModel):
    id: UUID = Field(
        validation_alias="Id",
        serialization_alias="id",
    )

    display_name: Optional[str] = Field(
        default=None,
        validation_alias="DisplayName",
        serialization_alias="display_name",
    )

    role: str = Field(
        validation_alias="Role",
        serialization_alias="role",
    )

    created_at: datetime = Field(
        validation_alias="CreatedAt",
        serialization_alias="created_at",
    )

    # Email and verification state come from Supabase Auth.
    # The contact phone is stored separately on public.profiles and is unverified.
    email: Optional[str] = None
    contact_phone: Optional[str] = None
    pending_email: Optional[str] = None
    email_verified: Optional[bool] = None
    contact_info_status: Literal[
        "available", "not_configured", "user_not_found", "lookup_failed"
    ] = "lookup_failed"
    avatar_url: Optional[str] = None
    children: List[ParentProfileChildResponse] = Field(default_factory=list)

    model_config = ConfigDict(
        from_attributes=True,
        populate_by_name=True,
        extra="forbid",
    )


class ProfileResponse(ProfileBase):
    Id: UUID
    CreatedAt: datetime

    children: List[ChildProfileResponse] = Field(
        default_factory=list
    )

    model_config = ConfigDict(from_attributes=True)


# ==========================================
# 4. RESPONSE CHO DASHBOARD SUMMARY (CONSOLIDATED)
# ==========================================

class DashboardProfileSummary(BaseModel):
    """Lightweight parent summary without external Supabase Auth contact lookup."""

    id: UUID
    display_name: Optional[str] = None
    role: str
    created_at: datetime
    contact_phone: Optional[str] = None
    avatar_url: Optional[str] = None

    model_config = ConfigDict(extra="forbid")


class DashboardLatestSessionSummary(BaseModel):
    """Latest reading session + book title per child for instant FamilyReadingDesk hydration."""

    session_id: UUID
    child_id: UUID
    book_id: UUID
    book_title: str
    state: str
    started_at: datetime
    ended_at: Optional[datetime] = None
    duration_ms: Optional[int] = Field(default=None, ge=0)
    resumable: bool

    model_config = ConfigDict(extra="forbid")


class DashboardSummaryResponse(BaseModel):
    """Consolidated dashboard payload eliminating N+1 avatar signing and serial session/book calls."""

    profile: DashboardProfileSummary
    children: List[ChildProfileResponse] = Field(default_factory=list)
    latest_sessions_by_child: Dict[str, DashboardLatestSessionSummary] = Field(
        default_factory=dict
    )

    model_config = ConfigDict(extra="forbid")


# =========================================================
# ADMIN: PARENT CRUD REQUEST SCHEMAS
# =========================================================

# Thông tin mời phụ huynh được chuẩn hóa trước khi service xác nhận quyền admin và gọi Auth.
class AdminParentCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    display_name: str = Field(min_length=1, max_length=120)
    email: EmailStr
    phone: Optional[str] = Field(default=None, max_length=30)

    @field_validator("display_name")
    @classmethod
    def normalize_display_name(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("display_name must not be empty")
        return value

    @field_validator("email")
    @classmethod
    def normalize_email(cls, value: EmailStr) -> str:
        return str(value).strip().lower()

    @field_validator("phone")
    @classmethod
    def normalize_phone(cls, value: Optional[str]) -> Optional[str]:
        if value is None or not value.strip():
            return None
        value = value.strip()
        import re
        if not re.fullmatch(r"\+?[0-9][0-9\s().-]{5,24}", value):
            raise ValueError("phone format is invalid")
        return value


# Bản cập nhật có giới hạn trường cho luồng quản trị phụ huynh.
class AdminParentUpdateRequest(BaseModel):
    display_name: Optional[str] = Field(default=None, min_length=1, max_length=120)
    email: Optional[EmailStr] = None
    phone: Optional[str] = Field(default=None, max_length=30)

    model_config = ConfigDict(extra="forbid")

    @model_validator(mode="after")
    def validate_patch(self):
        if not self.model_fields_set:
            raise ValueError("At least one field must be supplied")
        if "display_name" in self.model_fields_set:
            if self.display_name is None or not self.display_name.strip():
                raise ValueError("display_name must not be empty")
            self.display_name = self.display_name.strip()
        if "email" in self.model_fields_set:
            if self.email is None:
                raise ValueError("email cannot be null")
            self.email = str(self.email).strip().lower()
        if "phone" in self.model_fields_set:
            if self.phone is None:
                raise ValueError("phone cannot be null; omit it to leave unchanged")
            self.phone = self.phone.strip()
            import re
            if not re.fullmatch(r"\+?[0-9][0-9\s().-]{5,24}", self.phone):
                raise ValueError("phone format is invalid")
        return self


class AdminParentListItem(BaseModel):
    id: UUID
    display_name: Optional[str] = None
    created_at: datetime
    children_count: int = Field(ge=0)


class AdminParentListResponse(BaseModel):
    items: List[AdminParentListItem]
    total: int = Field(ge=0)
    limit: int = Field(ge=1, le=100)
    offset: int = Field(ge=0)


class AdminParentSoftDeleteResponse(BaseModel):
    id: UUID
    active: Literal[0]


# =========================================================
# ADMIN: READ-ONLY PARENT DETAIL
# =========================================================

class AdminParentDetailChild(BaseModel):
    id: UUID
    alias: str
    grade: int = Field(ge=1, le=5)
    created_at: datetime


class AdminParentDetailResponse(BaseModel):
    id: UUID
    display_name: Optional[str] = None
    email: Optional[str] = None
    phone: Optional[str] = None
    created_at: datetime
    children: List[AdminParentDetailChild] = Field(default_factory=list)
    contact_info_status: Literal["available", "not_configured", "user_not_found", "lookup_failed"] = Field(
        description="Normalized status of the server-side Supabase Auth lookup."
    )

    model_config = ConfigDict(extra="forbid")
