"""A one-use internal checkpoint for a catalog source-download outage.

Only the completed independent text scan is reusable, not a page verdict.
Every next attempt still retrieves and checks the source and performs the
configured final spelling/safety review. Nothing here authorizes publication.
"""
from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from typing import Any
from uuid import UUID

from app.services.ocr_ai import child_safety, config, page_review, review_mode


CHECKPOINT_KEY = "internal_text_safety_retry_v1"
SOURCE_OUTAGE = "PAGE_IMAGE_UNAVAILABLE"
_MAX_AGE_SECONDS = 300
_SHA = re.compile(r"[a-f0-9]{64}")
_PROVIDER_ID = re.compile(r"[A-Za-z0-9._:/-]{1,160}")
_EVENT_FIELDS = frozenset({
    "provider", "model", "stage", "chunk_id", "availability", "http_status",
    "error_code", "duration_ms", "retry_count", "output_mode", "successful_chunks", "failed_chunks",
})
_REPORT_FIELDS = frozenset({
    "target", "status", "suitability", "content_hash", "findings", "provider_events",
    "chunks_total", "chunks_completed", "all_chunks_completed", "text_safety_status", "image_safety_status",
})


def _digest(value: object) -> str | None:
    try:
        encoded = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"),
                             allow_nan=False).encode("utf-8")
        if len(encoded) > 262144:
            return None
        return hashlib.sha256(encoded).hexdigest()
    except (TypeError, ValueError, UnicodeError, RecursionError):
        return None


def event_history_digest(events: object) -> str | None:
    return _digest(events) if isinstance(events, list) else None


def _sha(value: object) -> bool:
    return isinstance(value, str) and bool(_SHA.fullmatch(value))


def _clean_metadata(value: object) -> bool:
    if not review_mode.no_review_objection(value):
        return False
    if "page_review" not in value:
        return True
    receipt = value["page_review"]
    return bool(review_mode.no_review_objection(receipt)
                and receipt.get("image_safety") in ("SAFE", "NOT_CHECKED")
                and receipt.get("text_safety") == "SUITABLE")


def row_binding(row: object) -> str | None:
    """Exact row identity and unchanged evidence state, with no source data stored."""
    try:
        return _row_binding(row)
    except Exception:
        # Checkpoint evaluation is optional: malformed legacy evidence must
        # use the original fresh scan rather than break or approve a review.
        return None


def _row_binding(row: object) -> str | None:
    if (getattr(row, "Stage", None) != "CHILD_SAFETY_SCANNING"
            or getattr(row, "ImageSafetyStatus", None) not in {"UNASSESSED_NO_VISION_MODEL", "ADMIN_CONFIRMED_SAFE"}
            or getattr(row, "SafetyStatus", None) not in {"PENDING", "STALE", "PROVISIONAL", "FAILED"}
            or getattr(row, "Suitability", None) not in (None, "SUITABLE")
            or getattr(row, "Findings", None) != [] or getattr(row, "UncertainWordIndices", None) != []):
        return None
    metadata = getattr(row, "SafetyMetadata", None)
    history = getattr(row, "SafetyHistory", None)
    if (not _clean_metadata(metadata) or not isinstance(history, list) or len(history) > 32
            or any(not isinstance(scan, dict) or scan.get("findings") != []
                   or scan.get("suitability") not in (None, "SUITABLE")
                   or not _clean_metadata(scan.get("metadata")) for scan in history)
            or page_review.original_ocr_warning(row)):
        return None
    events = getattr(row, "ReviewEvents", None)
    if not isinstance(events, list) or len(events) > 128 or any(
        not isinstance(event, dict) or (isinstance(event.get("error_code"), str)
                                        and event["error_code"] in child_safety.NON_RETRYABLE_SAFETY_ERRORS)
        for event in events
    ):
        return None
    ids = [getattr(row, name, None) for name in ("Id", "ActorId", "BookId", "PageId", "PageRevisionId")]
    if not all(isinstance(value, UUID) for value in ids):
        return None
    hashes = [getattr(row, name, None) for name in ("CandidateHash", "SourceImageSha256", "OriginalOcrHash", "AdminInputHash")]
    candidate = getattr(row, "CandidateText", None)
    source = getattr(row, "ImagePath", None)
    version = getattr(row, "CandidateVersion", None)
    if (not all(_sha(value) for value in hashes) or not isinstance(candidate, str) or not candidate.strip()
            or child_safety.content_hash(candidate) != hashes[0]
            or len(candidate.encode("utf-8")) > 5000
            or not isinstance(source, str) or not source or len(source) > 2048
            or type(version) is not int or version < 1):
        return None
    return _digest({"ids": [str(value) for value in ids], "hashes": hashes, "candidate_version": version,
                    "source_path": source, "safety_status": row.SafetyStatus, "suitability": row.Suitability,
                    "image_status": row.ImageSafetyStatus, "metadata": metadata, "history": history})


