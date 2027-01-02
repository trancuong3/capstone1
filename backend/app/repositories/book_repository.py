"""Persistence operations for book and page catalog endpoints.

Repository methods own SQLAlchemy queries and database writes. They return ORM
objects to services and never format HTTP responses.
"""
from __future__ import annotations

from unicodedata import normalize
from uuid import UUID

from sqlalchemy import and_, case, cast, exists, func, not_, or_, select, String
from sqlalchemy.dialects.postgresql import JSONPATH
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from app.models import (
    AdminAiWorkflow,
    AuditLog,
    Book,
    BookPage,
    PageRevision,
    PageRevisionWord,
    Profile,
)
from app.policies.book_access import (
    has_current_page_review,
    no_review_objection_sql,
    is_catalog_book,
    is_private_book_readable_by,
    is_private_page_readable,
    unsafe_image_flag,
)
from app.database.role_cache import get_cached_profile_role
from app.services.ocr_ai.review_mode import (
    FINAL_TEXT_POLICY, IMAGE_CHECKED, IMAGE_NOT_CHECKED, final_text_only, preserve_draft_text,
)


# Vietnamese vowels (all tone/shape combinations) and đ. Keep both cases
# explicit so translate() does not depend on locale-specific case conversion.
_VIETNAMESE_SEARCH_ACCENTS = (
    "àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩị"
    "òóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ"
)
_VIETNAMESE_SEARCH_FROM = _VIETNAMESE_SEARCH_ACCENTS + _VIETNAMESE_SEARCH_ACCENTS.upper()
_VIETNAMESE_SEARCH_TO = "".join(
    "d" if char == "đ" else "D" if char == "Đ" else normalize("NFD", char)[0]
    for char in _VIETNAMESE_SEARCH_FROM
)


def _revision_order(revision):
    """Order positive numeric revision strings without a fixed integer limit."""
    normalized = func.regexp_replace(revision.RevisionNo, r"^0+", "")
    positive = and_(revision.RevisionNo.regexp_match(r"^[0-9]+$"), normalized != "")
    number = case((positive, normalized), else_=None)
    return (
        case((positive, 1), else_=0).desc(),
        func.length(number).desc().nullslast(),
        number.desc().nullslast(),
        revision.CreatedAt.desc(),
        revision.Id.desc(),
    )


def review_history_warning(review, *, original_only: bool = False):
    """Evaluate archived safety objections without fetching their contents."""
    condition = (
        '@.metadata.page_review_reason == "CHECK_CONTENT"'
        ' || @.metadata.page_review_reason == "CHECK_IMAGE"'
        ' || @.metadata.reason == "CHECK_CONTENT" || @.metadata.reason == "CHECK_IMAGE"'
        ' || @.suitability == "NOT_RECOMMENDED" || @.suitability == "SUITABLE_WITH_GUIDANCE"'
        ' || @.suitability == "REVIEW_REQUIRED"'
        ' || (@.findings.type() == "array" && @.findings.size() > 0)'
    )
    if original_only:
        condition = (
            '@.metadata.page_review_reason == "CHECK_IMAGE"'
            ' || @.metadata.page_review_reason == "CHECK_CONTENT"'
            ' || @.metadata.reason == "CHECK_CONTENT" || @.metadata.reason == "CHECK_IMAGE"'
            f' || (@.reason == "PROOFREADING_CHANGED_CONTENT_HASH" && ({condition}))'
        )
    return func.jsonb_path_exists(review.SafetyHistory, cast(
        f'$[*] ? ({condition})', JSONPATH().with_variant(String(), "sqlite"),
    ))


