from __future__ import annotations

import asyncio
import logging
import os
import re
import time
import unicodedata
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import select

from app.database.session import AsyncSessionLocal
from app.diagnostic_logging import log_diagnostic
from app.models import AdminAiWorkflow, Book, BookPage
from app.services.ocr_ai.review_mode import (
    PROOFREAD_PROMPT_VERSION, final_text_only, image_status, preserve_draft_text,
)
from app.services.ocr_ai.page_review import (
    PageDecision, book_context, complete_text_report, current_admin_review, original_ocr_warning, review_page,
)
from app.services.storage_service import download_object
from app.repositories.admin_ai_workflow_repository import (
    DEFAULT_ADMIN_WORKFLOW_MAX_ATTEMPTS as MAX_ATTEMPTS,
    MAX_ADMIN_WORKFLOW_QUOTA_ATTEMPTS as MAX_QUOTA_CIRCUIT_ATTEMPTS,
    AdminAiWorkflowRepository,
    effective_admin_workflow_max_attempts as _effective_max_attempts,
)
from app.repositories.book_content_quality_repository import BookContentQualityRepository
from app.services.admin_ocr_service import AdminOcrService, PreparedLocalOcrCorrection
from app.services.ai_capability_router import get_shared_ai_circuit_breaker
from app.services.book_content_quality_service import BookContentQualityService
from app.services.ocr_ai.child_safety import (
    NON_RETRYABLE_SAFETY_ERRORS,
    ChildSafetyError,
    build_child_safety_orchestrator,
    content_hash,
    normalize_safety_text,
)
from app.services.ocr_ai.config import OcrCorrectionConfig
from app.services.ocr_ai.admin_review_timing import (
    measure_admin_review_stage, record_admin_review_timing,
)
from app.services.ocr_ai.admin_review_retry import (
    CHECKPOINT_KEY, SOURCE_OUTAGE, can_attach_checkpoint, discard_checkpoint_history, event_history_digest,
    make_checkpoint, provider_evidence_present, public_review_history, recover_checkpoint,
    row_binding as retry_row_binding,
)
from app.services.ocr_ai.exceptions import OcrConfigurationError, OcrOrchestrationError
from app.services.worker_telemetry import (
    persist_worker_heartbeat_with_factory,
    record_worker_error,
    record_worker_success,
)


logger = logging.getLogger(__name__)
POLL_SECONDS = 2
LEASE_SECONDS = 1200
DEFAULT_MAX_CONCURRENT_JOBS = 2
CHILD_SAFETY_PROMPT_VERSION = "viread-child-safety-v2"


def _timing_fields(snapshot: dict[str, object]) -> dict[str, object]:
    return {
        "workflow_id": snapshot.get("id"),
        "attempt": snapshot.get("attempts"),
        "mode": "TEXT_ONLY" if final_text_only() else "FULL_IMAGE",
    }


def _compute_retry_delay_seconds(attempts: int) -> float:
    cb_cooldown = 0.0
    try:
        cb_cooldown = float(get_shared_ai_circuit_breaker().max_cloud_cooldown_seconds())
    except Exception:
        cb_cooldown = 0.0
    exp_backoff = 35.0 * (2 ** max(0, attempts - 1))
    raw_delay = max(cb_cooldown + 5.0, exp_backoff)
    return max(35.0, min(600.0, raw_delay))


def _owns_active_claim(row: AdminAiWorkflow, worker_id: str, now: datetime) -> bool:
    return bool(
        row.WorkerId == worker_id
        and row.LeaseExpiresAt is not None
        and row.LeaseExpiresAt > now
    )


def _configured_enabled() -> bool:
    return os.getenv("ADMIN_AI_WORKFLOW_WORKER_ENABLED", "true").strip().lower() not in {
        "0", "false", "no", "off",
    }


def _token_corrections(original: str, proposed: str) -> list[dict[str, object]]:
    source = list(re.finditer(r"\S+", original, flags=re.UNICODE))
    target = list(re.finditer(r"\S+", proposed, flags=re.UNICODE))
    if len(source) != len(target):
        return []
    corrections: list[dict[str, object]] = []
    for index, (left, right) in enumerate(zip(source, target, strict=True)):
        before = unicodedata.normalize("NFC", left.group(0))
        after = unicodedata.normalize("NFC", right.group(0))
        if before == after:
            continue
        corrections.append({
            "word_index": index,
            "original": before,
            "proposed": after,
            "original_start": left.start(),
            "original_end": left.end(),
            "suggested_start": right.start(),
            "suggested_end": right.end(),
            "original_excerpt": original[max(0, left.start() - 40):min(len(original), left.end() + 40)],
            "suggested_excerpt": proposed[max(0, right.start() - 40):min(len(proposed), right.end() + 40)],
            "correction_type": "OCR_OR_SPELLING",
            "explanation": "Đề xuất proofreading cần Admin đối chiếu với ảnh và ngữ cảnh.",
            "decision": "PENDING_ADMIN",
        })
    return corrections


async def _load(workflow_id: UUID) -> dict[str, object] | None:
    async with AsyncSessionLocal() as session:
        row = await session.scalar(
            select(AdminAiWorkflow).where(AdminAiWorkflow.Id == workflow_id)
        )
        if row is None:
            return None
        book = await session.get(Book, row.BookId)
        if book is None or book.IsDeleted or book.VisibilityScope != "CATALOG":
            return None
        snapshot = {
            "image_sha256": row.SourceImageSha256,
            "book_context": book_context(book.Title, book.Author),
            "image_flagged": row.ImageSafetyStatus == "ADMIN_FLAGGED_UNSAFE",
            "id": row.Id,
            "book_id": row.BookId,
            "page_id": row.PageId,
            "revision_id": row.PageRevisionId,
            "input_text": row.InputText,
            "admin_edited": bool(row.AdminInputHash and row.OriginalOcrHash
                                 and row.AdminInputHash != row.OriginalOcrHash),
            "input_words": list(row.InputWords or []),
            "image_path": row.ImagePath,
            "stage": row.Stage,
            "total_chunks": row.TotalChunks,
            "candidate_text": row.CandidateText,
            "candidate_hash": row.CandidateHash,
            "safety_input_hash": row.SafetyInputHash,
            "safety_status": row.SafetyStatus,
            "worker_id": row.WorkerId,
            "attempts": row.Attempts,
            "provider_events": list(row.ProviderEvents or []),
            "review_events": list(row.ReviewEvents or []),
            "legacy_review_reason": (row.SafetyMetadata or {}).get("page_review_reason"),
        }
        if row.Stage == "CHILD_SAFETY_SCANNING":
            binding = retry_row_binding(row)
            events = snapshot["review_events"]
            if (binding is not None and events and isinstance(events[-1], dict)
                    and CHECKPOINT_KEY in events[-1]):
                # A sibling workflow may have flagged this source since the
                # previous attempt. Do not reuse evidence if the flag cannot
                # be checked; existing publication gates remain independent.
                try:
                    held = await AdminAiWorkflowRepository(session).image_is_held(
                        row.PageRevisionId, row.SourceImageSha256,
                    )
                    if held is not False:
                        binding = None
                except Exception:
                    binding = None
            snapshot["retry_row_binding"] = binding
            snapshot["retry_events_sha256"] = event_history_digest(events)
        return snapshot