@lru_cache(maxsize=1)
def _review_code_digest() -> str | None:
    """A rollout with changed review code invalidates a previous checkpoint."""
    try:
        digests = [hashlib.sha256(Path(module.__file__).read_bytes()).hexdigest()
                   for module in (child_safety, config, page_review, review_mode)]
        digests.append(hashlib.sha256(Path(__file__).read_bytes()).hexdigest())
        return _digest(digests)
    except (OSError, TypeError, ValueError):
        return None


def _config_binding(orchestrator: object) -> str | None:
    # Production builds this exact server-side adapter. Unknown custom or
    # partially mocked adapters must execute a fresh scan.
    if type(orchestrator) is not child_safety.ChildSafetyOrchestrator:
        return None
    code = _review_code_digest()
    if code is None or not orchestrator.providers:
        return None
    cfg = orchestrator.config
    local = cfg.local
    # No credentials are serialized or hashed. Enabled providers, order and
    # model/endpoint/runtime configuration bind the actual evidence instead.
    return _digest({"code": code, "providers": [(p.name, p.model, p.family) for p in orchestrator.providers],
                    "cloud_timeout": cfg.cloud_timeout_seconds, "total_timeout": cfg.total_timeout_seconds,
                    "local_endpoint": local.base_url, "local_model": local.model,
                    "local_timeout": local.timeout_seconds, "options": local.build_ollama_options(),
                    "local_keep_alive": local.keep_alive, "local_enabled": cfg.local_enabled})


def _positive_report(report: object, candidate: str, orchestrator: object) -> dict[str, Any] | None:
    # Restrict reuse to unambiguous complete successes: no fallbacks, failed
    # providers, schema retries, unknown fields, findings or partial chunks.
    if (type(orchestrator) is not child_safety.ChildSafetyOrchestrator
            or not isinstance(report, dict) or set(report) != _REPORT_FIELDS
            or report.get("suitability") != "SUITABLE" or report.get("findings") != []
            or report.get("status") != "PROVISIONAL" or report.get("text_safety_status") != "PROVISIONAL"
            or report.get("image_safety_status") != "UNASSESSED_NO_VISION_MODEL"
            or not page_review.complete_text_report(report, candidate)):
        return None
    events = report["provider_events"]
    if len(events) != report["chunks_total"] or len(events) > 64:
        return None
    providers = {(p.name, p.model): p.family for p in orchestrator.providers}
    for event in events:
        if set(event) != _EVENT_FIELDS or event.get("availability") is not True:
            return None
        name, model = event.get("provider"), event.get("model")
        if not all(isinstance(value, str) and _PROVIDER_ID.fullmatch(value) for value in (name, model)):
            return None
        family = providers.get((name, model))
        if (family not in {"google", "groq", "ollama"}
                or event.get("output_mode") != ("json_object" if family == "groq" else "json_schema")
                or type(event.get("retry_count")) is not int or event["retry_count"] != 0
                or type(event.get("duration_ms")) is not int or not 0 <= event["duration_ms"] <= 3_600_000):
            return None
    return {**report, "findings": [], "provider_events": [dict(event) for event in events]}


def _identity(snapshot: dict[str, object], candidate: str, orchestrator: object,
              prompt_version: str) -> dict[str, object] | None:
    row_sha = snapshot.get("retry_row_binding")
    context = snapshot.get("book_context")
    candidate_hash = child_safety.content_hash(candidate)
    if (not _sha(row_sha) or not isinstance(context, str) or not context.strip()
            or snapshot.get("candidate_hash") != candidate_hash):
        return None
    config_sha = _config_binding(orchestrator)
    if config_sha is None:
        return None
    return {"row_binding": row_sha, "context_sha256": child_safety.content_hash(context),
            "candidate_hash": candidate_hash, "config_sha256": config_sha,
            "prompt_version": prompt_version, "mode": "TEXT_ONLY" if review_mode.final_text_only() else "FULL_IMAGE"}


def make_checkpoint(snapshot: dict[str, object], candidate: str, orchestrator: object, report: object,
                    *, checked_at: datetime, prompt_version: str) -> dict[str, Any] | None:
    try:
        return _make_checkpoint(snapshot, candidate, orchestrator, report, checked_at=checked_at,
                                prompt_version=prompt_version)
    except Exception:
        return None


