"""Admin Karaoke One-File Simple Mode & Background Pipeline Bridge HTTP endpoints (mounted under /karaoke)."""
import logging
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, Response, UploadFile
from pydantic import ValidationError
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from app.diagnostic_logging import log_diagnostic
from app.api.deps import get_db, require_admin_id
from app.repositories.karaoke_repository import ConcurrentKaraokeUpdate, KaraokeRepository
from app.schemas.karaoke import AdminDetail
from app.schemas.karaoke_simple_import import (
    AudioType,
    SimpleImportResult,
    SimpleProcessingApplyRequest,
    SimpleProcessingStartRequest,
    SimpleProcessingStatusRead,
    SimplePublishRequest,
)
from app.services.karaoke_simple_import_service import KaraokeSimpleImportService

router = APIRouter()
logger = logging.getLogger(__name__)


# Tiếp tục phần nhận diện được trì hoãn sau upload bằng receipt đã lưu để có thể phục hồi.
# Phần việc còn lại sau khi phản hồi upload cần phiên cơ sở dữ liệu riêng. Khóa yêu cầu gắn
# với quản trị viên giúp lần tiếp tục tìm đúng bản nháp.
async def finish_karaoke_import(actor_id: UUID, key: UUID):
    from app.database.session import AsyncSessionLocal

    async with AsyncSessionLocal() as db:
        try:
            await KaraokeSimpleImportService(KaraokeRepository(db)).imports.finish(actor_id, key)
        except (HTTPException, SQLAlchemyError, ValueError) as exc:
            logger.warning("karaoke_import_completion_deferred error=%s", type(exc).__name__)


async def get_karaoke_simple_import_service(db=Depends(get_db)):
    try:
        yield KaraokeSimpleImportService(KaraokeRepository(db))
    except (IntegrityError, ConcurrentKaraokeUpdate):
        await db.rollback()
        raise HTTPException(409, "Karaoke data changed; reload and try again") from None
    except (SQLAlchemyError, ValidationError, ValueError) as exc:
        # Chỉ ghi loại lỗi và SQLSTATE; tham số SQL có thể chứa lời bài hát hoặc thông tin người dùng.
        log_diagnostic(logger, logging.ERROR, event="karaoke_import_failed",
                       stage="database" if isinstance(exc, SQLAlchemyError) else "contract", exception=exc)
        await db.rollback()
        if getattr(getattr(exc, "orig", None), "sqlstate", None) in {"42P01", "42703"}:
            raise HTTPException(424, "Karaoke schema is incomplete") from None
        raise HTTPException(503, "Karaoke data is temporarily unavailable") from None


# Nhập MP3 một bước: nhận file/thông tin, tạo bản nháp và chọn cách lấy lời khả dụng.
@router.post("/admin/songs/simple-import", response_model=SimpleImportResult, status_code=201)
async def simple_import_song(
    audio: UploadFile = File(...),
    title: str | None = Form(default=None),
    author: str | None = Form(default=None),
    min_grade: int = Form(default=1, ge=1, le=5),
    max_grade: int = Form(default=5, ge=1, le=5),
    lyrics_text: str | None = Form(default=None),
    audio_type: AudioType = Form(default="UNKNOWN"),
    confirmed_instrumental: bool = Form(default=False),
    bpm: float | None = Form(default=None),
    estimated_bpm: float | None = Form(default=None, ge=30, le=240),
    auto_transcribe: bool = Form(default=True),
    enable_background_processing: bool = Form(default=True),
    source_note: str | None = Form(default=None),
    usage_note: str | None = Form(default=None),
    rights_confirmed: bool = Form(default=False),
    child_safe_confirmed: bool = Form(default=False),
    auto_publish: bool = Form(default=False),
    creation_request_id: UUID | None = Form(default=None),
    background_tasks: BackgroundTasks = None,
    actor_id: UUID = Depends(require_admin_id),
    service: KaraokeSimpleImportService = Depends(get_karaoke_simple_import_service),
):
    resolved_title = title if isinstance(title, str) else None
    resolved_author = author if isinstance(author, str) else None
    resolved_min_grade = (
        min_grade if isinstance(min_grade, int) and not isinstance(min_grade, bool) else 1
    )
    resolved_max_grade = (
        max_grade if isinstance(max_grade, int) and not isinstance(max_grade, bool) else 5
    )
    resolved_lyrics_text = lyrics_text if isinstance(lyrics_text, str) else None
    resolved_audio_type: AudioType = (
        audio_type
        if isinstance(audio_type, str)
        and audio_type in ("VOCAL_FULL", "INSTRUMENTAL_ONLY", "DUAL_TRACK", "UNKNOWN")
        else "UNKNOWN"
    )
    resolved_confirmed_instrumental = (
        confirmed_instrumental if isinstance(confirmed_instrumental, bool) else False
    )
    resolved_bpm = (
        float(bpm) if isinstance(bpm, (int, float)) and not isinstance(bpm, bool) else None
    )
    resolved_estimated_bpm = (
        float(estimated_bpm)
        if isinstance(estimated_bpm, (int, float)) and not isinstance(estimated_bpm, bool)
        else None
    )
    resolved_auto_transcribe = auto_transcribe if isinstance(auto_transcribe, bool) else True
    resolved_enable_bg = (
        enable_background_processing
        if isinstance(enable_background_processing, bool)
        else True
    )
    resolved_source_note = source_note if isinstance(source_note, str) else None
    resolved_usage_note = usage_note if isinstance(usage_note, str) else None
    resolved_rights_confirmed = rights_confirmed if isinstance(rights_confirmed, bool) else False
    resolved_child_safe_confirmed = (
        child_safe_confirmed if isinstance(child_safe_confirmed, bool) else False
    )
    resolved_auto_publish = auto_publish if isinstance(auto_publish, bool) else False
    key = creation_request_id if isinstance(creation_request_id, UUID) else None
    result = await service.simple_import(
        actor_id,
        audio=audio,
        title=resolved_title,
        author=resolved_author,
        min_grade=resolved_min_grade,
        max_grade=resolved_max_grade,
        lyrics_text=resolved_lyrics_text,
        audio_type=resolved_audio_type,
        **({"confirmed_instrumental": True} if resolved_confirmed_instrumental else {}),
        bpm=resolved_bpm,
        estimated_bpm=resolved_estimated_bpm,
        auto_transcribe=resolved_auto_transcribe,
        enable_background_processing=resolved_enable_bg,
        source_note=resolved_source_note,
        usage_note=resolved_usage_note,
        rights_confirmed=resolved_rights_confirmed,
        child_safe_confirmed=resolved_child_safe_confirmed,
        auto_publish=resolved_auto_publish,
        **({"creation_request_id": key} if key else {}),
    )
    if key and result.pending_analysis and background_tasks is not None:
        background_tasks.add_task(finish_karaoke_import, actor_id, key)
    return result