async def _review_snapshot(
    snapshot: dict[str, object], text: str, report: dict[str, object],
) -> PageDecision:
    """The session which loaded this immutable snapshot is closed before I/O."""
    if not complete_text_report(report, text):
        raise ChildSafetyError("INCOMPLETE_TEXT_CHECK", [])
    if report.get("suitability") != "SUITABLE" or report.get("findings") != []:
        return PageDecision("REVIEW_REQUIRED", "CHECK_CONTENT")
    if snapshot.get("image_flagged"):
        return PageDecision("REVIEW_REQUIRED", "CHECK_IMAGE")
    path, sha, context = (
        snapshot.get("image_path"), snapshot.get("image_sha256"), snapshot.get("book_context"),
    )
    if not path or not sha or not context:
        return PageDecision("REVIEW_REQUIRED", "MISSING_SOURCE")
    timing = _timing_fields(snapshot)
    try:
        with measure_admin_review_stage(logger, "source_download", **timing):
            image = await asyncio.to_thread(download_object, str(path))
    except Exception as exc:
        raise ChildSafetyError("PAGE_IMAGE_UNAVAILABLE", []) from exc
    request = dict(image_bytes=image, expected_sha256=str(sha), text=text, context=str(context),
                   text_report=report, private=False, admin_correction=True)
    with measure_admin_review_stage(logger, "final_review", **timing) as measured:
        decision = await review_page(**request)
        measured.outcome = ("passed" if decision.approved else
                            "unavailable" if decision.status == "UNAVAILABLE" else "held")
    # Re-read only an unresolved OCR disagreement, never an unsafe judgement
    # or a substantive difference. The image and all checks stay identical.
    if (decision.status == "REVIEW_REQUIRED" and decision.reason == "READERS_DISAGREE"
            and not snapshot.get("legacy_review_reason")):
        with measure_admin_review_stage(logger, "final_review_repeat", **timing) as measured:
            repeated = await review_page(**request)
            measured.outcome = ("passed" if repeated.approved else
                                "unavailable" if repeated.status == "UNAVAILABLE" else "held")
        if repeated.status != "UNAVAILABLE":
            decision = repeated
    if decision.status == "UNAVAILABLE":
        raise ChildSafetyError(decision.reason, [])
    return decision


def _review_metadata(
    row: AdminAiWorkflow, snapshot: dict[str, object], decision: PageDecision | None,
) -> dict[str, object]:
    if decision is None:
        return {}
    if (
        not snapshot.get("image_sha256")
        or row.SourceImageSha256 != snapshot.get("image_sha256")
        or row.ImagePath != snapshot.get("image_path")
        or row.ImageSafetyStatus == "ADMIN_FLAGGED_UNSAFE"
        # Legacy positions may block approval, but must never obscure a new
        # spelling or safety finding on the final text.
        or (row.UncertainWordIndices != [] and (
            decision.approved or decision.reason not in {"CHECK_CONTENT", "CHECK_IMAGE", "CHECK_SPELLING"}
        ))
    ):
        return {"page_review_status": "REVIEW_REQUIRED", "page_review_reason": "CHECK_SOURCE"}
    if not decision.approved:
        # A fresh disagreement must not be mistaken for a historical OCR-only
        # hold when the administrator opens the book or reruns the batch.
        held = {
            "page_review_status": decision.status,
            "page_review_reason": decision.reason,
            **({} if final_text_only() else {"full_page_review_attempted": True}),
        }
        if decision.reason in {"READERS_DISAGREE", "PRINT_DIFFERS", "CHECK_DETAIL_TEXT"}:
            held["readers_rechecked"] = True
        context = snapshot.get("book_context")
        if isinstance(context, str) and context:
            held["page_review_context_sha256"] = content_hash(context)
        return held
    return {
        "page_review": decision.receipt, "page_review_status": "APPROVED",
        "image_safety_status": image_status(decision.receipt),
    }


async def _promote_reviewed(snapshot: dict[str, object]) -> None:
    from app.services.admin_ocr_batch_service import AdminOcrBatchService

    try:
        with measure_admin_review_stage(logger, "promotion", **_timing_fields(snapshot)) as measured:
            async with AsyncSessionLocal() as session:
                promoted = await AdminOcrBatchService(session).verify_reviewed_page(
                    book_id=snapshot["book_id"], page_id=snapshot["page_id"],
                    revision_id=snapshot["revision_id"], workflow_id=snapshot["id"],
                )
                measured.outcome = "passed" if promoted is True else "held"
    except Exception as exc:
        log_diagnostic(
            logger, logging.WARNING, event="admin_page_promotion_held",
            stage="page_review", workflow_id=str(snapshot["id"]),
            error_code=type(exc).__name__.upper(),
        )


async def _progress_loop(
    workflow_id: UUID,
    worker_id: str,
    queue: asyncio.Queue[tuple[int, int] | None],
) -> None:
    latest = (0, 1)
    while True:
        try:
            update = await asyncio.wait_for(queue.get(), timeout=30)
        except TimeoutError:
            update = None
        if update == (-1, -1):
            return
        if update is not None:
            latest = update
        try:
            async with AsyncSessionLocal() as session:
                updated = await AdminAiWorkflowRepository(session).update_progress(
                    workflow_id, worker_id, latest[0], latest[1], lease_seconds=LEASE_SECONDS
                )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log_diagnostic(
                logger,
                logging.WARNING,
                event="admin_ai_workflow_progress_heartbeat_failed",
                stage="heartbeat",
                workflow_id=str(workflow_id),
                error_code=type(exc).__name__.upper(),
            )
            continue
        if not updated:
            return
        # A timeout is a lease heartbeat; non-empty updates persist real chunk progress.


