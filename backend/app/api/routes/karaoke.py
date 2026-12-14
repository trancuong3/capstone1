"""HTTP karaoke endpoints; SQL and publication rules live in lower layers."""
import logging
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Response, UploadFile
from pydantic import ValidationError
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from app.api.deps import get_current_parent_id, get_db
from app.diagnostic_logging import log_diagnostic
from app.repositories.karaoke_repository import ConcurrentKaraokeUpdate, KaraokeRepository
from app.schemas.karaoke import (
    AdminDetail, AdminList, DraftPreview, DraftRequest, DraftWrite, MelodyExtractResponse,
    AudioRole, Playback, PublishRequest, RevisionRequest, SongCreate, SongList, ValidationRead, VisibilityRequest,
)
from app.services.karaoke_service import KaraokeService

logger = logging.getLogger(__name__)
router = APIRouter()


# Khởi tạo service từ repository dùng session của request; router chỉ nhận/trả hợp đồng API.
async def get_karaoke_service(db=Depends(get_db)):
    try:
        yield KaraokeService(KaraokeRepository(db))
    except (IntegrityError, ConcurrentKaraokeUpdate):
        await db.rollback()
        raise HTTPException(409, "Karaoke data changed; reload and try again") from None
    except (ValidationError, ValueError) as exc:
        log_diagnostic(
            logger,
            logging.ERROR,
            event="karaoke_validation_or_value_error",
            stage="service_response",
            exception=exc,
        )
        await db.rollback()
        raise HTTPException(503, "Karaoke data is temporarily unavailable") from None
    except SQLAlchemyError as exc:
        log_diagnostic(
            logger,
            logging.ERROR,
            event="karaoke_database_error",
            stage="database",
            exception=exc,
        )
        await db.rollback()
        if getattr(getattr(exc, "orig", None), "sqlstate", None) in {"42P01", "42703"}:
            raise HTTPException(424, "Karaoke schema is incomplete") from None
        raise HTTPException(503, "Karaoke data is temporarily unavailable") from None


# Danh sách quản trị; KaraokeService kiểm tra hồ sơ admin trước khi truy vấn.
@router.get("/admin/songs", response_model=AdminList)
async def admin_songs(
    search: str = Query(default="", max_length=120),
    status: Literal["DRAFT", "PUBLISHED", "HIDDEN"] | None = None,
    limit: int = Query(default=12, ge=1, le=50), offset: int = Query(default=0, ge=0),
    actor_id: UUID = Depends(get_current_parent_id), service=Depends(get_karaoke_service),
):
    resolved_search = search if isinstance(search, str) else ""
    resolved_limit = limit if isinstance(limit, int) and not isinstance(limit, bool) else 12
    resolved_offset = offset if isinstance(offset, int) and not isinstance(offset, bool) else 0
    return await service.admin_list(
        actor_id,
        search=resolved_search,
        status=status,
        limit=resolved_limit,
        offset=resolved_offset,
    )


# Nhận metadata đã qua schema và tạo bài cùng bản nháp đầu tiên.
@router.post("/admin/songs", response_model=AdminDetail, status_code=201)
async def create_song(
    payload: SongCreate, response: Response, actor_id: UUID = Depends(get_current_parent_id),
    service=Depends(get_karaoke_service),
):
    result = await service.create(actor_id, payload)
    # Khi gửi lại cùng yêu cầu tạo bài, trả về bài đã có với mã 200 để màn hình mở đúng nháp sau
    # lần mất kết nối.
    if getattr(service, "creation_replayed", False):
        response.status_code = 200
    return result


# Lấy chi tiết bài cho màn hình quản trị; không dùng endpoint này cho thư viện trẻ.
@router.get("/admin/songs/{song_id}", response_model=AdminDetail)
async def admin_song(song_id: UUID, actor_id: UUID = Depends(get_current_parent_id),
                     service=Depends(get_karaoke_service)):
    return await service.detail(actor_id, song_id)


# Tạo bản nháp chỉnh sửa riêng để phiên bản đã xuất bản vẫn ổn định.
@router.post("/admin/songs/{song_id}/draft", response_model=AdminDetail)
async def create_draft(song_id: UUID, payload: RevisionRequest,
                       actor_id: UUID = Depends(get_current_parent_id), service=Depends(get_karaoke_service)):
    return await service.draft(actor_id, song_id, payload)


# Lưu lời/metadata theo draft_version_id và expected_revision để phát hiện xung đột.
@router.put("/admin/songs/{song_id}/draft", response_model=AdminDetail)
async def save_draft(song_id: UUID, payload: DraftWrite,
                     actor_id: UUID = Depends(get_current_parent_id), service=Depends(get_karaoke_service)):
    return await service.save(actor_id, song_id, payload)


# Nhận audio có giới hạn kích thước rồi chuyển service kiểm tra media và lưu Storage.
@router.post("/admin/songs/{song_id}/draft/audio", response_model=AdminDetail)
async def upload_audio(
    song_id: UUID, file: UploadFile = File(...), expected_revision: int = Form(..., ge=1),
    draft_version_id: UUID = Form(...), actor_id: UUID = Depends(get_current_parent_id),
    service=Depends(get_karaoke_service),
    audio_role: AudioRole | Literal["INSTRUMENTAL_KEEP_GUIDE"] | None = Form(default=None),
):
    # Dùng giá trị riêng để API cũ từ chối yêu cầu và giữ nguyên bản hát mẫu đã lưu.
    requested_role = audio_role if isinstance(audio_role, str) else None
    # Nếu quản trị viên giữ bản hát mẫu, chuyển bản cũ
    # sang nguồn hướng dẫn và dùng tệp mới làm nhạc nền.
    keep_guide = requested_role == "INSTRUMENTAL_KEEP_GUIDE"
    role = "INSTRUMENTAL" if keep_guide else requested_role
    return await service.upload(
        actor_id, song_id, DraftRequest(
            expected_revision=expected_revision, draft_version_id=draft_version_id,
        ), file, audio_role=role,
        keep_existing_as_guide=keep_guide,
    )


