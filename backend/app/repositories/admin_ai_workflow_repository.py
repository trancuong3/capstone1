from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from uuid import UUID

from sqlalchemy import and_, event, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session, defer, with_expression

from app.models import AdminAiWorkflow, Book, BookPage, PageRevision
from app.policies.book_access import unsafe_image_flag


from app.services.ocr_ai.admin_review_timing import elapsed_since, record_admin_review_timing


logger = logging.getLogger(__name__)
MAX_WORKFLOW_ATTEMPTS = 6
DEFAULT_ADMIN_WORKFLOW_MAX_ATTEMPTS = 5
MAX_ADMIN_WORKFLOW_QUOTA_ATTEMPTS = max(6, MAX_WORKFLOW_ATTEMPTS)
_QUOTA_OR_CIRCUIT_ERROR_CODES = frozenset({
    "ALL_PROVIDERS_SKIPPED",
    "PROVIDER_QUOTA",
    "QUOTA_EXHAUSTED",
    "RATE_LIMIT",
})


def effective_admin_workflow_max_attempts(error_code: str | None) -> int:
    """The same retry budget used by the worker and displayed to Admin."""
    normalized = (error_code or "").strip().upper()
    if normalized in _QUOTA_OR_CIRCUIT_ERROR_CODES:
        return max(DEFAULT_ADMIN_WORKFLOW_MAX_ATTEMPTS, MAX_ADMIN_WORKFLOW_QUOTA_ATTEMPTS)
    return DEFAULT_ADMIN_WORKFLOW_MAX_ATTEMPTS


