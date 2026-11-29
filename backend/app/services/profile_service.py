"""Business orchestration for the authenticated user's profile."""

import logging
from typing import Any
from uuid import UUID

from app.database.config import SUPABASE_AVATAR_BUCKET
from app.providers.supabase_auth_contact_provider import SupabaseAuthContactProvider
from app.repositories.profile_repository import ProfileRepository
from app.schemas.profile import ChildProfileResponse, ChildVoiceSettingsUpdate
from app.services.storage_service import create_signed_image_url

logger = logging.getLogger(__name__)

CONTACT_INFO_STATUSES = {
    "available",
    "not_configured",
    "user_not_found",
    "lookup_failed",
}


class ProfileNotFoundError(Exception):
    """Raised when the requested profile does not exist."""


class ProfileAccessDeniedError(Exception):
    """Raised when an actor does not have permission for a profile operation."""


def _safe_avatar_url(path: object, expected_prefix: str) -> str | None:
    if not isinstance(path, str) or not path:
        return None
    if (
        not path.startswith(expected_prefix)
        or ".." in path
        or path.startswith(("http://", "https://"))
    ):
        return None
    return create_signed_image_url(path, bucket_name=SUPABASE_AVATAR_BUCKET)


def _ensure_active_profile(profile: Any) -> None:
    active_val = getattr(profile, "Active", 1)
    if active_val == 0 or active_val is False:
        raise ProfileAccessDeniedError()


