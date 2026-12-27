"""Atomic Admin confirmation of a book's pending AI reviews."""

from __future__ import annotations

import unicodedata
from datetime import datetime, timezone
from uuid import UUID

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import AdminAiWorkflow, BookPage, PageRevision, PageRevisionWord
from app.repositories.admin_ai_workflow_repository import AdminAiWorkflowRepository
from app.repositories.book_content_quality_repository import BookContentQualityRepository
from app.repositories.book_repository import AdminCatalogRepository
from app.repositories.ocr_inference_job_repository import OcrInferenceJobRepository
from app.schemas.admin_ocr import (
    AdminBatchReviewPage,
    AdminBatchVerifyRead,
    AdminBatchVerifyRequest,
    AdminOcrVerifyRequest,
    normalize_ocr_bbox,
)
from app.services.admin_ocr_service import AdminOcrService, geometry_quality
from app.services.ocr_ai.child_safety import content_hash, normalize_safety_text
from app.services.ocr_ai.page_review import admin_page_review, book_context
from app.services.ocr_ai.review_mode import image_status
from app.services.ocr_inference_job_service import normalize_word
from app.services.tts_audio_cache_service import invalidate_tts_cache_best_effort


def _conflict(
    message: str, page: BookPage | None = None, *, code: str = "BATCH_REVIEW_BLOCKED"
) -> HTTPException:
    return HTTPException(
        status_code=409,
        detail={
            "code": code,
            "message": f"Trang {page.PageNumber}: {message}" if page else message,
        },
    )


def _validate_snapshot(
    page: BookPage,
    revision: PageRevision,
    workflow: AdminAiWorkflow,
    expected: AdminBatchReviewPage,
) -> None:
    metadata = revision.ProcessingMeta or {}
    if (
        not isinstance(metadata, dict)
        or workflow.Id != expected.workflow_id
        or workflow.PageId != page.Id
        or workflow.BookId != page.BookId
        or workflow.PageRevisionId != revision.Id
        or workflow.UpdatedAt != expected.expected_workflow_updated_at
        or workflow.CandidateVersion != expected.expected_candidate_version
        or workflow.CandidateHash != expected.expected_candidate_hash
        or workflow.SourceImageSha256 != expected.expected_image_sha256
        or metadata.get("source_image_sha256") != expected.expected_image_sha256
        or (metadata.get("source_image_path") or page.ImagePath) != workflow.ImagePath
        or content_hash(revision.DraftText or "") != workflow.AdminInputHash
        or content_hash(workflow.InputText) != workflow.AdminInputHash
    ):
        raise _conflict("Chữ, ảnh hoặc kết quả AI đã thay đổi. Hãy rà soát lại.", page)

    safety = workflow.SafetyMetadata if isinstance(workflow.SafetyMetadata, dict) else {}
    chunks = safety.get("chunks_total")
    if (
        workflow.Status != "READY_FOR_ADMIN_REVIEW"
        or workflow.Stage != "READY_FOR_ADMIN_REVIEW"
        or workflow.ErrorCode
        or workflow.TotalChunks < 1
        or workflow.CompletedChunks != workflow.TotalChunks
        or not workflow.CandidateText
        or workflow.ProofreadText != workflow.CandidateText
        or workflow.ProofreadOutputHash != workflow.CandidateHash
        or content_hash(workflow.CandidateText) != workflow.CandidateHash
        or workflow.UncertainWordIndices != []
        or workflow.Suitability != "SUITABLE"
        or workflow.Findings != []
        or workflow.SafetyStatus not in {"PROVISIONAL", "CONFIRMED"}
        or workflow.SafetyInputHash != workflow.CandidateHash
        or safety.get("content_hash") != workflow.CandidateHash
        or safety.get("all_chunks_completed") is not True
        or type(chunks) is not int
        or chunks < 1
        or type(safety.get("chunks_completed")) is not int
        or safety["chunks_completed"] != chunks
        or workflow.ImageSafetyStatus not in {"UNASSESSED_NO_VISION_MODEL", "ADMIN_CONFIRMED_SAFE"}
    ):
        raise _conflict(
            "Kết quả AI chưa đủ điều kiện. Hãy kiểm tra riêng trang này.",
            page, code="TEXT_SAFETY_NOT_READY",
        )


