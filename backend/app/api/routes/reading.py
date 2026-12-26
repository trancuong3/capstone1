import asyncio
from dataclasses import dataclass
from hashlib import sha256
import inspect
from io import BytesIO
import logging
import math

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import and_, or_, select
from typing import Annotated, List
from uuid import UUID

from PIL import Image, UnidentifiedImageError

from app.api.deps import get_current_parent_id, get_db
from app.models import (
    Book,
    BookPage,
    PageRevision,
    ReadingSession,
    ReadingEvent,
    FluencyAssessment,
    ReadingSessionPage,
)
from app.schemas import (
    ReadingSessionResponse, ReadingSessionCreate,
    ReadingEventResponse, ReadingEventCreate,
    FluencyAssessmentResponse, FluencyAssessmentCreate
)
from app.schemas.reading import (
    CompareReadingRequest,
    ReadingComparisonReportRead,
    ReadingSessionReportsRead,
    ReadingPracticeStateRead,
)
from datetime import datetime, timedelta, timezone
from app.repositories.reading_content_repository import ReadingContentRepository
from app.repositories.reading_presence_repository import ReadingPresenceRepository
from app.repositories.book_repository import CatalogRepository
from app.services.reading_content_service import ReadingContentService
from app.services.reading_comparison_service import ReadingComparisonService
from app.services.reading_presence_service import ReadingPresenceService
from app.services.reading_progress_snapshot import update_saved_progress
from app.services.local_ocr_scan_service import MAX_SCAN_IMAGE_BYTES
from app.services.rate_limiter import rate_limit
from app.schemas.reading import (
    ReadingPageDTO, ReadingCompletionSummaryDTO,
    SessionSummaryRead, ReadingPageNavigationCreate,
    ReadingSessionPageProgressDTO,
)

logger = logging.getLogger(__name__)

router = APIRouter()


async def _release_db(db: AsyncSession | None) -> None:
    """End an open read transaction so no DB permit is held during slow I/O or CPU work."""
    rollback = getattr(db, "rollback", None)
    if callable(rollback):
        res = rollback()
        if inspect.isawaitable(res):
            await res


@dataclass(frozen=True, slots=True)
class _CameraCandidatePage:
    Id: UUID
    BookId: UUID
    PageNumber: int
    ImagePath: str | None
    CurrentVerifiedRevisionId: UUID
    SourceImageSha256: str


@dataclass(frozen=True, slots=True)
class _CameraCandidateBook:
    VisibilityScope: str | None


def _snapshot_camera_candidates(rows) -> list[tuple[_CameraCandidatePage, _CameraCandidateBook]]:
    """Snapshot ORM scalars before db.rollback() so Storage/OpenCV never hits expired attributes."""
    snapshots: list[tuple[_CameraCandidatePage, _CameraCandidateBook]] = []
    for page_orm, book_row, source_sha in rows:
        if not page_orm.CurrentVerifiedRevisionId or not source_sha:
            continue
        snapshots.append(
            (
                _CameraCandidatePage(
                    Id=page_orm.Id,
                    BookId=page_orm.BookId,
                    PageNumber=page_orm.PageNumber,
                    ImagePath=page_orm.ImagePath,
                    CurrentVerifiedRevisionId=page_orm.CurrentVerifiedRevisionId,
                    SourceImageSha256=source_sha,
                ),
                _CameraCandidateBook(
                    VisibilityScope=getattr(book_row, "VisibilityScope", "CATALOG"),
                ),
            )
        )
    return snapshots

