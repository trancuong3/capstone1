import inspect
from typing import List
from uuid import UUID

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile, status
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.exc import InterfaceError, OperationalError, SQLAlchemyError
from sqlalchemy import select

from app.api.deps import (
    get_current_parent_id,
    get_db,
    require_active_profile_id,
    require_parent_id,
)
from app.models import ChildProfile, Profile
from app.repositories.profile_repository import ProfileRepository
from app.services.profile_service import (
    ProfileAccessDeniedError,
    ProfileNotFoundError,
    ProfileService,
    batch_sign_avatar_paths,
)
from app.schemas.profile import (
    ChildVoicePreferencesUpdate,
    ContactPhoneUpdateRequest,
    DashboardSummaryResponse,
    AdminParentListResponse,
    AdminParentDetailResponse,
    AdminParentUpdateRequest,
    AdminParentSoftDeleteResponse,
)
from app.repositories.admin_parent_repository import AdminParentRepository
from app.services.admin_parent_service import (
    AdminParentAccessDeniedError,
    AdminParentNotFoundError,
    AdminParentConflictError,
    AdminParentProviderUnavailableError,
    AdminParentProviderOperationError,
    AdminParentConsistencyError,
    AdminParentService,
)
from app.schemas import (
    ProfileResponse,
    ProfileCreate,
    ParentProfileResponse,
    ChildProfileResponse,
    ChildProfileCreate,
    ChildProfileUpdate,
    ProfileUpdate,
)
from app.services.avatar_service import (
    MAX_AVATAR_BYTES,
    AvatarFileValidationError,
    AvatarResourceNotFoundError,
    AvatarService,
)

# =========================================================
# ERRORS
# =========================================================

class ChildProfileNotFoundError(Exception):
    """
    Child profile không tồn tại hoặc không thuộc
    parent hiện tại.
    """
    pass


# =========================================================
# CHILD PROFILE REPOSITORY
# =========================================================

class ChildProfileRepository:
    """
    Repository chịu trách nhiệm truy cập Database
    cho Child Profile.

    Không chứa business logic.
    """

    def __init__(self, db: AsyncSession):
        self.db = db

    async def list_by_parent(self, parent_id: UUID):
        result = await self.db.execute(
            select(ChildProfile)
            .join(Profile, Profile.Id == ChildProfile.ParentId)
            .where(
                ChildProfile.ParentId == parent_id,
                Profile.Active == 1,
                Profile.Role == "parent",
            )
            .order_by(
                ChildProfile.CreatedAt.desc()
            )
        )

        return result.scalars().all()

    # Lọc đồng thời ID trẻ và ParentId ở truy vấn để không lấy hồ sơ trẻ thuộc tài khoản khác.
    async def get_by_id_and_parent(
        self,
        child_id: UUID,
        parent_id: UUID,
        *,
        for_voice_update: bool = False,
    ):
        statement = (
            select(ChildProfile)
            .join(Profile, Profile.Id == ChildProfile.ParentId)
            .where(
                ChildProfile.Id == child_id,
                ChildProfile.ParentId == parent_id,
                Profile.Active == 1,
                Profile.Role == "parent",
            )
        )
        if for_voice_update:
            # A second PATCH can arrive before the first commits. Re-read the locked
            # row, including other settings, even if it was loaded earlier in this session.
            statement = statement.with_for_update(of=ChildProfile).execution_options(
                populate_existing=True
            )
        result = await self.db.execute(statement)

        return result.scalar_one_or_none()

    async def create(
        self,
        child: ChildProfile,
    ):
        self.db.add(child)

        await self.db.commit()
        await self.db.refresh(child)

        return child

    async def update(
        self,
        child: ChildProfile,
    ):
        await self.db.commit()
        await self.db.refresh(child)

        return child

    async def update_avatar_path(
        self,
        child_id: UUID,
        parent_id: UUID,
        avatar_path: str | None,
    ):
        child = await self.get_by_id_and_parent(child_id, parent_id)
        if child is None:
            return None

        child.AvatarPath = avatar_path
        try:
            await self.db.commit()
        except Exception:
            await self.db.rollback()
            raise
        return child

    async def update_voice_preferences(
        self,
        child_id: UUID,
        parent_id: UUID,
        voice_preferences: dict,
    ):
        child = await self.get_by_id_and_parent(child_id, parent_id, for_voice_update=True)
        if child is None:
            return None

        next_settings = dict(child.Settings or {})
        existing_vp = next_settings.get("voice_preferences")
        incoming_updated_at = voice_preferences.get("updated_at")
        existing_updated_at = (
            existing_vp.get("updated_at") if isinstance(existing_vp, dict) else None
        )
        if (
            isinstance(incoming_updated_at, (int, float))
            and not isinstance(incoming_updated_at, bool)
            and isinstance(existing_updated_at, (int, float))
            and not isinstance(existing_updated_at, bool)
            and existing_updated_at > 0
            and int(existing_updated_at) >= int(incoming_updated_at)
        ):
            # Only a strictly newer choice can replace a versioned preference.
            # Release the lock even on retries, before signing the avatar URL.
            try:
                await self.db.commit()
            except Exception:
                await self.db.rollback()
                raise
            return child

        next_settings["voice_preferences"] = dict(voice_preferences)
        child.Settings = next_settings
        try:
            await self.db.commit()
            await self.db.refresh(child)
        except Exception:
            await self.db.rollback()
            raise
        return child

    async def delete(
        self,
        child: ChildProfile,
    ):
        from app.repositories.word_illustration_repository import WordIllustrationRepository
        from app.services.games.word_illustration_service import remove_discarded

        records = []
        if isinstance(self.db, AsyncSession):
            records = await WordIllustrationRepository(self.db).discard_for_profile(child.ParentId, child.Id)
        await self.db.delete(child)
        await self.db.commit()
        await remove_discarded(records)