async def _run_proofreading(snapshot: dict[str, object], worker_id: str) -> None:
    workflow_id = snapshot["id"]
    input_text = str(snapshot["input_text"])
    words = snapshot["input_words"]
    assert isinstance(words, list)
    try:
        config = OcrCorrectionConfig.from_environment()
    except OcrConfigurationError as exc:
        raise OcrOrchestrationError("INVALID_AI_CONFIGURATION") from exc
    word_boxes = [tuple(word["bbox"]) for word in words if isinstance(word, dict)]
    if len(word_boxes) != len(words):
        raise OcrOrchestrationError("INVALID_WORKFLOW_WORDS")
    prepared = PreparedLocalOcrCorrection(
        config=config,
        draft_text=input_text,
        image_path=str(snapshot["image_path"]),
        word_boxes=tuple(word_boxes),
        total_chunks=int(snapshot["total_chunks"]),
    )
    progress_queue: asyncio.Queue[tuple[int, int] | None] = asyncio.Queue()
    progress_queue.put_nowait((0, prepared.total_chunks))
    events: list[dict[str, object]] = []
    uncertain_indices: set[int] = set()

    def on_progress(completed: int, total: int) -> None:
        progress_queue.put_nowait((completed, total))

    def on_provider_event(event: dict[str, object]) -> None:
        # Provider events contain identifiers and timings only, never OCR text or keys.
        if event.get("status") != "started":
            events.append(event)

    def on_uncertain_tokens(_chunk_id: int, indices: tuple[int, ...]) -> None:
        uncertain_indices.update(indices)

    heartbeat = asyncio.create_task(_progress_loop(workflow_id, worker_id, progress_queue))
    input_hash = content_hash(input_text)
    safety_snapshot = normalize_safety_text(input_text)
    retry_events = snapshot.get("review_events")
    latest_review_event = (
        retry_events[-1]
        if isinstance(retry_events, list) and retry_events
        else None
    )
    check_final_text = preserve_draft_text() or snapshot.get("admin_edited") is True
    proofread_retry_only = bool(
        not check_final_text and isinstance(latest_review_event, dict)
        and latest_review_event.get("event") == "WORKFLOW_STAGE_RETRY_QUEUED"
        and latest_review_event.get("stage") == "PROOFREADING"
    )

    async def scan_original_text() -> tuple[dict[str, object] | None, Exception | None]:
        safety_started_at = time.perf_counter()
        try:
            # Completion means the provider returned; evidence is evaluated by
            # the existing gate below rather than inferred by telemetry.
            with measure_admin_review_stage(logger, "text_safety", **_timing_fields(snapshot)):
                value = await build_child_safety_orchestrator().analyze(safety_snapshot)
            value["_processing_time_ms"] = max(
                0, int((time.perf_counter() - safety_started_at) * 1000)
            )
            return value, None
        except OcrConfigurationError as exc:
            return None, ChildSafetyError("INVALID_AI_CONFIGURATION", [])
        except Exception as exc:
            return None, exc

    # Never regenerate an administrator's correction. Review its exact final text,
    # the original image and the independent print evidence, also on retries.
    safety_task = (
        None
        if proofread_retry_only
        else asyncio.create_task(scan_original_text())
    )
    corrected: str | None = None
    proofread_error: Exception | None = None
    safety_result: dict[str, object] | None = None
    safety_error: Exception | None = None
    decision: PageDecision | None = None
    proofread_started_at = time.perf_counter()
    proofread_duration_ms = 0
    try:
        if check_final_text:
            corrected = safety_snapshot
            record_admin_review_timing(
                logger, "proofread_model", 0, outcome="skipped", **_timing_fields(snapshot),
            )
        else:
            try:
                with measure_admin_review_stage(logger, "proofread_model", **_timing_fields(snapshot)):
                    corrected = normalize_safety_text(await AdminOcrService.run_prepared_ai_correction(
                        prepared,
                        on_progress=on_progress,
                        on_provider_event=on_provider_event,
                        on_uncertain_tokens=on_uncertain_tokens,
                    ))
            except Exception as exc:
                proofread_error = exc
        proofread_duration_ms = max(
            0, int((time.perf_counter() - proofread_started_at) * 1000)
        )
        if safety_task is not None:
            safety_result, safety_error = await safety_task
            if safety_result is not None:
                try:
                    if not complete_text_report(safety_result, safety_snapshot):
                        raise ChildSafetyError("INCOMPLETE_TEXT_CHECK", [])
                    if corrected is not None and content_hash(corrected) == input_hash:
                        review_start = time.perf_counter()
                        decision = await _review_snapshot(snapshot, corrected, safety_result)
                        if check_final_text:
                            proofread_duration_ms = max(0, int((time.perf_counter() - review_start) * 1000))
                except ChildSafetyError as exc:
                    safety_result, safety_error = None, exc
    except asyncio.CancelledError:
        if safety_task is not None and not safety_task.done():
            safety_task.cancel()
            await asyncio.gather(safety_task, return_exceptions=True)
        raise
    finally:
        progress_queue.put_nowait((-1, -1))
        await asyncio.gather(heartbeat, return_exceptions=True)
    # If both tasks failed, a safety hold outranks a retryable proofreading
    # outage. Otherwise the queue would silently ask for the verdict again.
    terminal_safety = (
        isinstance(safety_error, ChildSafetyError) and safety_error.code in NON_RETRYABLE_SAFETY_ERRORS
    )
    corrected_hash = content_hash(corrected) if corrected is not None else None
    run_metadata: dict[str, object] | None = None
    if corrected is not None:
        run_metadata = {
            "run_id": str(workflow_id),
            "input_text_hash": input_hash,
            "corrected_text_hash": corrected_hash,
            "prompt_version": PROOFREAD_PROMPT_VERSION,
            "processing_time_ms": proofread_duration_ms,
            "status": "SUCCEEDED",
        }
        if check_final_text:
            if not decision or not decision.approved:
                run_metadata["status"] = "REVIEW_REQUIRED" if decision else "PENDING"
    async with AsyncSessionLocal() as session:
        row = await AdminAiWorkflowRepository(session).get(workflow_id, lock=True)
        now = datetime.now(timezone.utc)
        if row is None or not _owns_active_claim(row, worker_id, now):
            await session.rollback()
            return
        if corrected is not None and corrected_hash is not None and run_metadata is not None:
            row.ProofreadText = corrected
            row.ProofreadOutputHash = corrected_hash
            row.CorrectionSuggestions = _token_corrections(input_text, corrected)
            row.UncertainWordIndices = sorted(uncertain_indices)
            row.ProofreadMetadata = run_metadata
            row.CandidateText = corrected
            row.CandidateHash = corrected_hash
            row.CandidateVersion = max(1, row.CandidateVersion + 1)
            row.CandidateHistory = list(row.CandidateHistory or []) + [{
                "version": row.CandidateVersion,
                "text": corrected,
                "content_hash": corrected_hash,
                "changed_at": now.isoformat(),
                "changed_by": "AI_PROOFREADING",
            }]
        if safety_result is not None:
            chunks_total = int(safety_result["chunks_total"])
            chunks_completed = int(safety_result["chunks_completed"])
            all_chunks_completed = safety_result["all_chunks_completed"] is True
            row.SafetyInputHash = input_hash
            row.Suitability = str(safety_result["suitability"])
            row.Findings = list(safety_result["findings"])
            row.SafetyStatus = "PROVISIONAL"
            row.SafetyMetadata = {
                "scan_id": str(uuid4()),
                "content_hash": input_hash,
                "target": "GRADE_1_TO_5",
                "prompt_version": CHILD_SAFETY_PROMPT_VERSION,
                "processing_time_ms": safety_result.get("_processing_time_ms"),
                "status": "PROVISIONAL",
                "input_version": "ORIGINAL_OCR",
                "chunks_total": chunks_total,
                "chunks_completed": chunks_completed,
                "all_chunks_completed": all_chunks_completed,
                "text_safety_status": str(safety_result.get("text_safety_status") or "PROVISIONAL"),
                "image_safety_status": str(
                    safety_result.get("image_safety_status") or "UNASSESSED_NO_VISION_MODEL"
                ),
                **_review_metadata(row, snapshot, decision),
            }
            row.ProviderEvents = list(row.ProviderEvents or []) + list(safety_result["provider_events"])
        elif safety_error is not None:
            row.SafetyStatus = "FAILED"
        row.ProviderEvents = list(row.ProviderEvents or []) + events
        row.UpdatedAt = now
        if proofread_error is not None:
            row.ProofreadMetadata = {
                **dict(row.ProofreadMetadata or {}),
                "input_text_hash": input_hash,
                "status": "FAILED",
                "error_code": getattr(proofread_error, "code", None) or type(proofread_error).__name__.upper(),
            }
            if safety_result is not None and (
                safety_result.get("suitability") != "SUITABLE" or safety_result.get("findings") != []
            ):
                # Persist the veto and release the lease in the same commit.
                # A proofreading timeout must not requeue and overwrite it.
                row.Stage = "CHILD_SAFETY_SCANNING"
                row.Status = row.SafetyStatus = "FAILED"
                row.ErrorCode = "PROVIDER_SAFETY_HOLD"
                row.SafetyMetadata = {
                    **row.SafetyMetadata, "status": "FAILED",
                    "page_review_status": "REVIEW_REQUIRED", "page_review_reason": "CHECK_CONTENT",
                }
                row.WorkerId = row.LeaseExpiresAt = row.RetryAfter = None
                row.ReviewEvents = list(row.ReviewEvents or []) + [{
                    "event": "WORKFLOW_STAGE_FAILED", "actor_id": "SYSTEM",
                    "stage": row.Stage, "error_code": row.ErrorCode,
                    "attempt": row.Attempts, "created_at": now.isoformat(),
                }]
                await session.commit()
                return
            row.Stage = "CHILD_SAFETY_SCANNING" if terminal_safety else "PROOFREADING"
            row.Status = row.Stage
            await session.commit()
        elif safety_error is not None:
            row.Stage = "CHILD_SAFETY_SCANNING"
            row.Status = "CHILD_SAFETY_SCANNING"
            await session.commit()
        elif corrected_hash != input_hash:
            if row.SafetyInputHash or row.Findings:
                safety_history = list(row.SafetyHistory or [])
                safety_history.append({
                    "scan_id": (row.SafetyMetadata or {}).get("scan_id"),
                    "content_hash": row.SafetyInputHash,
                    "status": row.SafetyStatus,
                    "suitability": row.Suitability,
                    "findings": list(row.Findings or []),
                    "metadata": dict(row.SafetyMetadata or {}),
                    "archived_at": now.isoformat(),
                    "reason": "PROOFREADING_CHANGED_CONTENT_HASH",
                })
                row.SafetyHistory = safety_history
            row.Stage = "CHILD_SAFETY_SCANNING"
            row.Status = "QUEUED"
            row.SafetyStatus = "STALE"
            row.SafetyInputHash = None
            row.Suitability = None
            row.Findings = []
            if proofread_retry_only:
                # Retrying Proofreading does not silently invoke Child Safety.
                # The new candidate is explicitly left stale for a separate Safety retry.
                row.Stage = "READY_FOR_ADMIN_REVIEW"
                row.Status = "READY_FOR_ADMIN_REVIEW"
                row.WorkerId = None
                row.LeaseExpiresAt = None
                row.RetryAfter = None
                row.CompletedChunks = 1
                row.TotalChunks = 1
                row.Attempts = 0
                row.ErrorCode = None
                await session.commit()
                return
            row.WorkerId = None
            row.LeaseExpiresAt = None
            row.RetryAfter = None
            row.CompletedChunks = 0
            row.TotalChunks = 1
            row.Attempts = 0
            row.ErrorCode = None
            await session.commit()
            return
        else:
            row.Stage = "READY_FOR_ADMIN_REVIEW"
            row.Status = "READY_FOR_ADMIN_REVIEW"
            row.WorkerId = None
            row.LeaseExpiresAt = None
            row.RetryAfter = None
            row.CompletedChunks = int(safety_result["chunks_completed"]) if safety_result else 0
            row.TotalChunks = int(safety_result["chunks_total"]) if safety_result else 1
            row.Attempts = 0
            row.ErrorCode = None
        await session.commit()

    if decision and decision.approved and not uncertain_indices and not proofread_error:
        await _promote_reviewed(snapshot)

    if proofread_error is not None and not terminal_safety:
        error_code = getattr(proofread_error, "code", None) or type(proofread_error).__name__.upper()
        await _fail(
            workflow_id,
            worker_id,
            "PROOFREADING",
            str(error_code),
            list(getattr(proofread_error, "provider_events", []) or []),
        )
    elif safety_error is not None:
        error_code = getattr(safety_error, "code", None) or type(safety_error).__name__.upper()
        await _fail(
            workflow_id,
            worker_id,
            "CHILD_SAFETY_SCANNING",
            str(error_code),
            list(getattr(safety_error, "provider_events", []) or []),
            reviewed_hash=input_hash,
        )