def _page_review_warning():
    """Resolve the last safety decision, including a held replacement.

    A new draft, OCR mismatch or outage is not an inappropriate-content
    warning. It also cannot clear a warning. Only an approved, current
    replacement can supersede a previous hold. Same-image human flags are
    checked independently by has_current_page_review().
    """
    review = aliased(AdminAiWorkflow)
    revision = aliased(PageRevision)
    warning = or_(
        review.ImageSafetyStatus == "ADMIN_FLAGGED_UNSAFE",
        review.Suitability.in_(("NOT_RECOMMENDED", "SUITABLE_WITH_GUIDANCE", "REVIEW_REQUIRED")),
        review.ErrorCode == "PROVIDER_SAFETY_HOLD",
        review.Findings != [],
        review.SafetyMetadata["page_review_reason"].as_string().in_(("CHECK_IMAGE", "CHECK_CONTENT")),
        review.SafetyMetadata["reason"].as_string().in_(("CHECK_IMAGE", "CHECK_CONTENT")),
    )
    published = and_(
        revision.Id == BookPage.CurrentVerifiedRevisionId,
        revision.VerificationStatus == "VERIFIED",
        review.OcrApprovedAt.is_not(None),
        revision.ProcessingMeta["admin_ai_workflow"]["workflow_id"].as_string() == cast(review.Id, String),
    )
    # Editing a candidate archives its previous finding. A subsequent clean
    # scan alone must not remove that hold while publication is still pending.
    archived_warning = review_history_warning(review)
    decision = (
        select(case((warning, True), (published, review_history_warning(review, original_only=True)), else_=True))
        .select_from(review)
        .join(revision, revision.Id == review.PageRevisionId)
        .where(
            review.PageId == BookPage.Id, review.BookId == BookPage.BookId,
            revision.PageId == BookPage.Id, or_(published, warning, archived_warning),
        )
        .order_by(*_revision_order(revision), review.CreatedAt.desc(), review.Id.desc())
        .limit(1)
        .correlate(BookPage)
        .scalar_subquery()
    )
    return func.coalesce(decision, False)


class BookRepository:
    """Persistence-only operations used by legacy book endpoints."""

    def __init__(self, db: AsyncSession):
        self.db = db

    async def list_books(self) -> list[Book]:
        result = await self.db.execute(
            select(Book).where(CatalogRepository.eligible_book())
        )
        return list(result.scalars().all())

    async def role(self, actor_id: UUID) -> str | None:
        return await get_cached_profile_role(self.db, actor_id)

    async def create(self, book: Book) -> Book:
        self.db.add(book)
        try:
            await self.db.commit()
            await self.db.refresh(book)
        except Exception:
            await self.db.rollback()
            raise
        return book

    async def list_pages(self, book_id: UUID) -> list[BookPage]:
        query = (
            select(BookPage)
            .join(Book, Book.Id == BookPage.BookId)
            .join(PageRevision, PageRevision.Id == BookPage.CurrentVerifiedRevisionId)
            .where(
                BookPage.BookId == book_id,
                CatalogRepository.eligible_book(),
                CatalogRepository.eligible_page(),
            )
            .order_by(BookPage.PageNumber)
        )
        result = await self.db.execute(query)
        return list(result.scalars().all())


