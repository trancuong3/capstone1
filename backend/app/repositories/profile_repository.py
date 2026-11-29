"""Repository for the authenticated user's profile and linked child summaries."""

from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.database.role_cache import get_cached_profile_role, invalidate_cached_role
from app.models import ChildProfile, Profile


class ProfileRepository:
    """Read and persist profile rows through PostgreSQL ORM mappings."""

    def __init__(self, db: AsyncSession):
        self.db = db

    async def get_by_id(self, profile_id: UUID) -> Profile | None:
        result = await self.db.execute(
            select(Profile)
            .where(Profile.Id == profile_id)
            .options(selectinload(Profile.children))
        )
        return result.scalar_one_or_none()

    async def get_role(self, profile_id: UUID) -> str | None:
        """Return an actor's persisted application role for authorization."""
        return await get_cached_profile_role(self.db, profile_id)

    async def list_all_profiles(self) -> list[Profile]:
        """List profiles with children; the service restricts this to Admin users."""
        result = await self.db.execute(
            select(Profile).options(selectinload(Profile.children))
        )
        return result.scalars().unique().all()

    async def create_profile(
        self,
        role: str,
        display_name: str | None,
    ) -> Profile:
        profile = Profile(Role=role, DisplayName=display_name)
        self.db.add(profile)
        await self.db.commit()
        invalidate_cached_role(profile.Id)
        return await self.get_by_id(profile.Id)  # type: ignore[return-value]

    async def update_display_name(
        self,
        profile_id: UUID,
        display_name: str,
    ) -> Profile | None:
        profile = await self.get_by_id(profile_id)
        if profile is None:
            return None

        profile.DisplayName = display_name
        await self.db.commit()
        return await self.get_by_id(profile_id)

    async def update_contact_phone(
        self,
        profile_id: UUID,
        contact_phone: str | None,
    ) -> Profile | None:
        """Persist the parent's unverified contact number, never Auth phone."""
        profile = await self.get_by_id(profile_id)
        if profile is None:
            return None

        profile.ContactPhone = contact_phone
        await self.db.commit()
        return await self.get_by_id(profile_id)

    async def update_avatar_path(
        self,
        profile_id: UUID,
        avatar_path: str | None,
    ) -> Profile | None:
        profile = await self.get_by_id(profile_id)
        if profile is None:
            return None

        profile.AvatarPath = avatar_path
        try:
            await self.db.commit()
        except Exception:
            await self.db.rollback()
            raise
        return profile

    async def delete_by_id(self, profile_id: UUID) -> bool:
        profile = await self.get_by_id(profile_id)
        if profile is None:
            return False

        await self.db.delete(profile)
        await self.db.commit()
        invalidate_cached_role(profile_id)
        return True

    async def get_child_by_id_and_parent(
        self,
        child_id: UUID,
        parent_id: UUID,
    ) -> ChildProfile | None:
        result = await self.db.execute(
            select(ChildProfile).where(
                ChildProfile.Id == child_id,
                ChildProfile.ParentId == parent_id,
            )
        )
        return result.scalar_one_or_none()

    async def update_child(
        self,
        child: ChildProfile,
    ) -> ChildProfile:
        await self.db.commit()
        await self.db.refresh(child)
        return child