# =========================================================
# CHILD PROFILE SERVICE
# =========================================================

# Nghiệp vụ hồ sơ trẻ sau bước xác thực parent của router; dữ liệu trả về được chuẩn hóa và giới hạn theo chủ sở hữu.
class ChildProfileService:
    """
    Service xử lý business logic cho Child Profile.

    Service không truy cập Database trực tiếp.
    """

    def __init__(
        self,
        repository: ChildProfileRepository,
    ):
        self.repository = repository

    @staticmethod
    def _safe_avatar_path(child: ChildProfile) -> str | None:
        avatar_path = getattr(child, "AvatarPath", None)
        expected_prefix = f"children/{child.Id}/avatar/"
        if (
            isinstance(avatar_path, str)
            and avatar_path.startswith(expected_prefix)
            and ".." not in avatar_path
            and not avatar_path.startswith(("http://", "https://"))
        ):
            return avatar_path
        return None

    @staticmethod
    async def _response(
        child: ChildProfile,
        *,
        avatar_url: str | None = None,
        use_prebuilt_url: bool = False,
    ) -> dict:
        if not use_prebuilt_url:
            safe_path = ChildProfileService._safe_avatar_path(child)
            if safe_path:
                signed_map = await batch_sign_avatar_paths([safe_path])
                avatar_url = signed_map.get(safe_path)
            else:
                avatar_url = None
        return {
            "id": child.Id,
            "parent_id": child.ParentId,
            "alias": child.Alias,
            "grade": child.Grade,
            "settings": child.Settings,
            "created_at": child.CreatedAt,
            "avatar_url": avatar_url,
        }

    async def _serialize_children_batched(self, children: list[ChildProfile]) -> list[dict]:
        snapshots = [
            {
                "id": child.Id,
                "parent_id": child.ParentId,
                "alias": child.Alias,
                "grade": child.Grade,
                "settings": child.Settings,
                "created_at": child.CreatedAt,
                "safe_path": self._safe_avatar_path(child),
            }
            for child in children
        ]
        paths_to_sign = [
            item["safe_path"] for item in snapshots if item["safe_path"] is not None
        ]
        if paths_to_sign:
            repo_db = getattr(self.repository, "db", None)
            rollback = getattr(repo_db, "rollback", None)
            if callable(rollback):
                try:
                    result = rollback()
                    if inspect.isawaitable(result):
                        await result
                except Exception:
                    pass
            signed_map = await batch_sign_avatar_paths(paths_to_sign)
        else:
            signed_map = {}
        return [
            {
                "id": item["id"],
                "parent_id": item["parent_id"],
                "alias": item["alias"],
                "grade": item["grade"],
                "settings": item["settings"],
                "created_at": item["created_at"],
                "avatar_url": (
                    signed_map.get(item["safe_path"]) if item["safe_path"] else None
                ),
            }
            for item in snapshots
        ]

    async def list_children(
        self,
        parent_id: UUID,
    ):
        children = list(await self.repository.list_by_parent(parent_id))
        return await self._serialize_children_batched(children)

    async def create_child(
        self,
        parent_id: UUID,
        child_in: ChildProfileCreate,
    ):
        # Tạo hồ sơ học sau khi phụ huynh đã có tài khoản. Mã chủ hồ sơ lấy từ phiên đã xác
        # minh, còn biệt danh và lớp đến từ biểu mẫu.
        child = ChildProfile(
            ParentId=parent_id,
            Alias=child_in.alias,
            Grade=child_in.grade,
            Settings=child_in.settings,
        )

        created = await self.repository.create(child)
        return (await self._serialize_children_batched([created]))[0]

    async def get_child(
        self,
        child_id: UUID,
        parent_id: UUID,
    ):
        # Tìm đồng thời theo bé và người sở hữu. Liên kết cũ hoặc mã bé của tài khoản khác không
        # được trả về hồ sơ.
        child = await self.repository.get_by_id_and_parent(
            child_id,
            parent_id,
        )

        if child is None:
            raise ChildProfileNotFoundError()

        return (await self._serialize_children_batched([child]))[0]

    async def update_child(
        self,
        child_id: UUID,
        parent_id: UUID,
        data: ChildProfileUpdate,
    ):
        child = await self.repository.get_by_id_and_parent(
            child_id,
            parent_id,
        )

        if child is None:
            raise ChildProfileNotFoundError()

        child.Alias = data.alias
        child.Grade = data.grade

        updated = await self.repository.update(child)
        return (await self._serialize_children_batched([updated]))[0]

    async def update_child_voice_preferences(
        self,
        child_id: UUID,
        parent_id: UUID,
        data: ChildVoicePreferencesUpdate,
    ):
        import time as _time

        payload = {
            "voice_id": data.voice_id,
            "gender": data.gender,
            "region": data.region,
            "speed": data.speed,
            "updated_at": data.updated_at if data.updated_at is not None else int(_time.time() * 1000),
        }
        updated = await self.repository.update_voice_preferences(
            child_id,
            parent_id,
            payload,
        )
        if updated is None:
            raise ChildProfileNotFoundError()
        return (await self._serialize_children_batched([updated]))[0]

    async def delete_child(
        self,
        child_id: UUID,
        parent_id: UUID,
    ):
        child = await self.repository.get_by_id_and_parent(
            child_id,
            parent_id,
        )

        if child is None:
            raise ChildProfileNotFoundError()

        await self.repository.delete(
            child
        )