# Dùng chung điều kiện xuất hiện trong kết quả tìm kiếm, mở sách và kiểm tra khả năng phát hành.
class CatalogRepository:
    def __init__(self, db: AsyncSession):
        self.db = db

    async def role(self, actor_id: UUID) -> str | None:
        return await get_cached_profile_role(self.db, actor_id)

    @staticmethod
    def eligible_page():
        return and_(
            BookPage.LifecycleStatus == "ACTIVE",
            PageRevision.Id == BookPage.CurrentVerifiedRevisionId,
            PageRevision.PageId == BookPage.Id,
            PageRevision.VerificationStatus == "VERIFIED",
            has_current_page_review(),
            not_(_page_review_warning()),
        )

    @staticmethod
    def current_page_revision_verified():
        return exists(
            select(PageRevision.Id).where(
                PageRevision.Id == BookPage.CurrentVerifiedRevisionId,
                PageRevision.PageId == BookPage.Id,
                PageRevision.VerificationStatus == "VERIFIED",
            ).correlate(BookPage)
        )

    # Đối chiếu lần duyệt với bản sửa và dấu vết nội dung hiện tại để quyết định trước đó không áp
    # dụng nhầm sang trang đã sửa.
    @staticmethod
    def current_page_safety_approved(*, require_verified: bool = False):
        safety = AdminAiWorkflow.SafetyMetadata
        review = PageRevision.ProcessingMeta["page_review"]
        conditions = [
            PageRevision.PageId == BookPage.Id,
            AdminAiWorkflow.PageId == BookPage.Id,
            AdminAiWorkflow.BookId == BookPage.BookId,
            AdminAiWorkflow.PageRevisionId == BookPage.CurrentVerifiedRevisionId,
            AdminAiWorkflow.Status == "READY_FOR_ADMIN_REVIEW",
            AdminAiWorkflow.Stage == "READY_FOR_ADMIN_REVIEW",
            AdminAiWorkflow.ErrorCode.is_(None),
            AdminAiWorkflow.Suitability == "SUITABLE",
            AdminAiWorkflow.UncertainWordIndices == [],
            AdminAiWorkflow.ImagePath == BookPage.ImagePath,
            AdminAiWorkflow.CandidateText == PageRevision.VerifiedText,
            AdminAiWorkflow.SafetyConfirmedAt.is_not(None),
            AdminAiWorkflow.SafetyInputHash == AdminAiWorkflow.CandidateHash,
            AdminAiWorkflow.FinalApprovedTextHash == AdminAiWorkflow.CandidateHash,
            AdminAiWorkflow.OcrApprovedAt.is_not(None),
            AdminAiWorkflow.OcrApprovedBy.is_not(None),
            AdminAiWorkflow.Findings == [],
            has_current_page_review(),
            or_(
                AdminAiWorkflow.ImageSafetyStatus == "UNASSESSED_NO_VISION_MODEL",
                and_(
                    AdminAiWorkflow.ImageSafetyStatus == "ADMIN_CONFIRMED_SAFE",
                    AdminAiWorkflow.ImageSafetyImageSha256 == AdminAiWorkflow.SourceImageSha256,
                ),
            ),
            AdminAiWorkflow.SourceImageSha256 == PageRevision.ProcessingMeta["source_image_sha256"].as_string(),
            AdminAiWorkflow.CandidateHash == review["text_sha256"].as_string(),
            # A receipt copied into an older edition cannot outweigh a later
            # hold or a partial live report. Match the same fields as
            # admin_page_review() in the query that grants access to any page.
            safety["page_review"] == review,
            or_(
                and_(
                    review["image_safety"].as_string() == "SAFE",
                    safety["image_safety_status"].as_string() == IMAGE_CHECKED,
                ),
                and_(
                    final_text_only(),
                    review["policy"].as_string() == FINAL_TEXT_POLICY,
                    review["image_safety"].as_string() == IMAGE_NOT_CHECKED,
                    safety["image_safety_status"].as_string() == IMAGE_NOT_CHECKED,
                ),
            ),
            no_review_objection_sql(safety),
            func.jsonb_contains(safety, func.jsonb_build_object(
                "page_review_status", "APPROVED",
                "content_hash", AdminAiWorkflow.CandidateHash, "all_chunks_completed", True,
            )),
            safety["chunks_completed"] == review["text_chunks"],
            safety["chunks_total"] == review["text_chunks"],
            or_(
                and_(
                    AdminAiWorkflow.SafetyStatus == "CONFIRMED",
                    AdminAiWorkflow.SafetyConfirmedBy.is_not(None),
                ),
                and_(
                    AdminAiWorkflow.SafetyStatus == "AUTO_CONFIRMED",
                    AdminAiWorkflow.SafetyConfirmedBy.is_(None),
                ),
            ),
            PageRevision.ProcessingMeta["admin_ai_workflow"][
                "workflow_id"
            ].as_string() == cast(AdminAiWorkflow.Id, String),
            PageRevision.ProcessingMeta["admin_ai_workflow"][
                "candidate_hash"
            ].as_string() == AdminAiWorkflow.CandidateHash,
            PageRevision.ProcessingMeta["admin_ai_workflow"][
                "safety_input_hash"
            ].as_string() == AdminAiWorkflow.CandidateHash,
        ]
        if require_verified:
            conditions.append(PageRevision.VerificationStatus == "VERIFIED")
        return exists(
            select(AdminAiWorkflow.Id)
            .join(
                PageRevision,
                PageRevision.Id == BookPage.CurrentVerifiedRevisionId,
            )
            .where(*conditions)
            .correlate(BookPage)
        )

    # Xét điều kiện ở mức sách và các trang đang dùng. Bỏ điều kiện đang phát hành khi quản trị viên
    # chỉ kiểm tra khả năng kích hoạt.
    @classmethod
    def eligible_book(cls, *, require_active: bool = True):
        child_content_page = exists(
            select(BookPage.Id).where(
                BookPage.BookId == Book.Id,
                BookPage.LifecycleStatus.in_(("ACTIVE", "PROCESSING")),
            ).correlate(Book)
        )
        unready_page = exists(
            select(BookPage.Id).where(
                BookPage.BookId == Book.Id,
                BookPage.LifecycleStatus.in_(("ACTIVE", "PROCESSING")),
                or_(
                    BookPage.LifecycleStatus != "ACTIVE",
                    BookPage.CurrentVerifiedRevisionId.is_(None),
                    _page_review_warning(),
                    not_(cls.current_page_safety_approved(require_verified=True)),
                ),
            ).correlate(Book)
        )
        latest_book_decision_action = (
            select(AuditLog.Action)
            .where(
                AuditLog.ResourceType == "book",
                AuditLog.ResourceId == Book.Id,
                AuditLog.Action.like("book.children.%"),
            )
            .order_by(AuditLog.CreatedAt.desc(), AuditLog.Id.desc())
            .limit(1)
            .correlate(Book)
            .scalar_subquery()
        )
        # Once Admin has verified every active page through the full Kho sách gate
        # (OCR + Proofreading + Text/Image Child Safety with zero findings), the book
        # enters the parent/child library automatically without a second book-level
        # approval click — unless explicitly rejected in Chất lượng sách.
        criteria = [
            is_catalog_book(),
            Book.IsDeleted.is_(False),
            Book.ModerationStatus == "ACTIVE",
        ]
        if require_active:
            criteria.append(Book.LifecycleStatus == "ACTIVE")
        criteria.extend(
            [
                child_content_page,
                not_(unready_page),
                func.coalesce(latest_book_decision_action, "") != "book.children.rejected",
            ]
        )
        return and_(*criteria)

    @classmethod
    def readable_book(cls, actor_id: UUID | None = None, *, require_active: bool = True):
        """Eligible shared catalog book OR ready private book owned by `actor_id`."""
        catalog_cond = cls.eligible_book(require_active=require_active)
        if actor_id is None:
            return catalog_cond
        return or_(
            catalog_cond,
            is_private_book_readable_by(actor_id, require_active=require_active),
        )

    async def reviewed_image_source(
        self, actor_id: UUID, book_id: UUID, page_id: UUID, revision_id: UUID,
    ) -> tuple[str, str, str, UUID | None] | None:
        """Read scalar values afresh, including after any wait for object storage."""
        row = (await self.db.execute(
            select(
                BookPage.ImagePath, PageRevision.ProcessingMeta["source_image_sha256"].as_string(),
                Book.VisibilityScope, Book.OwnerParentId,
            )
            .select_from(BookPage)
            .join(Book, Book.Id == BookPage.BookId)
            .join(PageRevision, PageRevision.Id == BookPage.CurrentVerifiedRevisionId)
            .where(
                Book.Id == book_id, BookPage.Id == page_id, PageRevision.Id == revision_id,
                exists(select(Profile.Id).where(
                    Profile.Id == actor_id, Profile.Active == 1, Profile.Role.in_(("parent", "admin")),
                )),
                self.readable_book(actor_id), self.eligible_page(),
            )
        )).one_or_none()
        return tuple(row) if row else None

    # Thoát ký tự đặc biệt của LIKE để dấu gạch dưới và phần trăm được tìm như chữ nhập.
    @staticmethod
    def search_pattern(value: str) -> str:
        escaped = value.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        return f"%{escaped}%"

    @classmethod
    def parent_search_condition(cls, search: str):
        """ASCII input also matches folded Vietnamese; explicit accents stay precise.

        PostgreSQL normalize(text) defaults to NFC and translate() is built in.
        The map and escaped LIKE pattern are bound values, not SQL fragments.
        """
        normalized = normalize("NFC", search.strip())
        pattern = cls.search_pattern(normalized)
        columns = [func.normalize(column) for column in (Book.Name, Book.Title, Book.Author)]
        if normalized.isascii():
            columns = [
                func.translate(column, _VIETNAMESE_SEARCH_FROM, _VIETNAMESE_SEARCH_TO)
                for column in columns
            ]
        return or_(*(column.ilike(pattern, escape="\\") for column in columns))

    # Áp dụng phạm vi sách trước bộ lọc tên, tác giả và khoảng lớp. Dùng mã sách làm thứ tự phụ khi
    # trùng tiêu đề.
    async def list(
        self,
        search: str | None,
        author: str | None,
        grade: int | None,
        *,
        actor_id: UUID | None = None,
        include_private: bool = False,
    ):
        condition = (
            self.readable_book(actor_id)
            if include_private and actor_id is not None
            else self.eligible_book()
        )
        query = select(Book).where(condition)
        if search and search.strip():
            query = query.where(self.parent_search_condition(search))
        if author is not None:
            query = query.where(Book.Author == author)
        if grade is not None:
            query = query.where(Book.MinGrade <= grade, Book.MaxGrade >= grade)
        result = await self.db.execute(query.order_by(Book.Title, Book.Id))
        return result.scalars().all()

    async def get(self, book_id: UUID):
        return await self.db.scalar(
            select(Book).where(Book.Id == book_id, Book.IsDeleted.is_(False))
        )

    async def is_eligible(self, book_id: UUID) -> bool:
        return (await self.db.scalar(select(Book.Id).where(Book.Id == book_id, self.eligible_book()))) is not None

    async def is_readable(self, book_id: UUID, actor_id: UUID | None = None) -> bool:
        return (
            await self.db.scalar(
                select(Book.Id).where(
                    Book.Id == book_id,
                    self.readable_book(actor_id),
                )
            )
        ) is not None

    async def is_ready_for_children(self, book_id: UUID) -> bool:
        return (
            await self.db.scalar(
                select(Book.Id).where(
                    Book.Id == book_id,
                    self.eligible_book(require_active=False),
                )
            )
        ) is not None

    # Đọc bản sửa hiện đang được xác minh của từng trang xem trước, theo thứ tự trang.
    async def previews(self, book_id: UUID, *, private: bool = False):
        page_filter = is_private_page_readable() if private else self.eligible_page()
        result = await self.db.execute(
            select(BookPage)
            .join(PageRevision, PageRevision.Id == BookPage.CurrentVerifiedRevisionId)
            .where(BookPage.BookId == book_id, page_filter)
            .order_by(BookPage.PageNumber, BookPage.Id)
        )
        return result.scalars().all()


