"""Event-driven review of completed scan jobs with owner-bound, recoverable leases.

The OCR worker never writes a safety decision. Inference runs after commit in
a fresh session, without holding a database connection during model calls.
"""
from __future__ import annotations

import asyncio
import logging
import re
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import UUID, uuid4

from app.database.config import SUPABASE_PRIVATE_BOOKS_BUCKET
from app.database.session import AsyncSessionLocal
from app.models import OcrInferenceJob
from app.repositories.ocr_inference_job_repository import OcrInferenceJobRepository
from app.services.ocr_ai.child_safety import content_hash
from app.services.ocr_ai.page_review import (
    POLICY, UNAVAILABLE, PageDecision, current_review, review_page,
)
from app.services import storage_service

logger = logging.getLogger(__name__)
_tasks: dict[UUID, asyncio.Task[None]] = {}
_slots: dict[asyncio.AbstractEventLoop, asyncio.Semaphore] = {}
_MAX_AGE = timedelta(hours=1)
_LEASE = timedelta(minutes=12)
_RENEW_SECONDS = _LEASE.total_seconds() / 3


def _record(job: OcrInferenceJob) -> dict[str, Any]:
    value = job.ResultPayload.get("reading_review") if isinstance(job.ResultPayload, dict) else None
    return value if isinstance(value, dict) else {}


def review_pending(job: OcrInferenceJob) -> bool:
    payload = job.ResultPayload if isinstance(job.ResultPayload, dict) else {}
    meta = job.ProcessingMeta if isinstance(job.ProcessingMeta, dict) else {}
    text = payload.get("full_text")
    return bool(
        job.JobKind == "LOCAL_PAGE_SCAN" and job.Status == "SUCCEEDED"
        and meta.get("review_policy") == POLICY
        and job.OwnerUserId and job.ErrorCode is None
        and payload.get("no_text_detected", False) is False
        and isinstance(text, str) and text.strip()
        # Only an untouched job or an in-flight lease can still need review.
        # Losing part of a terminal decision must never start another one.
        and "scan_review_state" not in meta
        and ("reading_review" not in payload or _record(job).get("state") == "CHECKING")
        and job.CompletedAt and job.CompletedAt > datetime.now(timezone.utc) - _MAX_AGE
    )


def scan_snapshot(job: OcrInferenceJob) -> dict[str, Any]:
    """Bind a decision (even a parent-only correction) to one immutable input."""
    payload = job.ResultPayload if isinstance(job.ResultPayload, dict) else {}
    meta = job.ProcessingMeta if isinstance(job.ProcessingMeta, dict) else {}
    return {
        "owner": str(job.OwnerUserId), "job_id": str(job.Id),
        "child_id": meta.get("child_id"), "book_id": str(job.BookId) if job.BookId else None,
        "image_sha256": job.ImageSha256, "submitted_sha256": meta.get("submitted_sha256"),
        "source_text_sha256": content_hash(str(payload.get("full_text") or "")),
        "fencing_token": job.FencingToken, "policy": POLICY,
    }


def save_decision(job: OcrInferenceJob, result: PageDecision, *, edited_text: str | None = None) -> None:
    record = {
        **scan_snapshot(job), "state": result.status, "reason": result.reason, "receipt": result.receipt,
    }
    if edited_text is not None and result.approved:
        record["edited_text"] = edited_text
    if result.reason in {"PARENT_EDIT_PENDING", "PARENT_EDIT_RETRY"}:
        record["edit_claim"] = uuid4().hex
        # The parent keeps the draft in the tab. A failed request must never
        # restore the old approval or store the proposed words as a transcript.
        if edited_text is not None and result.status == "REVIEW_REQUIRED":
            record["edit_sha256"] = content_hash(edited_text)
            if result.reason == "PARENT_EDIT_PENDING":
                record["edit_until"] = (datetime.now(timezone.utc) + _LEASE).isoformat()
    job.ResultPayload = {**job.ResultPayload, "reading_review": record}
    # Small display hint for the task list, which deliberately never loads the
    # OCR body. It cannot grant access to even one word.
    job.ProcessingMeta = {**(job.ProcessingMeta or {}), "scan_review_state": result.status}
    job.UpdatedAt = datetime.now(timezone.utc)