# =========================================================
# ROUTER
# =========================================================

router = APIRouter()


# =========================================================
# CHILD PROFILE APIs
# =========================================================

# Liệt kê các trẻ thuộc phụ huynh đã xác thực; không dùng ParentId từ tham số do client tự gán.
@router.get(
    "/children",
    response_model=List[ChildProfileResponse],
)
async def get_all_children(
    db: AsyncSession = Depends(get_db),
    current_parent_id: UUID = Depends(
        require_parent_id
    ),
):
    """
    Lấy danh sách tất cả child của parent hiện tại.
    """

    repository = ChildProfileRepository(db)
    service = ChildProfileService(repository)

    return await service.list_children(
        current_parent_id
    )


# Tạo hồ sơ trẻ gắn với ID phụ huynh từ dependency xác thực.
@router.post(
    "/children",
    response_model=ChildProfileResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_child(
    child_in: ChildProfileCreate,
    db: AsyncSession = Depends(get_db),
    current_parent_id: UUID = Depends(
        require_parent_id
    ),
):
    """
    Tạo Child Profile cho authenticated parent.
    """

    repository = ChildProfileRepository(db)
    service = ChildProfileService(repository)

    return await service.create_child(
        current_parent_id,
        child_in,
    )


# Đọc một trẻ qua truy vấn có kiểm tra quyền sở hữu của phụ huynh.
@router.get(
    "/children/{child_id}",
    response_model=ChildProfileResponse,
)
async def get_child(
    child_id: UUID,
    db: AsyncSession = Depends(get_db),
    current_parent_id: UUID = Depends(
        require_parent_id
    ),
):
    """
    Lấy một Child Profile thuộc parent hiện tại.
    """

    repository = ChildProfileRepository(db)
    service = ChildProfileService(repository)

    try:
        return await service.get_child(
            child_id,
            current_parent_id,
        )

    except ChildProfileNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "code": "RESOURCE_NOT_FOUND",
                "message": "Child profile not found",
            },
        )