def _make_checkpoint(snapshot: dict[str, object], candidate: str, orchestrator: object, report: object,
                     *, checked_at: datetime, prompt_version: str) -> dict[str, Any] | None:
    identity = _identity(snapshot, candidate, orchestrator, prompt_version)
    checked = _positive_report(report, candidate, orchestrator) if identity else None
    history_sha = event_history_digest(snapshot.get("review_events"))
    attempt = snapshot.get("attempts")
    if (not identity or checked is None or history_sha is None or type(attempt) is not int or attempt < 1
            or checked_at.tzinfo is None or checked_at.utcoffset() is None):
        return None
    return {**identity, "attempt": attempt, "checked_at": checked_at.isoformat(),
            "prior_events_sha256": history_sha, "report": checked}


def _fresh(value: dict, now: datetime) -> bool:
    try:
        checked = datetime.fromisoformat(value["checked_at"])
        return bool(checked.tzinfo is not None and now.tzinfo is not None
                    and 0 <= (now - checked).total_seconds() <= _MAX_AGE_SECONDS)
    except (KeyError, TypeError, ValueError, OverflowError):
        return False


def can_attach_checkpoint(value: object, row: object, previous_events: list,
                          *, due_at: datetime, attempt: int) -> bool:
    """Called in the failure transaction after validating the active worker lease."""
    report = value.get("report") if isinstance(value, dict) else None
    return bool(isinstance(value, dict) and isinstance(report, dict)
                and isinstance(report.get("provider_events"), list) and 0 < len(report["provider_events"]) <= 64
                and value.get("attempt") == attempt
                and _sha(value.get("row_binding")) and row_binding(row) == value["row_binding"]
                and _sha(value.get("prior_events_sha256"))
                and event_history_digest(previous_events) == value["prior_events_sha256"]
                and _fresh(value, due_at))


def provider_evidence_present(events: object, report: dict) -> bool:
    recorded = report.get("provider_events")
    return bool(isinstance(events, list) and isinstance(recorded, list) and recorded
                and events[-len(recorded):] == recorded)


def recover_checkpoint(snapshot: dict[str, object], candidate: str, orchestrator: object,
                       *, now: datetime, prompt_version: str) -> dict[str, Any] | None:
    try:
        return _recover_checkpoint(snapshot, candidate, orchestrator, now=now, prompt_version=prompt_version)
    except Exception:
        return None


def _recover_checkpoint(snapshot: dict[str, object], candidate: str, orchestrator: object,
                        *, now: datetime, prompt_version: str) -> dict[str, Any] | None:
    events = snapshot.get("review_events")
    attempt = snapshot.get("attempts")
    if not isinstance(events, list) or not events or type(attempt) is not int or attempt <= 1:
        return None
    previous = events[-1]
    if (not isinstance(previous, dict) or previous.get("event") != "WORKFLOW_STAGE_FAILED"
            or previous.get("actor_id") != "SYSTEM" or previous.get("stage") != "CHILD_SAFETY_SCANNING"
            or previous.get("error_code") != SOURCE_OUTAGE or previous.get("attempt") != attempt - 1):
        return None
    value = previous.get(CHECKPOINT_KEY)
    if (not isinstance(value, dict) or value.get("attempt") != attempt - 1 or not _fresh(value, now)
            or not _sha(value.get("prior_events_sha256"))
            or event_history_digest(events[:-1]) != value["prior_events_sha256"]):
        return None
    identity = _identity(snapshot, candidate, orchestrator, prompt_version)
    if identity is None or any(value.get(key) != expected for key, expected in identity.items()):
        return None
    result = _positive_report(value.get("report"), candidate, orchestrator)
    if result is None or not provider_evidence_present(snapshot.get("provider_events"), result):
        return None
    return result


def public_review_history(events: object) -> list:
    """The transient server checkpoint is not part of the public audit DTO."""
    return [{k: v for k, v in event.items() if k != CHECKPOINT_KEY} if isinstance(event, dict) else event
            for event in events] if isinstance(events, list) else []


def discard_checkpoint_history(row: object) -> None:
    """Do not dirty the normal review history when no internal checkpoint exists."""
    events = getattr(row, "ReviewEvents", None)
    if isinstance(events, list) and any(isinstance(event, dict) and CHECKPOINT_KEY in event for event in events):
        row.ReviewEvents = public_review_history(events)
