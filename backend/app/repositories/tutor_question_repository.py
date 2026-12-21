from __future__ import annotations

from uuid import UUID

from sqlalchemy import and_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import (
    Book,
    ChildProfile,
    Profile,
    ComprehensionAnswer,
    ComprehensionQuestion,
    PageRevision,
    PageRevisionWord,
    ReadingSession,
    ReadingSessionPage,
    ReadingComparisonReport,
    BookPage,
)
from app.repositories.book_repository import CatalogRepository
from app.repositories.reading_comparison_repository import ReadingComparisonRepository
from app.policies.book_access import has_current_page_review
from app.services.ocr_ai.page_review import ILLUSTRATED_POLICY
from app.services.ocr_ai.story_review import DraftComprehensionQuestion
from app.services.reviewed_reading_words import require_reviewed_words
from app.services.tutor_questions.text_utils import normalize_text


def _current_revision():
    return and_(
        BookPage.Id == PageRevision.PageId,
        BookPage.CurrentVerifiedRevisionId == PageRevision.Id,
        BookPage.LifecycleStatus == "ACTIVE",
        PageRevision.VerificationStatus == "VERIFIED",
        has_current_page_review(),
    )


def _reviewed_question(row) -> bool:
    question, mode, page_number, receipt = row
    if mode != "MICRO_STORY_SEED":
        return True
    span = question.SourceSpan
    choices = span.get("choices") if isinstance(span, dict) else None
    if (
        not isinstance(receipt, dict) or receipt.get("policy") != ILLUSTRATED_POLICY
        or receipt.get("source") != "micro_story" or not isinstance(receipt.get("question_sha256"), list)
        or not isinstance(choices, list) or not all(isinstance(choice, str) for choice in choices)
        or not isinstance(question.Prompt, str) or not isinstance(question.ExpectedAnswer, str)
        or question.AcceptedAnswers != [normalize_text(question.ExpectedAnswer)]
    ):
        return False
    digest = DraftComprehensionQuestion(
        page_number, question.Prompt, tuple(choices), question.ExpectedAnswer,
    ).digest()
    return digest in receipt["question_sha256"]


