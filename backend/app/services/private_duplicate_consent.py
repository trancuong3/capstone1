"""Private-book duplicate detection is a parent decision, never a safety receipt.

The server writes the marker in existing OCR metadata. It is tied to the owner,
book, submission, source and version (and exact candidate hash for text). OCR
engine metadata is untrusted and cannot replace the marker.
"""
from __future__ import annotations

import hashlib
import json
from datetime import datetime
from typing import Any, Literal

from app.services.book_quality_analyzer import content_fingerprint

KEY = "duplicate_review"
DuplicateKind = Literal["SOURCE_IMAGE", "TEXT"]


def _identity(row: Any, kind: DuplicateKind, page_number: int | None) -> dict[str, Any]:
    return {
        "kind": kind,
        "owner_id": str(row.OwnerParentId),
        "book_id": str(row.BookId),
        "submission_id": str(row.Id),
        "version": int(row.SubmissionVersion),
        "source_sha256": str(row.SourceSha256),
        "candidate_hash": row.CandidateHash if kind == "TEXT" else None,
        "matched_page_number": page_number,
    }


def _warning_id(identity: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()


def duplicate_marker(row: Any) -> dict[str, Any] | None:
    metadata = getattr(row, "OcrMetaJson", None)
    marker = metadata.get(KEY) if isinstance(metadata, dict) else None
    if not isinstance(marker, dict) or marker.get("kind") not in ("SOURCE_IMAGE", "TEXT"):
        return None
    number = marker.get("matched_page_number")
    if number is not None and (type(number) is not int or number < 1):
        return None
    identity = _identity(row, marker["kind"], number)
    if any(marker.get(key) != value for key, value in identity.items()):
        return None
    if marker.get("warning_id") != _warning_id(identity) or type(marker.get("accepted")) is not bool:
        return None
    return marker


def merge_ocr_metadata(row: Any, incoming: Any) -> dict[str, Any]:
    result = dict(incoming) if isinstance(incoming, dict) else {}
    result.pop(KEY, None)
    marker = duplicate_marker(row)
    if marker is not None:
        result[KEY] = marker
    return result


def pending_duplicate(row: Any) -> dict[str, Any] | None:
    marker = duplicate_marker(row)
    return marker if row.WorkflowStatus == "NEEDS_RECHECK" and marker and not marker["accepted"] else None


def pause_for_duplicate(row: Any, kind: DuplicateKind, page_number: int | None, now: datetime) -> None:
    identity = _identity(row, kind, page_number)
    meta = merge_ocr_metadata(row, getattr(row, "OcrMetaJson", None))
    meta[KEY] = {**identity, "warning_id": _warning_id(identity), "accepted": False}
    row.OcrMetaJson = meta
    row.WorkflowStatus = "NEEDS_RECHECK"
    row.WorkerId = None
    row.LeaseExpiresAt = None
    row.RetryAfter = None
    row.OptimisticLockVersion = int(row.OptimisticLockVersion or 1) + 1
    row.UpdatedAt = now


def accept_duplicate(row: Any, now: datetime) -> None:
    marker = pending_duplicate(row)
    if marker is None:
        raise ValueError("No current duplicate warning")
    row.OcrMetaJson = {**row.OcrMetaJson, KEY: {**marker, "accepted": True, "accepted_at": now.isoformat()}}
    row.WorkflowStatus = "CHECKING"
    row.OptimisticLockVersion = int(row.OptimisticLockVersion or 1) + 1
    row.UpdatedAt = now


def find_text_duplicate(text: str, committed_texts: list[tuple[int, str]], *, own_page_number: int | None = None) -> int | None:
    fingerprint = content_fingerprint(text)
    if not fingerprint:
        return None
    return next((number for number, existing in committed_texts if number != own_page_number
                 and content_fingerprint(existing) == fingerprint), None)


def find_staged_text_duplicate(text: str, staged_texts: list[tuple[int | None, str]]) -> tuple[bool, int | None]:
    fingerprint = content_fingerprint(text)
    if fingerprint:
        for number, existing in staged_texts:
            if content_fingerprint(existing) == fingerprint:
                return True, number
    return False, None


def pause_for_text_duplicate(row: Any, page_number: int | None, now: datetime) -> bool:
    marker = duplicate_marker(row)
    if marker and marker["accepted"]:
        return False
    # Stage 2 already completed. Resume directly at the independent safety check.
    row.ToolCheckStatus = "PENDING"
    pause_for_duplicate(row, "TEXT", page_number, now)
    return True


async def stage_source_duplicates(repo: Any, book_id: Any, rows: list[Any], now: datetime) -> None:
    """Called under the owned-book lock before enqueueing any new OCR work."""
    if not rows:
        return
    committed = await repo.list_committed_pages(book_id)
    active = {page.Id for page, _revision in committed}
    existing_rows = await repo.list_submissions_for_book(book_id)
    for index, row in enumerate(rows):
        match: int | None = None
        found = False
        for page, revision in committed:
            if page.Id == getattr(row, "CommittedPageId", None):
                continue
            meta = getattr(revision, "ProcessingMeta", None)
            if isinstance(meta, dict) and meta.get("source_image_sha256") == row.SourceSha256:
                match, found = int(page.PageNumber), True
                break
        if not found:
            # Include existing staged pages and already-staged rows from this upload;
            # never disclose other parents' data or match historical deleted pages.
            for other in [*existing_rows, *rows[:index]]:
                if (
                    other.Id != row.Id and other.OwnerParentId == row.OwnerParentId
                    and other.BookId == row.BookId and other.WorkflowStatus not in ("CANCELLED", "REJECTED")
                    and (not getattr(other, "CommittedPageId", None) or other.CommittedPageId in active)
                    and other.SourceSha256 == row.SourceSha256
                ):
                    match = getattr(other, "TargetPageNumber", None)
                    found = True
                    break
        if found:
            pause_for_duplicate(row, "SOURCE_IMAGE", match, now)