# Cập nhật hồ sơ trẻ sau khi xác nhận trẻ thuộc tài khoản hiện tại.
@router.put(
    "/children/{child_id}",
    response_model=ChildProfileResponse,
)
async def update_child(
    child_id: UUID,
    child_in: ChildProfileUpdate,
    db: AsyncSession = Depends(get_db),
    current_parent_id: UUID = Depends(
        require_parent_id
    ),
):
    """
    Cập nhật Child Profile thuộc parent hiện tại.
    """

    repository = ChildProfileRepository(db)
    service = ChildProfileService(repository)

    try:
        return await service.update_child(
            child_id,
            current_parent_id,
            child_in,
        )

    except ChildProfileNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "code": "RESOURCE_NOT_FOUND",
                "message": "Child profile not found",
            },
        )


# Lưu lựa chọn giọng của đúng trẻ để các luồng đọc/hát dùng lại cấu hình đã chọn.
@router.patch(
    "/children/{child_id}/voice-preferences",
    response_model=ChildProfileResponse,
)
async def update_child_voice_preferences(
    child_id: UUID,
    voice_in: ChildVoicePreferencesUpdate,
    db: AsyncSession = Depends(get_db),
    current_parent_id: UUID = Depends(
        require_parent_id
    ),
):
    """
    Cập nhật lựa chọn giọng Cô giáo / Thầy giáo AI cho hồ sơ trẻ (lưu trong childprofiles.settings).
    """

    repository = ChildProfileRepository(db)
    service = ChildProfileService(repository)

    try:
        return await service.update_child_voice_preferences(
            child_id,
            current_parent_id,
            voice_in,
        )

    except ChildProfileNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "code": "RESOURCE_NOT_FOUND",
                "message": "Child profile not found",
            },
        )


# Xóa hồ sơ trẻ trong phạm vi phụ huynh sở hữu, không cho xóa trẻ của tài khoản khác.
@router.delete(
    "/children/{child_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def delete_child(
    child_id: UUID,
    db: AsyncSession = Depends(get_db),
    current_parent_id: UUID = Depends(
        require_parent_id
    ),
):
    """
    Xóa Child Profile thuộc parent hiện tại.
    """

    repository = ChildProfileRepository(db)
    service = ChildProfileService(repository)

    try:
        await service.delete_child(
            child_id,
            current_parent_id,
        )

    except ChildProfileNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "code": "RESOURCE_NOT_FOUND",
                "message": "Child profile not found",
            },
        )


# =========================================================
# PARENT PROFILE APIs
# =========================================================