def _verification_payload(
    page: BookPage, revision: PageRevision, workflow: AdminAiWorkflow, rows: list[PageRevisionWord]
) -> AdminOcrVerifyRequest:
    """Build the audit and corrected words exclusively from locked server data."""
    draft = normalize_safety_text(revision.DraftText or "")
    candidate = normalize_safety_text(workflow.CandidateText)
    before = [token for token in draft.split() if normalize_word(token)]
    after = [token for token in candidate.split() if normalize_word(token)]
    if not rows or not isinstance(workflow.InputWords, list) or not (
        len(before) == len(after) == len(rows) == len(workflow.InputWords)
    ):
        raise _conflict("Số từ không khớp với vùng OCR. Hãy kiểm tra riêng trang này.", page)
    evidence = (revision.ProcessingMeta or {}).get("word_evidence_v2") or []
    if not isinstance(evidence, list):
        raise _conflict("Dữ liệu OCR không hợp lệ. Hãy kiểm tra riêng trang này.", page)
    words, suggestions = [], []
    for index, row in enumerate(rows):
        source = workflow.InputWords[index]
        try:
            box = normalize_ocr_bbox(row.BoundingBox)
        except (TypeError, ValueError) as exc:
            raise _conflict("Vùng OCR không hợp lệ. Hãy kiểm tra riêng trang này.", page) from exc
        stored_text = unicodedata.normalize("NFC", row.Text)
        if (
            not isinstance(source, dict)
            or row.WordIndex != index
            or source.get("word_index") != index
            or source.get("line_index") != row.LineIndex
            or source.get("bbox") != list(box)
            or source.get("text") != stored_text
            or row.NormalizedText != normalize_word(stored_text)
            or normalize_word(before[index]) != row.NormalizedText
            or (index < len(evidence) and geometry_quality(evidence[index]) == "invalid")
        ):
            raise _conflict("Từ hoặc vùng OCR đã thay đổi. Hãy kiểm tra riêng trang này.", page)
        words.append({
            "word_index": index, "line_index": row.LineIndex, "bbox": box,
            "text": after[index], "normalized_text": normalize_word(after[index]),
            "ocr_confidence": row.OCRConfidence if stored_text == after[index] else None,
        })
        if before[index] != after[index]:
            suggestions.append({
                "word_index": index, "original": before[index],
                "proposed": after[index], "decision": "ACCEPTED",
            })
    try:
        return AdminOcrVerifyRequest(
            page_revision_id=revision.Id,
            workflow_id=workflow.Id,
            expected_image_sha256=workflow.SourceImageSha256,
            corrected_text=candidate,
            words=words,
            proofread_audit={
                "mode": "AI_AUTO_VERIFIED", "checked_text": draft, "suggestions": suggestions,
            },
        )
    except ValidationError as exc:
        raise _conflict("Dữ liệu OCR không hợp lệ. Hãy kiểm tra riêng trang này.", page) from exc


def _record_confirmation(workflow: AdminAiWorkflow, actor_id: UUID) -> None:
    now = datetime.now(timezone.utc)
    workflow.SafetyStatus = "CONFIRMED"
    workflow.SafetyConfirmedAt = now
    workflow.SafetyConfirmedBy = actor_id
    # A batch click is not evidence that the person saw each illustration.
    workflow.ReviewEvents = list(workflow.ReviewEvents or []) + [{
        "event": "BATCH_CONTENT_SAFETY_CONFIRMED",
        "actor_id": str(actor_id),
        "candidate_hash": workflow.CandidateHash,
        "candidate_version": workflow.CandidateVersion,
        "image_sha256": workflow.SourceImageSha256,
        "created_at": now.isoformat(),
    }]