async def _run_safety(snapshot: dict[str, object], worker_id: str) -> None:
    workflow_id = snapshot["id"]
    candidate = normalize_safety_text(str(snapshot["candidate_text"] or ""))
    expected_hash = content_hash(candidate)
    started = datetime.now(timezone.utc)
    progress_queue: asyncio.Queue[tuple[int, int] | None] = asyncio.Queue()
    heartbeat = asyncio.create_task(
        _progress_loop(workflow_id, worker_id, progress_queue)
    )
    checkpoint = None
    source_error = None
    reused = False
    try:
        try:
            orchestrator = build_child_safety_orchestrator()
            result = recover_checkpoint(
                snapshot, candidate, orchestrator, now=datetime.now(timezone.utc),
                prompt_version=CHILD_SAFETY_PROMPT_VERSION,
            )
            reused = result is not None
            if reused:
                record_admin_review_timing(
                    logger, "text_safety", 0, outcome="reused", **_timing_fields(snapshot),
                )
            else:
                with measure_admin_review_stage(logger, "text_safety", **_timing_fields(snapshot)):
                    result = await orchestrator.analyze(candidate)
            checked_at = datetime.now(timezone.utc)
            try:
                decision = await _review_snapshot(snapshot, candidate, result)
            except ChildSafetyError as exc:
                # Only a source-download failure before any final review may
                # carry the exact completed independent text stage forward.
                # An already reused checkpoint is never renewed.
                if not reused and exc.code == SOURCE_OUTAGE and exc.provider_events == []:
                    checkpoint = make_checkpoint(
                        snapshot, candidate, orchestrator, result, checked_at=checked_at,
                        prompt_version=CHILD_SAFETY_PROMPT_VERSION,
                    )
                if checkpoint is None:
                    raise
                source_error = exc
        except OcrConfigurationError as exc:
            raise ChildSafetyError("INVALID_AI_CONFIGURATION", []) from exc
    finally:
        progress_queue.put_nowait((-1, -1))
        await asyncio.gather(heartbeat, return_exceptions=True)
    if source_error is not None:
        await _fail(workflow_id, worker_id, "CHILD_SAFETY_SCANNING", source_error.code,
                    source_error.provider_events, reviewed_hash=expected_hash, retry_checkpoint=checkpoint)
        return
    async with AsyncSessionLocal() as session:
        row = await AdminAiWorkflowRepository(session).get(workflow_id, lock=True)
        now = datetime.now(timezone.utc)
        if row is None or not _owns_active_claim(row, worker_id, now):
            await session.rollback()
            return
        if reused:
            # An exact cached stage must remain bound until this transaction.
            # The normal publication transaction still independently checks
            # the latest edition and all sibling safety objections.
            current_book = await session.get(Book, row.BookId)
            source_held = await AdminAiWorkflowRepository(session).image_is_held(
                row.PageRevisionId, row.SourceImageSha256,
            )
            if (source_held is not False or retry_row_binding(row) != snapshot.get("retry_row_binding")
                    or event_history_digest(row.ReviewEvents) != snapshot.get("retry_events_sha256")
                    or not provider_evidence_present(row.ProviderEvents, result)
                    or recover_checkpoint(
                        snapshot, candidate, orchestrator, now=now,
                        prompt_version=CHILD_SAFETY_PROMPT_VERSION,
                    ) is None
                    or current_book is None or current_book.IsDeleted
                    or current_book.VisibilityScope != "CATALOG"
                    or book_context(current_book.Title, current_book.Author) != snapshot.get("book_context")):
                row.Status = "QUEUED"
                row.Stage = "CHILD_SAFETY_SCANNING"
                row.WorkerId = None
                row.LeaseExpiresAt = None
                row.ReviewEvents = public_review_history(row.ReviewEvents) + [{
                    "event": "WORKFLOW_RETRY_EVIDENCE_INVALIDATED", "actor_id": "SYSTEM",
                    "created_at": now.isoformat(),
                }]
                row.UpdatedAt = now
                await session.commit()
                return
        if row.CandidateHash != expected_hash:
            # Candidate changed during inference. Discard this scan completely;
            # the editor update has already queued a scan for the new hash.
            row.SafetyStatus = "STALE"
            row.Status = "QUEUED"
            row.Stage = "CHILD_SAFETY_SCANNING"
            row.WorkerId = None
            row.LeaseExpiresAt = None
            discard_checkpoint_history(row)
            row.UpdatedAt = datetime.now(timezone.utc)
            await session.commit()
            return
        now = datetime.now(timezone.utc)
        chunks_total = int(result["chunks_total"])
        chunks_completed = int(result["chunks_completed"])
        all_chunks_completed = result["all_chunks_completed"] is True
        # Preserve the original determination even when the corrected text
        # and the image passed. Never attach the clean receipt in this case.
        if original_ocr_warning(row) and decision.reason != "CHECK_IMAGE":
            decision = PageDecision("REVIEW_REQUIRED", "CHECK_CONTENT")
        # This stage also proofreads edits made after the original OCR pass.
        # Keep the proof tied to the exact candidate the model actually read.
        if (decision.approved and row.CandidateText == candidate
                and row.SourceImageSha256 == snapshot.get("image_sha256")
                and row.ImagePath == snapshot.get("image_path")
                and current_admin_review(
                    decision.receipt, text=candidate, image_sha256=row.SourceImageSha256,
                    context=str(snapshot.get("book_context") or ""),
                )):
            row.ProofreadText = candidate
            row.ProofreadOutputHash = expected_hash
            # Token positions from a previous transcription no longer describe
            # the final candidate that just passed both checks.
            row.UncertainWordIndices = []
            row.CorrectionSuggestions = []
            row.ProofreadMetadata = {
                **dict(row.ProofreadMetadata or {}), "input_text_hash": expected_hash,
                "corrected_text_hash": expected_hash, "prompt_version": PROOFREAD_PROMPT_VERSION,
                "status": "SUCCEEDED",
            }
        row.SafetyInputHash = expected_hash
        row.Suitability = result["suitability"]
        row.Findings = result["findings"]
        row.SafetyStatus = "PROVISIONAL"
        row.SafetyMetadata = {
            "scan_id": str(uuid4()),
            "content_hash": expected_hash,
            "target": "GRADE_1_TO_5",
            "prompt_version": CHILD_SAFETY_PROMPT_VERSION,
            "processing_time_ms": max(0, int((now - started).total_seconds() * 1000)),
            "status": "PROVISIONAL",
            "input_version": "PROOFREAD_CANDIDATE",
            "chunks_total": chunks_total,
            "chunks_completed": chunks_completed,
            "all_chunks_completed": all_chunks_completed,
            "text_safety_status": str(result.get("text_safety_status") or "PROVISIONAL"),
            "image_safety_status": str(
                result.get("image_safety_status") or "UNASSESSED_NO_VISION_MODEL"
            ),
            **_review_metadata(row, snapshot, decision),
        }
        if not reused:
            row.ProviderEvents = list(row.ProviderEvents or []) + list(result["provider_events"])
        # The provider evidence and original failure event are durable. The
        # internal reusable copy is no longer needed once the attempt resolves.
        discard_checkpoint_history(row)
        row.Status = "READY_FOR_ADMIN_REVIEW"
        row.Stage = "READY_FOR_ADMIN_REVIEW"
        row.CompletedChunks = chunks_completed
        row.TotalChunks = chunks_total
        row.Attempts = 0
        row.ErrorCode = None
        row.WorkerId = None
        row.LeaseExpiresAt = None
        row.RetryAfter = None
        row.UpdatedAt = now
        await session.commit()
    if decision.approved:
        await _promote_reviewed(snapshot)