# Trả hồ sơ của chính phiên hiện tại, không nhận ID tài khoản tùy ý trên URL.
@router.get(
    "/me",
    response_model=ParentProfileResponse,
)
async def get_current_profile(
    db: AsyncSession = Depends(get_db),
    current_parent_id: UUID = Depends(
        get_current_parent_id
    ),
):
    """
    Lấy Parent Profile của authenticated parent.

    parent_id được lấy từ Supabase access token,
    không lấy từ Frontend request.
    """

    repository = ProfileRepository(db)
    service = ProfileService(repository)

    try:
        profile = await service.get_current_profile(
            current_parent_id
        )

    except ProfileNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "code": "RESOURCE_NOT_FOUND",
                "message": "Profile not found",
            },
        )
    except ProfileAccessDeniedError:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "code": "ACCESS_DENIED",
                "message": "Access denied",
            },
        )

    return ParentProfileResponse.model_validate(profile)


# Cấp tóm tắt hồ sơ và trẻ thuộc tài khoản để UI sau đăng nhập chọn đúng ngữ cảnh học.
@router.get(
    "/dashboard-summary",
    response_model=DashboardSummaryResponse,
)
async def get_dashboard_summary(
    db: AsyncSession = Depends(get_db),
    current_parent_id: UUID = Depends(get_current_parent_id),
):
    """Consolidated parent dashboard payload (profile + children + latest session/book per child)."""
    repository = ProfileRepository(db)
    service = ProfileService(repository)
    try:
        # Gom phiên gần nhất theo từng bé trong tài khoản để màn chính chọn đúng liên kết
        # đọc tiếp hoặc xem lại.
        summary = await service.get_dashboard_summary(current_parent_id)
    except ProfileNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "code": "RESOURCE_NOT_FOUND",
                "message": "Profile not found",
            },
        )
    except ProfileAccessDeniedError:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "code": "ACCESS_DENIED",
                "message": "Access denied",
            },
        )
    return DashboardSummaryResponse.model_validate(summary)


@router.post(
    "/me/avatar",
    response_model=ParentProfileResponse,
)
async def upload_current_parent_avatar(
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
    current_parent_id: UUID = Depends(require_active_profile_id),
):
    repository = ProfileRepository(db)
    service = AvatarService(repository, ChildProfileRepository(db))
    try:
        avatar_bytes = await file.read(MAX_AVATAR_BYTES + 1)
        content_type = file.content_type
    finally:
        await file.close()
    try:
        await service.upload_parent_avatar(
            current_parent_id,
            avatar_bytes,
            content_type,
        )
        profile = await ProfileService(repository).get_current_profile(
            current_parent_id
        )
    except AvatarFileValidationError as error:
        raise HTTPException(
            status_code=error.http_status,
            detail=str(error),
        ) from error
    except AvatarResourceNotFoundError as error:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "RESOURCE_NOT_FOUND", "message": "Profile not found"},
        ) from error

    return ParentProfileResponse.model_validate(profile)


@router.delete(
    "/me/avatar",
    response_model=ParentProfileResponse,
)
async def remove_current_parent_avatar(
    db: AsyncSession = Depends(get_db),
    current_parent_id: UUID = Depends(require_active_profile_id),
):
    repository = ProfileRepository(db)
    service = AvatarService(repository, ChildProfileRepository(db))
    try:
        await service.remove_parent_avatar(current_parent_id)
        profile = await ProfileService(repository).get_current_profile(
            current_parent_id
        )
    except AvatarResourceNotFoundError as error:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "RESOURCE_NOT_FOUND", "message": "Profile not found"},
        ) from error

    return ParentProfileResponse.model_validate(profile)


@router.post(
    "/children/{child_id}/avatar",
    response_model=ChildProfileResponse,
)
async def upload_child_avatar(
    child_id: UUID,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
    current_parent_id: UUID = Depends(require_parent_id),
):
    child_repository = ChildProfileRepository(db)
    service = AvatarService(ProfileRepository(db), child_repository)
    try:
        avatar_bytes = await file.read(MAX_AVATAR_BYTES + 1)
        content_type = file.content_type
    finally:
        await file.close()
    try:
        await service.upload_child_avatar(
            current_parent_id,
            child_id,
            avatar_bytes,
            content_type,
        )
        child = await ChildProfileService(child_repository).get_child(
            child_id,
            current_parent_id,
        )
    except AvatarFileValidationError as error:
        raise HTTPException(
            status_code=error.http_status,
            detail=str(error),
        ) from error
    except (AvatarResourceNotFoundError, ChildProfileNotFoundError) as error:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "code": "RESOURCE_NOT_FOUND",
                "message": "Child profile not found",
            },
        ) from error

    return child