def decision_for(job: OcrInferenceJob) -> PageDecision:
    record = _record(job)
    meta = job.ProcessingMeta if isinstance(job.ProcessingMeta, dict) else {}
    raw = (job.ResultPayload or {}).get("full_text") if isinstance(job.ResultPayload, dict) else None
    if (
        not record or job.Status != "SUCCEEDED" or job.JobKind != "LOCAL_PAGE_SCAN"
        or not job.OwnerUserId or meta.get("review_policy") != POLICY
        or job.ErrorCode is not None or meta.get("scan_review_state") != record.get("state")
        or not isinstance(meta.get("submitted_sha256"), str)
        or not re.fullmatch(r"[0-9a-f]{64}", meta["submitted_sha256"])
        or (job.ResultPayload or {}).get("no_text_detected", False) is not False
        or not isinstance(raw, str) or not raw.strip()
        or any(k not in record or record[k] != v for k, v in scan_snapshot(job).items())
    ):
        return PageDecision(UNAVAILABLE, "NO_CURRENT_REVIEW")
    text = record.get("edited_text", raw)
    if record.get("state") == "APPROVED" and record.get("reason") == "COMPLETE" and current_review(
        record.get("receipt"), image_sha256=job.ImageSha256, text=text,
    ):
        return PageDecision("APPROVED", "COMPLETE", record["receipt"])
    if record.get("state") == "REVIEW_REQUIRED" and "edited_text" not in record:
        return PageDecision("REVIEW_REQUIRED", str(record.get("reason") or "CHECK_PAGE"))
    return PageDecision(UNAVAILABLE, "NO_CURRENT_REVIEW")


def scan_text(job: OcrInferenceJob, decision: PageDecision) -> str:
    raw = str((job.ResultPayload or {}).get("full_text") or "")
    return str(_record(job).get("edited_text", raw)) if decision.approved else raw


def can_retry_parent_edit(job: OcrInferenceJob, text: str) -> bool:
    """Permit only the same disputed draft after an outage or an expired claim."""
    decision = decision_for(job)
    record = _record(job)
    if (
        decision.status != "REVIEW_REQUIRED"
        or decision.reason not in {"PARENT_EDIT_PENDING", "PARENT_EDIT_RETRY"}
        or record.get("receipt") is not None
        or not isinstance(record.get("edit_claim"), str)
        or not re.fullmatch(r"[0-9a-f]{32}", record["edit_claim"])
        or record.get("edit_sha256") != content_hash(text)
    ):
        return False
    if decision.reason == "PARENT_EDIT_RETRY":
        return "edit_until" not in record
    try:
        return datetime.fromisoformat(record["edit_until"]) <= datetime.now(timezone.utc)
    except (ValueError, KeyError, TypeError):
        return False


def _claim_active(job: OcrInferenceJob) -> bool:
    record = _record(job)
    try:
        return record.get("state") == "CHECKING" and (
            datetime.fromisoformat(record["until"]) > datetime.now(timezone.utc)
        )
    except (ValueError, KeyError, TypeError):
        return False