async def _fail(
    workflow_id: UUID, worker_id: str, stage: str, error_code: str,
    provider_events: list[dict[str, object]] | None = None,
    *, reviewed_hash: str | None = None, retry_checkpoint: dict[str, object] | None = None,
) -> None:
    effective_max_attempts = _effective_max_attempts(error_code)
    retry_delay_seconds: float | None = None
    async with AsyncSessionLocal() as session:
        row = await AdminAiWorkflowRepository(session).get(workflow_id, lock=True)
        now = datetime.now(timezone.utc)
        if row is None or not _owns_active_claim(row, worker_id, now):
            await session.rollback()
            return
        attempts = int(row.Attempts or 1)
        row.ProviderEvents = list(row.ProviderEvents or []) + list(provider_events or [])
        previous_events = list(row.ReviewEvents or [])
        audit_events = public_review_history(previous_events)
        failure_event = {
            "event": "WORKFLOW_STAGE_FAILED",
            "actor_id": "SYSTEM",
            "stage": stage,
            "error_code": error_code[:80],
            "attempt": attempts,
            "created_at": now.isoformat(),
        }
        row.ErrorCode = error_code[:80]
        review_held = stage == "CHILD_SAFETY_SCANNING" and error_code in NON_RETRYABLE_SAFETY_ERRORS
        if not review_held and attempts < effective_max_attempts:
            retry_delay_seconds = _compute_retry_delay_seconds(attempts)
            row.Status = "QUEUED"
            row.RetryAfter = now + timedelta(seconds=retry_delay_seconds)
            audit_digest = event_history_digest(audit_events) if retry_checkpoint is not None else None
            if (stage == "CHILD_SAFETY_SCANNING" and error_code == SOURCE_OUTAGE and audit_digest
                    and can_attach_checkpoint(retry_checkpoint, row, previous_events,
                                              due_at=row.RetryAfter, attempt=attempts)):
                failure_event[CHECKPOINT_KEY] = {**retry_checkpoint, "prior_events_sha256": audit_digest}
                # Audit the actual independent provider calls once. A later
                # reuse verifies this exact suffix and cannot duplicate it.
                row.ProviderEvents = list(row.ProviderEvents or []) + list(retry_checkpoint["report"]["provider_events"])
        else:
            row.Status = "FAILED"
            row.RetryAfter = None
            if stage == "CHILD_SAFETY_SCANNING":
                row.SafetyStatus = "FAILED"
                if error_code == "PROVIDER_SAFETY_HOLD" and reviewed_hash:
                    # Preserve the veto for precisely the input that was checked,
                    # even when another task produced a different candidate.
                    row.SafetyInputHash = reviewed_hash
                    row.SafetyMetadata = {
                        "content_hash": reviewed_hash, "page_review_status": "REVIEW_REQUIRED",
                        "page_review_reason": "CHECK_CONTENT",
                    }
        # A failure supersedes all earlier internal checkpoints; retain the
        # ordinary failure history and provider events without duplicate proof.
        row.ReviewEvents = audit_events + [failure_event]
        row.Stage = stage
        row.WorkerId = None
        row.LeaseExpiresAt = None
        row.UpdatedAt = now
        await session.commit()
    if retry_delay_seconds is not None:
        record_admin_review_timing(
            logger, "retry_delay_scheduled", retry_delay_seconds * 1000,
            workflow_id=workflow_id, attempt=attempts, outcome="scheduled",
            mode="TEXT_ONLY" if final_text_only() else "FULL_IMAGE",
        )
        _schedule_delayed_admin_ai_wakeup(retry_delay_seconds)
    log_diagnostic(
        logger,
        logging.ERROR,
        event="admin_ai_workflow_stage_failed",
        workflow_id=str(workflow_id),
        stage=stage,
        attempt=attempts,
        terminal=retry_delay_seconds is None,
        error_code=error_code,
    )


