from __future__ import annotations

import hashlib
import json
import unicodedata
from datetime import datetime, timezone
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import AdminAiWorkflow, PageRevision
from app.repositories.admin_ai_workflow_repository import AdminAiWorkflowRepository
from app.repositories.admin_ocr_repository import AdminOcrRepository
from app.schemas.admin_ai_workflow import (
    AdminAiCandidateUpdate,
    AdminAiImageSafetyDecision,
    AdminAiSafetyDecision,
    AdminAiWorkflowCreate,
    AdminAiWorkflowRead,
)
from app.services.admin_ocr_service import AdminOcrService
from app.services.ocr_ai.admin_review_retry import public_review_history
from app.services.ocr_ai.page_review import admin_page_review, book_context, original_ocr_warning
from app.services.ocr_ai.review_mode import (
    FINAL_TEXT_POLICY, IMAGE_NOT_CHECKED, PROOFREAD_PROMPT_VERSION, final_text_only,
    no_review_objection, preserve_draft_text, text_receipt,
)
from app.services.ocr_ai.child_safety import (
    NON_RETRYABLE_SAFETY_ERRORS,
    compact_finding_text,
    normalize_safety_text,
)


class AdminAiWorkflowService:
    def __init__(self, db: AsyncSession):
        self.db = db
        self.repo = AdminAiWorkflowRepository(db)

    @staticmethod
    def _hash(value: str) -> str:
        return hashlib.sha256(normalize_safety_text(value).encode("utf-8")).hexdigest()

    @staticmethod
    def has_review_hold(
        row: AdminAiWorkflow, *, candidate_hash: str | None = None, context: str | None = None,
    ) -> bool:
        """A failed request can be retried. A verdict needs different evidence.

        Edits within a workflow share the same source image. Reinstating a
        rejected candidate must not give that text another chance at approval.
        Only the complete review of a corrected input can confer access.
        """
        if (
            getattr(row, "ImageSafetyStatus", None) == "ADMIN_FLAGGED_UNSAFE"
            or getattr(row, "HasUnsafeImageFlag", None) is True
            or (
                getattr(row, "ErrorCode", None) == "PROVIDER_SAFETY_HOLD"
                and (not candidate_hash or candidate_hash == getattr(row, "SafetyInputHash", None))
            )
        ):
            return True
        candidate = candidate_hash or getattr(row, "CandidateHash", None)
        if AdminAiWorkflowService.can_resume_text_recheck(row):
            return False
        live = getattr(row, "SafetyMetadata", None)
        if isinstance(live, dict) and live.get("page_review_status") == "APPROVED" and (
            getattr(row, "Findings", None) or getattr(row, "Suitability", None) not in (None, "SUITABLE")
        ):
            return True
        records = [live]
        records.extend(
            entry.get("metadata") for entry in (getattr(row, "SafetyHistory", None) or [])
            if isinstance(entry, dict)
        )
        for metadata in records:
            if not isinstance(metadata, dict):
                continue
            reason = metadata.get("page_review_reason")
            if metadata.get("reason") in ("CHECK_IMAGE", "CHECK_CONTENT") or reason == "CHECK_IMAGE" or (
                reason == "CHECK_CONTENT" and (
                    metadata.get("page_review_status") == "APPROVED"
                    or not candidate or metadata.get("content_hash") in (None, candidate)
                )
            ):
                return True
            if metadata.get("page_review_status") == "APPROVED" and not no_review_objection(metadata):
                return True
            if metadata.get("page_review_status") != "REVIEW_REQUIRED":
                continue
            if reason in {"INVALID_IMAGE", "IMAGE_CHANGED"}:
                return True
            if reason == "READERS_DISAGREE" and not preserve_draft_text():
                return True
            checked = metadata.get("content_hash")
            if candidate and checked and checked != candidate:
                continue
            checked_context = metadata.get("page_review_context_sha256")
            if (
                reason in {"CHECK_TEXT", "CHECK_SPELLING"} and context
                and isinstance(checked_context, str) and len(checked_context) == 64
                and checked_context != AdminAiWorkflowService._hash(context)
            ):
                continue
            return True
        return False

    @staticmethod
    def _legacy_print_only(meta: object, history: list, *, rewriter_indices: object = None) -> bool:
        # Previously the image/text comparator could hold the same clean
        # candidate twice. Permit a new full review of the exact saved draft
        # without discarding a real image, content or spelling objection.
        replaceable = {"READERS_DISAGREE", "PRINT_DIFFERS", "CHECK_DETAIL_TEXT"}
        if preserve_draft_text():
            replaceable.add("CHECK_FRAMING")
        # CHECK_SOURCE also covers real source changes. Only the specific
        # legacy rewriter case has recorded positions and can be rechecked.
        rewriter_hold = (
            preserve_draft_text() and isinstance(rewriter_indices, list) and bool(rewriter_indices)
            and all(type(i) is int and i >= 0 for i in rewriter_indices)
            and isinstance(meta, dict) and meta.get("page_review_reason") == "CHECK_SOURCE"
        )
        return bool(
            isinstance(meta, dict)
            and meta.get("page_review_status") == "REVIEW_REQUIRED"
            and "full_page_review_attempted" not in meta
            and (meta.get("page_review_reason") in replaceable or rewriter_hold)
            and (preserve_draft_text() or "readers_rechecked" not in meta)
            and not any(
                not isinstance(event, dict) or event.get("findings")
                or event.get("suitability") not in (None, "SUITABLE")
                or not isinstance(event.get("metadata"), dict)
                or event["metadata"].get("page_review_reason") in ("CHECK_IMAGE", "CHECK_CONTENT")
                or event["metadata"].get("reason") in ("CHECK_IMAGE", "CHECK_CONTENT")
                or (
                    event["metadata"].get("page_review_status") == "APPROVED"
                    and not no_review_objection(event["metadata"])
                )
                or (
                    event["metadata"].get("page_review_status") == "REVIEW_REQUIRED"
                    and not (
                        preserve_draft_text()
                        and "full_page_review_attempted" not in event["metadata"]
                        and event["metadata"].get("page_review_reason") in replaceable
                        and event["metadata"].get("content_hash") == meta.get("content_hash")
                    )
                )
                for event in history
            )
        )

    @staticmethod
    def can_resume_text_recheck(row: AdminAiWorkflow) -> bool:
        """The full recheck of a former print dispute may have lost its provider."""
        if not (
            preserve_draft_text() and getattr(row, "Status", None) == "FAILED"
            and getattr(row, "Stage", None) == "CHILD_SAFETY_SCANNING"
            and getattr(row, "SafetyStatus", None) == "FAILED"
            and getattr(row, "ErrorCode", None) and row.ErrorCode not in NON_RETRYABLE_SAFETY_ERRORS
            and not getattr(row, "SafetyInputHash", None)
            and getattr(row, "Suitability", None) is None and getattr(row, "Findings", None) == []
            and getattr(row, "ImageSafetyStatus", None) in {"UNASSESSED_NO_VISION_MODEL", "ADMIN_CONFIRMED_SAFE"}
            and getattr(row, "HasUnsafeImageFlag", None) is not True
            and getattr(row, "UncertainWordIndices", None) == []
            and getattr(row, "CandidateText", None) and row.CandidateHash == AdminAiWorkflowService._hash(row.CandidateText)
        ):
            return False
        history = getattr(row, "SafetyHistory", None) or []
        last = history[-1] if history else None
        return bool(
            isinstance(last, dict) and last.get("archived_at")
            and last.get("content_hash") == row.CandidateHash
            and last.get("metadata") == row.SafetyMetadata
            and last.get("suitability") == "SUITABLE" and last.get("findings") == []
            and AdminAiWorkflowService._legacy_print_only(
                row.SafetyMetadata, history[:-1], rewriter_indices=last.get("legacy_rewriter_indices"),
            )
            and row.SafetyMetadata.get("content_hash") == row.CandidateHash
            and any(
                isinstance(event, dict) and event.get("event") == "BOOK_LEVEL_SAFETY_RESCAN_QUEUED"
                and event.get("reason") == "Review stored print with corrected text"
                and event.get("created_at") == last["archived_at"]
                for event in (getattr(row, "ReviewEvents", None) or [])
            )
        )

    @staticmethod
    def can_recheck_legacy_print(row: AdminAiWorkflow) -> bool:
        """Only migrate the former exact-print holds, once per stored snapshot."""
        meta = getattr(row, "SafetyMetadata", None)
        indices = getattr(row, "UncertainWordIndices", None)
        if indices != []:
            proof = getattr(row, "ProofreadMetadata", None)
            if not (
                preserve_draft_text() and isinstance(meta, dict) and meta.get("page_review_reason") == "CHECK_SOURCE"
                and isinstance(proof, dict) and proof.get("prompt_version") == PROOFREAD_PROMPT_VERSION
                and proof.get("status") == "SUCCEEDED" and proof.get("corrected_text_hash") == row.CandidateHash
                and row.ProofreadText == row.CandidateText and row.ProofreadOutputHash == row.CandidateHash
            ):
                return False
        return bool(
            AdminAiWorkflowService._legacy_print_only(
                meta, getattr(row, "SafetyHistory", None) or [], rewriter_indices=indices,
            )
            and row.Status == row.Stage == "READY_FOR_ADMIN_REVIEW"
            and row.SafetyStatus in {"PROVISIONAL", "CONFIRMED", "AUTO_CONFIRMED"}
            and row.Suitability == "SUITABLE" and row.Findings == []
            and getattr(row, "ErrorCode", "UNKNOWN") is None
            and row.CandidateText and row.CandidateHash == row.SafetyInputHash == meta.get("content_hash")
            and row.CandidateHash == AdminAiWorkflowService._hash(row.CandidateText)
            and row.SourceImageSha256
            and row.ImageSafetyStatus in {"UNASSESSED_NO_VISION_MODEL", "ADMIN_CONFIRMED_SAFE"}
            and getattr(row, "HasUnsafeImageFlag", None) is not True
        )

    @staticmethod
    def _promotion_blocked(row: AdminAiWorkflow) -> bool:
        """Only a completed, server-queued print recheck may supersede its own hold."""
        if not AdminAiWorkflowService.has_review_hold(row):
            return False
        history = row.SafetyHistory or []
        archived = history[-1] if history else None
        if not isinstance(archived, dict) or not archived.get("archived_at"):
            return True
        meta = archived.get("metadata")
        return not (
            AdminAiWorkflowService._legacy_print_only(
                meta, history[:-1], rewriter_indices=archived.get("legacy_rewriter_indices"),
            )
            and archived.get("suitability") == "SUITABLE" and archived.get("findings") == []
            and archived.get("content_hash") == meta.get("content_hash") == row.CandidateHash
            and row.SafetyMetadata.get("page_review_status") == "APPROVED"
            and (("readers_rechecked" not in meta and "legacy_rewriter_indices" not in archived)
                 or (
                     no_review_objection(row.SafetyMetadata)
                     and isinstance(row.SafetyMetadata.get("page_review"), dict)
                     and (
                         row.SafetyMetadata["page_review"].get("image_safety") == "SAFE"
                         or text_receipt(row.SafetyMetadata["page_review"])
                     )
                     and row.SafetyMetadata["page_review"].get("text_sha256") == row.CandidateHash
                     and row.SafetyMetadata["page_review"].get("image_sha256") == row.SourceImageSha256
                 ))
            and row.ImageSafetyStatus != "ADMIN_FLAGGED_UNSAFE"
            and getattr(row, "HasUnsafeImageFlag", None) is not True
            and row.ErrorCode is None
            and any(
                isinstance(event, dict) and event.get("event") == "BOOK_LEVEL_SAFETY_RESCAN_QUEUED"
                and event.get("reason") == "Review stored print with corrected text"
                and event.get("created_at") == archived["archived_at"]
                for event in (row.ReviewEvents or [])
            )
        )

    @staticmethod
    def _archive_safety_result(row: AdminAiWorkflow, now: datetime) -> None:
        if not row.SafetyInputHash and not row.Findings:
            return
        history = list(row.SafetyHistory or [])
        history.append({
            "scan_id": (row.SafetyMetadata or {}).get("scan_id"),
            "content_hash": row.SafetyInputHash,
            "status": row.SafetyStatus,
            "suitability": row.Suitability,
            "findings": list(row.Findings or []),
            "metadata": dict(row.SafetyMetadata or {}),
            "confirmed_at": row.SafetyConfirmedAt.isoformat() if row.SafetyConfirmedAt else None,
            "confirmed_by": str(row.SafetyConfirmedBy) if row.SafetyConfirmedBy else None,
            "archived_at": now.isoformat(),
        })
        row.SafetyHistory = history

    @staticmethod
    def validate_safety_decision_reason(
        row: AdminAiWorkflow, payload: AdminAiSafetyDecision
    ) -> None:
        requires_reason = bool(row.Findings) or row.Suitability != "SUITABLE"
        if payload.confirmed and requires_reason and not payload.reason:
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "SAFETY_REVIEW_REASON_REQUIRED",
                    "message": "Hãy ghi lý do Admin xác nhận kết quả Safety có finding hoặc cần xem xét.",
                },
            )

    @staticmethod
    def _compact_findings(value: object) -> list[dict[str, object]]:
        findings: list[dict[str, object]] = []
        if not isinstance(value, list):
            return findings
        for item in value:
            if not isinstance(item, dict):
                continue
            compact = dict(item)
            explanation, recommendation = compact_finding_text(
                compact.get("category"),
                compact.get("severity"),
                compact.get("evidence_text"),
                compact.get("explanation"),
                compact.get("recommendation"),
            )
            compact["explanation"] = explanation
            compact["recommendation"] = recommendation
            findings.append(compact)
        return findings

    @staticmethod
    def _read(row: AdminAiWorkflow) -> AdminAiWorkflowRead:
        candidate_hash = row.CandidateHash
        safety_hash = row.SafetyInputHash
        findings = AdminAiWorkflowService._compact_findings(row.Findings)
        safety_history: list[dict[str, object]] = []
        for item in row.SafetyHistory or []:
            if not isinstance(item, dict):
                continue
            compact = dict(item)
            compact["findings"] = AdminAiWorkflowService._compact_findings(
                compact.get("findings")
            )
            safety_history.append(compact)
        safety_metadata = dict(row.SafetyMetadata or {})
        raw_image_status = getattr(row, "ImageSafetyStatus", None)
        image_safety_status = (
            raw_image_status
            if raw_image_status
            in {"UNASSESSED_NO_VISION_MODEL", "ADMIN_CONFIRMED_SAFE", "ADMIN_FLAGGED_UNSAFE"}
            else "UNASSESSED_NO_VISION_MODEL"
        )
        total = safety_metadata.get("chunks_total")
        completed = safety_metadata.get("chunks_completed")
        all_chunks_completed = bool(
            type(total) is int and total > 0 and type(completed) is int and completed == total
            and safety_metadata.get("all_chunks_completed") is True
            and candidate_hash and candidate_hash == safety_hash == safety_metadata.get("content_hash")
        )
        from app.services.ai_task_progress import compute_admin_workflow_progress

        progress_pct, _progress_mode = compute_admin_workflow_progress(
            status=row.Status,
            stage=row.Stage,
            completed_chunks=row.CompletedChunks,
            total_chunks=row.TotalChunks,
        )
        return AdminAiWorkflowRead(
            workflow_id=row.Id,
            page_id=row.PageId,
            book_id=row.BookId,
            page_revision_id=row.PageRevisionId,
            status=row.Status,
            stage=row.Stage,
            progress={"completed_chunks": row.CompletedChunks, "total_chunks": row.TotalChunks},
            progress_pct=progress_pct,
            attempts=int(row.Attempts or 0),
            error_code=row.ErrorCode,
            original_ocr_hash=row.OriginalOcrHash,
            admin_input_hash=row.AdminInputHash,
            proofread_text=row.ProofreadText,
            proofread_output_hash=row.ProofreadOutputHash,
            corrections=list(row.CorrectionSuggestions or []),
            uncertain_word_indices=[int(value) for value in row.UncertainWordIndices or []],
            proofread_metadata=dict(row.ProofreadMetadata or {}),
            safety_metadata=safety_metadata,
            candidate_history=list(row.CandidateHistory or []),
            safety_history=safety_history,
            review_history=public_review_history(row.ReviewEvents),
            candidate_text=row.CandidateText,
            candidate_hash=candidate_hash,
            candidate_version=row.CandidateVersion,
            safety_input_hash=safety_hash,
            hash_match=bool(candidate_hash and safety_hash and candidate_hash == safety_hash),
            suitability=row.Suitability,
            safety_status=row.SafetyStatus,
            text_safety_status=row.SafetyStatus,
            image_safety_status=image_safety_status,
            image_safety_reviewed_at=getattr(row, "ImageSafetyReviewedAt", None),
            image_safety_reviewed_by=getattr(row, "ImageSafetyReviewedBy", None),
            image_safety_image_sha256=getattr(row, "ImageSafetyImageSha256", None),
            image_safety_reason=getattr(row, "ImageSafetyReason", None),
            source_image_sha256=getattr(row, "SourceImageSha256", None),
            all_chunks_completed=all_chunks_completed,
            findings=findings,
            provider_events=list(row.ProviderEvents or []),
            ocr_approved_at=row.OcrApprovedAt,
            final_approved_text_hash=row.FinalApprovedTextHash,
            created_at=row.CreatedAt,
            updated_at=row.UpdatedAt,
        )

    async def _review_complete(self, row: AdminAiWorkflow) -> bool:
        metadata = row.SafetyMetadata
        if not isinstance(metadata, dict) or not isinstance(metadata.get("page_review"), dict):
            return False
        source = await self.repo.current_review_source(row)
        if source is None:
            return False
        book, page, revision = source
        if page.ImagePath != row.ImagePath:
            # Until approval a replacement keeps its previous published image.
            # The draft must describe a complete replacement raster. Its path,
            # digest and complete receipt are verified by admin_page_review.
            meta = revision.ProcessingMeta or {}
            if (
                revision.VerificationStatus != "NEEDS_REVIEW"
                or not isinstance(meta, dict)
                or not all(type(meta.get(key)) is int and meta[key] > 0
                           for key in ("source_image_width", "source_image_height"))
            ):
                return False
        return bool(
            admin_page_review(row, revision, context=book_context(book.Title, book.Author))
        )

    async def _response(self, row: AdminAiWorkflow) -> AdminAiWorkflowRead:
        return self._read(row).model_copy(update={
            "page_review_complete": await self._review_complete(row),
            "image_review_required": not final_text_only(),
            "text_recheck_available": final_text_only() and self.can_recheck_legacy_print(row),
        })

    @staticmethod
    def _obsolete_print_history(row: AdminAiWorkflow, digest: str) -> bool:
        """Accept only pre-migration print disputes and clean text scans."""
        history = row.SafetyHistory
        if not isinstance(history, list):
            return False
        for entry in history:
            if (
                not isinstance(entry, dict) or entry.get("suitability") != "SUITABLE"
                or entry.get("findings") != [] or not isinstance(entry.get("metadata"), dict)
                or entry.get("reason") not in (None, "PROOFREADING_CHANGED_CONTENT_HASH", "DRAFT_EDITED_OUTSIDE_WORKFLOW")
            ):
                return False
            meta = entry["metadata"]
            if meta.get("page_review_status") == "REVIEW_REQUIRED":
                invalidated = entry.get("reason") == "DRAFT_EDITED_OUTSIDE_WORKFLOW"
                expected_event = (
                    "WORKFLOW_INVALIDATED_BY_DRAFT_EDIT" if invalidated else "BOOK_LEVEL_SAFETY_RESCAN_QUEUED"
                )
                if (
                    entry.get("content_hash") != digest or meta.get("content_hash") != digest
                    or not AdminAiWorkflowService._legacy_print_only(meta, [])
                    or not no_review_objection({**meta, "page_review_reason": None})
                    or not entry.get("archived_at")
                    or not any(
                        isinstance(event, dict) and event.get("created_at") == entry["archived_at"]
                        and event.get("event") == expected_event
                        and (invalidated or event.get("reason") == "Review stored print with corrected text")
                        for event in row.ReviewEvents or []
                    )
                ):
                    return False
            elif meta.get("page_review_status") is not None or not no_review_objection(meta):
                return False
        return True

    async def _verified_text_review_snapshot(
        self, matched: AdminAiWorkflow, revision: PageRevision, text: str, digest: str, image_sha: str | None,
    ) -> AdminAiWorkflow | None:
        """Return only a persisted exact approved text review in configured mode.

        Matching by original input may find an invalidated draft before the
        workflow that actually verified this edition. All sibling findings
        remain authoritative, and this never promotes or mutates a page.
        """
        if not final_text_only():
            return None
        source = revision.ProcessingMeta
        if not isinstance(source, dict):
            return None
        receipt, audit = source.get("page_review"), source.get("admin_ai_workflow")
        if not (
            revision.VerificationStatus == "VERIFIED" and revision.VerifiedText == text
            and image_sha and source.get("source_image_path") == matched.ImagePath
            and matched.Status == matched.Stage == "READY_FOR_ADMIN_REVIEW"
            and matched.SafetyStatus in {"STALE", "AUTO_CONFIRMED", "CONFIRMED"}
            and isinstance(receipt, dict) and isinstance(audit, dict)
            and receipt.get("policy") == FINAL_TEXT_POLICY and receipt.get("status") == "APPROVED"
            and receipt.get("image_safety") == audit.get("image_safety_status") == IMAGE_NOT_CHECKED
            and receipt.get("spelling") == "CORRECT" and receipt.get("text_safety") == "SUITABLE"
            and receipt.get("image_sha256") == audit.get("source_image_sha256") == image_sha
            and receipt.get("text_sha256") == audit.get("candidate_hash") == audit.get("safety_input_hash") == digest
            and no_review_objection(receipt) and no_review_objection(audit)
        ):
            return None
        rows = await self.repo.lock_batch_workflows([revision.Id])
        approved = next((row for row in rows if str(row.Id) == audit.get("workflow_id")), None)
        if approved is None or not isinstance(approved.SafetyMetadata, dict) or matched not in rows:
            return None
        for row in rows:
            if (
                row.HasUnsafeImageFlag is not False or row.ImageSafetyStatus == "ADMIN_FLAGGED_UNSAFE"
                or row.ErrorCode == "PROVIDER_SAFETY_HOLD" or original_ocr_warning(row)
            ):
                return None
            if row.Id not in (matched.Id, approved.Id):
                if (
                    row.Status in {"QUEUED", "PROOFREADING", "CHILD_SAFETY_SCANNING"}
                    or (row.CreatedAt >= approved.CreatedAt and row.Status != "FAILED")
                    or row.Findings or row.Suitability not in (None, "SUITABLE")
                    or self.has_review_hold(row, candidate_hash=digest)
                ):
                    return None
                continue
            if (
                row.ErrorCode or row.Findings != [] or row.UncertainWordIndices != []
                or row.PageId != revision.PageId or row.BookId != matched.BookId
                or row.SourceImageSha256 != image_sha or row.ImagePath != matched.ImagePath
                or row.CandidateText != text or row.CandidateHash != digest
                or row.ProofreadText != text or row.ProofreadOutputHash != digest
                or not self._obsolete_print_history(row, digest)
            ):
                return None
        if not (
            approved.Status == approved.Stage == "READY_FOR_ADMIN_REVIEW" and approved.OcrApprovedAt
            and approved.SafetyStatus == audit.get("safety_status") in {"CONFIRMED", "AUTO_CONFIRMED"}
            and approved.Suitability == "SUITABLE" and approved.FinalApprovedTextHash == digest
            and approved.SafetyInputHash == approved.SafetyMetadata.get("content_hash") == digest
            and approved.SafetyMetadata.get("page_review_status") == "APPROVED"
            and approved.SafetyMetadata.get("page_review") == receipt and no_review_objection(approved.SafetyMetadata)
        ):
            return None
        if matched.Id == approved.Id:
            return approved
        history = matched.SafetyHistory
        return approved if (
            matched.CreatedAt < approved.CreatedAt and matched.SafetyStatus == "STALE"
            and matched.SafetyInputHash is None and matched.Suitability is None and matched.OcrApprovedAt is None
            and history and history[-1].get("reason") == "DRAFT_EDITED_OUTSIDE_WORKFLOW"
            and history[-1].get("metadata") == matched.SafetyMetadata
            and self._legacy_print_only(matched.SafetyMetadata, [])
        ) else None

    async def start(
        self, actor_id: UUID, page_id: UUID, payload: AdminAiWorkflowCreate
    ) -> AdminAiWorkflowRead:
        await AdminOcrService(self.db).require_admin(actor_id)
        existing = await self.repo.by_idempotency(actor_id, page_id, payload.idempotency_key)
        if existing is not None:
            return await self._response(existing)

        ocr_service = AdminOcrService(self.db)
        prepared = await ocr_service.prepare_ai_correction(
            actor_id,
            page_id,
            payload.draft_text,
            [word for word in payload.words],
            revision_id=payload.page_revision_id,
        )
        revision = await AdminOcrRepository(self.db).revision(
            page_id, payload.page_revision_id, lock=True
        )
        if revision is None:
            raise HTTPException(status_code=404, detail="Revision does not belong to this page")
        if revision.VerificationStatus not in {"NEEDS_REVIEW", "VERIFIED"}:
            raise HTTPException(status_code=409, detail="AI workflow requires a reviewable OCR revision")
        revision_text = unicodedata.normalize(
            "NFC", revision.OriginalOcrText or revision.DraftText or revision.VerifiedText or ""
        )
        if not revision_text.strip():
            raise HTTPException(status_code=409, detail="Original OCR text is unavailable")
        page = await AdminOcrRepository(self.db).page(page_id, lock=True)
        if page is None or page.LifecycleStatus != "ACTIVE":
            raise HTTPException(status_code=409, detail="Page is no longer active")
        if (
            revision.VerificationStatus == "VERIFIED"
            and page.CurrentVerifiedRevisionId != revision.Id
        ):
            raise HTTPException(status_code=409, detail="Verified OCR revision is no longer current")
        input_text = prepared.draft_text
        input_hash = self._hash(input_text)
        revision_meta = (
            revision.ProcessingMeta if isinstance(revision.ProcessingMeta, dict) else {}
        )
        source_image_sha256 = (
            str(revision_meta.get("source_image_sha256"))
            if isinstance(revision_meta.get("source_image_sha256"), str)
            and len(str(revision_meta.get("source_image_sha256"))) == 64
            else None
        )
        existing_snapshot = await self.repo.by_input_snapshot(
            page_id, revision.Id, input_hash, image_hash=source_image_sha256,
            include_text_recheck=preserve_draft_text(),
        )
        if existing_snapshot is not None and existing_snapshot.ImagePath == prepared.image_path:
            verified_text = await self._verified_text_review_snapshot(
                existing_snapshot, revision, input_text, input_hash, source_image_sha256,
            )
            if verified_text is not None and not self._promotion_blocked(verified_text):
                saved = await self._response(verified_text)
                if saved.page_review_complete and saved.ocr_approved_at:
                    await self.db.rollback()
                    return saved
            if (source_image_sha256 and existing_snapshot.SourceImageSha256 == source_image_sha256
                    and self.can_resume_text_recheck(existing_snapshot)):
                self.prepare_retry(existing_snapshot, actor_id, datetime.now(timezone.utc))
                await self.db.commit()
                await self.db.refresh(existing_snapshot)
                from app.jobs.admin_ai_workflow_worker import schedule_admin_ai_workflow

                schedule_admin_ai_workflow()
                return await self._response(existing_snapshot)
            if (
                source_image_sha256 and existing_snapshot.SourceImageSha256 == source_image_sha256
                and self.can_recheck_legacy_print(existing_snapshot)
            ):
                self.prepare_safety_rescan(
                    existing_snapshot, actor_id, datetime.now(timezone.utc), "Review stored print with corrected text",
                )
                await self.db.commit()
                await self.db.refresh(existing_snapshot)
                from app.jobs.admin_ai_workflow_worker import schedule_admin_ai_workflow

                schedule_admin_ai_workflow()
                return await self._response(existing_snapshot)
            previous = await self._response(existing_snapshot)
            if (
                previous.page_review_complete
                or self.has_review_hold(existing_snapshot)
                or existing_snapshot.Status in {"QUEUED", "PROOFREADING", "CHILD_SAFETY_SCANNING"}
                or existing_snapshot.ImageSafetyStatus == "ADMIN_FLAGGED_UNSAFE"
                or existing_snapshot.ErrorCode == "PROVIDER_SAFETY_HOLD"
                or previous.safety_metadata.get("page_review_status") == "REVIEW_REQUIRED"
            ):
                # The worker commits its receipt before promoting the page. If it
                # was interrupted between those commits, reuse that exact receipt
                # on the next explicit run. Never infer approval from a GET.
                pending = revision.VerificationStatus == "NEEDS_REVIEW"
                resume = (
                    previous.page_review_complete
                    and (
                        previous.ocr_approved_at is None
                        or (not pending and revision_meta.get("page_review") != previous.safety_metadata.get("page_review"))
                    )
                    # This includes all holds and recognizes the single archived
                    # print dispute resolved by this exact server-queued review.
                    and not self._promotion_blocked(existing_snapshot)
                )
                await self.db.rollback()
                if resume:
                    from app.services.admin_ocr_batch_service import AdminOcrBatchService

                    # Release the draft locks first. The normal worker takes all
                    # locks in book → page → revision order and rechecks each gate.
                    await AdminOcrBatchService(self.db).verify_reviewed_page(
                        book_id=previous.book_id, page_id=page_id,
                        revision_id=previous.page_revision_id, workflow_id=previous.workflow_id,
                        pending_only=pending,
                    )
                    return await self.get(actor_id, page_id, previous.workflow_id)
                return previous
        words = [word.model_dump(mode="json") for word in payload.words]
        now = datetime.now(timezone.utc)
        row = AdminAiWorkflow(
            Id=uuid4(),
            PageId=page.Id,
            BookId=page.BookId,
            PageRevisionId=revision.Id,
            ActorId=actor_id,
            IdempotencyKey=payload.idempotency_key,
            OriginalText=revision_text,
            InputText=input_text,
            InputWords=words,
            ImagePath=prepared.image_path,
            SourceImageSha256=source_image_sha256,
            OriginalOcrHash=self._hash(revision_text),
            AdminInputHash=input_hash,
            Status="QUEUED",
            Stage="PROOFREADING",
            TotalChunks=prepared.total_chunks,
            CompletedChunks=0,
            SafetyStatus="PENDING",
            ImageSafetyStatus="UNASSESSED_NO_VISION_MODEL",
            CreatedAt=now,
            UpdatedAt=now,
        )
        self.db.add(row)
        try:
            await self.db.commit()
            await self.db.refresh(row)
        except IntegrityError:
            await self.db.rollback()
            existing = await self.repo.by_idempotency(actor_id, page_id, payload.idempotency_key)
            if existing is None:
                raise HTTPException(status_code=409, detail="Unable to create AI workflow")
            return await self._response(existing)
        from app.jobs.admin_ai_workflow_worker import schedule_admin_ai_workflow

        schedule_admin_ai_workflow()
        return await self._response(row)

    async def get(
        self, actor_id: UUID, page_id: UUID, workflow_id: UUID
    ) -> AdminAiWorkflowRead:
        await AdminOcrService(self.db).require_admin(actor_id)
        if await AdminOcrRepository(self.db).page(page_id) is None:
            raise HTTPException(status_code=404, detail="Page not found")
        row = await self.repo.get(workflow_id, page_id=page_id)
        if row is None:
            raise HTTPException(status_code=404, detail="AI workflow not found")
        return await self._response(row)

    async def get_latest(
        self, actor_id: UUID, page_id: UUID, revision_id: UUID
    ) -> AdminAiWorkflowRead | None:
        await AdminOcrService(self.db).require_admin(actor_id)
        if await AdminOcrRepository(self.db).page(page_id) is None:
            raise HTTPException(status_code=404, detail="Page not found")
        row = await self.repo.latest_for_revision(actor_id, page_id, revision_id)
        return await self._response(row) if row is not None else None

    async def update_candidate(
        self, actor_id: UUID, page_id: UUID, workflow_id: UUID,
        payload: AdminAiCandidateUpdate,
    ) -> AdminAiWorkflowRead:
        await AdminOcrService(self.db).require_admin(actor_id)
        row = await self.repo.get(workflow_id, page_id=page_id, lock=True)
        if row is None:
            raise HTTPException(status_code=404, detail="AI workflow not found")
        if row.OcrApprovedAt is not None:
            raise HTTPException(status_code=409, detail="Candidate is locked after OCR final approval")
        if row.ProofreadText is None or row.Stage == "PROOFREADING":
            raise HTTPException(status_code=409, detail="Proofreading has not completed")
        if payload.expected_candidate_version != row.CandidateVersion:
            raise HTTPException(status_code=409, detail="Candidate changed; reload the workflow")
        candidate = normalize_safety_text(payload.candidate_text)
        candidate_hash = self._hash(candidate)
        if candidate_hash == row.CandidateHash:
            response = await self._response(row)
            await self.db.rollback()
            return response
        if self.has_review_hold(row, candidate_hash=candidate_hash):
            raise HTTPException(status_code=409, detail="This page needs a corrected source or a new image")
        now = datetime.now(timezone.utc)
        history = list(row.CandidateHistory or [])
        next_version = row.CandidateVersion + 1
        self._archive_safety_result(row, now)
        history.append({
            "version": next_version,
            "text": candidate,
            "content_hash": candidate_hash,
            "changed_at": now.isoformat(),
            "changed_by": str(actor_id),
        })
        row.CandidateHistory = history
        row.ReviewEvents = list(row.ReviewEvents or []) + [{
            "event": "CANDIDATE_UPDATED",
            "actor_id": str(actor_id),
            "candidate_version": next_version,
            "content_hash": candidate_hash,
            "created_at": now.isoformat(),
        }]
        row.CandidateVersion = next_version
        row.CandidateText = candidate
        row.CandidateHash = candidate_hash
        row.SafetyInputHash = None
        row.Suitability = None
        row.Findings = []
        row.SafetyStatus = "STALE"
        row.Status = "QUEUED"
        row.Stage = "CHILD_SAFETY_SCANNING"
        row.CompletedChunks = 0
        row.TotalChunks = 1
        row.Attempts = 0
        row.ErrorCode = None
        row.RetryAfter = None
        row.WorkerId = None
        row.LeaseExpiresAt = None
        row.SafetyConfirmedAt = None
        row.SafetyConfirmedBy = None
        row.UpdatedAt = now
        await self.db.commit()
        await self.db.refresh(row)
        from app.jobs.admin_ai_workflow_worker import schedule_admin_ai_workflow

        schedule_admin_ai_workflow()
        return await self._response(row)

    async def retry(
        self, actor_id: UUID, page_id: UUID, workflow_id: UUID
    ) -> AdminAiWorkflowRead:
        await AdminOcrService(self.db).require_admin(actor_id)
        row = await self.repo.get(workflow_id, page_id=page_id, lock=True)
        if row is None:
            raise HTTPException(status_code=404, detail="AI workflow not found")
        if self.has_review_hold(row):
            raise HTTPException(status_code=409, detail="This page needs a corrected source or a new image")
        if (
            row.Status == "READY_FOR_ADMIN_REVIEW"
            and row.ProofreadText is not None
            and row.SafetyStatus in {"FAILED", "STALE"}
        ):
            self.prepare_safety_rescan(
                row,
                actor_id,
                datetime.now(timezone.utc),
                "Admin retried the Child Safety stage independently",
            )
            await self.db.commit()
            await self.db.refresh(row)
            from app.jobs.admin_ai_workflow_worker import schedule_admin_ai_workflow

            schedule_admin_ai_workflow()
            return await self._response(row)
        if row.Status != "FAILED":
            raise HTTPException(status_code=409, detail="Only a failed workflow stage can be retried")
        if row.Stage == "CHILD_SAFETY_SCANNING" and (not row.CandidateText or not row.CandidateHash):
            raise HTTPException(status_code=409, detail="Candidate text is unavailable")
        if row.Stage not in {"PROOFREADING", "CHILD_SAFETY_SCANNING"}:
            raise HTTPException(status_code=409, detail="Workflow stage cannot be retried")
        self.prepare_retry(row, actor_id, datetime.now(timezone.utc))
        await self.db.commit()
        await self.db.refresh(row)
        from app.jobs.admin_ai_workflow_worker import schedule_admin_ai_workflow

        schedule_admin_ai_workflow()
        return await self._response(row)

    @staticmethod
    def prepare_retry(
        row: AdminAiWorkflow, actor_id: UUID, now: datetime
    ) -> None:
        """Queue a failed workflow row inside a caller-owned transaction."""
        if row.Status != "FAILED":
            raise HTTPException(status_code=409, detail="Only a failed workflow stage can be retried")
        if row.Stage == "CHILD_SAFETY_SCANNING" and (not row.CandidateText or not row.CandidateHash):
            raise HTTPException(status_code=409, detail="Candidate text is unavailable")
        if row.Stage not in {"PROOFREADING", "CHILD_SAFETY_SCANNING"}:
            raise HTTPException(status_code=409, detail="Workflow stage cannot be retried")
        retry_stage = row.Stage
        row.Status = "QUEUED"
        if retry_stage == "CHILD_SAFETY_SCANNING":
            AdminAiWorkflowService._archive_safety_result(row, now)
            row.SafetyStatus = "STALE"
            row.SafetyInputHash = None
            row.Suitability = None
            row.Findings = []
        else:
            # Keep a valid scan of the immutable OCR input. The worker reuses it
            # if proofreading retries to the same text hash, and only rescans
            # when the corrected candidate differs.
            row.CandidateText = None
            row.CandidateHash = None
            row.CandidateVersion = 0
            row.CandidateHistory = []
            row.ProofreadText = None
            row.ProofreadOutputHash = None
            row.CorrectionSuggestions = []
            if not row.SafetyInputHash:
                row.SafetyStatus = "PENDING"
        row.Stage = retry_stage
        row.Attempts = 0
        row.ErrorCode = None
        row.RetryAfter = None
        row.WorkerId = None
        row.LeaseExpiresAt = None
        row.CompletedChunks = 0
        if retry_stage == "CHILD_SAFETY_SCANNING":
            row.TotalChunks = 1
        row.ReviewEvents = list(row.ReviewEvents or []) + [{
            "event": "WORKFLOW_STAGE_RETRY_QUEUED",
            "actor_id": str(actor_id),
            "stage": retry_stage,
            "created_at": now.isoformat(),
        }]
        row.UpdatedAt = now

    @staticmethod
    def prepare_safety_rescan(
        row: AdminAiWorkflow, actor_id: UUID, now: datetime, reason: str
    ) -> None:
        """Queue only Child Safety for a current, otherwise valid candidate."""
        if not row.CandidateText or not row.CandidateHash:
            raise HTTPException(status_code=409, detail="Candidate text is unavailable")
        if row.Status in {"QUEUED", "PROOFREADING", "CHILD_SAFETY_SCANNING"}:
            raise HTTPException(status_code=409, detail="Workflow is already processing")
        rechecking_positions = (
            reason == "Review stored print with corrected text" and bool(row.UncertainWordIndices)
            and AdminAiWorkflowService.can_recheck_legacy_print(row)
        )
        AdminAiWorkflowService._archive_safety_result(row, now)
        if rechecking_positions:
            record = {**row.SafetyHistory[-1], "legacy_rewriter_indices": list(row.UncertainWordIndices)}
            row.SafetyHistory = [*row.SafetyHistory[:-1], record]
            row.UncertainWordIndices = []
        row.Status = "QUEUED"
        row.Stage = "CHILD_SAFETY_SCANNING"
        row.SafetyStatus = "STALE"
        row.SafetyInputHash = None
        row.Suitability = None
        row.Findings = []
        row.SafetyConfirmedAt = None
        row.SafetyConfirmedBy = None
        row.Attempts = 0
        row.ErrorCode = None
        row.RetryAfter = None
        row.WorkerId = None
        row.LeaseExpiresAt = None
        row.CompletedChunks = 0
        row.TotalChunks = 1
        row.ReviewEvents = list(row.ReviewEvents or []) + [{
            "event": "BOOK_LEVEL_SAFETY_RESCAN_QUEUED",
            "actor_id": str(actor_id),
            "reason": reason,
            "created_at": now.isoformat(),
        }]
        row.UpdatedAt = now

    async def decide_safety(
        self, actor_id: UUID, page_id: UUID, workflow_id: UUID,
        payload: AdminAiSafetyDecision,
    ) -> AdminAiWorkflowRead:
        await AdminOcrService(self.db).require_admin(actor_id)
        row = await self.repo.get(workflow_id, page_id=page_id, lock=True)
        if row is None:
            raise HTTPException(status_code=404, detail="AI workflow not found")
        if payload.expected_candidate_hash != row.CandidateHash:
            raise HTTPException(status_code=409, detail="Candidate changed; reload the safety review")
        if row.SafetyStatus not in {"PROVISIONAL", "CONFIRMED"} or row.SafetyInputHash != row.CandidateHash:
            raise HTTPException(status_code=409, detail="Safety scan is stale or incomplete")
        self.validate_safety_decision_reason(row, payload)
        if payload.confirmed and not await self._review_complete(row):
            raise HTTPException(status_code=409, detail="Chưa có kết quả AI đầy đủ cho trang này.")
        if payload.confirmed:
            row.SafetyStatus = "CONFIRMED"
            row.SafetyConfirmedAt = datetime.now(timezone.utc)
            row.SafetyConfirmedBy = actor_id
            event_name = "SAFETY_CONFIRMED"
        else:
            row.SafetyStatus = "PROVISIONAL"
            row.SafetyConfirmedAt = None
            row.SafetyConfirmedBy = None
            event_name = "SAFETY_CONFIRMATION_REVOKED"
        now = datetime.now(timezone.utc)
        row.ReviewEvents = list(row.ReviewEvents or []) + [{
            "event": event_name,
            "actor_id": str(actor_id),
            "candidate_hash": row.CandidateHash,
            "reason": payload.reason,
            "created_at": now.isoformat(),
        }]
        row.UpdatedAt = now
        await self.db.commit()
        await self.db.refresh(row)
        return await self._response(row)

    async def decide_image_safety(
        self,
        actor_id: UUID,
        page_id: UUID,
        workflow_id: UUID,
        payload: AdminAiImageSafetyDecision,
    ) -> AdminAiWorkflowRead:
        """Record explicit Admin visual review of the page image bound to its SHA-256."""
        await AdminOcrService(self.db).require_admin(actor_id)
        row = await self.repo.get(workflow_id, page_id=page_id, lock=True)
        if row is None:
            raise HTTPException(
                status_code=404,
                detail={
                    "code": "WORKFLOW_NOT_FOUND",
                    "message": "Không tìm thấy workflow AI cho trang này.",
                },
            )
        revision = await AdminOcrRepository(self.db).revision(
            page_id, row.PageRevisionId
        )
        revision_meta = (
            revision.ProcessingMeta
            if revision is not None and isinstance(revision.ProcessingMeta, dict)
            else {}
        )
        revision_sha = (
            str(revision_meta["source_image_sha256"])
            if isinstance(revision_meta.get("source_image_sha256"), str)
            and len(str(revision_meta.get("source_image_sha256"))) == 64
            else None
        )
        effective_sha = revision_sha or getattr(row, "SourceImageSha256", None)
        if (
            revision_sha is not None
            and getattr(row, "SourceImageSha256", None) is not None
            and row.SourceImageSha256 != revision_sha
        ):
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "IMAGE_REVISION_MISMATCH",
                    "message": "Ảnh trang đã thay đổi so với lúc chạy AI; hãy chạy lại quy trình cho ảnh mới.",
                },
            )
        if (
            payload.expected_image_sha256 is not None
            and effective_sha is not None
            and payload.expected_image_sha256 != effective_sha
        ):
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "IMAGE_REVISION_MISMATCH",
                    "message": "Ảnh trang đã thay đổi; hãy tải lại trang trước khi xác nhận an toàn ảnh.",
                },
            )
        if payload.status == "ADMIN_CONFIRMED_SAFE" and not await self._review_complete(row):
            raise HTTPException(
                status_code=409,
                detail={"code": "IMAGE_SAFETY_UNASSESSED",
                        "message": "Cần AI kiểm tra đầy đủ ảnh và chữ trước khi xác nhận."},
            )
        if payload.status == "ADMIN_FLAGGED_UNSAFE" and not payload.reason:
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "IMAGE_SAFETY_REASON_REQUIRED",
                    "message": "Hãy ghi rõ lý do khi đánh dấu ảnh trang không phù hợp với trẻ em.",
                },
            )
        now = datetime.now(timezone.utc)
        row.SourceImageSha256 = effective_sha
        row.ImageSafetyStatus = payload.status
        row.ImageSafetyReviewedAt = now
        row.ImageSafetyReviewedBy = actor_id
        row.ImageSafetyImageSha256 = effective_sha
        row.ImageSafetyReason = payload.reason
        if payload.status == "ADMIN_FLAGGED_UNSAFE":
            row.OcrApprovedAt = None
            row.OcrApprovedBy = None
        row.ReviewEvents = list(row.ReviewEvents or []) + [{
            "event": "IMAGE_SAFETY_REVIEWED",
            "actor_id": str(actor_id),
            "image_safety_status": payload.status,
            "image_sha256": effective_sha,
            "reason": payload.reason,
            "created_at": now.isoformat(),
        }]
        row.UpdatedAt = now
        await self.db.commit()
        await self.db.refresh(row)
        return await self._response(row)
