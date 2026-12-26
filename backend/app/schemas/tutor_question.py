"""Public DTOs for the AI tutor question flow.

Pre-answer payloads never include the expected answer; post-submission results
return ``correct_answer`` so the UI can confirm or reveal the right choice.
"""

from __future__ import annotations

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator


class TutorSourceSpanRead(BaseModel):
    start_word_index: int = Field(ge=0)
    end_word_index_exclusive: int = Field(ge=0)
    sentence_index: int | None = None


class TutorQuestionRead(BaseModel):
    id: UUID
    type: Literal["FACTUAL", "CLOZE", "VOCABULARY"]
    prompt: str
    page_revision_id: UUID
    source_span: TutorSourceSpanRead
    difficulty: int = Field(ge=1, le=3)
    answered: bool


class TutorChoiceRead(BaseModel):
    id: str
    label: str
    value: str


class TutorQuestionSetRead(BaseModel):
    """Result of the (idempotent) generation call."""

    session_id: UUID
    total: int = Field(ge=0)
    source: Literal["AI", "RULE_BASED"] | None = None
    created: bool
    unavailable_reason: Literal["DISABLED", "INSUFFICIENT_SOURCE"] | None = None


class TutorNextQuestionRead(BaseModel):
    """The next question the child has not answered or skipped."""

    question: TutorQuestionRead | None
    choices: list[TutorChoiceRead]
    progress_label: str
    position: int = Field(ge=0)
    total: int = Field(ge=0)
    completed: bool


class TutorClueRead(BaseModel):
    question_id: UUID
    page_revision_id: UUID
    clue: str | None = Field(max_length=240)


class TutorAnswerRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    answer: str = Field(min_length=1, max_length=200)

    @field_validator("answer")
    @classmethod
    def _not_blank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Answer must not be blank")
        return value


# Chỉ phản hồi sau khi nộp mới có thể kèm đáp án đúng. Mã câu trả lời giúp giao diện nhận
# lại kết quả đã lưu nếu phải gửi lại.
class TutorAnswerResultRead(BaseModel):
    answer_id: UUID
    question_id: UUID
    submitted_answer: str
    is_correct: bool
    score: float
    feedback_code: Literal["CORRECT", "TRY_AGAIN"]
    story_hint: str | None = None
    correct_answer: str | None = None