class AdminAiWorkflowRepository:
    """Database access for durable Admin AI workflow state."""

    def __init__(self, db: AsyncSession):
        self.db = db

    async def image_is_held(self, revision_id: UUID | None, image_sha256: str | None) -> bool:
        return (await self.db.scalar(select(unsafe_image_flag(revision_id, image_sha256)))) is not False

    def stage_new_page_review(self, row: AdminAiWorkflow) -> None:
        """Wake the existing durable worker only once the upload is visible."""
        self.db.add(row)

        # A once-only after_commit listener is consumed by the first SAVEPOINT
        # commit, even though the workflow is not yet visible to the worker.
        # Track the transaction(s) that staged reviews and fold successful nested
        # commits into their parent. Wake exactly once after a durable outer commit.
        session = getattr(self.db, "sync_session", None)
        if not isinstance(session, Session):
            return
        pending_key = "_admin_ai_review_wake_transactions"
        hook_key = "_admin_ai_review_wake_hook_registered"
        transaction = session.get_nested_transaction() or session.get_transaction()
        if transaction is None:
            return
        session.info.setdefault(pending_key, set()).add(transaction)
        if session.info.get(hook_key):
            return

        def wake_after_commit(sess: Session) -> None:
            pending = sess.info.get(pending_key, set())
            nested = sess.get_nested_transaction()
            if nested is not None:
                if nested in pending:
                    pending.discard(nested)
                    pending.add(nested.parent)
                return
            pending = sess.info.pop(pending_key, set())
            if sess.get_transaction() not in pending:
                return
            from app.jobs.admin_ai_workflow_worker import schedule_admin_ai_workflow

            schedule_admin_ai_workflow(source="post_ocr_enqueue")

        def discard_after_rollback(sess: Session) -> None:
            nested = sess.get_nested_transaction()
            if nested is not None:
                sess.info.get(pending_key, set()).discard(nested)
            else:
                sess.info.pop(pending_key, None)

        event.listen(session, "after_commit", wake_after_commit)
        event.listen(session, "after_rollback", discard_after_rollback)
        session.info[hook_key] = True

    async def get(
        self, workflow_id: UUID, *, page_id: UUID | None = None, lock: bool = False
    ) -> AdminAiWorkflow | None:
        query = select(AdminAiWorkflow).where(AdminAiWorkflow.Id == workflow_id)
        if page_id is not None:
            query = query.where(AdminAiWorkflow.PageId == page_id)
        if lock:
            query = query.with_for_update()
        return await self.db.scalar(query)

    async def current_review_source(self, row: AdminAiWorkflow) -> tuple[Book, BookPage, PageRevision] | None:
        """Resolve the visible snapshot without loading word boxes or other workflows."""
        query = (
            select(Book, BookPage, PageRevision)
            .select_from(Book)
            .join(BookPage, BookPage.BookId == Book.Id)
            .join(PageRevision, PageRevision.PageId == BookPage.Id)
            .where(
                Book.Id == row.BookId, Book.VisibilityScope == "CATALOG",
                Book.LifecycleStatus == "ACTIVE", Book.IsDeleted.is_(False),
                BookPage.Id == row.PageId, BookPage.LifecycleStatus == "ACTIVE",
                PageRevision.Id == row.PageRevisionId,
                ~unsafe_image_flag(PageRevision.Id, row.SourceImageSha256),
                or_(
                    and_(PageRevision.VerificationStatus == "NEEDS_REVIEW",
                         PageRevision.ProcessingMeta["source_image_path"].as_string() == row.ImagePath),
                    and_(PageRevision.VerificationStatus == "VERIFIED",
                         BookPage.ImagePath == row.ImagePath,
                         BookPage.CurrentVerifiedRevisionId == PageRevision.Id),
                ),
            )
        )
        return (await self.db.execute(query)).one_or_none()

    async def by_idempotency(
        self, actor_id: UUID, page_id: UUID, key: UUID
    ) -> AdminAiWorkflow | None:
        return await self.db.scalar(
            select(AdminAiWorkflow).where(
                AdminAiWorkflow.ActorId == actor_id,
                AdminAiWorkflow.PageId == page_id,
                AdminAiWorkflow.IdempotencyKey == key,
            )
        )

    async def latest_for_revision(
        self, actor_id: UUID, page_id: UUID, revision_id: UUID
    ) -> AdminAiWorkflow | None:
        return await self.db.scalar(
            select(AdminAiWorkflow)
            .where(
                AdminAiWorkflow.PageId == page_id,
                AdminAiWorkflow.PageRevisionId == revision_id,
            )
            .order_by(AdminAiWorkflow.CreatedAt.desc(), AdminAiWorkflow.Id.desc())
            .limit(1)
        )

    async def lock_batch_workflows(self, revision_ids: list[UUID]) -> list[AdminAiWorkflow]:
        """Lock review snapshots, including earlier image decisions on the same revision."""
        rows = await self.db.scalars(
            select(AdminAiWorkflow)
            .options(
                defer(AdminAiWorkflow.OriginalText),
                defer(AdminAiWorkflow.CandidateHistory),
                # Promotion must inspect the first OCR scan as well as the
                # corrected-text scan, without triggering async lazy loads.
                defer(AdminAiWorkflow.ProviderEvents),
                defer(AdminAiWorkflow.ProofreadMetadata),
                defer(AdminAiWorkflow.CorrectionSuggestions),
                with_expression(
                    AdminAiWorkflow.HasUnsafeImageFlag,
                    unsafe_image_flag(AdminAiWorkflow.PageRevisionId, AdminAiWorkflow.SourceImageSha256),
                ),
            )
            .execution_options(populate_existing=True)
            .where(AdminAiWorkflow.PageRevisionId.in_(revision_ids))
            .order_by(
                AdminAiWorkflow.PageRevisionId,
                AdminAiWorkflow.CreatedAt.desc(),
                AdminAiWorkflow.Id.desc(),
            )
            .with_for_update()
        )
        return list(rows)

    async def by_input_snapshot(
        self,
        page_id: UUID,
        revision_id: UUID,
        input_hash: str,
        *,
        image_hash: str | None = None,
        include_text_recheck: bool = False,
    ) -> AdminAiWorkflow | None:
        # An interrupted review of a legacy hold still owns the original
        # candidate. Return it for the service's stricter history/hash checks.
        matches = [
            AdminAiWorkflow.Status != "FAILED",
            AdminAiWorkflow.ErrorCode == "PROVIDER_SAFETY_HOLD",
        ]
        if include_text_recheck and image_hash:
            matches.append(and_(
                AdminAiWorkflow.Stage == "CHILD_SAFETY_SCANNING",
                AdminAiWorkflow.SafetyStatus == "FAILED",
                AdminAiWorkflow.SafetyMetadata["page_review_status"].astext == "REVIEW_REQUIRED",
            ))
        query = (
            select(AdminAiWorkflow)
            .options(with_expression(
                AdminAiWorkflow.HasUnsafeImageFlag,
                unsafe_image_flag(AdminAiWorkflow.PageRevisionId, AdminAiWorkflow.SourceImageSha256),
            ))
            .where(
                AdminAiWorkflow.PageId == page_id,
                AdminAiWorkflow.PageRevisionId == revision_id,
                AdminAiWorkflow.AdminInputHash == input_hash,
                # A provider safety veto is a decision on the exact input.
                # Re-clicking the action may retry outages, never a veto.
                or_(*matches),
            )
            .order_by(AdminAiWorkflow.CreatedAt.desc(), AdminAiWorkflow.Id.desc())
            .limit(1)
            .with_for_update()
        )
        if image_hash is not None:
            query = query.where(AdminAiWorkflow.SourceImageSha256 == image_hash)
        return await self.db.scalar(query)

    async def active_for_revision(
        self, page_id: UUID, revision_id: UUID
    ) -> AdminAiWorkflow | None:
        return await self.db.scalar(
            select(AdminAiWorkflow)
            .where(
                AdminAiWorkflow.PageId == page_id,
                AdminAiWorkflow.PageRevisionId == revision_id,
                AdminAiWorkflow.Status.in_(
                    ("QUEUED", "PROOFREADING", "CHILD_SAFETY_SCANNING")
                ),
            )
            .order_by(AdminAiWorkflow.CreatedAt.desc(), AdminAiWorkflow.Id.desc())
            .limit(1)
            .with_for_update()
        )

    async def mark_stale_for_revision(
        self,
        page_id: UUID,
        revision_id: UUID,
        *,
        new_text_hash: str,
        actor_id: UUID,
        reason: str,
    ) -> int:
        rows = list(
            (
                await self.db.scalars(
                    select(AdminAiWorkflow)
                    .where(
                        AdminAiWorkflow.PageId == page_id,
                        AdminAiWorkflow.PageRevisionId == revision_id,
                        AdminAiWorkflow.OcrApprovedAt.is_(None),
                    )
                    .with_for_update()
                )
            ).all()
        )
        now = datetime.now(timezone.utc)
        changed = 0
        for row in rows:
            if row.CandidateHash == new_text_hash and row.AdminInputHash == new_text_hash:
                continue
            row.SafetyStatus = "STALE"
            row.SafetyConfirmedAt = None
            row.SafetyConfirmedBy = None
            row.ReviewEvents = list(row.ReviewEvents or []) + [{
                "event": "DRAFT_EDITED_INVALIDATED",
                "actor_id": str(actor_id),
                "reason": reason,
                "new_text_hash": new_text_hash,
                "created_at": now.isoformat(),
            }]
            row.UpdatedAt = now
            changed += 1
        return changed

    async def claim_next(self, worker_id: str, *, lease_seconds: int) -> UUID | None:
        now = datetime.now(timezone.utc)
        queued = and_(
            AdminAiWorkflow.Status == "QUEUED",
            or_(AdminAiWorkflow.RetryAfter.is_(None), AdminAiWorkflow.RetryAfter <= now),
        )
        expired = and_(
            AdminAiWorkflow.Status.in_(["PROOFREADING", "CHILD_SAFETY_SCANNING"]),
            AdminAiWorkflow.LeaseExpiresAt.is_not(None),
            AdminAiWorkflow.LeaseExpiresAt <= now,
        )
        query = (
            select(AdminAiWorkflow)
            .where(or_(queued, expired))
            .order_by(AdminAiWorkflow.CreatedAt, AdminAiWorkflow.Id)
            .limit(1)
            .with_for_update(skip_locked=True)
        )
        row = await self.db.scalar(query)
        if row is None:
            return None
        if int(row.Attempts or 0) >= MAX_WORKFLOW_ATTEMPTS:
            row.Status = "FAILED"
            row.ErrorCode = "WORKER_ATTEMPTS_EXHAUSTED"
            row.WorkerId = None
            row.LeaseExpiresAt = None
            row.RetryAfter = None
            if row.Stage == "CHILD_SAFETY_SCANNING":
                row.SafetyStatus = "FAILED"
            row.ReviewEvents = list(row.ReviewEvents or []) + [{
                "event": "WORKFLOW_STAGE_FAILED",
                "actor_id": "SYSTEM",
                "stage": row.Stage,
                "error_code": row.ErrorCode,
                "attempt": int(row.Attempts or 0),
                "created_at": now.isoformat(),
            }]
            row.UpdatedAt = now
            await self.db.commit()
            return None
        if row.Stage not in {"PROOFREADING", "CHILD_SAFETY_SCANNING"}:
            row.Status = "FAILED"
            row.ErrorCode = "INVALID_WORKFLOW_STAGE"
            row.LeaseExpiresAt = None
            row.WorkerId = None
            await self.db.commit()
            return None
        # Capture due time before resetting RetryAfter and UpdatedAt. Log only
        # after the exact lease has committed; total age is a distinct metric.
        was_queued = row.Status == "QUEUED"
        age_ms = elapsed_since(now, getattr(row, "CreatedAt", None))
        ready_wait_ms = (
            elapsed_since(now, getattr(row, "CreatedAt", None),
                          getattr(row, "UpdatedAt", None), getattr(row, "RetryAfter", None))
            if was_queued else elapsed_since(now, getattr(row, "LeaseExpiresAt", None))
        )
        row.Status = row.Stage
        row.WorkerId = worker_id
        row.LeaseExpiresAt = now + timedelta(seconds=lease_seconds)
        row.RetryAfter = None
        row.ErrorCode = None
        row.Attempts = int(row.Attempts or 0) + 1
        row.UpdatedAt = now
        workflow_id, attempt = row.Id, row.Attempts
        await self.db.commit()
        if ready_wait_ms is not None:
            record_admin_review_timing(
                logger, "claim_queue_wait" if was_queued else "claim_expired_lease_wait",
                ready_wait_ms, workflow_id=workflow_id, attempt=attempt,
            )
        if age_ms is not None:
            record_admin_review_timing(
                logger, "workflow_age_at_claim", age_ms, workflow_id=workflow_id, attempt=attempt,
            )
        return workflow_id

    async def update_progress(
        self, workflow_id: UUID, worker_id: str, completed: int, total: int,
        *, lease_seconds: int,
    ) -> bool:
        row = await self.get(workflow_id, lock=True)
        now = datetime.now(timezone.utc)
        if (
            row is None
            or row.WorkerId != worker_id
            or row.LeaseExpiresAt is None
            or row.LeaseExpiresAt <= now
        ):
            await self.db.rollback()
            return False
        row.CompletedChunks = min(max(0, completed), max(1, total))
        row.TotalChunks = max(1, total)
        row.LeaseExpiresAt = now + timedelta(seconds=lease_seconds)
        row.UpdatedAt = now
        await self.db.commit()
        return True

    async def release_claim(self, workflow_id: UUID, worker_id: str) -> bool:
        row = await self.get(workflow_id, lock=True)
        if row is None or row.WorkerId != worker_id:
            await self.db.rollback()
            return False
        row.Status = "QUEUED"
        row.WorkerId = None
        row.LeaseExpiresAt = None
        row.RetryAfter = None
        row.UpdatedAt = datetime.now(timezone.utc)
        await self.db.commit()
        return True
