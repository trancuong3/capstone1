"""Authenticated endpoints for the AI progress assessment of a child."""

from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_parent_id, get_db
from app.repositories.child_progress_repository import ChildProgressRepository
from app.schemas.child_progress import (
    AssessmentRequest,
    ChildProgressAssessmentRead,
)
from app.services.child_progress_service import ChildProgressService
from app.services.rate_limiter import rate_limit

router = APIRouter()


def _service(db: AsyncSession) -> ChildProgressService:
    return ChildProgressService(ChildProgressRepository(db))


# Đọc đánh giá theo số ngày của đúng hồ sơ. Điểm và chỉ số được xây dựng từ bằng chứng đã lưu.
@router.get(
    "/children/{child_id}/progress-assessment",
    response_model=ChildProgressAssessmentRead,
)
async def get_progress_assessment(
    child_id: UUID,
    days: int = Query(default=30, ge=7, le=90),
    teacher_gender: str | None = Query(default=None, pattern="^(female|male)$"),
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("child_progress_read", default_max=60, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
):
    """Scores and metrics now; comments are the cached AI text or offline comments."""
    safe_gender = (
        teacher_gender if isinstance(teacher_gender, str) and teacher_gender in ("female", "male") else None
    )
    resolved_days = days if isinstance(days, int) and not isinstance(days, bool) else 30
    extra_kwargs = {"teacher_gender": safe_gender} if safe_gender is not None else {}
    # Khi mở màn hình, lấy chỉ số và dùng lại nhận xét có sẵn hoặc nhận xét theo quy tắc.
    # Chỉ yêu cầu POST mới có thể gọi AI.
    return await _service(db).assess(
        child_id,
        actor_id,
        days=resolved_days,
        use_ai=False,
        **extra_kwargs,
    )


# Tạo nhận xét cho kỳ đánh giá hiện tại sau khi kiểm quyền và giới hạn tần suất yêu cầu.
@router.post(
    "/children/{child_id}/progress-assessment",
    response_model=ChildProgressAssessmentRead,
)
async def create_progress_assessment(
    child_id: UUID,
    payload: AssessmentRequest,
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("child_progress_ai", default_max=20, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
):
    """Ask the AI to write the assessment (cached while the data is unchanged)."""
    return await _service(db).assess(
        child_id,
        actor_id,
        days=payload.days,
        use_ai=True,
        refresh=payload.refresh,
        teacher_gender=payload.teacher_gender,
    )