class TutorQuestionRepository:
    """Persistence-only access for generated comprehension questions."""

    def __init__(self, db: AsyncSession):
        self.db = db

    async def owned_session(self, session_id: UUID, parent_id: UUID) -> ReadingSession | None:
        return await self.db.scalar(
            select(ReadingSession)
            .join(Book, Book.Id == ReadingSession.BookId)
            .join(ChildProfile, ChildProfile.Id == ReadingSession.ChildId)
            .join(Profile, Profile.Id == ChildProfile.ParentId)
            .where(
                ReadingSession.Id == session_id,
                ChildProfile.ParentId == parent_id,
                Profile.Role == "parent",
                Profile.Active == 1,
                CatalogRepository.readable_book(parent_id),
            )
        )

    # Khóa phiên sau khi xác minh chủ hồ sơ để hai lần tạo bộ câu hỏi đồng thời không cùng
    # ghi một bộ mới.
    async def owned_session_for_update(
        self, session_id: UUID, parent_id: UUID
    ) -> ReadingSession | None:
        return await self.db.scalar(
            select(ReadingSession)
            .join(Book, Book.Id == ReadingSession.BookId)
            .join(ChildProfile, ChildProfile.Id == ReadingSession.ChildId)
            .join(Profile, Profile.Id == ChildProfile.ParentId)
            .where(
                ReadingSession.Id == session_id,
                ChildProfile.ParentId == parent_id,
                Profile.Role == "parent",
                Profile.Active == 1,
                CatalogRepository.readable_book(parent_id),
            )
            .with_for_update(of=ReadingSession)
        )

    async def session_page_rows(self, session_id: UUID) -> list[ReadingSessionPage]:
        result = await self.db.execute(
            select(ReadingSessionPage)
            .where(ReadingSessionPage.SessionId == session_id)
            .order_by(ReadingSessionPage.PageOrder, ReadingSessionPage.Id)
        )
        return list(result.scalars().all())

    async def revision(self, revision_id: UUID) -> PageRevision | None:
        return await self.db.scalar(
            select(PageRevision).join(BookPage, BookPage.Id == PageRevision.PageId)
            .where(PageRevision.Id == revision_id, _current_revision())
        )

    async def verified_source_revision(
        self, book_id: UUID, page_id: UUID, revision_id: UUID,
    ) -> PageRevision | None:
        return await self.db.scalar(
            select(PageRevision)
            .join(BookPage, BookPage.Id == PageRevision.PageId)
            .where(
                PageRevision.Id == revision_id,
                PageRevision.PageId == page_id,
                _current_revision(),
                BookPage.BookId == book_id,
            )
        )

    async def comparison_reports(self, session_id: UUID) -> list[ReadingComparisonReport]:
        return await ReadingComparisonRepository(self.db).list_for_session(session_id)

    async def page_number(self, page_id: UUID) -> int | None:
        return await self.db.scalar(select(BookPage.PageNumber).where(BookPage.Id == page_id))

    async def revision_word_texts(self, revision_id: UUID) -> list[str]:
        return [text for _, text in await self.revision_words(revision_id)]

    async def revision_words(self, revision_id: UUID) -> list[tuple[UUID, str]]:
        result = await self.db.execute(
            select(PageRevisionWord.Id, PageRevisionWord.Text, PageRevisionWord.WordIndex, PageRevision.VerifiedText)
            .join(PageRevision, PageRevision.Id == PageRevisionWord.PageRevisionId)
            .join(BookPage, BookPage.Id == PageRevision.PageId)
            .where(PageRevisionWord.PageRevisionId == revision_id, _current_revision())
            .order_by(PageRevisionWord.WordIndex, PageRevisionWord.Id)
        )
        rows = result.all()
        if rows:
            require_reviewed_words(rows[0][3], ((index, text) for _, text, index, _ in rows))
        return [(word_id, text) for word_id, text, _, _ in rows]

    async def page_extractions_by_page_ids(
        self, page_ids: list[UUID]
    ) -> dict[UUID, tuple[str | None, list[dict]]]:
        if not page_ids or not callable(getattr(self.db, "begin_nested", None)):
            return {}
        try:
            from sqlalchemy import desc
            from app.models.smart_book_studio import PageOcrExtraction

            async with self.db.begin_nested():
                rows = (
                    await self.db.execute(
                        select(PageOcrExtraction)
                        .where(PageOcrExtraction.BookPageId.in_(page_ids))
                        .order_by(
                            desc(PageOcrExtraction.UpdatedAt),
                            desc(PageOcrExtraction.Id),
                        )
                    )
                ).scalars().all()
            out: dict[UUID, tuple[str | None, list[dict]]] = {}
            for row in rows:
                if row.BookPageId in out:
                    continue
                blocks = row.BlocksJson if isinstance(row.BlocksJson, list) else []
                out[row.BookPageId] = (
                    str(row.PageKind) if row.PageKind else None,
                    blocks,
                )
            return out
        except Exception:
            return {}

    async def book_style_bible_context(self, book_id: UUID | None) -> dict | None:
        if book_id is None or not callable(getattr(self.db, "begin_nested", None)):
            return None
        try:
            from app.models.smart_book_studio import BookStyleBible

            async with self.db.begin_nested():
                row = await self.db.scalar(
                    select(BookStyleBible).where(BookStyleBible.BookId == book_id)
                )
            if row is not None and isinstance(row.BibleJson, dict):
                return dict(row.BibleJson)
            return None
        except Exception:
            return None

    @staticmethod
    def _question_query(session_id: UUID):
        # Access to today's book does not authorize an old question or hint
        # derived from a withdrawn revision of that book.
        return (
            select(ComprehensionQuestion, ReadingSession.Mode, BookPage.PageNumber,
                   PageRevision.ProcessingMeta["page_review"])
            .select_from(ComprehensionQuestion)
            .join(ReadingSession, ReadingSession.Id == ComprehensionQuestion.SessionId)
            .join(BookPage, BookPage.Id == ComprehensionQuestion.PageId)
            .join(PageRevision, PageRevision.Id == ComprehensionQuestion.PageRevisionId)
            .where(
                ComprehensionQuestion.SessionId == session_id, ReadingSession.BookId == BookPage.BookId,
                _current_revision(),
            )
        )

    async def questions(self, session_id: UUID) -> list[ComprehensionQuestion]:
        result = await self.db.execute(self._question_query(session_id).order_by(
            ComprehensionQuestion.CreatedAt, ComprehensionQuestion.Id,
        ))
        return [row[0] for row in result.all() if _reviewed_question(row)]

    async def question(self, session_id: UUID, question_id: UUID) -> ComprehensionQuestion | None:
        row = (await self.db.execute(
            self._question_query(session_id).where(ComprehensionQuestion.Id == question_id)
        )).one_or_none()
        return row[0] if row and _reviewed_question(row) else None

    # Thao tác trả lời và thao tác bỏ qua cùng khóa dòng câu hỏi. Chỉ thao tác đầu tiên có
    # thể đóng câu hỏi chưa chấm.
    async def question_for_update(
        self, session_id: UUID, question_id: UUID
    ) -> ComprehensionQuestion | None:
        row = (await self.db.execute(
            self._question_query(session_id).where(ComprehensionQuestion.Id == question_id)
            .with_for_update(of=ComprehensionQuestion)
        )).one_or_none()
        return row[0] if row and _reviewed_question(row) else None

    # Sắp theo thời điểm tạo và mã bản ghi để kết quả của các lần gửi lại luôn được xét theo
    # một thứ tự ổn định.
    async def answers(self, question_ids: list[UUID]) -> list[ComprehensionAnswer]:
        if not question_ids:
            return []
        result = await self.db.execute(
            select(ComprehensionAnswer)
            .where(ComprehensionAnswer.QuestionId.in_(question_ids))
            .order_by(ComprehensionAnswer.CreatedAt, ComprehensionAnswer.Id)
        )
        return list(result.scalars().all())

    def add_questions(self, questions: list[ComprehensionQuestion]) -> None:
        self.db.add_all(questions)

    def add_answer(self, answer: ComprehensionAnswer) -> None:
        self.db.add(answer)

    async def commit(self) -> None:
        try:
            await self.db.commit()
        except Exception:
            await self.db.rollback()
            raise

    async def release(self) -> None:
        """End the read transaction so no DB slot is held during a slow AI call."""
        await self.db.rollback()

    async def refresh(self, instance: object) -> None:
        await self.db.refresh(instance)