@router.delete(
    "/children/{child_id}/avatar",
    response_model=ChildProfileResponse,
)
async def remove_child_avatar(
    child_id: UUID,
    db: AsyncSession = Depends(get_db),
    current_parent_id: UUID = Depends(require_parent_id),
):
    child_repository = ChildProfileRepository(db)
    service = AvatarService(ProfileRepository(db), child_repository)
    try:
        await service.remove_child_avatar(current_parent_id, child_id)
        child = await ChildProfileService(child_repository).get_child(
            child_id,
            current_parent_id,
        )
    except (AvatarResourceNotFoundError, ChildProfileNotFoundError) as error:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "code": "RESOURCE_NOT_FOUND",
                "message": "Child profile not found",
            },
        ) from error

    return child


@router.patch(
    "/me/contact-phone",
    response_model=ParentProfileResponse,
)
async def update_current_contact_phone(
    payload: ContactPhoneUpdateRequest,
    db: AsyncSession = Depends(get_db),
    current_parent_id: UUID = Depends(get_current_parent_id),
):
    """Update the authenticated user's contact phone without modifying Auth phone."""
    service = ProfileService(ProfileRepository(db))
    try:
        profile = await service.update_contact_phone_for_owner(
            current_parent_id,
            payload.contact_phone,
        )
    except ProfileNotFoundError as error:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "code": "RESOURCE_NOT_FOUND",
                "message": "Profile not found",
            },
        ) from error
    except ProfileAccessDeniedError as error:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "code": "ACCESS_DENIED",
                "message": "Access denied",
            },
        ) from error

    return ParentProfileResponse.model_validate(profile)


# =========================================================
# ADMIN: PARENT DIRECTORY AND DETAIL
# =========================================================

# Danh bạ phụ huynh chỉ được đọc sau khi service kiểm tra quyền admin.
@router.get(
    "/admin/parents",
    response_model=AdminParentListResponse,
)
async def get_admin_parent_directory(
    search: str | None = Query(default=None, max_length=100),
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    admin_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    """List parent profiles for authenticated Admin users only."""
    search = search if isinstance(search, str) else None
    limit = limit if isinstance(limit, int) and not isinstance(limit, bool) else 20
    offset = offset if isinstance(offset, int) and not isinstance(offset, bool) else 0
    service = AdminParentService(AdminParentRepository(db))
    try:
        result = await service.list_parents(
            admin_id, search, limit, offset
        )
    except AdminParentAccessDeniedError as error:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "FORBIDDEN", "message": "Admin access required"},
        ) from error
    except (OperationalError, InterfaceError):
        raise
    except SQLAlchemyError as error:
        raise _parent_admin_error_response(error) from error

    return AdminParentListResponse(
        items=result.items,
        total=result.total,
        limit=result.limit,
        offset=result.offset,
    )


# Lấy chi tiết phụ huynh theo quyền quản trị; service điều phối thông tin database và Auth.
@router.get(
    "/admin/parents/{parent_id}",
    response_model=AdminParentDetailResponse,
)
async def get_admin_parent_detail(
    parent_id: UUID,
    admin_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    """Get one Parent and its linked children for authorized Admin users."""
    service = AdminParentService(AdminParentRepository(db))
    try:
        result = await service.get_parent_detail(
            admin_id, parent_id
        )
    except AdminParentAccessDeniedError as error:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "FORBIDDEN", "message": "Admin access required"},
        ) from error
    except AdminParentNotFoundError as error:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "RESOURCE_NOT_FOUND", "message": "Parent not found"},
        ) from error
    except (OperationalError, InterfaceError):
        raise
    except SQLAlchemyError as error:
        raise _parent_admin_error_response(error) from error

    return AdminParentDetailResponse(
        id=result.id,
        display_name=result.display_name,
        email=result.email,
        phone=result.phone,
        created_at=result.created_at,
        children=result.children,
        contact_info_status=result.contact_info_status,
    )