async def _evaluate(job_id: UUID, source: bytes | None) -> None:
    claim = uuid4().hex
    async with AsyncSessionLocal() as db:
        job = await OcrInferenceJobRepository(db).get(job_id, lock=True)
        if not job or not review_pending(job) or _claim_active(job):
            return
        snapshot = scan_snapshot(job)
        owner = job.OwnerUserId
        sha = job.ImageSha256
        path = str(job.ImagePath or "")
        bucket = job.ImageBucket
        cleaned = (job.ProcessingMeta or {}).get("temp_image_cleaned")
        if cleaned and not source:
            # A poll may arrive on another process while the uploader still
            # has the only copy of these pixels queued in memory. It must
            # never acquire the lease and persist a spurious NO_SOURCE.
            return
        text = str(job.ResultPayload["full_text"])
        job.ResultPayload = {**job.ResultPayload, "reading_review": {
            **snapshot, "state": "CHECKING", "claim": claim,
            "until": (datetime.now(timezone.utc) + _LEASE).isoformat(),
        }}
        await db.commit()

    def owns_review(row: OcrInferenceJob | None) -> bool:
        return bool(
            row and review_pending(row) and _claim_active(row)
            and _record(row).get("claim") == claim and scan_snapshot(row) == snapshot
            and row.ImagePath == path and row.ImageBucket == bucket
            and not row.ErrorCode
        )

    result = PageDecision(UNAVAILABLE, "NO_SOURCE")
    try:
        if source is None and (
            not cleaned and bucket == SUPABASE_PRIVATE_BOOKS_BUCKET
            and path.startswith(f"local-scans/{owner}/")
            and ".." not in path and "\\" not in path
        ):
            source = await asyncio.to_thread(storage_service.download_object, path, bucket_name=bucket)
        if source:
            # Dense pages can take longer than one lease on a CPU. Keep a
            # single review alive without holding a database connection, or
            # allowing a second worker to race it. Never revive an expired
            # claim or extend the overall age limit for this scan.
            review = asyncio.create_task(review_page(
                image_bytes=source, expected_sha256=sha, text=text, private=True,
            ))
            try:
                while not review.done():
                    done, _ = await asyncio.wait({review}, timeout=_RENEW_SECONDS)
                    if done:
                        break
                    async with AsyncSessionLocal() as db:
                        row = await OcrInferenceJobRepository(db).get(job_id, lock=True)
                        if not owns_review(row):
                            return
                        record = {**_record(row), "until": (datetime.now(timezone.utc) + _LEASE).isoformat()}
                        row.ResultPayload = {**row.ResultPayload, "reading_review": record}
                        await db.commit()
                result = review.result()
            finally:
                if not review.done():
                    review.cancel()
                await asyncio.gather(review, return_exceptions=True)
    except Exception:
        result = PageDecision(UNAVAILABLE, "REVIEW_FAILED")
    finally:
        source = None

    async with AsyncSessionLocal() as db:
        job = await OcrInferenceJobRepository(db).get(job_id, lock=True)
        if not owns_review(job):
            return
        save_decision(job, result)
        await db.commit()
        if not cleaned:
            from app.services.ocr_inference_job_service import OcrInferenceJobService

            await OcrInferenceJobService(db)._cleanup_local_scan_temp_object(job)


async def _run(job_id: UUID, source: bytes | None) -> None:
    loop = asyncio.get_running_loop()
    gate = _slots.setdefault(loop, asyncio.Semaphore(1))
    try:
        async with gate:
            await _evaluate(job_id, source)
    except Exception:
        # A later poll can reclaim an expired lease. Never surface a raw backend
        # exception to the parent or release a page on a persistence failure.
        logger.warning("Scan review interrupted before completion. Job %s", job_id)
    finally:
        _tasks.pop(job_id, None)
        if not _tasks:
            _slots.pop(loop, None)


def schedule_scan_review(job: OcrInferenceJob, source: bytes | None = None) -> bool:
    """Return False only if pending work could not be queued on this process."""
    if not review_pending(job) or job.Id in _tasks or _claim_active(job):
        return True
    if not source and (job.ProcessingMeta or {}).get("temp_image_cleaned"):
        return False
    # When the queue fills, remote jobs remain in private staging until the
    # next poll. Bound retained in-process sources too.
    if len(_tasks) >= 8:
        return False
    _tasks[job.Id] = asyncio.create_task(_run(job.Id, source))
    return True