@router.get("/sessions", response_model=List[ReadingSessionResponse])
async def get_sessions(
    limit: int | None = Query(default=None, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    limit = limit if isinstance(limit, int) and not isinstance(limit, bool) else None
    offset = offset if isinstance(offset, int) and not isinstance(offset, bool) else 0
    sessions = await ReadingContentService(ReadingContentRepository(db)).list_sessions(actor_id)
    safe_offset = offset if offset > 0 else 0
    safe_limit = limit if limit is not None and limit > 0 else None
    if safe_offset == 0 and safe_limit is None:
        return sessions
    return sessions[safe_offset : (safe_offset + safe_limit if safe_limit is not None else None)]

# Bắt đầu phiên cho bé và cố định phạm vi trang ngay khi chọn sách. Các lần đọc tiếp dùng
# lại mã phiên do máy chủ cấp.
@router.post("/sessions", response_model=ReadingSessionResponse)
async def create_session(
    session_in: ReadingSessionCreate,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    """Create a session referencing an existing page verified by Admin."""
    return await ReadingContentService(ReadingContentRepository(db)).create_session(
        actor_id, session_in
    )


@router.get("/sessions/{session_id}", response_model=SessionSummaryRead)
async def get_session(
    session_id: UUID,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    return await ReadingContentService(ReadingContentRepository(db)).get_session_summary(
        session_id, actor_id
    )


@router.get("/sessions/{session_id}/page", response_model=ReadingPageDTO)
async def get_session_current_page(
    session_id: UUID,
    request: Request,
    response: Response,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    response.headers["Cache-Control"] = "private, no-store, max-age=0"
    response.headers["Vary"] = "Authorization"
    return await ReadingContentService(ReadingContentRepository(db)).get_session_page(
        session_id, actor_id, base_url=str(request.base_url)
    )


# Khi mở lại phiên, giao diện lấy vị trí đọc và trạng
# thái từng trang trước khi cho phép điều hướng.
@router.get(
    "/sessions/{session_id}/progress",
    response_model=ReadingSessionPageProgressDTO,
)
async def get_session_page_progress(
    session_id: UUID,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    return await ReadingContentService(ReadingContentRepository(db)).get_session_progress(
        session_id, actor_id
    )


@router.post(
    "/sessions/{session_id}/pages/{page_id}/complete",
    response_model=ReadingSessionPageProgressDTO,
)
async def complete_session_page(
    session_id: UUID,
    page_id: UUID,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    return await ReadingContentService(ReadingContentRepository(db)).complete_session_page(
        session_id, page_id, actor_id
    )


@router.post(
    "/sessions/{session_id}/navigate",
    response_model=ReadingSessionPageProgressDTO,
)
async def navigate_session_page(
    session_id: UUID,
    navigation_in: ReadingPageNavigationCreate,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    return await ReadingContentService(ReadingContentRepository(db)).navigate_session_page(
        session_id, actor_id, navigation_in
    )


@router.get("/pages/{page_id}", response_model=ReadingPageDTO)
async def get_reading_page(
    page_id: UUID,
    request: Request,
    response: Response,
    session_id: UUID = Query(...),
    revision_id: UUID | None = Query(None),
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    revision_id = revision_id if isinstance(revision_id, (UUID, str)) else None
    response.headers["Cache-Control"] = "private, no-store, max-age=0"
    response.headers["Vary"] = "Authorization"
    return await ReadingContentService(ReadingContentRepository(db)).get_page(
        page_id, session_id, actor_id, revision_id=revision_id, base_url=str(request.base_url)
    )


# Chốt phiên trước khi xử lý cảnh báo và cập nhật tiến bộ. Nếu bước tổng hợp gặp lỗi, màn
# Tiến bộ có thể tính lại từ phiên đã lưu.
@router.post("/sessions/{session_id}/finish", response_model=SessionSummaryRead)
async def finish_session(
    session_id: UUID,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
    background_tasks: BackgroundTasks = None,
):
    summary = await ReadingContentService(ReadingContentRepository(db)).finish_session(
        session_id, actor_id
    )
    try:
        await ReadingPresenceService(
            ReadingPresenceRepository(db)
        ).cancel_for_session(session_id, reason="SESSION_ENDED")
    except Exception as exc:
        logger.warning(
            "reading_presence_cancel_on_finish_failed: %s", type(exc).__name__
        )
        try:
            await _release_db(db)
        except Exception:
            pass
    await update_saved_progress(db, summary.child_id, actor_id)
    if background_tasks is not None:
        from app.services.games.word_illustration_service import prepare_after_reading

        background_tasks.add_task(prepare_after_reading, actor_id, summary.child_id, session_id)
    return summary


@router.get("/sessions/{session_id}/completion-summary", response_model=ReadingCompletionSummaryDTO)
async def get_session_completion_summary(
    session_id: UUID,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    return await ReadingContentService(ReadingContentRepository(db)).get_completion_summary(
        session_id, actor_id
    )

@router.post("/events", response_model=ReadingEventResponse)
async def create_reading_event(
    event_in: ReadingEventCreate,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    return await ReadingContentService(ReadingContentRepository(db)).create_reading_event(
        actor_id, event_in
    )


# Dựng lại danh sách từ cần luyện từ lần đọc đầu và các lần đọc lại đã lưu để bé tiếp tục
# trên thiết bị khác.
@router.get("/sessions/{session_id}/practice-state", response_model=ReadingPracticeStateRead)
async def get_reading_practice_state(
    session_id: UUID,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    return await ReadingContentService(ReadingContentRepository(db)).get_practice_state(session_id, actor_id)

@router.post("/fluency", response_model=FluencyAssessmentResponse)
async def create_fluency_assessment(
    assessment_in: FluencyAssessmentCreate,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    if assessment_in.Score is not None and not math.isfinite(assessment_in.Score):
        raise HTTPException(status_code=422, detail="Score must be a finite number")
    if assessment_in.Uncertainty is not None and not math.isfinite(assessment_in.Uncertainty):
        raise HTTPException(status_code=422, detail="Uncertainty must be a finite number")
    return await ReadingContentService(ReadingContentRepository(db)).create_fluency_assessment(
        actor_id, assessment_in
    )


import re
from math import isfinite
from pydantic import ValidationError
from app.models import ChildProfile, Profile, ComprehensionQuestion, ComprehensionAnswer
from app.schemas.book import CatalogBookResponse
from app.schemas.reading import (
    HistorySessionSummaryRead, SessionHistoryRead, SessionDetailRead, HistoryEventRead,
    HistoryFluencyRead, HistoryFluencyMetricsRead, HistoryComprehensionRead, HistoryQuestionRead,
    HistoryAnswerRead, SessionSourceSpanRead,
)


# Truy vấn lịch sử trong phạm vi phụ huynh sở hữu hồ sơ bé. Các truy vấn phụ theo mã phiên được dùng
# sau khi đã xác minh phiên.
class HistoryRepository:
    def __init__(self, db: AsyncSession):
        self.db = db

    async def comparison_reports(self, session_id: UUID):
        from app.repositories.reading_comparison_repository import ReadingComparisonRepository
        return await ReadingComparisonRepository(self.db).list_for_session(session_id)

    async def role(self, actor_id: UUID):
        from app.database.role_cache import get_cached_profile_role

        return await get_cached_profile_role(self.db, actor_id)

    async def owned_child(self, child_id: UUID, actor_id: UUID):
        return await self.db.scalar(select(ChildProfile.Id).where(ChildProfile.Id == child_id, ChildProfile.ParentId == actor_id))

    # Dùng mã phiên để phân định các phiên trùng thời điểm bắt đầu. Đọc thêm một dòng để biết còn
    # trang kế tiếp.
    async def sessions(self, child_id: UUID, actor_id: UUID, offset: int, limit: int):
        # Sắp theo giờ bắt đầu rồi theo mã để các phiên cùng thời điểm vẫn có thứ tự xác định
        # khi sang trang.
        result = await self.db.execute(
            select(ReadingSession).join(ChildProfile, ReadingSession.ChildId == ChildProfile.Id)
            .where(ReadingSession.ChildId == child_id, ChildProfile.ParentId == actor_id)
            .order_by(ReadingSession.StartedAt.desc(), ReadingSession.Id.desc())
            .offset(offset).limit(limit + 1)
        )
        return result.scalars().all()

    async def session(self, session_id: UUID, actor_id: UUID):
        return await self.db.scalar(
            select(ReadingSession).join(ChildProfile, ReadingSession.ChildId == ChildProfile.Id)
            .where(ReadingSession.Id == session_id, ChildProfile.ParentId == actor_id)
        )

    async def books_by_ids(self, book_ids: list[UUID], actor_id: UUID) -> dict[UUID, Book]:
        """Batch-load accessible historical books for a page of sessions (eliminates N+1)."""
        unique_ids = list(dict.fromkeys(book_ids))
        if not unique_ids:
            return {}
        result = await self.db.execute(
            select(Book).where(
                Book.Id.in_(unique_ids),
                or_(
                    Book.VisibilityScope == "CATALOG",
                    and_(
                        Book.VisibilityScope == "PARENT_PRIVATE",
                        Book.OwnerParentId == actor_id,
                    ),
                ),
            )
        )
        return {row.Id: row for row in result.scalars().all()}

    async def session_book(self, session_id: UUID, actor_id: UUID):
        # Historical metadata must not depend on current catalog eligibility,
        # but private books must always belong to the authenticated parent.
        return await self.db.scalar(
            select(Book).join(ReadingSession, ReadingSession.BookId == Book.Id)
            .join(ChildProfile, ReadingSession.ChildId == ChildProfile.Id)
            .where(
                ReadingSession.Id == session_id,
                ChildProfile.ParentId == actor_id,
                or_(
                    Book.VisibilityScope == "CATALOG",
                    and_(
                        Book.VisibilityScope == "PARENT_PRIVATE",
                        Book.OwnerParentId == actor_id,
                    ),
                ),
            )
        )

    async def events(self, session_id: UUID):
        result = await self.db.execute(select(ReadingEvent).where(ReadingEvent.SessionId == session_id).order_by(ReadingEvent.StartMs, ReadingEvent.Id))
        return result.scalars().all()

    async def fluency(self, session_id: UUID):
        return await self.db.scalar(select(FluencyAssessment).where(FluencyAssessment.SessionId == session_id).order_by(FluencyAssessment.CreatedAt.desc(), FluencyAssessment.Id.desc()).limit(1))

    async def session_page_rows(self, session_id: UUID):
        result = await self.db.execute(
            select(ReadingSessionPage)
            .where(ReadingSessionPage.SessionId == session_id)
            .order_by(ReadingSessionPage.PageOrder, ReadingSessionPage.Id)
        )
        return result.scalars().all()

    async def questions(self, session_id: UUID):
        # History only needs the displayed question. Older records do not
        # require the tutor's page link or answer key to render a past session.
        result = await self.db.execute(
            select(
                ComprehensionQuestion.Id, ComprehensionQuestion.PageRevisionId,
                ComprehensionQuestion.Type, ComprehensionQuestion.Prompt,
                ComprehensionQuestion.SourceSpan, ComprehensionQuestion.Difficulty,
            )
            .where(ComprehensionQuestion.SessionId == session_id)
            .order_by(ComprehensionQuestion.CreatedAt, ComprehensionQuestion.Id)
        )
        return result.all()

    async def answer(self, question_id: UUID):
        return await self.db.scalar(select(ComprehensionAnswer).where(ComprehensionAnswer.QuestionId == question_id).order_by(ComprehensionAnswer.CreatedAt.desc(), ComprehensionAnswer.Id.desc()).limit(1))

    # Lấy lần trả lời mới nhất theo thứ tự tạo ổn định của từng câu hỏi trong phiên.
    async def answers_for_questions(self, question_ids: list[UUID]) -> dict[UUID, ComprehensionAnswer]:
        """Batch-load the newest comprehension answer for each question ID."""
        if not question_ids:
            return {}
        result = await self.db.execute(
            select(ComprehensionAnswer)
            .where(ComprehensionAnswer.QuestionId.in_(question_ids))
            .order_by(
                ComprehensionAnswer.QuestionId,
                ComprehensionAnswer.CreatedAt.desc(),
                ComprehensionAnswer.Id.desc(),
            )
        )
        answers: dict[UUID, ComprehensionAnswer] = {}
        for row in result.scalars().all():
            answers.setdefault(row.QuestionId, row)
        return answers


# Chuyển phiên đọc đã lưu thành dữ liệu cho màn lịch sử và kiểm tra quyền trước khi đọc chi tiết.
class HistoryService:
    def __init__(self, repository: HistoryRepository):
        self.repository = repository

    async def require_parent(self, actor_id: UUID):
        if await self.repository.role(actor_id) != "parent":
            raise HTTPException(status_code=403, detail="Access denied")

    # Áp dụng cùng quy tắc sở hữu cho lịch sử và tiến độ. Dùng 404 khi hồ sơ nằm ngoài phạm vi tài
    # khoản.
    async def require_child(self, child_id: UUID, actor_id: UUID):
        await self.require_parent(actor_id)
        if await self.repository.owned_child(child_id, actor_id) is None:
            raise HTTPException(status_code=404, detail="Resource not found")

    # Chuyển trạng thái phiên đã hoàn tất sang nhãn giao diện. Thời lượng còn trống khi phiên chưa
    # có thời điểm kết thúc.
    @staticmethod
    def summary(row, book: CatalogBookResponse | None = None):
        from app.services.child_progress.metrics import MAX_SESSION_MINUTES

        duration = None
        try:
            if row.EndedAt is not None:
                start_dt = row.StartedAt
                end_dt = row.EndedAt
                if (
                    start_dt is not None
                    and start_dt.tzinfo is not None
                    and end_dt.tzinfo is not None
                ):
                    start_dt = start_dt.astimezone(timezone.utc)
                    end_dt = end_dt.astimezone(timezone.utc)
                raw_ms = (end_dt - start_dt) // timedelta(milliseconds=1)
                # Preserve negative-duration validation errors (501); only cap absurd
                # positive wall-clock spans from abandoned/resumed sessions.
                # Danh sách chỉ có giờ mở và đóng, chưa tải các mốc hoạt động để loại quãng nghỉ
                # dài như ở màn chi tiết.
                duration = (
                    min(raw_ms, MAX_SESSION_MINUTES * 60 * 1000)
                    if raw_ms >= 0
                    else raw_ms
                )
            return HistorySessionSummaryRead(
                id=row.Id, child_id=row.ChildId, book_id=row.BookId,
                state="FINISHED" if row.State == "COMPLETED" else row.State,
                started_at=row.StartedAt, ended_at=row.EndedAt, duration_ms=duration,
                book=book,
            )
        except (ValidationError, TypeError, ValueError):
            # Unknown states and invalid timelines must never be guessed.
            raise HTTPException(status_code=501, detail="Session contract is not available yet") from None

    @staticmethod
    def safe_event_metadata(event) -> dict[str, object]:
        """Expose only the retry fields needed by a parent-facing history view."""
        # Chỉ trả các trường mô tả lượt luyện được phép hiển thị. Dữ liệu chẩn đoán và thông
        # tin thiết bị phải ở lại máy chủ.
        if event.Type != "WORD_RETRY" or not isinstance(event.Metadata, dict):
            return {}

        source = event.Metadata
        result: dict[str, object] = {}
        attempt = source.get("retry_attempt")
        if type(attempt) is int and 1 <= attempt <= 10000:
            result["retry_attempt"] = attempt

        incorrect_count = source.get("incorrect_retry_count")
        if type(incorrect_count) is int and 0 <= incorrect_count <= 3:
            result["incorrect_retry_count"] = incorrect_count

        resolution_status = source.get("resolution_status")
        if isinstance(resolution_status, str) and resolution_status in (
            "RETRYING", "SELF_CORRECTED", "UNRESOLVED",
        ):
            result["resolution_status"] = resolution_status

        original_status = source.get("original_status")
        if isinstance(original_status, str) and original_status in (
            "OMISSION",
            "MISPRONUNCIATION",
        ):
            result["original_status"] = original_status

        target_word = source.get("target_word")
        if isinstance(target_word, str) and target_word.strip():
            result["target_word"] = target_word.strip()[:100]

        recognized_text = source.get("recognized_text")
        if isinstance(recognized_text, str) and recognized_text.strip():
            result["recognized_text"] = recognized_text.strip()[:200]
        if source.get("skip_reason") == "TECHNICAL_OR_MANUAL":
            result["skip_reason"] = "TECHNICAL_OR_MANUAL"

        return result

    # Kiểm tra con trỏ phân trang và gom metadata sách theo trang để mỗi phiên dùng đúng dữ liệu của
    # cuốn đã đọc.
    async def list(self, child_id: UUID, actor_id: UUID, cursor: str | None, limit: int):
        await self.require_child(child_id, actor_id)
        page = 1
        if cursor is not None:
            match = re.fullmatch(r"page-([1-9][0-9]{0,5})", cursor)
            if match is None:
                raise HTTPException(status_code=422, detail="Invalid cursor")
            page = int(match.group(1))
            if not 1 <= page <= 100000:
                raise HTTPException(status_code=422, detail="Invalid cursor")
        # Lấy thêm một dòng để biết còn trang sau. Chỉ ghép
        # tên sách cho các phiên thật sự trả về lần này.
        rows = await self.repository.sessions(child_id, actor_id, (page - 1) * limit, limit)
        page_rows = rows[:limit]
        books_map: dict[UUID, CatalogBookResponse] = {}
        unavailable_book_ids: list[UUID] = []
        batch_loader = getattr(self.repository, "books_by_ids", None)
        if inspect.iscoroutinefunction(batch_loader) and page_rows:
            page_book_ids = [row.BookId for row in page_rows]
            raw_books = await batch_loader(page_book_ids, actor_id)
            if isinstance(raw_books, dict):
                # Distinguish authoritative absence from an incomplete/invalid DTO or
                # a repository without batch lookup. Do not disclose IDs outside this page.
                unavailable_book_ids = [
                    bid for bid in dict.fromkeys(page_book_ids) if bid not in raw_books
                ]
                for bid, book_row in raw_books.items():
                    try:
                        books_map[bid] = CatalogBookResponse.model_validate(book_row)
                    except ValidationError:
                        continue
        return SessionHistoryRead(
            sessions=[self.summary(row, book=books_map.get(row.BookId)) for row in page_rows],
            next_cursor=f"page-{page + 1}" if len(rows) > limit and page < 100000 else None,
            unavailable_book_ids=unavailable_book_ids,
        )

    # Tổng hợp sự kiện, độ lưu loát và câu hỏi của đúng phiên. Báo riêng phần dữ liệu thiếu hoặc
    # chưa đọc được để giao diện hiển thị chính xác.
    async def get(self, session_id: UUID, actor_id: UUID):
        await self.require_parent(actor_id)
        row = await self.repository.session(session_id, actor_id)
        if row is None:
            raise HTTPException(status_code=404, detail="Resource not found")
        summary = self.summary(row)
        page_rows = await self.repository.session_page_rows(session_id)
        events = await self.repository.events(session_id)
        assessment = await self.repository.fluency(session_id)
        questions = await self.repository.questions(session_id)
        event_dtos = []
        for event in events:
            try:
                dto = HistoryEventRead(
                    id=event.Id, session_id=event.SessionId, page_id=event.PageId,
                    page_revision_id=event.PageRevisionId, page_revision_word_id=event.WordId,
                    type=event.Type, start_ms=event.StartMs, end_ms=event.EndMs,
                    confidence=event.Confidence, status=event.Status,
                    # Never expose arbitrary diagnostic/device/account metadata.
                    metadata=self.safe_event_metadata(event),
                )
                # Không hiển thị sự kiện của phiên khác hoặc có mốc cuối sớm hơn mốc đầu. Các sự
                # kiện đọc được vẫn dùng bình thường.
                if dto.session_id != session_id or (dto.end_ms is not None and dto.end_ms < dto.start_ms):
                    continue
                event_dtos.append(dto)
            except (ValidationError, TypeError, ValueError):
                continue

        fluency = None
        if assessment is not None:
            metrics = None
            try:
                metrics = HistoryFluencyMetricsRead.model_validate(assessment.Metrics)
            except ValidationError:
                pass  # A legacy JSON shape is not equivalent to missing data.
            try:
                fluency = HistoryFluencyRead(metrics=metrics, score=assessment.Score, uncertainty=assessment.Uncertainty, model_version=assessment.ModelVersion)
            except ValidationError:
                pass

        comprehension = []
        question_partial = False
        answers_by_question: dict[UUID, ComprehensionAnswer] | None = None
        # Lấy câu trả lời mới nhất của từng câu hỏi trong một lượt truy vấn để chi tiết
        # phiên không phải đọc lại cơ sở dữ liệu cho từng câu.
        if isinstance(HistoryRepository, type) and isinstance(self.repository, HistoryRepository):
            answers_by_question = await self.repository.answers_for_questions(
                [question.Id for question in questions]
            )
        for question in questions:
            answer = (
                answers_by_question.get(question.Id)
                if answers_by_question is not None
                else await self.repository.answer(question.Id)
            )
            source_span = None
            try:
                source_span = SessionSourceSpanRead.model_validate(question.SourceSpan)
                if source_span.end_word_index_exclusive <= source_span.start_word_index:
                    source_span = None
            except ValidationError:
                pass
            difficulty = question.Difficulty
            if not isinstance(difficulty, (str, int, float)) or isinstance(difficulty, bool):
                difficulty = None
            if isinstance(difficulty, str) and (not difficulty.strip() or len(difficulty) > 120):
                difficulty = None
            if isinstance(difficulty, (int, float)) and not isfinite(difficulty):
                difficulty = None
            answer_dto = None
            if answer is not None:
                try:
                    answer_dto = HistoryAnswerRead(
                        answer_id=answer.Id, question_id=question.Id,
                        submitted_answer=answer.Answer, is_correct=answer.IsCorrect,
                        score=answer.Score, feedback_code=None,
                    )
                except ValidationError:
                    pass
            try:
                question_dto = HistoryQuestionRead(
                    id=question.Id, type=question.Type, prompt=question.Prompt,
                    page_revision_id=question.PageRevisionId, source_span=source_span,
                    difficulty=difficulty, answered=answer is not None,
                )
                comprehension.append(HistoryComprehensionRead(question=question_dto, answer=answer_dto))
                # Thiếu vị trí dẫn chứng, độ khó hoặc dữ liệu câu trả lời thì giữ phần câu hỏi
                # đọc được và đánh dấu chưa đầy đủ.
                question_partial |= source_span is None or difficulty is None or (answer is not None and answer_dto is None)
            except ValidationError:
                continue

        # Phân biệt phần chưa được ghi nhận với phần chỉ đọc được một số bản ghi hợp lệ.
        def section_status(total, readable, partial=False):
            if total == 0:
                return "absent"
            if readable == 0:
                return "unsupported"
            return "partial" if readable < total or partial else "available"

        from app.services.child_progress.metrics import SessionRow, session_minutes
        from app.services.reading_assessment import aggregate_assessment

        reports = await self.repository.comparison_reports(session_id)
        assessment_bundle = aggregate_assessment(session_id, reports, events)
        assessment_metrics = assessment_bundle["assessment"]
        summary_data = summary.model_dump()
        # Khi có mốc hoạt động trên trang, ưu tiên thời lượng tính từ các mốc ấy để giảm ảnh
        # hưởng của thời gian bé để màn hình mở.
        if row.EndedAt is not None and row.StartedAt is not None:
            # Màn chi tiết còn có thời gian của từng trang. Dùng cả các mốc này khi ước tính
            # phút hoạt động nên thời lượng có thể khác ở danh sách.
            activity_ts = [
                ts
                for ts in (
                    *(getattr(rep, "CreatedAt", None) for rep in reports),
                    *(getattr(ev, "CreatedAt", None) for ev in events),
                    *(getattr(pg, "StartedAt", None) for pg in page_rows),
                    *(getattr(pg, "CompletedAt", None) for pg in page_rows),
                )
                if ts is not None
            ]
            if activity_ts:
                active_min = session_minutes(
                    SessionRow(
                        id=row.Id,
                        book_id=row.BookId,
                        state=row.State,
                        started_at=row.StartedAt,
                        ended_at=row.EndedAt,
                    ),
                    activity_timestamps=activity_ts,
                    words_read=int(assessment_bundle.get("practiced_words") or 0),
                    pages_compared=len(reports),
                )
                summary_data["duration_ms"] = max(0, int(round(active_min * 60 * 1000)))
        return SessionDetailRead(
            **summary_data,
            assessment=assessment_metrics,
            # Số trang đã chọn lấy từ phạm vi của phiên. Phiên cũ chưa lưu danh sách trang cần
            # để trống thay vì suy đoán bé đọc xong.
            selected_range_pages=len(page_rows) if page_rows else None,
            pages_completed=(
                sum(1 for page_row in page_rows if page_row.Status == "COMPLETED")
                if page_rows
                else None
            ),
            selected_page_revision_ids=(
                [page_row.PageRevisionId for page_row in page_rows]
                if page_rows
                else ([] if row.SelectedPageRevisionId is None else [row.SelectedPageRevisionId])
            ),
            reference_page_revision_ids=list(dict.fromkeys(event.PageRevisionId for event in events if event.SessionId == session_id)),
            events=event_dtos, fluency_assessment=fluency, comprehension=comprehension,
            availability={
                "events": section_status(len(events), len(event_dtos)),
                "fluency": section_status(int(assessment is not None), int(fluency is not None), fluency is not None and fluency.metrics is None),
                "comprehension": section_status(len(questions), len(comprehension), question_partial),
            },
            report_id=None,
        )

    async def book(self, session_id: UUID, actor_id: UUID):
        await self.require_parent(actor_id)
        row = await self.repository.session_book(session_id, actor_id)
        if row is None:
            raise HTTPException(status_code=404, detail="Resource not found")
        try:
            return CatalogBookResponse.model_validate(row)
        except ValidationError:
            raise HTTPException(status_code=501, detail="Book metadata is not available yet") from None


# Trả lịch sử của một hồ sơ bé theo từng trang bằng con trỏ do API cấp.
@router.get("/history", response_model=SessionHistoryRead)
async def get_owned_history(
    child_id: UUID,
    cursor: str | None = Query(default=None),
    limit: int = Query(default=20, ge=1, le=100),
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    cursor = cursor if isinstance(cursor, str) else None
    limit = limit if isinstance(limit, int) and not isinstance(limit, bool) else 20
    return await HistoryService(HistoryRepository(db)).list(child_id, actor_id, cursor, limit)


# Tải chi tiết từ mã phiên đã lưu để phụ huynh có thể mở lại trực tiếp.
@router.get("/history/{session_id}", response_model=SessionDetailRead)
async def get_owned_session_detail(
    session_id: UUID,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    return await HistoryService(HistoryRepository(db)).get(session_id, actor_id)


# Cấp metadata sách trong phạm vi phiên cũ và quyền truy cập hiện tại của phụ huynh.
@router.get("/history/{session_id}/book", response_model=CatalogBookResponse)
async def get_owned_session_book(
    session_id: UUID,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    return await HistoryService(HistoryRepository(db)).book(session_id, actor_id)


# Trang xem lại phải khớp cả phiên, trang và bản nội dung đã được chấm. Sách có thể đã được
# biên tập sau khi bé đọc.
@router.get("/history/{session_id}/pages/{page_id}", response_model=ReadingPageDTO)
async def get_owned_report_page(
    session_id: UUID,
    page_id: UUID,
    revision_id: UUID,
    response: Response,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    response.headers["Cache-Control"] = "private, no-store, max-age=0"
    response.headers["Vary"] = "Authorization"
    return await ReadingContentService(ReadingContentRepository(db)).get_report_page(
        session_id, page_id, revision_id, actor_id
    )


# Cùng một API nhận cả yêu cầu so sánh tạm thời và lần chốt kết quả đầu tiên. Trường
# finalize quyết định cách lưu bằng chứng.
@router.post(
    "/sessions/{session_id}/compare",
    response_model=ReadingComparisonReportRead,
)
async def compare_reading(
    session_id: UUID,
    request: CompareReadingRequest,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    return await ReadingComparisonService(db).compare(
        session_id, actor_id, request
    )


@router.get(
    "/sessions/{session_id}/reports",
    response_model=ReadingSessionReportsRead,
)
async def get_session_reports(
    session_id: UUID,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    return await ReadingComparisonService(db).list_for_session(
        session_id, actor_id
    )


@router.delete("/reports/{report_id}")
async def delete_reading_report(
    report_id: UUID,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    return await ReadingComparisonService(db).delete(report_id, actor_id)


#Kadepham
from fastapi import UploadFile, File, Form
from sqlalchemy.orm import load_only
from app.schemas.reading import CameraPageMatchRead, ReviewedCameraPageRead, ReadingPageWordRead
from app.services.storage_service import download_object, download_object_async
from app.services.vision_page_matcher import valid_page_dimensions, vision_page_matcher

_ORIGINAL_DOWNLOAD_OBJECT = download_object

MAX_CAMERA_FRAME_BYTES = 8 * 1024 * 1024
MAX_CAMERA_CANDIDATE_PAGES = 100
MAX_CAMERA_STORAGE_CONCURRENCY = 8
_CAMERA_READ_CHUNK_BYTES = 256 * 1024
_WINDOWS_DRIVE_RE = re.compile(r"^[A-Za-z]:")


def _is_safe_storage_object_path(image_path: str) -> bool:
    """Allow only relative storage object keys; block URLs, local paths, and traversal."""
    if not isinstance(image_path, str):
        return False
    stripped = image_path.strip()
    if not stripped:
        return False
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in stripped):
        return False
    lowered = stripped.lower()
    if lowered.startswith(("http://", "https://", "file:", "ftp:", "data:")) or "://" in lowered:
        return False
    if stripped.startswith(("/", "\\")) or "\\" in stripped or _WINDOWS_DRIVE_RE.match(stripped):
        return False
    segments = [seg for seg in stripped.split("/") if seg]
    if not segments or any(seg in (".", "..") for seg in segments):
        return False
    return True


async def _read_and_validate_camera_frame(file: UploadFile) -> bytes:
    """Chunk-read uploaded camera image up to 8 MB and verify valid image dimensions."""
    chunks: list[bytes] = []
    total_bytes = 0
    try:
        while True:
            chunk = await file.read(_CAMERA_READ_CHUNK_BYTES)
            if not chunk:
                break
            total_bytes += len(chunk)
            if total_bytes > MAX_CAMERA_FRAME_BYTES:
                raise HTTPException(
                    status_code=413,
                    detail="Uploaded camera frame exceeds the 8 MB limit",
                )
            chunks.append(chunk)
    finally:
        await file.close()

    data = b"".join(chunks)
    if not data:
        raise HTTPException(status_code=422, detail="Uploaded camera frame is empty")

    await asyncio.to_thread(_validate_camera_image, data)
    return data


def _validate_camera_image(data: bytes) -> None:
    """Verify the original frame off the request loop before OpenCV drops alpha."""
    from app.services.source_image import require_opaque

    try:
        with Image.open(BytesIO(data)) as image:
            if not valid_page_dimensions(*image.size):
                raise HTTPException(status_code=422, detail="Uploaded image dimensions exceed allowed bounds")
            if image.format not in {"JPEG", "PNG", "WEBP"} or getattr(image, "n_frames", 1) != 1:
                raise ValueError("Expected a single camera frame")
            image.verify()
        with Image.open(BytesIO(data)) as verified_image:
            require_opaque(verified_image)
    except HTTPException:
        raise
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError):
        raise HTTPException(status_code=422, detail="Invalid or corrupt camera image") from None


async def _fetch_stored_page_bytes(
    image_path: str, *, bucket_name: str | None = None
) -> bytes | None:
    """Read stored page image strictly from Supabase Storage using validated object keys."""
    if not _is_safe_storage_object_path(image_path):
        return None
    cleaned_path = image_path.strip()
    try:
        if download_object is not _ORIGINAL_DOWNLOAD_OBJECT:
            return await asyncio.to_thread(
                download_object, cleaned_path, bucket_name=bucket_name
            )
        return await download_object_async(cleaned_path, bucket_name=bucket_name)
    except Exception:
        return None


async def _fetch_candidate_pages(rows) -> list[dict]:
    """Fetch bounded stored page images with a concurrency cap."""
    from app.database.config import SUPABASE_PRIVATE_BOOKS_BUCKET
    from app.policies.book_access import is_book_private

    bounded_rows = list(rows)[:MAX_CAMERA_CANDIDATE_PAGES]
    semaphore = asyncio.Semaphore(MAX_CAMERA_STORAGE_CONCURRENCY)

    async def _load_one(page_orm, book_row):
        bucket = SUPABASE_PRIVATE_BOOKS_BUCKET if is_book_private(book_row) else None
        async with semaphore:
            img_bytes = await _fetch_stored_page_bytes(page_orm.ImagePath, bucket_name=bucket)
        if not img_bytes:
            return None
        return {"page_orm": page_orm, "image_bytes": img_bytes}

    loaded = await asyncio.gather(*(_load_one(p, b) for p, b in bounded_rows))
    return [item for item in loaded if item is not None]


_UPLOAD_CHUNK_BYTES = 1024 * 1024
MAX_MATCH_PAGE_BOOK_CANDIDATES = 120
MAX_MATCH_PAGE_GLOBAL_CANDIDATES = 60


def _bounded_match_limit(default_limit: int) -> int:
    import os

    raw = (os.getenv("VIREAD_MAX_MATCH_PAGE_CANDIDATES") or "").strip()
    if raw:
        try:
            return max(1, min(200, int(raw)))
        except ValueError:
            pass
    return default_limit


async def _read_upload_bounded(
    file: UploadFile,
    *,
    max_bytes: int = MAX_SCAN_IMAGE_BYTES,
) -> bytes:
    """Read an uploaded image in bounded chunks and fail fast with HTTP 413 above limit."""
    chunks: list[bytes] = []
    total = 0
    try:
        while True:
            chunk = await file.read(_UPLOAD_CHUNK_BYTES)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise HTTPException(
                    status_code=413,
                    detail="Image exceeds the 12 MB limit",
                )
            chunks.append(chunk)
    finally:
        try:
            await file.close()
        except Exception:
            pass
    return b"".join(chunks)


async def _build_match_candidates(
    rows: list[tuple[_CameraCandidatePage, _CameraCandidateBook]],
) -> list[dict[str, object]]:
    """Resolve candidate page ORB descriptors using the bounded LRU cache before hitting Storage."""
    import asyncio

    from app.database.config import SUPABASE_PRIVATE_BOOKS_BUCKET
    from app.policies.book_access import is_book_private

    candidates: list[dict[str, object]] = []
    missing: list[tuple[_CameraCandidatePage, str | None, tuple[str, str]]] = []
    for p, book_row in rows:
        if not p.CurrentVerifiedRevisionId or not p.SourceImageSha256:
            continue
        cache_key = (f"{p.Id}:{p.CurrentVerifiedRevisionId}:{p.SourceImageSha256}", str(p.ImagePath or ""))
        cached = vision_page_matcher.get_cached_features(cache_key)
        if cached is not None:
            candidates.append(
                {
                    "page_orm": p,
                    "features": cached,
                    "db_resized_size": vision_page_matcher.get_cached_size(cache_key),
                    "cache_key": cache_key,
                }
            )
            continue
        bucket = SUPABASE_PRIVATE_BOOKS_BUCKET if is_book_private(book_row) else None
        missing.append((p, bucket, cache_key))

    if missing:
        sem = asyncio.Semaphore(4)

        async def _load_one(
            page_orm: _CameraCandidatePage, bucket_name: str | None, key: tuple[str, str]
        ) -> dict[str, object] | None:
            async with sem:
                img_bytes = await _fetch_stored_page_bytes(
                    page_orm.ImagePath, bucket_name=bucket_name
                )
                if not img_bytes or sha256(img_bytes).hexdigest() != page_orm.SourceImageSha256:
                    return None
                features = await asyncio.to_thread(
                    vision_page_matcher.compute_and_cache_features, key, img_bytes
                )
                del img_bytes
            if features is None:
                return None
            return {
                "page_orm": page_orm,
                "features": features,
                "db_resized_size": vision_page_matcher.get_cached_size(key),
                "cache_key": key,
            }

        loaded = await asyncio.gather(
            *(_load_one(p, bucket, key) for p, bucket, key in missing)
        )
        for item in loaded:
            if item is not None:
                candidates.append(item)

    return candidates


async def _match_camera_candidates(
    camera_bytes: bytes, rows: list[tuple[_CameraCandidatePage, _CameraCandidateBook]],
) -> dict:
    """Narrow only the already authorized list. No photograph becomes a receipt."""
    digest = sha256(camera_bytes).hexdigest()
    exact = [row for row in rows if row[0].SourceImageSha256 == digest]
    if len(exact) != 1:
        return {"matched": False, "confidence": 0.0}
    # For the exact raster, avoid downloading every other book. Still verify
    # storage bytes on a miss, and recheck the current revision after matching.
    candidates = await _build_match_candidates(exact)
    if not candidates:
        raise HTTPException(
            status_code=503,
            detail="Could not read the image from Supabase Storage",
        )
    return await asyncio.to_thread(vision_page_matcher.match_page, camera_bytes, candidates)


async def _reviewed_camera_match(
    db: AsyncSession, actor_id: UUID, match_res: dict,
) -> CameraPageMatchRead:
    """Recheck the match after Storage/OpenCV. Send only the current reviewed words."""
    from app.services.vision_page_matcher import project_page_lines_to_camera

    candidate: _CameraCandidatePage = match_res["page"]["page_orm"]
    page = await OfflineReadingService(db).reviewed_camera_page(
        actor_id, candidate.BookId, candidate.Id, candidate.CurrentVerifiedRevisionId,
        image_sha256=candidate.SourceImageSha256,
    )
    words = [word.model_dump() for word in page.words]
    projection = project_page_lines_to_camera(
        match_res.get("homography_cam_to_db"),
        cam_size=match_res.get("cam_resized_size"),
        db_size=match_res.get("db_resized_size"),
        words=words,
    )
    return CameraPageMatchRead(
        framing_valid=True,
        matched=True,
        book_id=candidate.BookId,
        status_code="MATCHED",
        exact_image=True,
        message=f"ViRead đã tìm thấy trang {page.page_number} trong thư viện.",
        confidence=match_res["confidence"],
        review_status="VERIFIED_LIBRARY_PAGE",
        matched_page=ReviewedCameraPageRead(
            text=page.text,
            page_id=page.page_id,
            page_revision_id=page.page_revision_id,
            page_number=page.page_number,
            confidence=match_res["confidence"],
            width=page.width,
            height=page.height,
            words=[ReadingPageWordRead(**word) for word in words],
        ),
        homography_matrix=projection["homography_matrix"],
        page_quad=projection["page_quad"],
        spotlight_lines=projection["spotlight_lines"],
    )


_limit_camera_ocr = rate_limit("reading_ocr", default_max=20, default_window=60.0)


async def _submit_camera_page(
    db: AsyncSession, actor_id: UUID, camera_bytes: bytes, *,
    book_id: UUID | None, child_id: UUID | None, idempotency_key: UUID | None,
) -> CameraPageMatchRead:
    """One capture, one authorized OCR job. Never promote a visual resemblance."""
    if child_id is None or idempotency_key is None:
        raise HTTPException(status_code=422, detail="Camera scan requires a child and upload identity")
    await _limit_camera_ocr(actor_id)
    service = LocalOcrScanService(LocalOcrScanRepository(db))
    # Reuse the normal upload path, including family scope, both raster
    # hashes, previous holds, the current review policy and idempotency.
    with BytesIO(camera_bytes) as source:
        job = await service.enqueue_scan_page_job(
            actor_id, UploadFile(file=source, filename="camera-frame.jpg"),
            book_id=book_id, child_id=child_id, idempotency_key=idempotency_key,
            request_id=str(idempotency_key),
        )
    result = job.result
    if (
        job.child_id != child_id or job.book_id != book_id
        or (result and (job.status != "SUCCEEDED" or result.scan_job_id != job.job_id))
    ):
        raise HTTPException(status_code=409, detail="Camera scan identity changed")
    if result and result.matched:
        page = result.matched_page
        if (
            result.review_status != "VERIFIED_IMAGE" or result.match_confidence != 1
            or not page or page.confidence != 1 or not result.matched_book_id
            or (book_id and book_id != result.matched_book_id)
        ):
            raise HTTPException(status_code=409, detail="Camera page is unavailable")
        candidate = _CameraCandidatePage(
            page.page_id, result.matched_book_id, page.page_number, None,
            page.page_revision_id, sha256(camera_bytes).hexdigest(),
        )
        return await _reviewed_camera_match(
            db, actor_id, {"page": {"page_orm": candidate}, "confidence": 1.0},
        )
    return CameraPageMatchRead(
        status_code="SCAN_SUBMITTED", framing_valid=True, matched=False,
        confidence=0.0, scan_job=job, message="ViRead đã nhận trang sách.",
    )


@router.post("/books/{book_id}/match-page", response_model=CameraPageMatchRead)
async def match_book_page_from_camera(
    book_id: UUID,
    file: UploadFile = File(...),
    child_id: Annotated[UUID | None, Form()] = None,
    idempotency_key: Annotated[UUID | None, Form()] = None,
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("reading_match", default_max=60, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
):
    """
    Nhận frame ảnh từ Camera của trẻ, kiểm tra sách đã đặt đúng khung chưa,
    sau đó nhận diện xem đó là trang số mấy trong cuốn sách `book_id`.
    """
    import asyncio

    await HistoryService(HistoryRepository(db)).require_parent(actor_id)
    await _release_db(db)

    camera_bytes = await _read_and_validate_camera_frame(file)
    framing = await asyncio.to_thread(vision_page_matcher.check_framing, camera_bytes)

    if not framing["framing_valid"]:
        return CameraPageMatchRead(
            framing_valid=False,
            matched=False,
            status_code=framing["status_code"],
            message=framing["message"],
            confidence=0.0,
            matched_page=None,
        )

    if child_id is not None or idempotency_key is not None:
        return await _submit_camera_page(
            db, actor_id, camera_bytes, book_id=book_id, child_id=child_id,
            idempotency_key=idempotency_key,
        )

    # Legacy lookup requests never implicitly store the camera image.
    from app.policies.book_access import (
        is_private_book,
        is_private_page_readable,
    )

    max_candidates = max(2, _bounded_match_limit(MAX_MATCH_PAGE_BOOK_CANDIDATES))
    pages_result = await db.execute(
        select(BookPage, Book, PageRevision.ProcessingMeta["source_image_sha256"].as_string())
        .options(
            load_only(
                BookPage.Id,
                BookPage.BookId,
                BookPage.PageNumber,
                BookPage.ImagePath,
                BookPage.CurrentVerifiedRevisionId,
            ),
            load_only(Book.Id, Book.VisibilityScope),
        )
        .join(Book, Book.Id == BookPage.BookId)
        .join(PageRevision, PageRevision.Id == BookPage.CurrentVerifiedRevisionId)
        .where(
            BookPage.BookId == book_id,
            PageRevision.ProcessingMeta["source_image_sha256"].as_string() == sha256(camera_bytes).hexdigest(),
            CatalogRepository.eligible_page(),
            BookPage.CurrentVerifiedRevisionId.is_not(None),
            CatalogRepository.readable_book(actor_id),
            or_(
                ~is_private_book(),
                is_private_page_readable(),
            ),
        )
        .order_by(BookPage.PageNumber)
        .limit(max_candidates)
    )
    rows = pages_result.all()[:max_candidates]
    candidate_rows = _snapshot_camera_candidates(rows)
    await _release_db(db)

    if not candidate_rows:
        raise HTTPException(status_code=404, detail="Resource not found")

    match_res = await _match_camera_candidates(camera_bytes, candidate_rows)

    if not match_res["matched"]:
        return CameraPageMatchRead(
            framing_valid=True,
            matched=False,
            status_code="LOW_CONFIDENCE",
            message="Sách đã vào khung nhưng mình chưa nhìn rõ trang mấy. Bé giữ sách phẳng và gần hơn một chút nhé!",
            confidence=match_res["confidence"],
            matched_page=None,
        )

    return await _reviewed_camera_match(db, actor_id, match_res)


@router.post("/match-page", response_model=CameraPageMatchRead)
async def match_page_global_from_camera(
    file: UploadFile = File(...),
    child_id: Annotated[UUID | None, Form()] = None,
    idempotency_key: Annotated[UUID | None, Form()] = None,
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("reading_match", default_max=60, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
):
    """
    Nhận diện sách và trang toàn cục từ Camera (dành cho Dashboard).
    So khớp frame ảnh với các trang sách ACTIVE trong phạm vi tối đa cho phép để tìm cuốn sách và trang tương ứng.
    """
    import asyncio

    await HistoryService(HistoryRepository(db)).require_parent(actor_id)
    await _release_db(db)

    camera_bytes = await _read_and_validate_camera_frame(file)
    framing = await asyncio.to_thread(vision_page_matcher.check_framing, camera_bytes)

    if not framing["framing_valid"]:
        return CameraPageMatchRead(
            framing_valid=False,
            matched=False,
            book_id=None,
            status_code=framing["status_code"],
            message=framing["message"],
            confidence=0.0,
            matched_page=None,
        )

    if child_id is not None or idempotency_key is not None:
        return await _submit_camera_page(
            db, actor_id, camera_bytes, book_id=None, child_id=child_id,
            idempotency_key=idempotency_key,
        )

    # Apply the digest before the limit so a second edition cannot hide beyond it.
    from app.policies.book_access import (
        is_private_book,
        is_private_page_readable,
    )

    max_candidates = max(2, _bounded_match_limit(MAX_MATCH_PAGE_GLOBAL_CANDIDATES))
    pages_result = await db.execute(
        select(BookPage, Book, PageRevision.ProcessingMeta["source_image_sha256"].as_string())
        .options(
            load_only(
                BookPage.Id,
                BookPage.BookId,
                BookPage.PageNumber,
                BookPage.ImagePath,
                BookPage.CurrentVerifiedRevisionId,
            ),
            load_only(Book.Id, Book.VisibilityScope),
        )
        .join(Book, Book.Id == BookPage.BookId)
        .join(PageRevision, PageRevision.Id == BookPage.CurrentVerifiedRevisionId)
        .where(
            PageRevision.ProcessingMeta["source_image_sha256"].as_string() == sha256(camera_bytes).hexdigest(),
            CatalogRepository.eligible_page(),
            BookPage.CurrentVerifiedRevisionId.is_not(None),
            CatalogRepository.readable_book(actor_id),
            or_(
                ~is_private_book(),
                is_private_page_readable(),
            ),
        )
        .order_by(BookPage.BookId, BookPage.PageNumber)
        .limit(max_candidates)
    )
    rows = pages_result.all()[:max_candidates]
    candidate_rows = _snapshot_camera_candidates(rows)
    await _release_db(db)

    if not candidate_rows:
        raise HTTPException(status_code=404, detail="No active books or pages found")

    match_res = await _match_camera_candidates(camera_bytes, candidate_rows)

    if not match_res["matched"]:
        return CameraPageMatchRead(
            framing_valid=True,
            matched=False,
            book_id=None,
            status_code="LOW_CONFIDENCE",
            message="Sách đã vào khung nhưng mình chưa nhận diện được trang. Bé giữ sách phẳng và gần hơn một chút nhé!",
            confidence=match_res["confidence"],
            matched_page=None,
        )

    return await _reviewed_camera_match(db, actor_id, match_res)


from app.schemas.reading import (
    OfflineReadingPackResponse,
    OfflineReadingSyncRequest,
    OfflineReadingSyncResponse,
    QuietReadingStartResponse,
)
from app.services.offline_reading_service import OfflineReadingService


@router.get("/books/{book_id}/quiet-start", response_model=QuietReadingStartResponse)
async def open_quiet_book(
    book_id: UUID,
    response: Response,
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("reading_offline_pack", default_max=20, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
):
    """Open a book cover without a scored session, microphone or media URLs."""
    response.headers["Cache-Control"] = "private, no-store, max-age=0"
    response.headers["Vary"] = "Authorization"
    return await OfflineReadingService(db).open_quiet_book(actor_id, book_id)


@router.get("/books/{book_id}/offline-pack", response_model=OfflineReadingPackResponse)
async def get_book_offline_reading_pack(
    book_id: UUID,
    request: Request,
    response: Response,
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("reading_offline_pack", default_max=20, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
    text_only: bool = False,
    page_id: UUID | None = None,
    page_revision_id: UUID | None = None,
    include_media: bool = True,
):
    """Return the offline pack, or one verified page without media for quiet reading."""
    response.headers["Cache-Control"] = "private, no-store, max-age=0"
    response.headers["Vary"] = "Authorization"
    base_url = str(getattr(request, "base_url", "") or "") or None
    return await OfflineReadingService(db).build_offline_pack(
        actor_id, book_id, base_url=base_url, text_only=text_only,
        page_id=page_id, page_revision_id=page_revision_id, include_media=include_media,
    )


# Đường đồng bộ theo cả phiên dành cho máy khách lưu gói đọc cũ. Gói gửi từng sự kiện sử
# dụng sync-outbox ở bộ định tuyến ngoại tuyến.
@router.post("/offline-sync", response_model=OfflineReadingSyncResponse)
async def sync_offline_reading_session(
    payload: OfflineReadingSyncRequest,
    response: Response,
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("reading_offline_sync", default_max=30, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
):
    """Idempotently synchronize a deferred offline reading session via deterministic uuid5 PK."""
    response.headers["Cache-Control"] = "private, no-store, max-age=0"
    result = await OfflineReadingService(db).sync_offline_session(actor_id, payload)
    await update_saved_progress(db, payload.child_id, actor_id)
    return result


from fastapi import Header, Request
from app.repositories.local_ocr_scan_repository import LocalOcrScanRepository
from app.schemas.reading import (
    LastReviewedPageRead,
    LocalOcrPageScanJobListRead,
    LocalOcrPageScanJobRead,
    LocalOcrPageScanRead,
)
from app.services.local_ocr_scan_service import LocalOcrScanService


@router.get("/scan-page-ocr/last-reviewed", response_model=LastReviewedPageRead | None)
async def last_reviewed_page(
    child_id: UUID,
    response: Response,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    response.headers["Cache-Control"] = "private, no-store, max-age=0"
    response.headers["Vary"] = "Authorization"
    return await LocalOcrScanService(LocalOcrScanRepository(db)).last_reviewed_page(
        actor_id, child_id,
    )


@router.post("/scan-page-ocr", response_model=LocalOcrPageScanRead)
async def scan_page_with_local_ocr(
    request: Request,
    file: UploadFile = File(...),
    book_id: UUID | None = Form(default=None),
    child_id: UUID | None = Form(default=None),
    idempotency_key: UUID | None = Form(default=None),
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("reading_ocr", default_max=20, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
):
    """Run local Vietnamese OCR on an uploaded/photographed book page and match verified catalog pages."""
    book_id = book_id if isinstance(book_id, (UUID, str)) else None
    child_id = child_id if isinstance(child_id, (UUID, str)) else None
    idempotency_key = (
        idempotency_key if isinstance(idempotency_key, (UUID, str)) else None
    )
    request_id = str(getattr(request.state, "request_id", ""))
    return await LocalOcrScanService(LocalOcrScanRepository(db)).scan_page(
        actor_id,
        file,
        request_id=request_id,
        book_id=book_id,
        child_id=child_id,
        idempotency_key=idempotency_key,
    )


@router.post(
    "/scan-page-ocr/jobs",
    response_model=LocalOcrPageScanJobRead,
    status_code=202,
)
async def enqueue_scan_page_ocr_job(
    request: Request,
    file: UploadFile = File(...),
    book_id: UUID | None = Form(default=None),
    child_id: UUID | None = Form(default=None),
    idempotency_key: UUID | None = Form(default=None),
    idempotency_key_header: str | None = Header(default=None, alias="Idempotency-Key"),
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("reading_ocr", default_max=20, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
):
    """Enqueue an asynchronous Vietnamese OCR page scan job (safe even while remote worker is offline)."""
    book_id = book_id if isinstance(book_id, (UUID, str)) else None
    child_id = child_id if isinstance(child_id, (UUID, str)) else None
    idempotency_key = (
        idempotency_key if isinstance(idempotency_key, (UUID, str)) else None
    )
    idempotency_key_header = (
        idempotency_key_header if isinstance(idempotency_key_header, str) else None
    )
    request_id = str(getattr(request.state, "request_id", ""))
    return await LocalOcrScanService(LocalOcrScanRepository(db)).enqueue_scan_page_job(
        actor_id,
        file,
        request_id=request_id,
        book_id=book_id,
        child_id=child_id,
        idempotency_key=idempotency_key,
        idempotency_key_raw=idempotency_key_header,
    )


@router.get(
    "/scan-page-ocr/jobs",
    response_model=LocalOcrPageScanJobListRead,
)
async def list_scan_page_ocr_jobs(
    request: Request,
    active_only: bool = Query(default=True),
    limit: int = Query(default=10, ge=1, le=20),
    child_id: UUID | None = None,
    book_id: UUID | None = None,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    """List authenticated parent's own queued/recent async page scan OCR jobs."""
    active_only = active_only if isinstance(active_only, bool) else True
    limit = limit if isinstance(limit, int) and not isinstance(limit, bool) else 10
    request_id = str(getattr(request.state, "request_id", ""))
    return await LocalOcrScanService(LocalOcrScanRepository(db)).list_scan_page_jobs(
        actor_id,
        request_id=request_id,
        active_only=active_only,
        limit=limit,
        child_id=child_id,
        book_id=book_id,
    )


@router.post("/scan-page-ocr/jobs/{job_id}/review", response_model=LocalOcrPageScanRead)
async def review_edited_scan_page(
    request: Request,
    job_id: UUID,
    file: UploadFile = File(...),
    text: str = Form(..., min_length=1, max_length=5000),
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("reading_ocr", default_max=20, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await LocalOcrScanService(LocalOcrScanRepository(db)).review_edited_scan(
            actor_id, job_id, file, text, request_id=str(getattr(request.state, "request_id", "")),
        )
    finally:
        await file.close()


@router.get(
    "/scan-page-ocr/submissions/{submission_id}",
    response_model=LocalOcrPageScanJobRead,
)
async def get_camera_scan_submission(
    submission_id: UUID,
    child_id: UUID,
    response: Response,
    book_id: UUID | None = None,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    """Recover this family's camera receipt after a connection interruption."""
    response.headers["Cache-Control"] = "private, no-store"
    return await LocalOcrScanService(LocalOcrScanRepository(db)).get_camera_submission(
        actor_id, submission_id, child_id=child_id, book_id=book_id,
    )


@router.get(
    "/scan-page-ocr/jobs/{job_id}",
    response_model=LocalOcrPageScanJobRead,
)
async def get_scan_page_ocr_job(
    job_id: UUID,
    request: Request,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    """Poll owner-scoped status and final result for an async page scan OCR job."""
    request_id = str(getattr(request.state, "request_id", ""))
    return await LocalOcrScanService(LocalOcrScanRepository(db)).get_scan_page_job(
        actor_id,
        job_id,
        request_id=request_id,
    )


@router.delete(
    "/scan-page-ocr/jobs/{job_id}",
    response_model=LocalOcrPageScanJobRead,
)
async def cancel_scan_page_ocr_job(
    job_id: UUID,
    request: Request,
    actor_id: UUID = Depends(get_current_parent_id),
    db: AsyncSession = Depends(get_db),
):
    """Cancel an active owner-scoped async page scan OCR job and clean its temp image."""
    request_id = str(getattr(request.state, "request_id", ""))
    return await LocalOcrScanService(LocalOcrScanRepository(db)).cancel_scan_page_job(
        actor_id,
        job_id,
        request_id=request_id,
    )


