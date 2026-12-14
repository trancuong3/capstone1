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
    workflow.ImageSafetyStatus = "ADMIN_CONFIRMED_SAFE"
    workflow.ImageSafetyReviewedAt = now
    workflow.ImageSafetyReviewedBy = actor_id
    workflow.ImageSafetyImageSha256 = workflow.SourceImageSha256
    workflow.ImageSafetyReason = None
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
