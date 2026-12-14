from __future__ import annotations

import os
import threading
import time
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.database.config import APP_ENVIRONMENT
from app.models import Profile

_ROLE_TTL_SECONDS = max(0.0, float(os.getenv("VIREAD_ROLE_CACHE_TTL_SECONDS", "60.0")))
_MAX_CACHE_ENTRIES = 2048
_lock = threading.Lock()
_role_cache: dict[UUID, tuple[float, str | None]] = {}


# Xóa quyền đã cache sau khi cập nhật hồ sơ để lần tra cứu kế tiếp đọc dữ liệu mới.
def invalidate_cached_role(profile_id: UUID | None = None) -> None:
    """Invalidate one cached role or clear the entire process role cache."""
    with _lock:
        if profile_id is None:
            _role_cache.clear()
        else:
            _role_cache.pop(profile_id, None)


_MISSING = object()


def peek_cached_profile_role(profile_id: UUID) -> object:
    """Return cached active role without hitting the database, or `_MISSING` on miss/expiry."""
    now = time.monotonic()
    with _lock:
        entry = _role_cache.get(profile_id)
        if entry is not None and entry[0] > now:
            return entry[1]
    return _MISSING


def put_cached_profile_role(profile_id: UUID, role: str | None) -> None:
    """Populate the bounded profile role cache for testing or lazy lookups."""
    now = time.monotonic()
    with _lock:
        if len(_role_cache) >= _MAX_CACHE_ENTRIES:
            _role_cache.clear()
        _role_cache[profile_id] = (now + _ROLE_TTL_SECONDS, role)


# Chỉ giữ kết quả từ chối trong cache liên request. Khi cấp quyền phải đọc role/active hiện tại.
async def get_cached_profile_role(db: AsyncSession, profile_id: UUID) -> str | None:
    cache_denials = APP_ENVIRONMENT != "test" and isinstance(db, AsyncSession)
    # Chỉ giá trị từ chối còn hạn mới cho phép dừng sớm. Nếu tài khoản từng có quyền, đọc lại
    # trạng thái hiện tại để nhận biết trường hợp vừa bị khóa.
    if cache_denials and peek_cached_profile_role(profile_id) is None:
        return None
    role = await db.scalar(select(Profile.Role).where(Profile.Id == profile_id, Profile.Active == 1))
    if cache_denials and role is None:
        put_cached_profile_role(profile_id, None)
    return role


async def get_cached_profile_active_role(profile_id: UUID) -> str | None:
    """Tránh mở kết nối cho hồ sơ vừa bị từ chối, đọc DB cho mọi quyết định cấp quyền."""
    if APP_ENVIRONMENT != "test" and peek_cached_profile_role(profile_id) is None:
        return None

    from app.database.session import AsyncSessionLocal

    async with AsyncSessionLocal() as db:
        return await get_cached_profile_role(db, profile_id)