class ProfileService:
    """Apply profile authorization and coordinate PostgreSQL with Supabase Auth."""

    def __init__(
        self,
        repository: ProfileRepository,
        auth_contact_provider: SupabaseAuthContactProvider | None = None,
    ):
        self.repository = repository
        self.auth_contact_provider = (
            auth_contact_provider or SupabaseAuthContactProvider()
        )

    async def require_admin(self, actor_id: UUID) -> None:
        """Allow legacy all-profile operations only for authenticated Admin users."""
        if await self.repository.get_role(actor_id) != "admin":
            raise ProfileAccessDeniedError()

    async def list_profiles_for_admin(self, actor_id: UUID):
        await self.require_admin(actor_id)
        return await self.repository.list_all_profiles()

    async def create_profile_for_admin(
        self,
        actor_id: UUID,
        role: str,
        display_name: str | None,
    ):
        await self.require_admin(actor_id)
        return await self.repository.create_profile(role, display_name)

    async def get_profile_for_owner(
        self,
        actor_id: UUID,
        profile_id: UUID,
    ):
        if actor_id != profile_id:
            raise ProfileAccessDeniedError()
        profile = await self.repository.get_by_id(profile_id)
        if profile is None:
            raise ProfileNotFoundError()
        _ensure_active_profile(profile)
        return profile

    async def update_profile_for_owner(
        self,
        actor_id: UUID,
        profile_id: UUID,
        display_name: str,
    ):
        if actor_id != profile_id:
            raise ProfileAccessDeniedError()
        existing = await self.repository.get_by_id(profile_id)
        if existing is None:
            raise ProfileNotFoundError()
        _ensure_active_profile(existing)
        profile = await self.repository.update_display_name(
            profile_id,
            display_name,
        )
        if profile is None:
            raise ProfileNotFoundError()
        return profile

    async def delete_profile_for_admin(
        self,
        actor_id: UUID,
        profile_id: UUID,
    ) -> None:
        await self.require_admin(actor_id)
        deleted = await self.repository.delete_by_id(profile_id)
        if not deleted:
            raise ProfileNotFoundError()

    async def update_contact_phone_for_owner(
        self,
        parent_id: UUID,
        contact_phone: str | None,
    ) -> dict[str, Any]:
        """Update the authenticated profile's contact number without Auth OTP."""
        existing = await self.repository.get_by_id(parent_id)
        if existing is None:
            raise ProfileNotFoundError()
        _ensure_active_profile(existing)
        profile = await self.repository.update_contact_phone(
            parent_id,
            contact_phone,
        )
        if profile is None:
            raise ProfileNotFoundError()
        return await self.get_current_profile(parent_id)

    async def get_current_profile(self, parent_id: UUID) -> dict[str, Any]:
        profile = await self.repository.get_by_id(parent_id)
        if profile is None:
            raise ProfileNotFoundError()
        _ensure_active_profile(profile)

        try:
            contact = await self.auth_contact_provider.get_contact_info(parent_id)
        except Exception as error:
            # Never log provider messages because they may include private values.
            logger.warning(
                "Profile contact lookup failed (exception_type=%s)",
                type(error).__name__,
            )
            contact = {
                "email": None,
                "phone": None,
                "email_verified": None,
                "phone_verified": None,
                "contact_info_status": "lookup_failed",
            }

        status_value = contact.get("contact_info_status")
        if status_value not in CONTACT_INFO_STATUSES:
            status_value = "lookup_failed"

        email_value = contact.get("email")
        email = email_value.strip() or None if isinstance(email_value, str) else None
        contact_phone_value = getattr(profile, "ContactPhone", None)
        contact_phone = (
            contact_phone_value.strip() or None
            if isinstance(contact_phone_value, str)
            else None
        )
        pending_email_value = contact.get("pending_email")
        pending_email = (
            pending_email_value.strip() or None
            if isinstance(pending_email_value, str)
            else None
        )

        email_verified_value = contact.get("email_verified")
        email_verified = (
            email_verified_value
            if isinstance(email_verified_value, bool) and status_value == "available"
            else None
        )

        children = sorted(
            profile.children,
            key=lambda child: (child.CreatedAt, str(child.Id)),
            reverse=True,
        )
        avatar_path = getattr(profile, "AvatarPath", None)

        return {
            "id": profile.Id,
            "display_name": profile.DisplayName,
            "role": profile.Role,
            "created_at": profile.CreatedAt,
            "email": email,
            "contact_phone": contact_phone,
            "pending_email": pending_email,
            "email_verified": email_verified,
            "contact_info_status": status_value,
            "avatar_url": _safe_avatar_url(
                avatar_path, f"profiles/{profile.Id}/avatar/"
            ),
            # Deliberately expose only a small display-safe child summary.
            # Settings JSON and reading/event data stay out of the profile response.
            "children": [
                {
                    "id": child.Id,
                    "alias": child.Alias,
                    "grade": child.Grade,
                    "created_at": child.CreatedAt,
                    "avatar_url": _safe_avatar_url(
                        getattr(child, "AvatarPath", None),
                        f"children/{child.Id}/avatar/",
                    ),
                }
                for child in children
            ],
        }

    async def update_child_voice_settings(
        self,
        child_id: UUID,
        parent_id: UUID,
        data: ChildVoiceSettingsUpdate,
    ) -> ChildProfileResponse:
        child = await self.repository.get_child_by_id_and_parent(
            child_id,
            parent_id,
        )
        if child is None:
            raise ProfileNotFoundError()

        patch = data.model_dump(exclude_unset=True)
        if patch:
            current_settings = (
                dict(child.Settings) if isinstance(child.Settings, dict) else {}
            )
            raw_existing_voice = current_settings.get("voice")
            existing_voice = (
                dict(raw_existing_voice)
                if isinstance(raw_existing_voice, dict)
                else {}
            )
            current_settings["voice"] = {**existing_voice, **patch}
            child.Settings = current_settings
            child = await self.repository.update_child(child)

        return ChildProfileResponse(
            id=child.Id,
            parent_id=child.ParentId,
            alias=child.Alias,
            grade=child.Grade,
            settings=dict(child.Settings) if isinstance(child.Settings, dict) else {},
            created_at=child.CreatedAt,
            avatar_url=_safe_avatar_url(
                getattr(child, "AvatarPath", None),
                f"children/{child.Id}/avatar/",
            ),
        )
