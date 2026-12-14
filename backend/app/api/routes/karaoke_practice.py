"""FastAPI router for Musical Karaoke practice persistence & song musical profiles.

Mounted by coordinator under `/karaoke` in `app/api/router.py`.
"""

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_parent_id, get_db, require_parent_id
from app.repositories.karaoke_repository import KaraokeRepository
from app.repositories.karaoke_practice_repository import KaraokePracticeRepository
from app.schemas.karaoke_practice import (
    KaraokePracticeHistoryResponse,
    KaraokePracticeSessionCreate,
    KaraokePracticeSessionRead,
    MusicalProfileRead,
)
from app.services.karaoke_practice_service import KaraokePracticeService

router = APIRouter()


def get_karaoke_practice_service(
    db: AsyncSession = Depends(get_db),
) -> KaraokePracticeService:
    return KaraokePracticeService(KaraokePracticeRepository(db))


# Nhận báo cáo chấm của client và lưu lượt luyện sau khi kiểm tra trẻ thuộc tài khoản.
@router.post(
    "/practice-sessions",
    response_model=KaraokePracticeSessionRead,
    status_code=201,
)
async def create_practice_session(
    payload: KaraokePracticeSessionCreate,
    parent_id: UUID = Depends(require_parent_id),
    service: KaraokePracticeService = Depends(get_karaoke_practice_service),
) -> KaraokePracticeSessionRead:
    return await service.create_practice_session(parent_id, payload)


# Trả lịch sử luyện karaoke của đúng trẻ đang được phép truy cập.
@router.get(
    "/practice-sessions",
    response_model=KaraokePracticeHistoryResponse,
)
async def list_practice_sessions(
    child_id: UUID,
    song_id: UUID | None = None,
    limit: int = Query(default=10, ge=1, le=50),
    parent_id: UUID = Depends(require_parent_id),
    service: KaraokePracticeService = Depends(get_karaoke_practice_service),
) -> KaraokePracticeHistoryResponse:
    # Bộ lọc theo bài chỉ thu hẹp lịch sử của bé. Dịch vụ vẫn đối chiếu chủ hồ sơ khi tải lại
    # điểm và kỷ lục.
    song_id = song_id if isinstance(song_id, (UUID, str)) else None
    limit = limit if isinstance(limit, int) and not isinstance(limit, bool) else 10
    return await service.list_practice_sessions(
        parent_id,
        child_id,
        song_id=song_id,
        limit=limit,
    )


async def require_karaoke_profile(
    actor_id: UUID = Depends(get_current_parent_id), db: AsyncSession = Depends(get_db),
) -> UUID:
    # Kiểm DB tại request này để khóa tài khoản có hiệu lực cả khi cache role còn hạn.
    if await KaraokeRepository(db).actor(actor_id) not in (("admin", 1), ("parent", 1)):
        raise HTTPException(403, "Access denied")
    return actor_id


# Chỉ hồ sơ đang hoạt động được đọc mốc nhịp/giai điệu của bài đã xuất bản.
@router.get(
    "/songs/{song_id}/musical-profile",
    response_model=MusicalProfileRead,
)
async def get_song_musical_profile(
    song_id: UUID,
    _actor_id: UUID = Depends(require_karaoke_profile),
    service: KaraokePracticeService = Depends(get_karaoke_practice_service),
    expected_version_id: UUID | None = None,
) -> MusicalProfileRead:
    return await service.get_musical_profile(song_id, expected_version_id=expected_version_id)
