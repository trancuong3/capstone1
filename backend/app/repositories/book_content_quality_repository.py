from __future__ import annotations

import hashlib
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

from sqlalchemy import String, case, cast, exists, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import aliased, with_expression
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import AuditLog, Book, BookPage, PageRevision, Profile
from app.models.admin_ai_workflow import AdminAiWorkflow
from app.policies.book_access import is_catalog_book, unsafe_image_flag
from app.models.book_content_quality import (
    BookContentReport,
    BookContentReportHistory,
    BookQualityFinding,
    BookQualityPageScan,
    BookQualityReportFinding,
    BookQualityScanRun,
    BookRightsEvidence,
    BookRightsEvidenceHistory,
)


def _escape_ilike_pattern(raw: str) -> str:
    escaped = (
        raw.strip()
        .replace("\\", "\\\\")
        .replace("%", "\\%")
        .replace("_", "\\_")
    )
    return f"%{escaped}%"


class BookContentQualityRepository:
    """Persistence-only queries and writes for book content quality management."""

    def __init__(self, db: AsyncSession):
        self.db = db

    async def add_scan_run(self, scan_run: BookQualityScanRun) -> None:
        """Persist the scan-run parent before a report references its ID."""
        self.db.add(scan_run)
        await self.db.flush([scan_run])

    async def add_report(self, report: BookContentReport) -> None:
        """Persist a report before inserting its history and finding links."""
        self.db.add(report)
        await self.db.flush([report])

    async def add_report_history(
        self, history: BookContentReportHistory
    ) -> None:
        """Persist history only after its report row exists in this transaction."""
        self.db.add(history)
        await self.db.flush([history])

    async def commit(self) -> None:
        await self.db.commit()

    async def rollback(self) -> None:
        await self.db.rollback()

    async def refresh(self, entity: object) -> None:
        await self.db.refresh(entity)

    async def role(self, actor_id: UUID) -> str | None:
        from app.database.role_cache import get_cached_profile_role
        return await get_cached_profile_role(self.db, actor_id)

    async def profile_for_update(self, actor_id: UUID) -> Profile | None:
        return await self.db.scalar(
            select(Profile).where(Profile.Id == actor_id).with_for_update()
        )

    async def profile_name(self, actor_id: UUID) -> str | None:
        return await self.db.scalar(select(Profile.DisplayName).where(Profile.Id == actor_id))

    async def book(self, book_id: UUID, *, lock: bool = False) -> Book | None:
        query = select(Book).where(Book.Id == book_id, is_catalog_book())
        if lock:
            query = query.with_for_update()
        return await self.db.scalar(query)

    async def book_assessment_rows(self, book_id: UUID, *, lock: bool = False):
        """Return every current book page, revision and latest page workflow.

        This deliberately has no page/workflow limit: book approval must not be
        based on the first 100 workflows returned by the history endpoint.
        """
        if lock:
            await self.db.scalars(
                select(BookPage)
                .where(BookPage.BookId == book_id)
                .order_by(BookPage.PageNumber, BookPage.Id)
                .with_for_update()
            )
            await self.db.scalars(
                select(AdminAiWorkflow)
                .where(AdminAiWorkflow.BookId == book_id)
                .with_for_update()
            )
        latest_workflow_id = (
            select(AdminAiWorkflow.Id)
            .where(
                AdminAiWorkflow.PageId == BookPage.Id,
                or_(
                    BookPage.CurrentVerifiedRevisionId.is_(None),
                    AdminAiWorkflow.PageRevisionId == BookPage.CurrentVerifiedRevisionId,
                ),
            )
            .order_by(AdminAiWorkflow.CreatedAt.desc(), AdminAiWorkflow.Id.desc())
            .limit(1)
            .correlate(BookPage)
            .scalar_subquery()
        )
        findings_fingerprint = func.md5(
            cast(func.coalesce(AdminAiWorkflow.Findings, func.jsonb_build_array()), String)
        )
        safety_metadata_fingerprint = func.md5(
            cast(func.coalesce(AdminAiWorkflow.SafetyMetadata, func.jsonb_build_object()), String)
        )
        proofread_metadata_fingerprint = func.md5(
            cast(func.coalesce(AdminAiWorkflow.ProofreadMetadata, func.jsonb_build_object()), String)
        )
        result = await self.db.execute(
            select(
                BookPage,
                PageRevision,
                AdminAiWorkflow,
                findings_fingerprint,
                safety_metadata_fingerprint,
                proofread_metadata_fingerprint,
            )
            .outerjoin(
                PageRevision,
                (PageRevision.Id == BookPage.CurrentVerifiedRevisionId)
                & (PageRevision.PageId == BookPage.Id),
            )
            .outerjoin(AdminAiWorkflow, AdminAiWorkflow.Id == latest_workflow_id)
            .options(with_expression(
                AdminAiWorkflow.HasUnsafeImageFlag,
                unsafe_image_flag(PageRevision.Id, PageRevision.ProcessingMeta["source_image_sha256"].as_string()),
            ))
            .execution_options(populate_existing=True)
            .where(BookPage.BookId == book_id)
            .order_by(BookPage.PageNumber, BookPage.Id)
        )
        return list(result.all())

    async def all_book_assessment_rows(self, book_ids: list[UUID]):
        if not book_ids:
            return []
        latest_workflow_id = (
            select(AdminAiWorkflow.Id)
            .where(
                AdminAiWorkflow.PageId == BookPage.Id,
                or_(
                    BookPage.CurrentVerifiedRevisionId.is_(None),
                    AdminAiWorkflow.PageRevisionId == BookPage.CurrentVerifiedRevisionId,
                ),
            )
            .order_by(AdminAiWorkflow.CreatedAt.desc(), AdminAiWorkflow.Id.desc())
            .limit(1)
            .correlate(BookPage)
            .scalar_subquery()
        )
        result = await self.db.execute(
            select(
                BookPage.BookId,
                BookPage,
                PageRevision,
                AdminAiWorkflow,
                func.md5(
                    cast(
                        func.coalesce(AdminAiWorkflow.Findings, func.jsonb_build_array()),
                        String,
                    )
                ),
                func.md5(
                    cast(
                        func.coalesce(AdminAiWorkflow.SafetyMetadata, func.jsonb_build_object()),
                        String,
                    )
                ),
                func.md5(
                    cast(
                        func.coalesce(AdminAiWorkflow.ProofreadMetadata, func.jsonb_build_object()),
                        String,
                    )
                ),
            )
            .outerjoin(
                PageRevision,
                (PageRevision.Id == BookPage.CurrentVerifiedRevisionId)
                & (PageRevision.PageId == BookPage.Id),
            )
            .outerjoin(AdminAiWorkflow, AdminAiWorkflow.Id == latest_workflow_id)
            .options(with_expression(
                AdminAiWorkflow.HasUnsafeImageFlag,
                unsafe_image_flag(PageRevision.Id, PageRevision.ProcessingMeta["source_image_sha256"].as_string()),
            ))
            .execution_options(populate_existing=True)
            .where(BookPage.BookId.in_(book_ids))
            .order_by(BookPage.BookId, BookPage.PageNumber, BookPage.Id)
        )
        return list(result.all())

    async def all_books_for_assessment(self, *, search: str | None = None):
        """Return compact book/report counts used for global status totals."""
        report_count = (
            select(func.count(BookContentReport.Id))
            .where(BookContentReport.BookId == Book.Id)
            .correlate(Book)
            .scalar_subquery()
        )
        open_report_count = (
            select(func.count(BookContentReport.Id))
            .where(
                BookContentReport.BookId == Book.Id,
                BookContentReport.Status.in_(("OPEN", "UNDER_REVIEW")),
            )
            .correlate(Book)
            .scalar_subquery()
        )
        finding_count = (
            select(func.count(BookQualityFinding.Id))
            .outerjoin(BookPage, BookPage.Id == BookQualityFinding.PageId)
            .where(
                BookQualityFinding.BookId == Book.Id,
                BookQualityFinding.Status != "STALE",
                or_(
                    BookQualityFinding.PageId.is_(None),
                    BookPage.LifecycleStatus != "RETIRED",
                ),
            )
            .correlate(Book)
            .scalar_subquery()
        )
        needs_review_count = (
            select(func.count(BookQualityFinding.Id))
            .outerjoin(BookPage, BookPage.Id == BookQualityFinding.PageId)
            .where(
                BookQualityFinding.BookId == Book.Id,
                BookQualityFinding.Status == "NEEDS_REVIEW",
                or_(
                    BookQualityFinding.PageId.is_(None),
                    BookPage.LifecycleStatus != "RETIRED",
                ),
            )
            .correlate(Book)
            .scalar_subquery()
        )
        query = select(
            Book,
            report_count,
            open_report_count,
            finding_count,
            needs_review_count,
        ).where(is_catalog_book())
        if search and search.strip():
            pattern = _escape_ilike_pattern(search)
            query = query.where(
                or_(Book.Title.ilike(pattern, escape="\\"), Book.Name.ilike(pattern, escape="\\"))
            )
        result = await self.db.execute(query.order_by(Book.Title, Book.Id))
        return list(result.all())

    async def book_decisions(self, book_id: UUID, *, limit: int = 50) -> list[AuditLog]:
        result = await self.db.scalars(
            select(AuditLog)
            .where(
                AuditLog.ResourceType == "book",
                AuditLog.ResourceId == book_id,
                AuditLog.Action.like("book.children.%"),
            )
            .order_by(AuditLog.CreatedAt.desc(), AuditLog.Id.desc())
            .limit(limit)
        )
        return list(result.all())

    async def book_decisions_for_books(self, book_ids: list[UUID]) -> list[AuditLog]:
        if not book_ids:
            return []
        result = await self.db.scalars(
            select(AuditLog)
            .where(
                AuditLog.ResourceType == "book",
                AuditLog.ResourceId.in_(book_ids),
                AuditLog.Action.like("book.children.%"),
            )
            .order_by(AuditLog.ResourceId, AuditLog.CreatedAt, AuditLog.Id)
        )
        return list(result.all())

    async def add_book_decision(
        self,
        *,
        actor_id: UUID | None,
        book_id: UUID,
        action: str,
        metadata: dict,
        request_id: str,
    ) -> AuditLog:
        row = AuditLog(
            ActorId=actor_id,
            Action=action,
            ResourceType="book",
            ResourceId=book_id,
            Metadata=metadata,
            RequestId=request_id,
        )
        self.db.add(row)
        await self.db.flush([row])
        return row

    async def ai_workflows_for_book(
        self, book_id: UUID, *, limit: int = 100
    ) -> list[AdminAiWorkflow]:
        rows = await self.db.scalars(
            select(AdminAiWorkflow)
            .where(AdminAiWorkflow.BookId == book_id)
            .order_by(AdminAiWorkflow.CreatedAt.desc(), AdminAiWorkflow.Id.desc())
            .limit(limit)
        )
        return list(rows.all())

    async def ai_workflow_summary_for_book(self, book_id: UUID) -> dict[str, int]:
        latest = (
            select(
                AdminAiWorkflow.PageId.label("page_id"),
                AdminAiWorkflow.Status.label("status"),
                AdminAiWorkflow.SafetyStatus.label("safety_status"),
                AdminAiWorkflow.SafetyInputHash.label("safety_hash"),
                AdminAiWorkflow.CandidateHash.label("candidate_hash"),
                AdminAiWorkflow.ProofreadText.label("proofread_text"),
                AdminAiWorkflow.Findings.label("findings"),
                func.row_number().over(
                    partition_by=AdminAiWorkflow.PageId,
                    order_by=(AdminAiWorkflow.CreatedAt.desc(), AdminAiWorkflow.Id.desc()),
                ).label("row_number"),
            )
            .join(BookPage, BookPage.Id == AdminAiWorkflow.PageId)
            .where(
                AdminAiWorkflow.BookId == book_id,
                BookPage.LifecycleStatus.in_(("ACTIVE", "PROCESSING")),
            )
            .subquery()
        )
        pages_total = int(await self.db.scalar(
            select(func.count()).select_from(BookPage).where(
                BookPage.BookId == book_id,
                BookPage.LifecycleStatus.in_(("ACTIVE", "PROCESSING")),
            )
        ) or 0)
        workflows_total = int(await self.db.scalar(
            select(func.count())
            .select_from(AdminAiWorkflow)
            .join(BookPage, BookPage.Id == AdminAiWorkflow.PageId)
            .where(
                AdminAiWorkflow.BookId == book_id,
                BookPage.LifecycleStatus.in_(("ACTIVE", "PROCESSING")),
            )
        ) or 0)
        counts = (await self.db.execute(
            select(
                func.count().label("pages_with_workflow"),
                func.count(case((latest.c.proofread_text.is_not(None), 1))).label("proofreading_completed"),
                func.count(case((
                    (latest.c.safety_status.in_(["PROVISIONAL", "CONFIRMED"]))
                    & (latest.c.safety_hash == latest.c.candidate_hash), 1
                ))).label("safety_completed"),
                func.count(case((latest.c.status.in_([
                    "QUEUED", "PROOFREADING", "CHILD_SAFETY_SCANNING"
                ]), 1))).label("active"),
                func.count(case((latest.c.status == "READY_FOR_ADMIN_REVIEW", 1))).label("ready_for_review"),
                func.count(case((latest.c.status == "FAILED", 1))).label("failed"),
                func.count(case((
                    (latest.c.safety_status == "STALE")
                    | (
                        latest.c.safety_hash.is_not(None)
                        & (latest.c.safety_hash != latest.c.candidate_hash)
                    ), 1
                ))).label("safety_stale"),
                func.count(case((
                    (latest.c.status == "READY_FOR_ADMIN_REVIEW")
                    | (latest.c.safety_status.in_(["FAILED", "STALE"])), 1
                ))).label("needs_admin_review"),
                func.coalesce(
                    func.sum(func.jsonb_array_length(latest.c.findings)), 0
                ).label("finding_count"),
            ).where(latest.c.row_number == 1)
        )).mappings().one()
        return {
            "pages_total": pages_total,
            "workflows_total": workflows_total,
            "pages_with_workflow": int(counts["pages_with_workflow"] or 0),
            "pages_without_workflow": max(
                0, pages_total - int(counts["pages_with_workflow"] or 0)
            ),
            "proofreading_completed": int(counts["proofreading_completed"] or 0),
            "safety_completed": int(counts["safety_completed"] or 0),
            "safety_stale": int(counts["safety_stale"] or 0),
            "safety_unscanned": max(
                0, pages_total - int(counts["safety_completed"] or 0)
            ),
            "active": int(counts["active"] or 0),
            "ready_for_review": int(counts["ready_for_review"] or 0),
            "failed": int(counts["failed"] or 0),
            "needs_admin_review": int(counts["needs_admin_review"] or 0),
            "finding_count": int(counts["finding_count"] or 0),
        }

    async def page(self, page_id: UUID, *, lock: bool = False) -> BookPage | None:
        query = select(BookPage).where(BookPage.Id == page_id)
        if lock:
            query = query.with_for_update()
        return await self.db.scalar(query)

    async def revision(self, page_id: UUID, revision_id: UUID) -> PageRevision | None:
        return await self.db.scalar(
            select(PageRevision).where(
                PageRevision.Id == revision_id,
                PageRevision.PageId == page_id,
            )
        )

    async def report(self, report_id: UUID, *, lock: bool = False) -> BookContentReport | None:
        query = select(BookContentReport).where(BookContentReport.Id == report_id)
        if lock:
            query = query.with_for_update()
        return await self.db.scalar(query)

    async def report_by_idempotency_key(
        self, reporter_id: UUID, idempotency_key: UUID
    ) -> BookContentReport | None:
        return await self.db.scalar(
            select(BookContentReport).where(
                BookContentReport.ReporterId == reporter_id,
                BookContentReport.IdempotencyKey == idempotency_key,
            )
        )

    async def count_recent_reports(self, reporter_id: UUID, since: datetime) -> int:
        value = await self.db.scalar(
            select(func.count(BookContentReport.Id)).where(
                BookContentReport.ReporterId == reporter_id,
                BookContentReport.CreatedAt >= since,
            )
        )
        return int(value or 0)

    async def active_scan_for_book(
        self,
        book_id: UUID,
        *,
        scope: str = "BOOK",
        target_page_id: UUID | None = None,
    ) -> BookQualityScanRun | None:
        filters = [
            BookQualityScanRun.BookId == book_id,
            BookQualityScanRun.Status.in_(("QUEUED", "RUNNING")),
            BookQualityScanRun.Scope == scope,
        ]
        if scope == "PAGE":
            filters.append(BookQualityScanRun.TargetPageId == target_page_id)
        return await self.db.scalar(
            select(BookQualityScanRun)
            .where(*filters)
            .order_by(BookQualityScanRun.CreatedAt.desc(), BookQualityScanRun.Id)
            .with_for_update()
            .limit(1)
        )

    async def reports_for_parent(
        self, reporter_id: UUID, *, limit: int, offset: int
    ) -> tuple[list[BookContentReport], int]:
        items = list(
            (
                await self.db.scalars(
                    select(BookContentReport)
                    .where(BookContentReport.ReporterId == reporter_id)
                    .order_by(BookContentReport.CreatedAt.desc(), BookContentReport.Id.desc())
                    .offset(offset)
                    .limit(limit)
                )
            ).all()
        )
        total = await self.db.scalar(
            select(func.count(BookContentReport.Id)).where(
                BookContentReport.ReporterId == reporter_id
            )
        )
        return items, int(total or 0)

    async def reports_for_book(
        self, book_id: UUID, *, limit: int = 50
    ) -> tuple[list[BookContentReport], int]:
        items = list(
            (
                await self.db.scalars(
                    select(BookContentReport)
                    .where(BookContentReport.BookId == book_id)
                    .order_by(BookContentReport.CreatedAt.desc(), BookContentReport.Id.desc())
                    .limit(limit)
                )
            ).all()
        )
        total = await self.db.scalar(
            select(func.count(BookContentReport.Id)).where(
                BookContentReport.BookId == book_id
            )
        )
        return items, int(total or 0)

    async def link_existing_findings_to_report(
        self, *, report_id: UUID, scan_id: UUID
    ) -> None:
        report = await self.report(report_id)
        if report is None:
            return
        statement = (
            select(BookQualityFinding.Id)
            .join(
                BookQualityPageScan,
                BookQualityPageScan.Id == BookQualityFinding.PageScanId,
            )
            .where(BookQualityPageScan.ScanRunId == scan_id)
        )
        if report.PageId is not None:
            statement = statement.where(
                BookQualityFinding.PageId == report.PageId,
                BookQualityFinding.PageRevisionId == report.PageRevisionId,
            )
        finding_ids = list((await self.db.scalars(statement)).all())
        if not finding_ids:
            return
        values = [
            {"ReportId": report_id, "FindingId": finding_id}
            for finding_id in finding_ids
        ]
        await self.db.execute(
            pg_insert(BookQualityReportFinding)
            .values(values)
            .on_conflict_do_nothing(
                index_elements=[
                    BookQualityReportFinding.ReportId,
                    BookQualityReportFinding.FindingId,
                ]
            )
        )

    async def findings_for_report(
        self, report_id: UUID
    ) -> list[tuple[BookQualityFinding, int]]:
        result = await self.db.execute(
            select(BookQualityFinding, BookQualityPageScan.PageNumberSnapshot)
            .join(
                BookQualityReportFinding,
                BookQualityReportFinding.FindingId == BookQualityFinding.Id,
            )
            .join(
                BookQualityPageScan,
                BookQualityPageScan.Id == BookQualityFinding.PageScanId,
            )
            .where(BookQualityReportFinding.ReportId == report_id)
            .order_by(
                BookQualityPageScan.PageNumberSnapshot,
                BookQualityFinding.ExcerptStart,
                BookQualityFinding.CreatedAt,
            )
        )
        return [(row[0], row[1]) for row in result.all()]

    async def admin_reports(
        self,
        *,
        status: str | None,
        issue_type: str | None,
        book_id: UUID | None,
        search: str | None,
        created_after: datetime | None,
        created_before: datetime | None,
        limit: int,
        offset: int,
    ) -> tuple[list[tuple[BookContentReport, str | None]], int, dict[str, int]]:
        filters = []
        if status:
            filters.append(BookContentReport.Status == status)
        if issue_type:
            filters.append(BookContentReport.IssueType == issue_type)
        if book_id:
            filters.append(BookContentReport.BookId == book_id)
        if created_after is not None:
            filters.append(BookContentReport.CreatedAt >= created_after)
        if created_before is not None:
            filters.append(BookContentReport.CreatedAt <= created_before)
        if search and search.strip():
            pattern = _escape_ilike_pattern(search)
            filters.append(
                or_(
                    BookContentReport.BookTitleSnapshot.ilike(pattern, escape="\\"),
                    BookContentReport.Description.ilike(pattern, escape="\\"),
                    BookContentReport.ReportedText.ilike(pattern, escape="\\"),
                    BookContentReport.ReporterNameSnapshot.ilike(pattern, escape="\\"),
                )
            )
        rows = (
            await self.db.execute(
                select(BookContentReport, Profile.DisplayName)
                .outerjoin(Profile, Profile.Id == BookContentReport.ReporterId)
                .where(*filters)
                .order_by(BookContentReport.CreatedAt.desc(), BookContentReport.Id.desc())
                .offset(offset)
                .limit(limit)
            )
        ).all()
        total = await self.db.scalar(
            select(func.count(BookContentReport.Id)).where(*filters)
        )
        summary_rows = await self.db.execute(
            select(BookContentReport.Status, func.count(BookContentReport.Id))
            .group_by(BookContentReport.Status)
        )
        summary = {
            key: 0 for key in (
                "OPEN", "UNDER_REVIEW", "RESOLVED", "REJECTED",
                "REPORTED_BOOKS", "REPORTED_PAGES",
            )
        }
        for key, count in summary_rows.all():
            summary[str(key)] = int(count or 0)
        reported_books = await self.db.scalar(
            select(func.count(func.distinct(BookContentReport.BookId))).where(
                BookContentReport.BookId.is_not(None)
            )
        )
        reported_pages = await self.db.scalar(
            select(func.count(func.distinct(BookContentReport.PageId))).where(
                BookContentReport.PageId.is_not(None)
            )
        )
        summary["REPORTED_BOOKS"] = int(reported_books or 0)
        summary["REPORTED_PAGES"] = int(reported_pages or 0)
        return [(row[0], row[1]) for row in rows], int(total or 0), summary

    async def report_detail(
        self, report_id: UUID
    ) -> tuple[BookContentReport, str | None] | None:
        result = (
            await self.db.execute(
                select(BookContentReport, Profile.DisplayName)
                .outerjoin(Profile, Profile.Id == BookContentReport.ReporterId)
                .where(BookContentReport.Id == report_id)
            )
        ).first()
        return (result[0], result[1]) if result else None

    async def report_history(self, report_id: UUID) -> list[BookContentReportHistory]:
        result = await self.db.execute(
            select(BookContentReportHistory)
            .where(BookContentReportHistory.ReportId == report_id)
            .order_by(BookContentReportHistory.CreatedAt, BookContentReportHistory.Id)
        )
        return list(result.scalars().all())

    async def scan_runs_for_book(
        self, book_id: UUID, *, limit: int = 20
    ) -> list[BookQualityScanRun]:
        result = await self.db.execute(
            select(BookQualityScanRun)
            .where(BookQualityScanRun.BookId == book_id)
            .order_by(BookQualityScanRun.CreatedAt.desc(), BookQualityScanRun.Id.desc())
            .limit(limit)
        )
        return list(result.scalars().all())

    async def latest_scan(self, book_id: UUID) -> BookQualityScanRun | None:
        return await self.db.scalar(
            select(BookQualityScanRun)
            .where(BookQualityScanRun.BookId == book_id)
            .order_by(BookQualityScanRun.CreatedAt.desc(), BookQualityScanRun.Id.desc())
            .limit(1)
        )

    async def latest_scans_for_books(
        self, book_ids: list[UUID]
    ) -> dict[UUID, BookQualityScanRun]:
        if not book_ids:
            return {}
        ranked = (
            select(
                BookQualityScanRun.Id.label("scan_id"),
                func.row_number()
                .over(
                    partition_by=BookQualityScanRun.BookId,
                    order_by=(
                        BookQualityScanRun.CreatedAt.desc(),
                        BookQualityScanRun.Id.desc(),
                    ),
                )
                .label("row_number"),
            )
            .where(BookQualityScanRun.BookId.in_(book_ids))
            .subquery()
        )
        result = await self.db.scalars(
            select(BookQualityScanRun)
            .join(ranked, ranked.c.scan_id == BookQualityScanRun.Id)
            .where(ranked.c.row_number == 1)
        )
        scans: dict[UUID, BookQualityScanRun] = {}
        for run in result.all():
            if run.BookId is not None:
                scans[run.BookId] = run
        return scans

    async def scan_run(
        self, scan_id: UUID, *, lock: bool = False
    ) -> BookQualityScanRun | None:
        query = select(BookQualityScanRun).where(BookQualityScanRun.Id == scan_id)
        if lock:
            query = query.with_for_update()
        return await self.db.scalar(query)

    async def page_scans(self, scan_id: UUID) -> list[BookQualityPageScan]:
        result = await self.db.execute(
            select(BookQualityPageScan)
            .where(BookQualityPageScan.ScanRunId == scan_id)
            .order_by(BookQualityPageScan.PageNumberSnapshot, BookQualityPageScan.Id)
        )
        return list(result.scalars().all())

    async def page_scan(self, page_scan_id: UUID) -> BookQualityPageScan | None:
        return await self.db.scalar(
            select(BookQualityPageScan).where(BookQualityPageScan.Id == page_scan_id)
        )

    async def findings_for_page_scan(
        self, page_scan_id: UUID
    ) -> list[BookQualityFinding]:
        result = await self.db.execute(
            select(BookQualityFinding)
            .where(BookQualityFinding.PageScanId == page_scan_id)
            .order_by(BookQualityFinding.ExcerptStart, BookQualityFinding.CreatedAt, BookQualityFinding.Id)
        )
        return list(result.scalars().all())

    async def findings_for_scan(
        self, scan_id: UUID
    ) -> dict[UUID, list[BookQualityFinding]]:
        result = await self.db.scalars(
            select(BookQualityFinding)
            .join(
                BookQualityPageScan,
                BookQualityPageScan.Id == BookQualityFinding.PageScanId,
            )
            .where(BookQualityPageScan.ScanRunId == scan_id)
            .order_by(
                BookQualityFinding.PageScanId,
                BookQualityFinding.ExcerptStart,
                BookQualityFinding.CreatedAt,
                BookQualityFinding.Id,
            )
        )
        grouped: dict[UUID, list[BookQualityFinding]] = {}
        for finding in result.all():
            grouped.setdefault(finding.PageScanId, []).append(finding)
        return grouped

    async def finding(
        self, finding_id: UUID, *, lock: bool = False
    ) -> BookQualityFinding | None:
        query = select(BookQualityFinding).where(BookQualityFinding.Id == finding_id)
        if lock:
            query = query.with_for_update()
        return await self.db.scalar(query)

    async def finding_reports(self, finding_id: UUID) -> list[BookContentReport]:
        result = await self.db.execute(
            select(BookContentReport)
            .join(
                BookQualityReportFinding,
                BookQualityReportFinding.ReportId == BookContentReport.Id,
            )
            .where(BookQualityReportFinding.FindingId == finding_id)
        )
        return list(result.scalars().all())

    async def create_book_page_snapshots(
        self, run: BookQualityScanRun
    ) -> list[BookQualityPageScan]:
        page_query = select(BookPage).where(BookPage.BookId == run.BookId)
        if run.Scope == "PAGE":
            if run.TargetPageId is None:
                # The target was deleted after the retry was queued. Never
                # reinterpret a page-scoped run as a full-book scan.
                page_rows = []
            else:
                page_query = page_query.where(BookPage.Id == run.TargetPageId)
                page_rows = list(
                    (
                        await self.db.scalars(
                            page_query.order_by(BookPage.PageNumber, BookPage.Id)
                            .with_for_update()
                        )
                    ).all()
                )
        else:
            page_rows = list(
                (
                    await self.db.scalars(
                        page_query.order_by(BookPage.PageNumber, BookPage.Id)
                        .with_for_update()
                    )
                ).all()
            )
        existing_rows = list(
            (
                await self.db.scalars(
                    select(BookQualityPageScan).where(
                        BookQualityPageScan.ScanRunId == run.Id
                    )
                )
            ).all()
        )
        existing_ids = {row.PageId for row in existing_rows if row.PageId is not None}
        for page in page_rows:
            if page.Id in existing_ids:
                continue
            revision = (
                await self.revision(page.Id, page.CurrentVerifiedRevisionId)
                if page.CurrentVerifiedRevisionId is not None
                else None
            )
            is_valid_verified = (
                revision is not None
                and revision.Id == page.CurrentVerifiedRevisionId
                and revision.PageId == page.Id
                and revision.VerificationStatus == "VERIFIED"
            )
            self.db.add(
                BookQualityPageScan(
                    Id=uuid4(),
                    ScanRunId=run.Id,
                    BookId=page.BookId,
                    PageId=page.Id,
                    PageNumberSnapshot=page.PageNumber,
                    PageLifecycleSnapshot=page.LifecycleStatus,
                    PageRevisionId=page.CurrentVerifiedRevisionId,
                    ContentHash=(
                        revision.ContentHash
                        if is_valid_verified and revision.ContentHash
                        else (
                            hashlib.sha256(
                                (revision.VerifiedText or "").encode("utf-8")
                            ).hexdigest()
                            if is_valid_verified
                            else None
                        )
                    ),
                    VerifiedTextSnapshot=(
                        (revision.VerifiedText or "") if is_valid_verified else None
                    ),
                )
            )
        await self.db.flush()
        run.TotalPages = len(
            (
                await self.db.scalars(
                    select(BookQualityPageScan.Id).where(
                        BookQualityPageScan.ScanRunId == run.Id
                    )
                )
            ).all()
        )
        return await self.page_scans(run.Id)

    async def scan_page_context(
        self, page_scan_id: UUID
    ) -> tuple[BookQualityPageScan, BookPage | None, PageRevision | None] | None:
        page_scan = await self.page_scan(page_scan_id)
        if page_scan is None:
            return None
        page = (
            await self.page(page_scan.PageId, lock=True)
            if page_scan.PageId is not None
            else None
        )
        revision = (
            await self.revision(page.Id, page_scan.PageRevisionId)
            if page is not None and page_scan.PageRevisionId is not None
            else None
        )
        return page_scan, page, revision

    async def create_findings(self, rows: list[BookQualityFinding]) -> list[UUID]:
        if not rows:
            return []
        values = []
        for row in rows:
            if row.Id is None:
                row.Id = uuid4()
            values.append(
                {
                    "Id": row.Id,
                    "PageScanId": row.PageScanId,
                    "BookId": row.BookId,
                    "PageId": row.PageId,
                    "PageRevisionId": row.PageRevisionId,
                    "IssueType": row.IssueType,
                    "Severity": row.Severity,
                    "OriginalExcerpt": row.OriginalExcerpt,
                    "ExcerptStart": row.ExcerptStart,
                    "ExcerptEnd": row.ExcerptEnd,
                    "SuggestedCorrection": row.SuggestedCorrection,
                    "Explanation": row.Explanation,
                    "DetectionSource": row.DetectionSource,
                    "ModelName": row.ModelName,
                    "Confidence": row.Confidence,
                    "Status": row.Status,
                }
            )
        statement = (
            pg_insert(BookQualityFinding)
            .values(values)
            .on_conflict_do_nothing(
                index_elements=[
                    BookQualityFinding.PageScanId,
                    BookQualityFinding.IssueType,
                    BookQualityFinding.ExcerptStart,
                    BookQualityFinding.ExcerptEnd,
                    BookQualityFinding.DetectionSource,
                ]
            )
            .returning(BookQualityFinding.Id)
        )
        return list((await self.db.scalars(statement)).all())

    async def link_findings_to_reports(
        self,
        *,
        book_id: UUID,
        page_id: UUID,
        finding_ids: list[UUID],
    ) -> None:
        if not finding_ids:
            return
        reports = list(
            (
                await self.db.scalars(
                    select(BookContentReport).where(
                        BookContentReport.BookId == book_id,
                        or_(
                            BookContentReport.PageId == page_id,
                            BookContentReport.PageId.is_(None),
                        ),
                        BookContentReport.Status.in_(("OPEN", "UNDER_REVIEW")),
                    )
                )
            ).all()
        )
        if not reports:
            return
        findings = list(
            (
                await self.db.scalars(
                    select(BookQualityFinding).where(
                        BookQualityFinding.Id.in_(finding_ids),
                        BookQualityFinding.PageId == page_id,
                    )
                )
            ).all()
        )
        values = [
            {"ReportId": report.Id, "FindingId": finding.Id}
            for report in reports
            for finding in findings
            if report.PageId is None
            or report.PageRevisionId == finding.PageRevisionId
        ]
        if not values:
            return
        statement = (
            pg_insert(BookQualityReportFinding)
            .values(values)
            .on_conflict_do_nothing(
                index_elements=[
                    BookQualityReportFinding.ReportId,
                    BookQualityReportFinding.FindingId,
                ]
            )
        )
        await self.db.execute(statement)

    async def books_with_quality(
        self, *, search: str | None, limit: int, offset: int
    ):
        report_count = (
            select(func.count(BookContentReport.Id))
            .where(BookContentReport.BookId == Book.Id)
            .correlate(Book)
            .scalar_subquery()
        )
        open_report_count = (
            select(func.count(BookContentReport.Id))
            .where(
                BookContentReport.BookId == Book.Id,
                BookContentReport.Status.in_(("OPEN", "UNDER_REVIEW")),
            )
            .correlate(Book)
            .scalar_subquery()
        )
        finding_count = (
            select(func.count(BookQualityFinding.Id))
            .outerjoin(BookPage, BookPage.Id == BookQualityFinding.PageId)
            .where(
                BookQualityFinding.BookId == Book.Id,
                BookQualityFinding.Status != "STALE",
                or_(
                    BookQualityFinding.PageId.is_(None),
                    BookPage.LifecycleStatus != "RETIRED",
                ),
            )
            .correlate(Book)
            .scalar_subquery()
        )
        needs_review_count = (
            select(func.count(BookQualityFinding.Id))
            .outerjoin(BookPage, BookPage.Id == BookQualityFinding.PageId)
            .where(
                BookQualityFinding.BookId == Book.Id,
                BookQualityFinding.Status == "NEEDS_REVIEW",
                or_(
                    BookQualityFinding.PageId.is_(None),
                    BookPage.LifecycleStatus != "RETIRED",
                ),
            )
            .correlate(Book)
            .scalar_subquery()
        )
        query = select(
            Book,
            report_count,
            open_report_count,
            finding_count,
            needs_review_count,
        ).where(is_catalog_book())
        count_query = select(func.count(Book.Id)).where(is_catalog_book())
        if search and search.strip():
            pattern = _escape_ilike_pattern(search)
            condition = or_(
                Book.Title.ilike(pattern, escape="\\"),
                Book.Name.ilike(pattern, escape="\\"),
            )
            query = query.where(condition)
            count_query = count_query.where(condition)
        rows = (
            await self.db.execute(
                query.order_by(Book.Title, Book.Id).offset(offset).limit(limit)
            )
        ).all()
        total = await self.db.scalar(count_query)
        return rows, int(total or 0)

    async def claim_next_scan(
        self, worker_id: str, *, lease_seconds: int = 1800
    ) -> BookQualityScanRun | None:
        now = datetime.now(timezone.utc)
        other_run = aliased(BookQualityScanRun)
        another_run_for_same_book = exists(
            select(1)
            .select_from(other_run)
            .where(
                other_run.BookId == BookQualityScanRun.BookId,
                other_run.Status == "RUNNING",
                other_run.LeaseExpiresAt.is_not(None),
                other_run.LeaseExpiresAt > now,
                other_run.Id != BookQualityScanRun.Id,
            )
        )
        expired_running = (
            (BookQualityScanRun.Status == "RUNNING")
            & or_(
                BookQualityScanRun.LeaseExpiresAt.is_(None),
                BookQualityScanRun.LeaseExpiresAt < now,
            )
        )
        statement = (
            select(BookQualityScanRun)
            .where(
                or_(
                    BookQualityScanRun.Status == "QUEUED",
                    expired_running,
                ),
                ~another_run_for_same_book,
            )
            .order_by(BookQualityScanRun.CreatedAt, BookQualityScanRun.Id)
            .with_for_update(skip_locked=True)
            .limit(1)
        )
        run = await self.db.scalar(statement)
        if run is None:
            return None
        if run.BookId is not None:
            # Serialize all active scans for one book, even when one is a
            # page-scoped retry and another is a full-book scan. SKIP LOCKED
            # avoids workers waiting on the same book row.
            locked_book_id = await self.db.scalar(
                select(Book.Id)
                .where(Book.Id == run.BookId)
                .with_for_update(skip_locked=True)
            )
            if locked_book_id is None:
                await self.db.rollback()
                return None
            # Re-check under the Book row lock to close the TOCTOU window
            # between the initial SELECT snapshot and acquiring the Book lock.
            conflict_run_id = await self.db.scalar(
                select(BookQualityScanRun.Id)
                .where(
                    BookQualityScanRun.BookId == run.BookId,
                    BookQualityScanRun.Status == "RUNNING",
                    BookQualityScanRun.LeaseExpiresAt.is_not(None),
                    BookQualityScanRun.LeaseExpiresAt > now,
                    BookQualityScanRun.Id != run.Id,
                )
                .limit(1)
            )
            if conflict_run_id is not None:
                await self.db.rollback()
                return None
        run.Status = "RUNNING"
        run.WorkerId = worker_id
        run.LeaseExpiresAt = now + timedelta(seconds=lease_seconds)
        run.AttemptCount = int(run.AttemptCount or 0) + 1
        run.StartedAt = run.StartedAt or now
        run.UpdatedAt = now
        await self.db.commit()
        await self.db.refresh(run)
        return run

    async def renew_scan_lease(
        self, scan_id: UUID, worker_id: str, *, lease_seconds: int = 1800
    ) -> bool:
        now = datetime.now(timezone.utc)
        result = await self.db.execute(
            update(BookQualityScanRun)
            .where(
                BookQualityScanRun.Id == scan_id,
                BookQualityScanRun.Status == "RUNNING",
                BookQualityScanRun.WorkerId == worker_id,
                BookQualityScanRun.LeaseExpiresAt.is_not(None),
                BookQualityScanRun.LeaseExpiresAt > now,
            )
            .values(
                LeaseExpiresAt=now + timedelta(seconds=lease_seconds),
                UpdatedAt=now,
            )
        )
        await self.db.commit()
        return bool(result.rowcount)

    async def get_rights_evidence(
        self,
        book_id: UUID,
        *,
        page_id: UUID | None = None,
        lock: bool = False,
    ) -> BookRightsEvidence | None:
        query = select(BookRightsEvidence).where(BookRightsEvidence.BookId == book_id)
        if page_id is None:
            query = query.where(
                BookRightsEvidence.Scope == "BOOK",
                BookRightsEvidence.PageId.is_(None),
            )
        else:
            query = query.where(
                BookRightsEvidence.Scope == "PAGE",
                BookRightsEvidence.PageId == page_id,
            )
        if lock:
            query = query.with_for_update()
        return await self.db.scalar(query)

    async def lock_verification_rights(self, book_id: UUID) -> dict[UUID | None, BookRightsEvidence]:
        rows = await self.db.scalars(
            select(BookRightsEvidence)
            .where(BookRightsEvidence.BookId == book_id)
            .order_by(BookRightsEvidence.Id)
            .with_for_update()
        )
        return {row.PageId: row for row in rows}

    async def list_rights_evidences_for_books(
        self, book_ids: list[UUID]
    ) -> list[BookRightsEvidence]:
        if not book_ids:
            return []
        result = await self.db.scalars(
            select(BookRightsEvidence).where(
                BookRightsEvidence.BookId.in_(book_ids),
                BookRightsEvidence.Scope == "BOOK",
                BookRightsEvidence.PageId.is_(None),
            )
        )
        return list(result.all())

    async def list_rights_history(
        self, book_id: UUID, *, page_id: UUID | None = None
    ) -> list[BookRightsEvidenceHistory]:
        query = select(BookRightsEvidenceHistory).where(
            BookRightsEvidenceHistory.BookId == book_id
        )
        if page_id is None:
            query = query.where(
                BookRightsEvidenceHistory.Scope == "BOOK",
                BookRightsEvidenceHistory.PageId.is_(None),
            )
        else:
            query = query.where(
                BookRightsEvidenceHistory.Scope == "PAGE",
                BookRightsEvidenceHistory.PageId == page_id,
            )
        result = await self.db.scalars(
            query.order_by(
                BookRightsEvidenceHistory.Version.desc(),
                BookRightsEvidenceHistory.CreatedAt.desc(),
            ).limit(50)
        )
        return list(result.all())

    async def add_rights_evidence(self, row: BookRightsEvidence) -> None:
        self.db.add(row)
        await self.db.flush([row])

    async def add_rights_history(self, row: BookRightsEvidenceHistory) -> None:
        self.db.add(row)
        await self.db.flush([row])