async def _process(workflow_id: UUID, worker_id: str) -> None:
    stage = "UNKNOWN"
    reviewed_hash = None
    try:
        snapshot = await _load(workflow_id)
        if snapshot is None or snapshot.get("worker_id") != worker_id:
            return
        stage = str(snapshot["stage"])
        if stage == "PROOFREADING":
            await _run_proofreading(snapshot, worker_id)
        elif stage == "CHILD_SAFETY_SCANNING":
            reviewed_hash = content_hash(str(snapshot.get("candidate_text") or ""))
            await _run_safety(snapshot, worker_id)
        else:
            await _fail(workflow_id, worker_id, stage, "INVALID_WORKFLOW_STAGE")
    except asyncio.CancelledError:
        try:
            async with AsyncSessionLocal() as session:
                await AdminAiWorkflowRepository(session).release_claim(
                    workflow_id, worker_id
                )
        except Exception as exc:
            log_diagnostic(
                logger,
                logging.WARNING,
                event="admin_ai_workflow_claim_release_failed",
                workflow_id=str(workflow_id),
                stage=stage,
                error_code=type(exc).__name__.upper(),
            )
        raise
    except OcrOrchestrationError as exc:
        await _fail(workflow_id, worker_id, stage, exc.code)
    except ChildSafetyError as exc:
        await _fail(workflow_id, worker_id, stage, exc.code, exc.provider_events, reviewed_hash=reviewed_hash)
    except HTTPException as exc:
        await _fail(
            workflow_id, worker_id, stage,
            f"HTTP_{exc.status_code}",
        )
    except Exception as exc:
        if stage == "UNKNOWN":
            log_diagnostic(
                logger,
                logging.ERROR,
                event="admin_ai_workflow_load_failed",
                stage="workflow_load",
                workflow_id=str(workflow_id),
                error_code=type(exc).__name__.upper(),
            )
            try:
                async with AsyncSessionLocal() as session:
                    await AdminAiWorkflowRepository(session).release_claim(
                        workflow_id, worker_id
                    )
            except Exception as release_exc:
                log_diagnostic(
                    logger,
                    logging.WARNING,
                    event="admin_ai_workflow_claim_release_failed",
                    workflow_id=str(workflow_id),
                    stage=stage,
                    error_code=type(release_exc).__name__.upper(),
                )
            return
        await _fail(workflow_id, worker_id, stage, type(exc).__name__.upper())