# Nhận ảnh bìa, chuẩn hóa và gắn vào bản nháp được phép sửa.
@router.post("/admin/songs/{song_id}/draft/cover", response_model=AdminDetail)
async def upload_cover(
    song_id: UUID, file: UploadFile = File(...), expected_revision: int = Form(..., ge=1),
    draft_version_id: UUID = Form(...), actor_id: UUID = Depends(get_current_parent_id),
    service=Depends(get_karaoke_service),
):
    return await service.upload(actor_id, song_id, DraftRequest(
        expected_revision=expected_revision, draft_version_id=draft_version_id,
    ), file, cover=True)


# Kiểm tra nội dung, timing và tệp thực tế trước bước duyệt xuất bản.
@router.get("/admin/songs/{song_id}/draft/validation", response_model=ValidationRead)
async def validate_draft(song_id: UUID, actor_id: UUID = Depends(get_current_parent_id),
                         service=Depends(get_karaoke_service)):
    return await service.validation(actor_id, song_id)


# Lưu giọng tham chiếu cho quy trình xử lý bản nhạc không lời.
@router.post("/admin/songs/{song_id}/draft/reference-audio", response_model=AdminDetail)
async def upload_reference(
    song_id: UUID, file: UploadFile = File(...), expected_revision: int = Form(..., ge=1),
    draft_version_id: UUID = Form(...), actor_id: UUID = Depends(get_current_parent_id),
    service=Depends(get_karaoke_service),
):
    return await service.upload(actor_id, song_id, DraftRequest(
        expected_revision=expected_revision, draft_version_id=draft_version_id,
    ), file, reference=True)


# Gỡ giọng tham chiếu khỏi bản nháp và làm mất hiệu lực kết quả phụ thuộc.
@router.delete("/admin/songs/{song_id}/draft/reference-audio", response_model=AdminDetail)
async def delete_reference(song_id: UUID, payload: DraftRequest,
                           actor_id: UUID = Depends(get_current_parent_id),
                           service=Depends(get_karaoke_service)):
    return await service.delete_reference(actor_id, song_id, payload)


# Cấp nguồn nghe thử có thời hạn để admin căn và duyệt lời.
@router.get("/admin/songs/{song_id}/draft/preview", response_model=DraftPreview)
async def preview_draft(song_id: UUID, actor_id: UUID = Depends(get_current_parent_id),
                        service=Depends(get_karaoke_service)):
    return await service.preview(actor_id, song_id)


# Yêu cầu xuất bản; service kiểm tra nội dung và dấu xác nhận duyệt hiện tại.
@router.post("/admin/songs/{song_id}/publish", response_model=AdminDetail)
async def publish_song(song_id: UUID, payload: PublishRequest,
                       actor_id: UUID = Depends(get_current_parent_id), service=Depends(get_karaoke_service)):
    return await service.publish(actor_id, song_id, payload)


# Đổi trạng thái hiển thị theo quyền admin và revision hiện hành.
@router.patch("/admin/songs/{song_id}/visibility", response_model=AdminDetail)
async def set_visibility(song_id: UUID, payload: VisibilityRequest,
                         actor_id: UUID = Depends(get_current_parent_id), service=Depends(get_karaoke_service)):
    return await service.visibility(actor_id, song_id, payload)


# Yêu cầu trích giai điệu phục vụ nốt mục tiêu của bài hát.
@router.post("/admin/songs/{song_id}/extract-melody", response_model=MelodyExtractResponse)
async def extract_song_melody(
    song_id: UUID,
    actor_id: UUID = Depends(get_current_parent_id),
    service=Depends(get_karaoke_service),
):
    return await service.extract_melody(actor_id, song_id)


# Trả bài đã xuất bản phù hợp lớp của trẻ thuộc tài khoản đang đăng nhập.
@router.get("/songs", response_model=SongList)
async def songs(
    child_id: UUID, search: str = Query(default="", max_length=120),
    limit: int = Query(default=12, ge=1, le=50), offset: int = Query(default=0, ge=0),
    actor_id: UUID = Depends(get_current_parent_id), service=Depends(get_karaoke_service),
):
    resolved_search = search if isinstance(search, str) else ""
    resolved_limit = limit if isinstance(limit, int) and not isinstance(limit, bool) else 12
    resolved_offset = offset if isinstance(offset, int) and not isinstance(offset, bool) else 0
    return await service.catalog(
        actor_id,
        child_id,
        search=resolved_search,
        limit=resolved_limit,
        offset=resolved_offset,
    )


# Cấp lời và URL nghe có thời hạn cho đúng trẻ, bài và phiên bản được chọn.
@router.get("/songs/{song_id}/playback", response_model=Playback)
async def playback(song_id: UUID, child_id: UUID, expected_version_id: UUID | None = None,
                    actor_id: UUID = Depends(get_current_parent_id), service=Depends(get_karaoke_service)):
    return await service.playback(actor_id, song_id, child_id, expected_version_id)
