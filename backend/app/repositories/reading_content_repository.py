from __future__ import annotations

from datetime import datetime, timezone
from functools import lru_cache
from typing import NamedTuple
from uuid import UUID, uuid4

from sqlalchemy import Text, and_, bindparam, case, exists, func, literal, not_, or_, select
from sqlalchemy.dialects.postgresql import JSON, aggregate_order_by, array
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased, load_only, with_expression

from app.database.role_cache import get_cached_profile_role
from app.models import (
    Book, BookPage, ChildProfile, FluencyAssessment, PageRevision,
    PageRevisionWord, Profile, ReadingEvent, ReadingSession, ReadingSessionPage,
)
from app.repositories.book_repository import CatalogRepository
from app.services.ocr_ai.review_mode import final_text_only
from app.models.reading_comparison_report import ReadingComparisonReport
from app.policies.book_access import (
    _private_page_has_incomplete_multipage_batch,
    is_catalog_book,
    is_private_book,
    is_private_book_readable_by,
    is_private_page_readable,
)


class ReportSession(NamedTuple):
    """Read-only projection of the already authorized historical session."""

    Id: UUID
    BookId: UUID
    State: str
    StartedAt: datetime
    EndedAt: datetime | None
    phonetic_profile: str | None


class VerifiedTextPreview(NamedTuple):
    """The two nullable joins distinguish an unreadable book from a stale page."""

    book_id: UUID | None
    title: str | None
    name: str | None
    author: str | None
    min_grade: int | None
    max_grade: int | None
    scope: str | None
    page_id: UUID | None
    page_number: int | None
    width: int | None
    height: int | None
    revision_id: UUID | None
    text: str | None
    paragraphs: object
    indents: object
    words: list[list[object]] | None
    page_refs: list[list[object]] | None = None
    image_safety: str | None = None


def _reader_revision_metadata():
    """Keep source, layout and narration data without transferring the OCR review trail."""
    meta = PageRevision.ProcessingMeta
    review_keys = array(
        ["word_evidence_v2", "line_evidence", "word_review_statuses", "word_score_sources"],
        type_=Text,
    )
    # Subtraction preserves the difference between an absent source snapshot and
    # an explicitly null one. Never apply the JSONB delete operator to a scalar.
    return with_expression(
        PageRevision.ProcessingMeta,
        case((func.jsonb_typeof(meta) == "object", meta.op("-")(review_keys))),
    )