def _reap_done_tasks(tasks: set[asyncio.Task[None]]) -> set[asyncio.Task[None]]:
    remaining: set[asyncio.Task[None]] = set()
    for task in tasks:
        if not task.done():
            remaining.add(task)
            continue
        if task.cancelled():
            continue
        exc = task.exception()
        if exc is not None:
            record_worker_error("admin_ai_workflow", exc)
            log_diagnostic(
                logger,
                logging.ERROR,
                event="admin_ai_workflow_task_failed",
                stage="worker_loop",
                task_name=task.get_name(),
                error_code=type(exc).__name__.upper(),
            )
    return remaining


_EVENT_WORKFLOW_TASKS: set[asyncio.Task[None]] = set()
_EVENT_WORKFLOW_SEMAPHORES: dict[int, asyncio.Semaphore] = {}
_DELAYED_WAKEUP_HANDLES: dict[int, tuple[float, asyncio.TimerHandle]] = {}


def _cancel_delayed_admin_ai_wakeup(loop_id: int | None = None) -> None:
    if loop_id is None:
        for key in list(_DELAYED_WAKEUP_HANDLES.keys()):
            item = _DELAYED_WAKEUP_HANDLES.pop(key, None)
            if item is not None:
                item[1].cancel()
        return
    item = _DELAYED_WAKEUP_HANDLES.pop(loop_id, None)
    if item is not None:
        item[1].cancel()


def _schedule_delayed_admin_ai_wakeup(
    delay_seconds: float,
    *,
    force: bool = False,
) -> asyncio.TimerHandle | None:
    """Arm one coalesced delayed wake-up timer so deferred workflows auto-resume after RetryAfter."""
    from app.database.config import APP_ENVIRONMENT
    from app.services.ocr_inference_job_service import is_heavy_workers_disabled

    if not force:
        app_env = (os.getenv("APP_ENVIRONMENT") or APP_ENVIRONMENT or "").strip().lower()
        if app_env == "test" or not is_heavy_workers_disabled() or not _configured_enabled():
            return None
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return None
    clamped_delay = max(0.05, float(delay_seconds))
    fire_at = time.monotonic() + clamped_delay
    loop_id = id(loop)
    existing = _DELAYED_WAKEUP_HANDLES.get(loop_id)
    if existing is not None:
        existing_fire_at, existing_handle = existing
        if not existing_handle.cancelled() and existing_fire_at <= fire_at:
            return existing_handle
        existing_handle.cancel()

    def _on_timer() -> None:
        current_entry = _DELAYED_WAKEUP_HANDLES.get(loop_id)
        if current_entry is not None and current_entry[1] is handle:
            _DELAYED_WAKEUP_HANDLES.pop(loop_id, None)
        schedule_admin_ai_workflow(force=force, source="retry_wakeup")

    handle = loop.call_later(clamped_delay, _on_timer)
    _DELAYED_WAKEUP_HANDLES[loop_id] = (fire_at, handle)
    return handle


def _event_workflow_semaphore() -> asyncio.Semaphore:
    loop_id = id(asyncio.get_running_loop())
    sem = _EVENT_WORKFLOW_SEMAPHORES.get(loop_id)
    if sem is None:
        sem = asyncio.Semaphore(1)
        _EVENT_WORKFLOW_SEMAPHORES[loop_id] = sem
    return sem


async def run_once(
    *,
    worker_id: str | None = None,
    source: str = "event",
    execution_mode: str = "on_demand",
    session_factory: object | None = None,
    repository_cls: object | None = None,
    persist_heartbeat: bool = True,
) -> bool:
    """Claim and execute one queued AdminAiWorkflow stage (zero heavy ML imports)."""
    if not _configured_enabled():
        return False
    effective_worker = worker_id or f"admin-ai-event-{uuid4()}"
    eff_session_factory = session_factory or AsyncSessionLocal
    eff_repo_cls = repository_cls or AdminAiWorkflowRepository
    try:
        async with eff_session_factory() as session:  # type: ignore[operator]
            workflow_id = await eff_repo_cls(session).claim_next(  # type: ignore[operator]
                effective_worker, lease_seconds=LEASE_SECONDS
            )
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        record_worker_error("admin_ai_workflow", exc)
        if persist_heartbeat:
            await persist_worker_heartbeat_with_factory(
                eff_session_factory,
                "admin_ai_workflow",
                execution_mode=execution_mode,
                ok=False,
                items_processed=0,
                source=source,
                error_code=type(exc).__name__,
            )
        log_diagnostic(
            logger,
            logging.ERROR,
            event="admin_ai_workflow_claim_failed",
            stage="queue_claim",
            error_code=type(exc).__name__.upper(),
        )
        return False

    if workflow_id is None:
        record_worker_success("admin_ai_workflow")
        if persist_heartbeat:
            await persist_worker_heartbeat_with_factory(
                eff_session_factory,
                "admin_ai_workflow",
                execution_mode=execution_mode,
                ok=True,
                items_processed=0,
                source=source,
            )
        return False

    try:
        await _process(workflow_id, effective_worker)
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        record_worker_error("admin_ai_workflow", exc)
        if persist_heartbeat:
            await persist_worker_heartbeat_with_factory(
                eff_session_factory,
                "admin_ai_workflow",
                execution_mode=execution_mode,
                ok=False,
                items_processed=0,
                source=source,
                error_code=type(exc).__name__,
            )
        raise

    record_worker_success("admin_ai_workflow")
    if persist_heartbeat:
        await persist_worker_heartbeat_with_factory(
            eff_session_factory,
            "admin_ai_workflow",
            execution_mode=execution_mode,
            ok=True,
            items_processed=1,
            source=source,
        )
    return True