# =========================================================
# ADMIN: PARENT CREATE / UPDATE
# =========================================================

def _parent_detail_response(result):
    return AdminParentDetailResponse(
        id=result.id,
        display_name=result.display_name,
        email=result.email,
        phone=result.phone,
        created_at=result.created_at,
        children=result.children,
        contact_info_status=result.contact_info_status,
    )


def _parent_admin_error_response(error: Exception):
    if isinstance(error, (OperationalError, InterfaceError)):
        raise error
    if isinstance(error, SQLAlchemyError):
        return HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail={"code": "DATABASE_OPERATION_FAILED", "message": "The Parent operation could not be completed"},
        )
    if isinstance(error, AdminParentAccessDeniedError):
        return HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "FORBIDDEN", "message": "Admin access required"},
        )
    if isinstance(error, AdminParentNotFoundError):
        return HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "RESOURCE_NOT_FOUND", "message": "Parent not found"},
        )
    if isinstance(error, AdminParentConflictError):
        return HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": "PARENT_CONFLICT", "message": "The requested Parent data conflicts with an existing account"},
        )
    if isinstance(error, AdminParentProviderUnavailableError):
        return HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={"code": "AUTH_PROVIDER_UNAVAILABLE", "message": "Supabase Auth Admin is not configured"},
        )
    if isinstance(error, (AdminParentProviderOperationError, AdminParentConsistencyError)):
        return HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail={"code": "PARENT_AUTH_OPERATION_FAILED", "message": "The Parent operation could not be completed consistently"},
        )
    raise error


# Sửa thông tin phụ huynh qua luồng quản trị với dữ liệu đã qua schema.
@router.patch(
    "/admin/parents/{parent_id}",
    response_model=AdminParentDetailResponse,
)
async def update_admin_parent(
    parent_id: UUID,
    parent_in: AdminParentUpdateRequest,
    admin_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    """Update only allowed Parent fields through their authoritative data stores."""
    service = AdminParentService(AdminParentRepository(db))
    fields = parent_in.model_fields_set
    try:
        result = await service.update_parent(
            admin_id,
            parent_id,
            display_name=parent_in.display_name,
            update_display_name="display_name" in fields,
            email=str(parent_in.email) if parent_in.email is not None else None,
            update_email="email" in fields,
            phone=parent_in.phone,
            update_phone="phone" in fields,
        )
        return _parent_detail_response(result)
    except (
        AdminParentAccessDeniedError,
        AdminParentNotFoundError,
        AdminParentConflictError,
        AdminParentProviderUnavailableError,
        AdminParentProviderOperationError,
        AdminParentConsistencyError,
    ) as error:
        raise _parent_admin_error_response(error) from error
    except (OperationalError, InterfaceError):
        raise
    except SQLAlchemyError as error:
        raise _parent_admin_error_response(error) from error



# GET ALL PROFILES
# =========================================================

# Endpoint hồ sơ cũ được service giới hạn cho admin, không công khai toàn bộ danh bạ.
@router.get(
    "/",
    response_model=List[ProfileResponse],
)
async def get_profiles(
    current_actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    """List all profiles for authenticated Admin users only."""
    service = ProfileService(ProfileRepository(db))
    try:
        return await service.list_profiles_for_admin(current_actor_id)
    except ProfileAccessDeniedError as error:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "FORBIDDEN", "message": "Admin access required"},
        ) from error


# =========================================================
# CREATE PROFILE
# =========================================================