class AdminOcrBatchService:
    def __init__(self, db: AsyncSession):
        self.db = db
        self.ocr = AdminOcrService(db)
        self.catalog = AdminCatalogRepository(db)

    async def verify_reviewed_page(
        self, *, page_id: UUID, book_id: UUID, revision_id: UUID, workflow_id: UUID,
        pending_only: bool = False,
    ) -> bool:
        """Promote one exact, clean server snapshot. Never accept an actor or verdict from a client."""
        try:
            book = await self.ocr.repo.book(book_id, lock=True)
            if book is None or book.IsDeleted or book.LifecycleStatus != "ACTIVE":
                return False
            page = await self.ocr.repo.page(page_id, lock=True)
            if page is None or page.BookId != book_id or page.LifecycleStatus != "ACTIVE":
                return False
            revision = await self.ocr.repo.revision(page_id, revision_id, lock=True)
            if revision is None or revision.VerificationStatus not in {"NEEDS_REVIEW", "VERIFIED"}:
                return False
            if pending_only and revision.VerificationStatus != "NEEDS_REVIEW":
                return False
            revisions = await self.ocr.repo.revisions(page_id)
            if not revisions or revisions[0].Id != revision_id:
                return False
            if await OcrInferenceJobRepository(self.db).list_active_for_page(page_id, lock=True):
                return False
            rights = await BookContentQualityRepository(self.db).lock_verification_rights(book_id)
            reviews = await AdminAiWorkflowRepository(self.db).lock_batch_workflows([revision_id])
            if not reviews or reviews[0].Id != workflow_id or any(
                review.ImageSafetyStatus == "ADMIN_FLAGGED_UNSAFE" for review in reviews
            ):
                return False
            workflow = reviews[0]
            if workflow.HasUnsafeImageFlag is not False:
                return False
            actor_id = workflow.ActorId
            if not actor_id or not admin_page_review(
                workflow, revision, context=book_context(book.Title, book.Author),
            ):
                return False
            await self.ocr.require_admin(actor_id)
            expected = AdminBatchReviewPage(
                page_id=page.Id, page_revision_id=revision.Id, workflow_id=workflow.Id,
                expected_candidate_hash=workflow.CandidateHash,
                expected_candidate_version=workflow.CandidateVersion,
                expected_image_sha256=workflow.SourceImageSha256,
                expected_workflow_updated_at=workflow.UpdatedAt,
            )
            rows = await self.ocr.repo.words(revision_id)
            if revision.VerificationStatus == "VERIFIED":
                # A legacy verification may acquire a new receipt, never new
                # text, a different page image, or new human training provenance.
                checked = normalize_safety_text(revision.VerifiedText or "")
                if (
                    page.CurrentVerifiedRevisionId != revision.Id or page.ImagePath != workflow.ImagePath
                    # The historical OCR input may have had errors. Only the
                    # fully reassessed final text and its word rows are served.
                    or workflow.CandidateText != checked or revision.VerifiedText != checked
                    or not rows or [row.Text for row in rows] != [
                        word for word in checked.split() if normalize_word(word)
                    ]
                ):
                    return False
                await self.ocr._validate_rights_for_verification(book_id, page_id, locked_rights=rights)
                now = datetime.now(timezone.utc)
                workflow.SafetyConfirmedBy = None
                workflow.SafetyConfirmedAt = now
                workflow.SafetyStatus = "AUTO_CONFIRMED"
                workflow.OcrApprovedBy = actor_id
                workflow.OcrApprovedAt = now
                workflow.FinalApprovedTextHash = workflow.CandidateHash
                workflow.UpdatedAt = now
                revision.ProcessingMeta = {
                    **revision.ProcessingMeta,
                    "page_review": workflow.SafetyMetadata["page_review"],
                    "admin_ai_workflow": {
                        **dict(revision.ProcessingMeta.get("admin_ai_workflow") or {}),
                        "workflow_id": str(workflow.Id), "candidate_hash": workflow.CandidateHash,
                        "safety_input_hash": workflow.CandidateHash, "safety_status": "AUTO_CONFIRMED",
                        "image_safety_status": image_status(workflow.SafetyMetadata["page_review"]),
                        "source_image_sha256": workflow.SourceImageSha256,
                    },
                }
            else:
                _validate_snapshot(page, revision, workflow, expected)
                payload = _verification_payload(page, revision, workflow, rows)
                await self.ocr._stage_verification(
                    actor_id, page, revision, workflow, payload,
                    existing_rows=rows, locked_rights=rights,
                )
            workflow.ReviewEvents = list(workflow.ReviewEvents or []) + [{
                "event": "AI_PAGE_REVIEW_COMPLETED",
                "candidate_hash": workflow.CandidateHash,
                "image_sha256": workflow.SourceImageSha256,
                "created_at": datetime.now(timezone.utc).isoformat(),
            }]
            await self.db.commit()
        except (HTTPException, ValidationError):
            await self.db.rollback()
            return False
        except Exception:
            await self.db.rollback()
            raise
        finally:
            if self.db.in_transaction():
                await self.db.rollback()
        await invalidate_tts_cache_best_effort(self.db, page_id=page_id, commit=True)
        return True

    async def verify(
        self, actor_id: UUID, book_id: UUID, payload: AdminBatchVerifyRequest
    ) -> AdminBatchVerifyRead:
        await self.ocr.require_admin(actor_id)
        try:
            book = await self.ocr.repo.book(book_id, lock=True)
            if book is None or book.IsDeleted:
                raise HTTPException(status_code=404, detail="Book not found")
            if book.LifecycleStatus != "ACTIVE":
                raise _conflict("Sách đã ngừng hoạt động.")
            pages = await self.ocr.repo.active_pages_for_renumber(book_id, lock=True)
            revisions = await self.catalog.lock_latest_revisions(book_id)
            if (
                any(page.LifecycleStatus != "ACTIVE" or page.Id not in revisions for page in pages)
                or any(r.VerificationStatus not in {"NEEDS_REVIEW", "VERIFIED"} for r in revisions.values())
                or await OcrInferenceJobRepository(self.db).has_active_for_book_or_pages(
                    book_id, [page.Id for page in pages],
                )
            ):
                raise _conflict("Hãy đợi tất cả các trang xử lý OCR xong rồi rà soát lại.")
            pending = {
                page.Id: revisions[page.Id].Id for page in pages
                if revisions[page.Id].VerificationStatus == "NEEDS_REVIEW"
            }
            expected = {item.page_id: item for item in payload.pages}
            if pending != {key: item.page_revision_id for key, item in expected.items()}:
                raise _conflict("Danh sách trang cần duyệt đã thay đổi. Hãy tải lại sách.")
            rights = await BookContentQualityRepository(self.db).lock_verification_rights(book_id)
            workflows = AdminAiWorkflowRepository(self.db)
            targets = [page for page in pages if page.Id in pending]
            # Bound word and workflow memory while keeping one atomic transaction.
            for start in range(0, len(targets), 12):
                group = targets[start : start + 12]
                revision_ids = [pending[page.Id] for page in group]
                latest: dict[UUID, AdminAiWorkflow] = {}
                for row in await workflows.lock_batch_workflows(revision_ids):
                    if row.ImageSafetyStatus == "ADMIN_FLAGGED_UNSAFE":
                        raise _conflict(
                            "Có ảnh đã bị đánh dấu không an toàn. Hãy kiểm tra riêng trang này.",
                            code="IMAGE_SAFETY_FLAGGED_UNSAFE",
                        )
                    latest.setdefault(row.PageRevisionId, row)
                words = await self.ocr.repo.words_for_revisions(revision_ids)
                for page in group:
                    revision = revisions[page.Id]
                    workflow = latest.get(revision.Id)
                    if workflow is None:
                        raise _conflict("Không tìm thấy kết quả rà soát AI.", page)
                    _validate_snapshot(page, revision, workflow, expected[page.Id])
                    if workflow.HasUnsafeImageFlag is not False:
                        raise _conflict(
                            "Ảnh này đã bị đánh dấu không an toàn ở lần kiểm tra khác.",
                            page, code="IMAGE_SAFETY_FLAGGED_UNSAFE",
                        )
                    if not admin_page_review(
                        workflow, revision, context=book_context(book.Title, book.Author),
                    ):
                        raise _conflict("Chưa đủ kết quả kiểm tra chính tả và nội dung.", page,
                                        code="PAGE_REVIEW_REQUIRED")
                    rows = words.get(revision.Id, [])
                    verification = _verification_payload(page, revision, workflow, rows)
                    _record_confirmation(workflow, actor_id)
                    await self.ocr._stage_verification(
                        actor_id, page, revision, workflow, verification,
                        existing_rows=rows, locked_rights=rights,
                    )
                    # A replacement without valid dimensions cannot become the active
                    # image. Never publish the previous image under a new safety review.
                    if not workflow.ImagePath or page.ImagePath != workflow.ImagePath:
                        raise _conflict(
                            "Ảnh sẽ hiển thị khác với ảnh đã xác nhận. Hãy kiểm tra lại trang.",
                            page, code="IMAGE_REVISION_MISMATCH",
                        )
                await self.ocr.repo.flush()
            eligible = await self.catalog.is_eligible(book_id)
            await self.db.commit()
        except Exception:
            await self.db.rollback()
            raise
        await invalidate_tts_cache_best_effort(self.db, book_id=book_id, commit=True)
        return AdminBatchVerifyRead(
            book_id=book_id, verified_count=len(pending), parent_catalog_eligible=eligible,
        )