async def _run_event_workflow_once(*, worker_id: str | None = None) -> bool:
    """Backward-compatible internal alias for `run_once()`."""
    return await run_once(worker_id=worker_id, source="event", execution_mode="on_demand")


async def _drain_scheduled_admin_ai_workflows(
    *,
    max_steps: int = 64,
    source: str = "event",
) -> None:
    await asyncio.sleep(0)
    sem = _event_workflow_semaphore()
    processed = 0
    had_error: str | None = None
    limit = max(1, int(max_steps))
    hit_step_cap = False
    async with sem:
        try:
            for step_idx in range(limit):
                did_work = await run_once(
                    source=source,
                    execution_mode="on_demand",
                    persist_heartbeat=False,
                )
                if not did_work:
                    break
                processed += 1
                if step_idx + 1 == limit:
                    hit_step_cap = True
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            had_error = type(exc).__name__
            record_worker_error("admin_ai_workflow", exc)
        await persist_worker_heartbeat_with_factory(
            AsyncSessionLocal,
            "admin_ai_workflow",
            execution_mode="on_demand",
            ok=had_error is None,
            items_processed=processed,
            source=source,
            error_code=had_error,
        )
    if hit_step_cap and had_error is None:
        schedule_admin_ai_workflow(source=source)


def schedule_admin_ai_workflow(
    *,
    force: bool = False,
    source: str = "event",
) -> asyncio.Task[None] | None:
    """Trigger event-driven AdminAiWorkflow execution when heavy background workers are disabled."""
    from app.database.config import APP_ENVIRONMENT
    from app.services.ocr_inference_job_service import is_heavy_workers_disabled

    if not force:
        app_env = (os.getenv("APP_ENVIRONMENT") or APP_ENVIRONMENT or "").strip().lower()
        if app_env == "test" or not is_heavy_workers_disabled() or not _configured_enabled():
            return None
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return None
    active_tasks = [t for t in list(_EVENT_WORKFLOW_TASKS) if not t.done()]
    if len(active_tasks) >= 2:
        return active_tasks[-1]
    task = loop.create_task(
        _drain_scheduled_admin_ai_workflows(source=source),
        name="admin_ai_workflow_event_drain",
    )
    _EVENT_WORKFLOW_TASKS.add(task)
    task.add_done_callback(_EVENT_WORKFLOW_TASKS.discard)
    return task


async def shutdown_scheduled_admin_ai_workflows(*, timeout_seconds: float = 5.0) -> None:
    _cancel_delayed_admin_ai_wakeup()
    if not _EVENT_WORKFLOW_TASKS:
        return
    pending = [task for task in list(_EVENT_WORKFLOW_TASKS) if not task.done()]
    for task in pending:
        task.cancel()
    if pending:
        await asyncio.wait(pending, timeout=timeout_seconds)


async def run_worker(stop_event: asyncio.Event | None = None, *, poll_seconds: int = POLL_SECONDS) -> None:
    if not _configured_enabled():
        log_diagnostic(logger, logging.INFO, event="admin_ai_workflow_worker_disabled")
        return
    stop = stop_event or asyncio.Event()
    try:
        capacity = max(1, min(8, int(os.getenv(
            "ADMIN_AI_WORKFLOW_MAX_CONCURRENT_JOBS",
            str(DEFAULT_MAX_CONCURRENT_JOBS),
        ))))
    except ValueError:
        capacity = DEFAULT_MAX_CONCURRENT_JOBS
        log_diagnostic(
            logger, logging.WARNING,
            event="admin_ai_workflow_invalid_concurrency_config",
            configured_env="ADMIN_AI_WORKFLOW_MAX_CONCURRENT_JOBS",
        )
    active: set[asyncio.Task[None]] = set()
    try:
        while not stop.is_set() or active:
            active = _reap_done_tasks(active)
            if stop.is_set() or len(active) >= capacity:
                if active:
                    done, pending = await asyncio.wait(
                        active,
                        timeout=poll_seconds,
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    _reap_done_tasks(set(done))
                    active = set(pending)
                continue
            workflow_id = None
            worker_id = f"admin-ai-{uuid4()}"
            try:
                async with AsyncSessionLocal() as session:
                    workflow_id = await AdminAiWorkflowRepository(session).claim_next(
                        worker_id, lease_seconds=LEASE_SECONDS
                    )
                record_worker_success("admin_ai_workflow")
            except Exception as exc:
                record_worker_error("admin_ai_workflow", exc)
                log_diagnostic(
                    logger,
                    logging.ERROR,
                    event="admin_ai_workflow_claim_failed",
                    stage="queue_claim",
                    error_code=type(exc).__name__.upper(),
                )
            if workflow_id is not None:
                active.add(asyncio.create_task(
                    _process(workflow_id, worker_id),
                    name=f"admin_ai_workflow_{workflow_id}",
                ))
                continue
            if active:
                done, pending = await asyncio.wait(
                    active,
                    timeout=poll_seconds,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                _reap_done_tasks(set(done))
                active = set(pending)
            else:
                try:
                    await asyncio.wait_for(stop.wait(), timeout=poll_seconds)
                except TimeoutError:
                    pass
    finally:
        for task in active:
            task.cancel()
        if active:
            await asyncio.gather(*active, return_exceptions=True)