# Giữ đường dẫn cũ cho client đã phát hành. Trigger Supabase tạo hồ sơ theo ID của tài khoản Auth.
@router.post(
    "/",
    deprecated=True,
    status_code=status.HTTP_410_GONE,
    response_description="Đã ngừng tạo hồ sơ trực tiếp",
)
async def create_profile(
    profile_in: ProfileCreate,
    current_actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    """Giữ phản hồi cho ứng dụng cũ khi chức năng tạo hồ sơ trực tiếp đã ngừng."""
    service = ProfileService(ProfileRepository(db))
    try:
        await service.require_admin(current_actor_id)
    except ProfileAccessDeniedError as error:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "FORBIDDEN", "message": "Admin access required"},
        ) from error
    raise HTTPException(
        status_code=status.HTTP_410_GONE,
        detail={
            "code": "PROFILE_CREATION_RETIRED",
            "message": "Direct profile creation is retired. Parents can register through the public sign-up page.",
        },
        headers={"Cache-Control": "no-store"},
    )


# =========================================================
# GET PROFILE BY ID
# =========================================================

# Chỉ cho đọc hồ sơ khi ID yêu cầu trùng tài khoản đang đăng nhập.
@router.get(
    "/{profile_id}",
    response_model=ProfileResponse,
)
async def get_profile(
    profile_id: UUID,
    current_parent_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    """Read only the authenticated user's own profile."""
    service = ProfileService(ProfileRepository(db))
    try:
        return await service.get_profile_for_owner(current_parent_id, profile_id)
    except ProfileAccessDeniedError as error:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "FORBIDDEN", "message": "Access to this profile is denied"},
        ) from error
    except ProfileNotFoundError as error:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "RESOURCE_NOT_FOUND", "message": "Profile not found"},
        ) from error


# =========================================================
# UPDATE PROFILE
# =========================================================

# Service chỉ cập nhật tên hiển thị cho chủ hồ sơ; không dùng Role trong body cũ để đổi quyền.
@router.put(
    "/{profile_id}",
    response_model=ProfileResponse,
)
async def update_profile(
    profile_id: UUID,
    profile_in: ProfileUpdate,
    current_parent_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    """Update only the display name on the authenticated user's own profile."""
    service = ProfileService(ProfileRepository(db))
    try:
        return await service.update_profile_for_owner(
            current_parent_id,
            profile_id,
            profile_in.displayname,
        )
    except ProfileAccessDeniedError as error:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "FORBIDDEN", "message": "Access to this profile is denied"},
        ) from error
    except ProfileNotFoundError as error:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "RESOURCE_NOT_FOUND", "message": "Profile not found"},
        ) from error


# =========================================================
# DELETE PROFILE
# =========================================================

# Yêu cầu admin trước khi xóa hồ sơ, đồng thời vô hiệu hóa cache quyền/token của đối tượng.
@router.delete(
    "/{profile_id}",
)
async def delete_profile(
    profile_id: UUID,
    current_actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    """
    Xóa hồ sơ qua endpoint legacy, chỉ dành cho Admin đã xác thực.
    """

    service = ProfileService(ProfileRepository(db))
    try:
        await service.delete_profile_for_admin(current_actor_id, profile_id)
    except ProfileAccessDeniedError as error:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "FORBIDDEN", "message": "Admin access required"},
        ) from error
    except ProfileNotFoundError as error:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "RESOURCE_NOT_FOUND", "message": "Profile not found"},
        ) from error

    return {
        "message": "Profile deleted"
    }

# =========================================================
# ADMIN: PARENT SOFT DELETE
# =========================================================

# Khóa mềm phụ huynh qua service admin và trả trạng thái hoạt động mới.
@router.delete(
    "/admin/parents/{parent_id}",
    response_model=AdminParentSoftDeleteResponse,
)
async def deactivate_admin_parent(
    parent_id: UUID,
    admin_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    """Hide an active Parent from the directory without deleting its Auth identity or history."""
    service = AdminParentService(AdminParentRepository(db))
    try:
        result = await service.deactivate_parent(admin_id, parent_id)
    except AdminParentAccessDeniedError as error:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "FORBIDDEN", "message": "Admin access required"},
        ) from error
    except AdminParentNotFoundError as error:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "RESOURCE_NOT_FOUND", "message": "Parent not found"},
        ) from error
    except (OperationalError, InterfaceError):
        raise
    except SQLAlchemyError as error:
        raise _parent_admin_error_response(error) from error

    return AdminParentSoftDeleteResponse(id=result["id"], active=0)