# Bổ sung dữ liệu duyệt trang cho kho quản trị và dùng lại điều kiện hiển thị của thư viện phụ
# huynh.
class AdminCatalogRepository(CatalogRepository):
    @staticmethod
    def _latest_revision_subquery(*, book_id: UUID | None = None):
        """Return one revision per active page, preserving numeric revision order."""
        query = select(
            PageRevision.Id.label("revision_id"),
            PageRevision.PageId.label("page_id"),
            PageRevision.RevisionNo.label("revision_no"),
            PageRevision.VerificationStatus.label("verification_status"),
            PageRevision.DraftText.label("draft_text"),
            PageRevision.VerifiedText.label("verified_text"),
            PageRevision.VerifiedAt.label("verified_at"),
            PageRevision.ProcessingMeta["source_image_sha256"].as_string().label("source_sha"),
            func.jsonb_build_object(
                "ai_proofread_audit",
                PageRevision.ProcessingMeta["ai_proofread_audit"],
            ).label("processing_meta"),
            func.row_number()
            .over(
                partition_by=PageRevision.PageId,
                order_by=_revision_order(PageRevision),
            )
            .label("revision_rank"),
        ).join(BookPage, BookPage.Id == PageRevision.PageId).where(
            BookPage.LifecycleStatus == "ACTIVE"
        )
        if book_id is not None:
            query = query.where(BookPage.BookId == book_id)
        return query.subquery()

    async def max_page_number(self, book_id: UUID) -> int | None:
        """Return the maximum page number among active pages and pending reservations."""
        value = await self.db.scalar(
            select(func.max(BookPage.PageNumber)).where(
                BookPage.BookId == book_id,
                BookPage.LifecycleStatus.in_(("ACTIVE", "PROCESSING")),
            )
        )
        return int(value) if value is not None else None

    async def books(self, search: str | None, lifecycle_status: str | None):
        query = select(Book).where(is_catalog_book(), Book.IsDeleted.is_(False))
        if search and search.strip():
            query = query.where(self.parent_search_condition(search))
        if lifecycle_status is not None:
            query = query.where(Book.LifecycleStatus == lifecycle_status)
        result = await self.db.execute(query.order_by(Book.Title, Book.Id))
        return result.scalars().all()

    # Gom các trạng thái xử lý theo sách để trả kết quả lọc và số lượng trang trong cùng truy vấn.
    async def catalog_rows(
        self,
        search: str | None,
        lifecycle_status: str | None,
        verification_status: str | None,
    ):
        """Fetch the admin catalog and all page-status counts in one query."""
        latest = self._latest_revision_subquery()
        page_statuses = (
            select(
                BookPage.BookId.label("book_id"),
                BookPage.Id.label("page_id"),
                latest.c.verification_status.label("verification_status"),
            )
            .outerjoin(
                latest,
                and_(latest.c.page_id == BookPage.Id, latest.c.revision_rank == 1),
            )
            .where(BookPage.LifecycleStatus == "ACTIVE")
            .subquery()
        )
        stats = (
            select(
                page_statuses.c.book_id,
                func.count(page_statuses.c.page_id).label("page_count"),
                func.count(page_statuses.c.page_id)
                .filter(page_statuses.c.verification_status == "PROCESSING")
                .label("processing_count"),
                func.count(page_statuses.c.page_id)
                .filter(page_statuses.c.verification_status == "NEEDS_REVIEW")
                .label("needs_review_count"),
                func.count(page_statuses.c.page_id)
                .filter(page_statuses.c.verification_status == "VERIFIED")
                .label("verified_count"),
                func.count(page_statuses.c.page_id)
                .filter(
                    page_statuses.c.verification_status.not_in(
                        ("PROCESSING", "NEEDS_REVIEW", "VERIFIED")
                    )
                    & page_statuses.c.verification_status.is_not(None)
                )
                .label("unknown_status_count"),
            )
            .group_by(page_statuses.c.book_id)
            .subquery()
        )
        query = (
            select(
                Book,
                func.coalesce(stats.c.page_count, 0).label("page_count"),
                func.coalesce(stats.c.processing_count, 0).label("processing_count"),
                func.coalesce(stats.c.needs_review_count, 0).label("needs_review_count"),
                func.coalesce(stats.c.verified_count, 0).label("verified_count"),
                func.coalesce(stats.c.unknown_status_count, 0).label("unknown_status_count"),
                case((self.eligible_book(), True), else_=False).label(
                    "parent_catalog_eligible"
                ),
            )
            .outerjoin(stats, stats.c.book_id == Book.Id)
            .where(is_catalog_book(), Book.IsDeleted.is_(False))
        )
        if search and search.strip():
            query = query.where(self.parent_search_condition(search))
        if lifecycle_status is not None:
            query = query.where(Book.LifecycleStatus == lifecycle_status)
        result = await self.db.execute(query.order_by(Book.Title, Book.Id))
        return result.all()

    async def lock_latest_revisions(self, book_id: UUID) -> dict[UUID, PageRevision]:
        """Use the same numeric revision ordering as the Admin page list."""
        latest = self._latest_revision_subquery(book_id=book_id)
        rows = await self.db.scalars(
            select(PageRevision)
            .join(latest, latest.c.revision_id == PageRevision.Id)
            .where(latest.c.revision_rank == 1)
            .order_by(PageRevision.PageId)
            .with_for_update(of=PageRevision)
        )
        return {row.PageId: row for row in rows}

    async def page_list_rows(self, book_id: UUID):
        """Fetch active pages with their latest revision in one database query."""
        latest = self._latest_revision_subquery(book_id=book_id)
        # A verified edition is immutable. Only its final text is reviewed,
        # even if the original OCR draft is still stored on the same row.
        missing_receipt = and_(
            latest.c.verification_status == "VERIFIED",
            latest.c.revision_id == BookPage.CurrentVerifiedRevisionId,
            func.length(func.btrim(latest.c.verified_text)) > 0,
            not_(self.current_page_safety_approved(require_verified=True)),
        )
        # Persist the admin hint across refreshes, without presenting a stale
        # comparison after a draft, image or workflow has changed.
        review = aliased(AdminAiWorkflow)
        meta = review.SafetyMetadata
        conflicts = ["CONTENT_CONFLICT", "CHECK_SPELLING", "CHECK_TEXT"]
        print_holds = ["READERS_DISAGREE", "PRINT_DIFFERS", "CHECK_DETAIL_TEXT", "CHECK_FRAMING"]
        # This changes the admin action only. Publication always requires a
        # current check of the complete page, regardless of draft preferences.
        current_attempt = or_(
            not preserve_draft_text(),
            meta.has_key("full_page_review_attempted"),
        )
        current_conflict = and_(
            review.Status == "READY_FOR_ADMIN_REVIEW", review.ErrorCode.is_(None),
            review.SafetyStatus.in_(("PROVISIONAL", "CONFIRMED", "AUTO_CONFIRMED")),
            review.SourceImageSha256 == latest.c.source_sha,
            review.InputText == case(
                (latest.c.verification_status == "VERIFIED", latest.c.verified_text),
                else_=latest.c.draft_text,
            ),
            review.CandidateHash == review.SafetyInputHash,
            meta["content_hash"].as_string() == review.CandidateHash,
            or_(
                # Legacy rewriter positions require a fresh final-text
                # check. They are not evidence of a print conflict.
                and_(current_attempt, review.UncertainWordIndices != []),
                and_(
                    meta["page_review_status"].as_string() == "REVIEW_REQUIRED",
                    or_(
                        meta["page_review_reason"].as_string().in_(conflicts),
                        and_(current_attempt, meta["page_review_reason"].as_string().in_(print_holds)),
                    ),
                ),
            ),
        )
        # Keep the latest workflow's reason attached to the very same check as
        # the hold. A stale draft, replaced image or older workflow has no hint.
        # Only fixed codes reach the admin list, never provider output.
        reason = meta["page_review_reason"].as_string()
        hold_hint = case(
            (and_(
                meta["page_review_status"].as_string() == "REVIEW_REQUIRED",
                or_(reason.in_(conflicts), and_(current_attempt, reason.in_(print_holds))),
            ), reason),
            else_="CONFLICT",
        )
        review_hold = (
            # Edits can reuse the revision ID. Explicitly retire cached advice
            # when a newer workflow no longer has an actionable finding.
            select(case(
                (current_conflict, hold_hint),
                (latest.c.verification_status == "NEEDS_REVIEW", "RECHECK"),
            ))
            .where(review.PageId == BookPage.Id, review.BookId == book_id,
                   review.PageRevisionId == latest.c.revision_id)
            .order_by(review.CreatedAt.desc(), review.Id.desc())
            .limit(1).correlate(BookPage, latest).scalar_subquery()
        )
        result = await self.db.execute(
            select(
                BookPage,
                latest.c.revision_id,
                latest.c.revision_no,
                latest.c.verification_status,
                latest.c.draft_text,
                latest.c.verified_text,
                latest.c.verified_at,
                latest.c.processing_meta.op("||")(
                    func.jsonb_build_object(
                        "ai_review_warning", or_(
                            _page_review_warning(), unsafe_image_flag(latest.c.revision_id, latest.c.source_sha),
                        ),
                        "ai_review_missing", missing_receipt,
                        "ai_review_hold", review_hold,
                    ),
                ).label("processing_meta"),
            )
            .outerjoin(
                latest,
                and_(latest.c.page_id == BookPage.Id, latest.c.revision_rank == 1),
            )
            .where(
                BookPage.BookId == book_id,
                BookPage.LifecycleStatus == "ACTIVE",
            )
            .order_by(BookPage.PageNumber, BookPage.Id)
        )
        return result.all()

    async def pages(self, book_id: UUID):
        result = await self.db.execute(
            select(BookPage)
            .where(
                BookPage.BookId == book_id,
                BookPage.LifecycleStatus == "ACTIVE",
            )
            .order_by(BookPage.PageNumber, BookPage.Id)
        )
        return result.scalars().all()

    async def page(self, page_id: UUID):
        return await self.db.scalar(
            select(BookPage)
            .join(Book, Book.Id == BookPage.BookId)
            .where(BookPage.Id == page_id, is_catalog_book())
        )

    async def revisions(self, page_id: UUID):
        result = await self.db.execute(
            select(PageRevision)
            .where(PageRevision.PageId == page_id)
            .order_by(PageRevision.CreatedAt.desc(), PageRevision.Id.desc())
        )
        rows = list(result.scalars().all())

        def revision_order(row: PageRevision) -> tuple[int, int]:
            value = str(row.RevisionNo)
            if value.isascii() and value.isdecimal() and int(value) > 0:
                return (1, int(value))
            return (0, -1)

        return sorted(rows, key=revision_order, reverse=True)

    async def revision(self, page_id: UUID, revision_id: UUID):
        return await self.db.scalar(select(PageRevision).where(PageRevision.Id == revision_id, PageRevision.PageId == page_id))

    async def words(self, revision_id: UUID):
        result = await self.db.execute(select(PageRevisionWord).where(PageRevisionWord.PageRevisionId == revision_id).order_by(PageRevisionWord.WordIndex, PageRevisionWord.Id))
        return result.scalars().all()