class ReadingContentRepository:
    """Persistence-only access for reading sessions and verified catalog content."""

    def __init__(self, db: AsyncSession):
        self.db = db

    async def verified_text_preview(
        self, actor_id: UUID, book_id: UUID, *, requested: tuple[UUID, UUID] | None,
        expected_image_sha256: str | None = None,
    ) -> VerifiedTextPreview | None:
        """Read access, verified layout and ordered words from one DB snapshot.

        Keep the active-parent check separate from the profiles used inside
        catalog policies. A blocked batch or old revision joins no revision,
        so the word subquery cannot fall back to a client-supplied ID. Only
        a deliberate cover open passes requested=None to build the page index.
        """
        params: dict[str, UUID | str] = {"preview_actor": actor_id, "preview_book": book_id}
        if requested is not None:
            params.update(preview_page=requested[0], preview_revision=requested[1])
        if expected_image_sha256 is not None:
            params["preview_image"] = expected_image_sha256
        stmt = self._text_preview_statement(requested is not None, expected_image_sha256 is not None, final_text_only())
        row = (await self.db.execute(stmt, params)).one_or_none()
        return VerifiedTextPreview(*row) if row is not None else None

    @staticmethod
    @lru_cache(maxsize=8)
    def _text_preview_statement(selected: bool, pinned_image: bool, _text_only: bool):
        """Reuse only the SQL expression tree. Each execution binds fresh
        identifiers and checks the entire book in the current DB snapshot.
        No session, family, page or digest enters this cache. The trusted
        server policy is part of the key so strict reads cannot reuse text-only SQL.
        """
        actor_id = bindparam("preview_actor", type_=Profile.Id.type)
        book_id = bindparam("preview_book", type_=Book.Id.type)
        actor = aliased(Profile, name="preview_parent")
        word = PageRevisionWord
        ordered_words = (
            select(func.json_agg(aggregate_order_by(
                func.json_build_array(
                    word.Id, word.WordIndex, word.Text, word.BoundingBox, word.LineIndex,
                ),
                word.WordIndex, word.Id,
            ), type_=JSON))
            .where(word.PageRevisionId == PageRevision.Id)
            .correlate(PageRevision)
            .scalar_subquery()
        )
        meta = PageRevision.ProcessingMeta
        page_match = [BookPage.BookId == Book.Id, BookPage.LifecycleStatus == "ACTIVE"]
        if selected:
            page_match.extend((
                BookPage.Id == bindparam("preview_page", type_=BookPage.Id.type),
                BookPage.CurrentVerifiedRevisionId == bindparam("preview_revision", type_=PageRevision.Id.type),
            ))
        revision_match = [
            CatalogRepository.eligible_page(),
            or_(~is_private_book(), is_private_page_readable()),
        ]
        if pinned_image:
            # Matching runs outside the read transaction. A replacement at the
            # same object path must not inherit the earlier camera match.
            revision_match.append(
                meta["source_image_sha256"].as_string() == bindparam("preview_image", type_=Text)
            )
        stmt = (
            select(
                Book.Id, Book.Title, Book.Name, Book.Author, Book.MinGrade, Book.MaxGrade,
                Book.VisibilityScope, BookPage.Id, BookPage.PageNumber,
                BookPage.Width, BookPage.Height, PageRevision.Id, PageRevision.VerifiedText,
                meta["paragraph_start_line_indices"], meta["indented_line_indices"],
                ordered_words,
            )
            .select_from(actor)
            .outerjoin(Book, and_(Book.Id == book_id, CatalogRepository.readable_book(actor_id)))
            .outerjoin(BookPage, and_(*page_match))
            .outerjoin(PageRevision, and_(*revision_match))
            .where(actor.Id == actor_id, actor.Active == 1, actor.Role == "parent")
        )
        if not selected:
            # Keep unready ACTIVE pages as holes. The service refuses a broken
            # range instead of silently jumping over a held or stale revision.
            order = (BookPage.PageNumber, BookPage.Id)
            refs = func.json_agg(
                func.json_build_array(BookPage.Id, BookPage.PageNumber, PageRevision.Id),
                type_=JSON,
            ).over(order_by=order, rows=(None, None))
            stmt = stmt.add_columns(refs).order_by(*order).limit(1)
        else:
            stmt = stmt.add_columns(literal(None).label("page_refs"))
        return stmt.add_columns(meta["page_review"]["image_safety"].as_string())

    async def comparison_reports(self, session_id: UUID) -> list[ReadingComparisonReport]:
        result = await self.db.execute(
            select(ReadingComparisonReport)
            .where(ReadingComparisonReport.SessionId == session_id)
            .order_by(ReadingComparisonReport.CreatedAt.desc(), ReadingComparisonReport.Id.desc())
        )
        return list(result.scalars().all())

    async def initial_word_status(self, session_id: UUID, page_id: UUID,
                                  revision_id: UUID, word_id: UUID) -> str | None:
        result = await self.db.execute(
            select(ReadingComparisonReport.Summary)
            .where(
                ReadingComparisonReport.SessionId == session_id,
                ReadingComparisonReport.PageId == page_id,
                ReadingComparisonReport.PageRevisionId == revision_id,
            )
            .order_by(
                ReadingComparisonReport.CreatedAt.asc(),
                ReadingComparisonReport.Id.asc(),
            )
        )
        target_word_id = str(word_id)
        for summary in result.scalars().all():
            if not isinstance(summary, dict) or summary.get("assessment_version") != 1:
                continue
            for word in summary.get("initial_assessment", []):
                if isinstance(word, dict) and word.get("word_id") == target_word_id:
                    return word.get("status")
            return None
        return None

    async def profile_role(self, profile_id: UUID) -> str | None:
        return await get_cached_profile_role(self.db, profile_id)

    async def child_belongs_to_parent(self, child_id: UUID, parent_id: UUID) -> bool:
        found = await self.db.scalar(
            select(ChildProfile.Id).where(
                ChildProfile.Id == child_id,
                ChildProfile.ParentId == parent_id,
            )
        )
        return found is not None

    async def book_by_id(self, book_id: UUID) -> Book | None:
        return await self.db.scalar(select(Book).where(Book.Id == book_id))

    async def session_start_context(
        self, child_id: UUID, book_id: UUID, actor_id: UUID
    ) -> tuple[bool, Book | None, bool]:
        """Fetch child ownership, book metadata, and readability in one round-trip."""
        probe = select(literal(1).label("probe")).subquery()
        child_owned_expr = exists(
            select(ChildProfile.Id).where(
                ChildProfile.Id == child_id,
                ChildProfile.ParentId == actor_id,
            )
        )
        is_readable_expr = case(
            (
                and_(
                    Book.Id.is_not(None),
                    CatalogRepository.readable_book(actor_id),
                ),
                True,
            ),
            else_=False,
        )
        row = (
            await self.db.execute(
                select(
                    child_owned_expr.label("child_owned"),
                    Book,
                    is_readable_expr.label("is_readable"),
                )
                .select_from(probe)
                .outerjoin(Book, Book.Id == book_id)
            )
        ).first()
        if row is None:
            return False, None, False
        return bool(row[0]), row[1], bool(row[2])

    async def active_book_pages_with_revisions(
        self,
        book_id: UUID,
        *,
        include_private_batch_check: bool = False,
    ) -> list[tuple[BookPage, PageRevision | None, bool]]:
        """Fetch all ACTIVE pages for a book with their current verified revision in one query."""
        eligible_expr = and_(
            PageRevision.Id.is_not(None),
            CatalogRepository.eligible_page(),
        )
        if include_private_batch_check:
            eligible_expr = and_(
                eligible_expr,
                not_(_private_page_has_incomplete_multipage_batch()),
            )
        result = await self.db.execute(
            select(
                BookPage,
                PageRevision,
                case((eligible_expr, True), else_=False).label("is_eligible"),
            )
            .options(
                load_only(
                    BookPage.Id, BookPage.PageNumber, BookPage.CurrentVerifiedRevisionId,
                    raiseload=True,
                ),
                load_only(PageRevision.Id, PageRevision.VerifiedText, raiseload=True),
            )
            .outerjoin(
                PageRevision,
                and_(
                    PageRevision.Id == BookPage.CurrentVerifiedRevisionId,
                    PageRevision.PageId == BookPage.Id,
                ),
            )
            .where(
                BookPage.BookId == book_id,
                BookPage.LifecycleStatus == "ACTIVE",
            )
            .order_by(BookPage.PageNumber, BookPage.Id)
        )
        return [(row[0], row[1], bool(row[2])) for row in result.all()]

    async def revision_word_validation_rows(
        self, revision_ids: list[UUID]
    ) -> list[tuple[UUID, int, str, object]]:
        """Fetch the complete ordered word stream for all selected revisions at once."""
        if not revision_ids:
            return []
        result = await self.db.execute(
            select(
                PageRevisionWord.PageRevisionId,
                PageRevisionWord.WordIndex,
                PageRevisionWord.Text,
                PageRevisionWord.BoundingBox,
            ).where(PageRevisionWord.PageRevisionId.in_(revision_ids))
            .order_by(PageRevisionWord.PageRevisionId, PageRevisionWord.WordIndex, PageRevisionWord.Id)
        )
        return [(row[0], row[1], row[2], row[3]) for row in result.all()]

    async def verified_page(
        self,
        page_id: UUID,
        book_id: UUID | None = None,
        *,
        actor_id: UUID | None = None,
    ) -> BookPage | None:
        query = (
            select(BookPage)
            .join(Book, Book.Id == BookPage.BookId)
            .join(PageRevision, PageRevision.Id == BookPage.CurrentVerifiedRevisionId)
            .where(
                BookPage.Id == page_id,
                BookPage.LifecycleStatus == "ACTIVE",
                Book.LifecycleStatus == "ACTIVE",
                CatalogRepository.readable_book(actor_id),
                or_(
                    ~is_private_book(),
                    is_private_page_readable(),
                ),
                PageRevision.PageId == BookPage.Id,
                PageRevision.VerificationStatus == "VERIFIED",
            )
        )
        if book_id is not None:
            query = query.where(BookPage.BookId == book_id)
        return await self.db.scalar(query)

    async def book_is_eligible(
        self, book_id: UUID, *, actor_id: UUID | None = None
    ) -> bool:
        return (
            await self.db.scalar(
                select(Book.Id).where(
                    Book.Id == book_id,
                    CatalogRepository.readable_book(actor_id),
                )
            )
        ) is not None

    async def first_verified_page(
        self, book_id: UUID, *, actor_id: UUID | None = None
    ) -> BookPage | None:
        return await self.db.scalar(
            select(BookPage)
            .join(Book, Book.Id == BookPage.BookId)
            .join(PageRevision, PageRevision.Id == BookPage.CurrentVerifiedRevisionId)
            .where(
                BookPage.BookId == book_id,
                BookPage.LifecycleStatus == "ACTIVE",
                Book.LifecycleStatus == "ACTIVE",
                CatalogRepository.readable_book(actor_id),
                or_(
                    ~is_private_book(),
                    is_private_page_readable(),
                ),
                PageRevision.PageId == BookPage.Id,
                PageRevision.VerificationStatus == "VERIFIED",
            )
            .order_by(BookPage.PageNumber, BookPage.Id)
            .limit(1)
        )

    async def verified_revision(
        self,
        page_id: UUID,
        revision_id: UUID | None = None,
    ) -> PageRevision | None:
        query = (
            select(PageRevision).options(_reader_revision_metadata())
            .join(BookPage, BookPage.Id == PageRevision.PageId)
            .where(PageRevision.PageId == page_id, CatalogRepository.eligible_page())
        )
        if revision_id is not None:
            query = query.where(PageRevision.Id == revision_id)
        else:
            query = query.order_by(PageRevision.CreatedAt.desc(), PageRevision.Id.desc()).limit(1)
        return await self.db.scalar(query)

    async def revision_words(self, revision_id: UUID) -> list[PageRevisionWord]:
        result = await self.db.execute(
            select(PageRevisionWord)
            .where(PageRevisionWord.PageRevisionId == revision_id)
            .order_by(PageRevisionWord.WordIndex, PageRevisionWord.Id)
        )
        return list(result.scalars().all())

    async def all_pages_between_numbers(
        self, book_id: UUID, start_page_number: int, end_page_number: int
    ) -> list[BookPage]:
        result = await self.db.execute(
            select(BookPage)
            .where(
                BookPage.BookId == book_id,
                BookPage.LifecycleStatus == "ACTIVE",
                BookPage.PageNumber >= start_page_number,
                BookPage.PageNumber <= end_page_number,
            )
            .order_by(BookPage.PageNumber, BookPage.Id)
        )
        return list(result.scalars().all())

    async def verified_pages_between_numbers(
        self,
        book_id: UUID,
        start_page_number: int,
        end_page_number: int,
        *,
        actor_id: UUID | None = None,
    ) -> list[BookPage]:
        result = await self.db.execute(
            select(BookPage)
            .join(Book, Book.Id == BookPage.BookId)
            .join(PageRevision, PageRevision.Id == BookPage.CurrentVerifiedRevisionId)
            .where(
                BookPage.BookId == book_id,
                BookPage.PageNumber >= start_page_number,
                BookPage.PageNumber <= end_page_number,
                BookPage.LifecycleStatus == "ACTIVE",
                Book.LifecycleStatus == "ACTIVE",
                CatalogRepository.readable_book(actor_id),
                or_(
                    ~is_private_book(),
                    is_private_page_readable(),
                ),
                PageRevision.PageId == BookPage.Id,
                PageRevision.VerificationStatus == "VERIFIED",
            )
            .order_by(BookPage.PageNumber, BookPage.Id)
        )
        return list(result.scalars().all())

    async def session_page_rows(self, session_id: UUID) -> list[ReadingSessionPage]:
        result = await self.db.execute(
            select(ReadingSessionPage)
            .where(ReadingSessionPage.SessionId == session_id)
            .order_by(ReadingSessionPage.PageOrder, ReadingSessionPage.Id)
        )
        return list(result.scalars().all())

    async def session_page(
        self, session_id: UUID, page_id: UUID
    ) -> ReadingSessionPage | None:
        return await self.db.scalar(
            select(ReadingSessionPage).where(
                ReadingSessionPage.SessionId == session_id,
                ReadingSessionPage.PageId == page_id,
            )
        )

    async def page_by_id(self, page_id: UUID) -> BookPage | None:
        return await self.db.scalar(select(BookPage).where(BookPage.Id == page_id))

    async def pages_by_ids(self, page_ids: list[UUID]) -> dict[UUID, BookPage]:
        """Batch-fetch BookPage rows keyed by Id for practice state restoration."""
        unique_ids = list(dict.fromkeys(page_ids))
        if not unique_ids:
            return {}
        result = await self.db.execute(
            select(BookPage).where(BookPage.Id.in_(unique_ids))
        )
        return {row.Id: row for row in result.scalars().all()}

    async def revision_snapshot(self, page_id: UUID, revision_id: UUID) -> PageRevision | None:
        return await self.db.scalar(
            select(PageRevision).where(
                PageRevision.Id == revision_id,
                PageRevision.PageId == page_id,
            )
        )

    async def revisions_by_ids(
        self, revision_ids: list[UUID]
    ) -> dict[tuple[UUID, UUID], PageRevision]:
        unique_ids = list(dict.fromkeys(revision_ids))
        if not unique_ids:
            return {}
        result = await self.db.execute(
            select(PageRevision).where(PageRevision.Id.in_(unique_ids))
        )
        return {(row.PageId, row.Id): row for row in result.scalars().all()}

    async def revision_words_by_revision_ids(
        self, revision_ids: list[UUID]
    ) -> dict[UUID, list[PageRevisionWord]]:
        unique_ids = list(dict.fromkeys(revision_ids))
        if not unique_ids:
            return {}
        result = await self.db.execute(
            select(PageRevisionWord)
            .where(PageRevisionWord.PageRevisionId.in_(unique_ids))
            .order_by(
                PageRevisionWord.PageRevisionId,
                PageRevisionWord.WordIndex,
                PageRevisionWord.Id,
            )
        )
        grouped: dict[UUID, list[PageRevisionWord]] = {}
        for row in result.scalars().all():
            grouped.setdefault(row.PageRevisionId, []).append(row)
        return grouped

    async def revision_snapshots(
        self, keys: list[tuple[UUID, UUID]], *, book_id: UUID, actor_id: UUID,
    ) -> dict[tuple[UUID, UUID], PageRevision]:
        """Only currently readable editions may supply words in reports and retries."""
        if not keys:
            return {}
        unique_keys = set(keys)
        rev_ids = list(dict.fromkeys(rev_id for _, rev_id in unique_keys))
        result = await self.db.execute(
            select(PageRevision)
            .options(load_only(PageRevision.PageId, PageRevision.Id, PageRevision.VerifiedText, raiseload=True))
            .join(BookPage, BookPage.Id == PageRevision.PageId)
            .join(Book, Book.Id == BookPage.BookId)
            .where(
                PageRevision.Id.in_(rev_ids),
                Book.Id == book_id,
                CatalogRepository.readable_book(actor_id),
                CatalogRepository.eligible_page(),
            )
        )
        return {
            (row.PageId, row.Id): row
            for row in result.scalars().all()
            if (row.PageId, row.Id) in unique_keys
        }

    async def revision_word_ids_by_revisions(
        self, revision_ids: list[UUID]
    ) -> dict[UUID, set[UUID]]:
        """Batch-fetch `{PageRevisionId: {WordId, ...}}` for practice state validation."""
        if not revision_ids:
            return {}
        unique_ids = list(dict.fromkeys(revision_ids))
        result = await self.db.execute(
            select(PageRevisionWord.PageRevisionId, PageRevisionWord.Id).where(
                PageRevisionWord.PageRevisionId.in_(unique_ids)
            )
        )
        by_rev: dict[UUID, set[UUID]] = {rev_id: set() for rev_id in unique_ids}
        for rev_id, word_id in result.all():
            by_rev.setdefault(rev_id, set()).add(word_id)
        return by_rev

    # Ghi vị trí đọc tiếp của phiên và trạng thái các trang trong cùng giao dịch để khi tải
    # lại chúng luôn khớp nhau.
    async def save_session_progress(
        self, session: ReadingSession, page_rows: list[ReadingSessionPage]
    ) -> ReadingSession:
        self.db.add(session)
        self.db.add_all(page_rows)
        try:
            await self.db.commit()
            sync_session = getattr(self.db, "sync_session", None)
            if getattr(sync_session, "expire_on_commit", True):
                await self.db.refresh(session)
        except Exception:
            await self.db.rollback()
            raise
        return session

    # Đọc lại hàng sau khi lấy khóa để yêu cầu từ tab khác thấy lần chuyển trang hoặc kết
    # thúc vừa được lưu.
    async def session_for_update(
        self, session_id: UUID, *, actor_id: UUID | None = None
    ) -> ReadingSession | None:
        return await self.db.scalar(
            select(ReadingSession)
            .join(Book, Book.Id == ReadingSession.BookId)
            .where(ReadingSession.Id == session_id)
            .where(CatalogRepository.readable_book(actor_id))
            .with_for_update(of=ReadingSession)
            .execution_options(populate_existing=True)
        )

    async def session(
        self, session_id: UUID, *, actor_id: UUID | None = None
    ) -> ReadingSession | None:
        return await self.db.scalar(
            select(ReadingSession)
            .join(Book, Book.Id == ReadingSession.BookId)
            .where(
                ReadingSession.Id == session_id,
                CatalogRepository.readable_book(actor_id),
            )
        )

    async def report_session(self, session_id: UUID, actor_id: UUID) -> ReportSession | None:
        """Saved catalog results outlive publication. Private moderation still applies."""
        # The ownership join already contains the correct child. Project one
        # preference, never the entire settings object or a second profile.
        row = (await self.db.execute(
            select(
                ReadingSession.Id, ReadingSession.BookId, ReadingSession.State,
                ReadingSession.StartedAt, ReadingSession.EndedAt,
                ChildProfile.Settings["phonetic_profile"].as_string(),
            )
            .select_from(ReadingSession)
            .join(ChildProfile, ChildProfile.Id == ReadingSession.ChildId)
            .join(Book, Book.Id == ReadingSession.BookId)
            .where(
                ReadingSession.Id == session_id,
                ChildProfile.ParentId == actor_id,
                or_(is_catalog_book(), is_private_book_readable_by(actor_id)),
            )
        )).first()
        return ReportSession(*row) if row is not None else None

    # Đi từ báo cáo đã chấm về đúng nội dung lịch sử. Phép nối ngoài vẫn cho phép xem phiên
    # cũ chưa có bảng tiến độ từng trang.
    async def report_page(
        self, session: ReportSession, page_id: UUID, revision_id: UUID, *, actor_id: UUID,
    ) -> tuple[BookPage, PageRevision, int | None] | None:
        """Statistics survive retirement, but a report cannot republish a withdrawn page."""
        row = (await self.db.execute(
            select(BookPage, PageRevision, ReadingSessionPage.PageNumber)
            .options(_reader_revision_metadata())
            .select_from(ReadingComparisonReport)
            .join(BookPage, BookPage.Id == ReadingComparisonReport.PageId)
            .join(Book, Book.Id == BookPage.BookId)
            .join(PageRevision, and_(
                PageRevision.Id == ReadingComparisonReport.PageRevisionId,
                PageRevision.PageId == BookPage.Id,
            ))
            # Legacy single-page comparisons predate ReadingSessionPage.
            .outerjoin(ReadingSessionPage, and_(
                ReadingSessionPage.SessionId == ReadingComparisonReport.SessionId,
                ReadingSessionPage.PageId == BookPage.Id,
                ReadingSessionPage.PageRevisionId == PageRevision.Id,
            ))
            .where(
                ReadingComparisonReport.SessionId == session.Id,
                BookPage.BookId == session.BookId,
                BookPage.Id == page_id,
                PageRevision.Id == revision_id,
                CatalogRepository.readable_book(actor_id),
                CatalogRepository.eligible_page(),
            )
            .limit(1)
        )).first()
        return (row[0], row[1], row[2]) if row is not None else None

    async def session_with_ownership_and_book(
        self, session_id: UUID, actor_id: UUID
    ) -> tuple[ReadingSession, Book, bool] | None:
        """Fetch session, its book, and child ownership in one round-trip."""
        row = (await self.db.execute(
            self._owned_session_statement(final_text_only()),
            {"id_session": session_id, "parentid_actor": actor_id},
        )).first()
        if row is None:
            return None
        return row[0], row[1], bool(row[2])

    @staticmethod
    @lru_cache(maxsize=2)
    def _owned_session_statement(_text_only: bool):
        """Reuse the SQL structure only. Ownership and approval are read on each request."""
        actor_id = bindparam("parentid_actor", type_=ChildProfile.ParentId.type)
        session_id = bindparam("id_session", type_=ReadingSession.Id.type)
        child_owned_expr = exists(
            select(ChildProfile.Id).where(
                ChildProfile.Id == ReadingSession.ChildId,
                ChildProfile.ParentId == actor_id,
            )
        )
        return (
            select(ReadingSession, Book, child_owned_expr.label("child_owned"))
            .join(Book, Book.Id == ReadingSession.BookId)
            .where(
                ReadingSession.Id == session_id,
                CatalogRepository.readable_book(actor_id),
            )
        )

    async def session_pages_with_content(
        self, session_id: UUID
    ) -> list[tuple[ReadingSessionPage, BookPage | None, PageRevision | None]]:
        """Fetch session page snapshots together with their BookPage and PageRevision."""
        result = await self.db.execute(self._session_pages_statement(final_text_only()), {"sessionid_reader": session_id})
        return [(row[0], row[1], row[2]) for row in result.all()]

    @staticmethod
    @lru_cache(maxsize=2)
    def _session_pages_statement(_text_only: bool):
        session_id = bindparam("sessionid_reader", type_=ReadingSessionPage.SessionId.type)
        return (
            select(ReadingSessionPage, BookPage, PageRevision)
            .options(_reader_revision_metadata())
            .outerjoin(BookPage, BookPage.Id == ReadingSessionPage.PageId)
            .outerjoin(
                PageRevision,
                and_(
                    PageRevision.Id == ReadingSessionPage.PageRevisionId,
                    PageRevision.PageId == ReadingSessionPage.PageId,
                    CatalogRepository.eligible_page(),
                ),
            )
            .where(ReadingSessionPage.SessionId == session_id)
            .order_by(ReadingSessionPage.PageOrder, ReadingSessionPage.Id)
        )

    async def sessions_for_parent(self, parent_id: UUID) -> list[ReadingSession]:
        result = await self.db.execute(
            select(ReadingSession)
            .join(Book, Book.Id == ReadingSession.BookId)
            .join(ChildProfile, ChildProfile.Id == ReadingSession.ChildId)
            .where(
                ChildProfile.ParentId == parent_id,
                CatalogRepository.readable_book(parent_id),
            )
            .order_by(ReadingSession.StartedAt.desc(), ReadingSession.Id.desc())
        )
        return list(result.scalars().all())

    async def revision_word_exists(self, revision_id: UUID, word_id: UUID) -> bool:
        found = await self.db.scalar(
            select(PageRevisionWord.Id).where(
                PageRevisionWord.Id == word_id,
                PageRevisionWord.PageRevisionId == revision_id,
            )
        )
        return found is not None

    async def events_for_session(self, session_id: UUID) -> list[ReadingEvent]:
        result = await self.db.execute(
            select(ReadingEvent)
            .where(ReadingEvent.SessionId == session_id)
            .order_by(ReadingEvent.StartMs, ReadingEvent.Id)
        )
        return list(result.scalars().all())

    # Tìm lại một lượt theo phiên, trang, phiên bản, từ, loại sự kiện và số lần thử. Hỗ trợ
    # cả tên trường attempt của dữ liệu cũ.
    async def retry_event_for_attempt(
        self, session_id: UUID, page_id: UUID, revision_id: UUID,
        word_id: UUID, event_type: str, attempt: int,
    ) -> ReadingEvent | None:
        return await self.db.scalar(
            select(ReadingEvent).where(
                ReadingEvent.SessionId == session_id,
                ReadingEvent.PageId == page_id,
                ReadingEvent.PageRevisionId == revision_id,
                ReadingEvent.WordId == word_id,
                ReadingEvent.Type == event_type,
                or_(
                    ReadingEvent.Metadata.contains({"retry_attempt": attempt}),
                    and_(
                        ~ReadingEvent.Metadata.has_key("retry_attempt"),
                        ReadingEvent.Metadata.contains({"attempt": attempt}),
                    ),
                ),
            ).order_by(ReadingEvent.CreatedAt, ReadingEvent.Id).limit(1)
        )

    async def retry_events_for_word(
        self, session_id: UUID, page_id: UUID, revision_id: UUID, word_id: UUID,
    ) -> list[ReadingEvent]:
        result = await self.db.execute(
            select(ReadingEvent).where(
                ReadingEvent.SessionId == session_id,
                ReadingEvent.PageId == page_id,
                ReadingEvent.PageRevisionId == revision_id,
                ReadingEvent.WordId == word_id,
                ReadingEvent.Type == "WORD_RETRY",
            )
        )
        return list(result.scalars().all())

    async def create_reading_event(self, event: ReadingEvent) -> ReadingEvent:
        if event.Id is None:
            event.Id = uuid4()
        if event.CreatedAt is None:
            event.CreatedAt = datetime.now(timezone.utc)
        self.db.add(event)
        try:
            await self.db.commit()
            sync_session = getattr(self.db, "sync_session", None)
            if getattr(sync_session, "expire_on_commit", True):
                await self.db.refresh(event)
        except Exception:
            await self.db.rollback()
            raise
        return event

    async def create_fluency_assessment(
        self,
        assessment: FluencyAssessment,
    ) -> FluencyAssessment:
        self.db.add(assessment)
        try:
            await self.db.commit()
            await self.db.refresh(assessment)
        except Exception:
            await self.db.rollback()
            raise
        return assessment

    def update_session_state(
        self,
        session: ReadingSession,
        *,
        state: str,
        ended_at,
    ) -> ReadingSession:
        """Stage a session-state change chosen by the Service."""
        session.State = state
        session.EndedAt = ended_at
        return session

    async def save_session(self, session: ReadingSession) -> ReadingSession:
        """Persist a session insert/update and keep the session transaction atomic."""
        self.db.add(session)
        try:
            await self.db.commit()
            await self.db.refresh(session)
        except Exception:
            await self.db.rollback()
            raise
        return session

    # Tạo mã phiên trước để gắn mọi trang đã chọn vào cùng phiên rồi mới xác nhận giao dịch.
    async def create_session(
        self,
        session: ReadingSession,
        page_rows: list[ReadingSessionPage] | None = None,
    ) -> ReadingSession:
        if session.Id is None:
            session.Id = uuid4()
        if session.StartedAt is None:
            session.StartedAt = datetime.now(timezone.utc)
        self.db.add(session)
        try:
            if page_rows:
                for row in page_rows:
                    if row.Id is None:
                        row.Id = uuid4()
                    row.SessionId = session.Id
                self.db.add_all(page_rows)
            await self.db.commit()
            sync_session = getattr(self.db, "sync_session", None)
            if getattr(sync_session, "expire_on_commit", True):
                await self.db.refresh(session)
        except Exception:
            await self.db.rollback()
            raise
        return session