# Đọc lại kết quả theo creation_request_id của đúng admin, tránh tạo bài trùng khi tải lại trang.
@router.post("/admin/songs/simple-import/{key}/resume", response_model=SimpleImportResult)
async def resume_simple_import(key: UUID, background_tasks: BackgroundTasks,
                               actor_id: UUID = Depends(require_admin_id),
                               service: KaraokeSimpleImportService = Depends(get_karaoke_simple_import_service)):
    result = await service.imports.read(actor_id, key)
    if result.pending_analysis:
        background_tasks.add_task(finish_karaoke_import, actor_id, key)
    return result


# Đưa bản nháp vào quy trình xử lý nền, tách công việc dài khỏi request upload.
@router.post(
    "/admin/songs/{song_id}/simple-processing",
    response_model=SimpleProcessingStatusRead,
    status_code=202,
)
async def start_simple_processing(
    song_id: UUID,
    payload: SimpleProcessingStartRequest,
    response: Response,
    actor_id: UUID = Depends(require_admin_id),
    service: KaraokeSimpleImportService = Depends(get_karaoke_simple_import_service),
):
    result = await service.start_simple_processing(actor_id, song_id, payload)
    if getattr(service, "processing_replayed", False):
        response.status_code = 200
    return result


# Trả tiến độ và trạng thái có thể duyệt/áp dụng cho màn hình nhập nhanh.
@router.get(
    "/admin/songs/{song_id}/simple-processing",
    response_model=SimpleProcessingStatusRead,
)
async def get_simple_processing_status(
    song_id: UUID,
    actor_id: UUID = Depends(require_admin_id),
    service: KaraokeSimpleImportService = Depends(get_karaoke_simple_import_service),
):
    return await service.get_simple_processing_status(actor_id, song_id)


# Áp dụng kết quả job vào bản nháp khi các mốc phiên bản vẫn khớp.
@router.post(
    "/admin/songs/{song_id}/simple-processing/apply",
    response_model=SimpleProcessingStatusRead,
)
async def apply_simple_processing(
    song_id: UUID,
    payload: SimpleProcessingApplyRequest,
    actor_id: UUID = Depends(require_admin_id),
    service: KaraokeSimpleImportService = Depends(get_karaoke_simple_import_service),
):
    return await service.apply_simple_processing(actor_id, song_id, payload)


# Lưu các chỉnh sửa cuối, xác nhận duyệt và xuất bản qua kiểm tra phía server.
@router.post("/admin/songs/{song_id}/simple-publish", response_model=AdminDetail)
async def simple_publish_song(
    song_id: UUID,
    payload: SimplePublishRequest,
    actor_id: UUID = Depends(require_admin_id),
    service: KaraokeSimpleImportService = Depends(get_karaoke_simple_import_service),
):
    return await service.simple_publish(actor_id, song_id, payload)
