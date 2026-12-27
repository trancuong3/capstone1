"""Authenticated endpoints for the AI tutor comprehension questions."""

from uuid import UUID

from fastapi import APIRouter, Depends, Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_parent_id, get_db
from app.repositories.tutor_question_repository import TutorQuestionRepository
from app.schemas.tutor_question import (
    TutorAnswerRequest,
    TutorAnswerResultRead,
    TutorClueRead,
    TutorNextQuestionRead,
    TutorQuestionSetRead,
)
from app.services.rate_limiter import rate_limit
from app.services.tutor_question_service import TutorQuestionService

router = APIRouter()


def _service(db: AsyncSession) -> TutorQuestionService:
    return TutorQuestionService(TutorQuestionRepository(db))


# Chuẩn bị bộ câu hỏi cho một phiên đã kết thúc. Dịch vụ dùng lại bộ đã lưu nếu phụ huynh
# hoặc bé mở lại phần đọc hiểu.
@router.post(
    "/sessions/{session_id}/questions/generate",
    response_model=TutorQuestionSetRead,
)
async def generate_questions(
    session_id: UUID,
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("tutor_questions_generate", default_max=30, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
):
    """Create questions for a finished reading session. Safe to call repeatedly."""
    return await _service(db).generate_for_session(session_id, actor_id)


# Tiếp tục từ trạng thái trên máy chủ để các câu đã trả lời hay bỏ qua không xuất hiện lại
# sau khi tải trang.
@router.get(
    "/sessions/{session_id}/questions/next",
    response_model=TutorNextQuestionRead,
)
async def next_question(
    session_id: UUID,
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("tutor_questions", default_max=120, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
):
    """Return the next question the child has not answered or skipped."""
    return await _service(db).next_question(session_id, actor_id)


@router.get(
    "/sessions/{session_id}/questions/{question_id}/clue",
    response_model=TutorClueRead,
)
async def reading_clue(
    session_id: UUID,
    question_id: UUID,
    response: Response,
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("tutor_questions", default_max=120, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
):
    """Give a clue for the active question without submitting or revealing an answer."""
    response.headers["Cache-Control"] = "private, no-store"
    return await _service(db).reading_clue(session_id, question_id, actor_id)


@router.post("/sessions/{session_id}/questions/skip", status_code=204)
async def skip_questions(
    session_id: UUID,
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("tutor_questions", default_max=120, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
):
    await _service(db).skip_remaining(session_id, actor_id)


@router.post("/sessions/{session_id}/questions/{question_id}/skip", status_code=204)
async def skip_question(
    session_id: UUID,
    question_id: UUID,
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("tutor_questions", default_max=120, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
):
    """Skip one question without grading it or revealing its answer."""
    await _service(db).skip_question(session_id, question_id, actor_id)


# Chấm theo cặp mã phiên và câu hỏi. Điểm trả về cũng là điểm đã ghi vào lịch sử của câu đó.
@router.post(
    "/sessions/{session_id}/questions/{question_id}/answer",
    response_model=TutorAnswerResultRead,
)
async def submit_answer(
    session_id: UUID,
    question_id: UUID,
    payload: TutorAnswerRequest,
    actor_id: UUID = Depends(get_current_parent_id),
    _rate_limited: None = Depends(
        rate_limit("tutor_questions", default_max=120, default_window=60.0)
    ),
    db: AsyncSession = Depends(get_db),
):
    """Grade an answer on the server; reveal ``correct_answer`` only after submission."""
    return await _service(db).submit_answer(session_id, question_id, actor_id, payload.answer)
