from __future__ import annotations

import asyncio
from collections.abc import Iterator
import difflib
import hashlib
import json
import logging
import math
import os
import random
import re
import string
import unicodedata
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import UUID, uuid4

from fastapi import HTTPException, status
import httpx
from sqlalchemy import or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.database.config import APP_ENVIRONMENT, SUPABASE_PRIVATE_BOOKS_BUCKET
from app.database.session import AsyncSessionLocal
from app.diagnostic_logging import log_diagnostic
from app.models import Book, BookPage, OcrInferenceJob, OcrWorkerHeartbeat, PageRevision, ParentBookPageSubmission
from app.repositories.ocr_inference_job_repository import ACTIVE_JOB_STATUSES, OcrInferenceJobRepository
from app.services import storage_service
from app.services.ocr_ai.exceptions import OcrConfigurationError
from app.services.ocr_text_utils import (  # noqa: F401
    align_ocr_tokens,
    normalize_text_tokens,
    normalize_word,
)
from app.services.ocr_ai.review_mode import final_text_only, preserve_draft_text
from app.services.private_page_hold import bind_parent_hold_scope, classify_parent_hold
from app.services.private_duplicate_consent import (
    find_staged_text_duplicate, find_text_duplicate, merge_ocr_metadata, pause_for_text_duplicate,
)
from app.services.parent_private_book_post_ocr import (
    align_edited_text_to_words as _shared_align_edited_text_to_words,
    build_empty_text_findings,
    build_image_only_findings,
    build_independent_text_veto_finding,
    build_proofread_suggestions as _shared_build_proofread_suggestions,
    build_rights_declaration_finding,
    build_rule_findings,
    build_tool_check_scope,
    compact_provider_events,
    compute_candidate_hash as _shared_compute_candidate_hash,
    format_safety_findings,
    normalize_private_book_text,
    should_auto_accept_spelling,
)

logger = logging.getLogger(__name__)

OCR_MODES = ("local_inprocess", "remote_worker")
DEFAULT_OCR_MODE = "local_inprocess"

JOB_KIND_ADMIN_UPLOAD = "ADMIN_PAGE_UPLOAD"
JOB_KIND_ADMIN_REUPLOAD = "ADMIN_PAGE_REUPLOAD"
JOB_KIND_ADMIN_REPROCESS = "ADMIN_PAGE_REPROCESS"
JOB_KIND_PARENT_SUBMISSION = "PARENT_BOOK_SUBMISSION"
JOB_KIND_LOCAL_SCAN = "LOCAL_PAGE_SCAN"

PRIORITY_LOCAL_SCAN = 10
PRIORITY_ADMIN_OCR = 20
PRIORITY_PARENT_SUBMISSION = 50
PRIORITY_RETRY = 60

DEFAULT_LEASE_SECONDS = 120
DEFAULT_MAX_ATTEMPTS = 3
DEFAULT_MAX_POST_OCR_ATTEMPTS = 6
DEFAULT_POST_OCR_LEASE_SECONDS = 12 * 60
DEFAULT_WORKER_HEARTBEAT_TTL_SECONDS = 75
DEFAULT_MAX_ACTIVE_QUEUE_JOBS = 250
DEFAULT_MAX_ACTIVE_JOBS_PER_USER = 60
DEFAULT_INTERACTIVE_RESERVED_SLOTS = 20
ORIGINAL_VIETOCR_SHA256 = "380512193a8b6cbf6fad80deacdc9b6939d10d473d199892fc6408d13775ea59"
OCR_PIPELINE_VERSION = "hybrid_ocr_v2"
ADMIN_JOB_KINDS = (
    JOB_KIND_ADMIN_UPLOAD,
    JOB_KIND_ADMIN_REUPLOAD,
    JOB_KIND_ADMIN_REPROCESS,
)
USER_SCOPED_JOB_KINDS = (
    JOB_KIND_PARENT_SUBMISSION,
    JOB_KIND_LOCAL_SCAN,
)

_TRUTHY_VALUES = {"1", "true", "yes", "on"}
_FALSY_VALUES = {"0", "false", "no", "off"}
_WHITESPACE_RE = re.compile(r"\s+")

_POST_OCR_TASKS: set[asyncio.Task[Any]] = set()
_POST_OCR_SEMAPHORE: asyncio.Semaphore | None = None
_POST_OCR_WAKEUP_TASK: asyncio.Task[Any] | None = None
_POST_OCR_WAKEUP_DEADLINE: float = 0.0


def scan_matches_upload(
    job: OcrInferenceJob, *, owner_user_id: UUID | None, book_id: UUID | None,
    image_sha256: str, processing_meta: dict[str, Any] | None,
) -> bool:
    """JPEG compression is many-to-one. A job also belongs to its original file and reader."""
    previous = job.ProcessingMeta
    expected = processing_meta or {}
    return bool(
        job.JobKind == JOB_KIND_LOCAL_SCAN and job.OwnerUserId == owner_user_id
        and job.BookId == book_id and job.ImageSha256 == image_sha256
        and isinstance(previous, dict)
        and all(previous.get(key) == expected.get(key) for key in (
            "submitted_sha256", "child_id", "review_policy", "verified_reference",
        ))
    )


def max_post_ocr_attempts() -> int:
    raw = (os.getenv("VIREAD_POST_OCR_MAX_ATTEMPTS") or "").strip()
    if raw:
        try:
            return max(1, min(20, int(raw)))
        except ValueError:
            pass
    return DEFAULT_MAX_POST_OCR_ATTEMPTS


def _queue_admission_limits() -> tuple[int, int, int]:
    def _parse_int(name: str, default: int, *, minimum: int = 0, maximum: int = 10000) -> int:
        raw = (os.getenv(name) or "").strip()
        if raw:
            try:
                return max(minimum, min(maximum, int(raw)))
            except ValueError:
                pass
        return default

    max_global = _parse_int("VIREAD_OCR_MAX_ACTIVE_QUEUE_JOBS", DEFAULT_MAX_ACTIVE_QUEUE_JOBS, minimum=1)
    max_per_user = _parse_int("VIREAD_OCR_MAX_ACTIVE_JOBS_PER_USER", DEFAULT_MAX_ACTIVE_JOBS_PER_USER, minimum=1)
    reserved_slots = _parse_int("VIREAD_OCR_INTERACTIVE_RESERVED_SLOTS", DEFAULT_INTERACTIVE_RESERVED_SLOTS, minimum=0)
    return max_global, max_per_user, min(reserved_slots, max_global)


def get_ocr_mode() -> str:
    raw = (os.getenv("VIREAD_OCR_MODE") or "").strip().lower()
    if raw in OCR_MODES:
        return raw
    # Fail-closed on production/Render/light-web deployments so missing
    # VIREAD_OCR_MODE can never silently fall back to heavy in-process OCR.
    app_env = (os.getenv("APP_ENVIRONMENT") or APP_ENVIRONMENT or "").strip().lower()
    render_flag = (os.getenv("RENDER") or "").strip().lower()
    disable_heavy = (os.getenv("VIREAD_WEB_DISABLE_HEAVY_WORKERS") or "").strip().lower()
    if (
        app_env == "production"
        or render_flag in _TRUTHY_VALUES
        or disable_heavy in _TRUTHY_VALUES
    ):
        return "remote_worker"
    return DEFAULT_OCR_MODE


def is_remote_ocr_mode() -> bool:
    return get_ocr_mode() == "remote_worker"


def is_heavy_workers_disabled() -> bool:
    raw = os.getenv("VIREAD_WEB_DISABLE_HEAVY_WORKERS")
    if raw is not None and raw.strip() != "":
        normalized = raw.strip().lower()
        if normalized in _TRUTHY_VALUES:
            return True
        if normalized in _FALSY_VALUES:
            return False
    return is_remote_ocr_mode()


def worker_heartbeat_ttl_seconds() -> int:
    raw = os.getenv("VIREAD_OCR_WORKER_HEARTBEAT_TTL_SECONDS", str(DEFAULT_WORKER_HEARTBEAT_TTL_SECONDS)).strip()
    try:
        return max(10, min(600, int(raw)))
    except ValueError:
        return DEFAULT_WORKER_HEARTBEAT_TTL_SECONDS


def remote_sync_wait_timeout_seconds() -> float:
    raw = (os.getenv("VIREAD_REMOTE_OCR_SYNC_TIMEOUT_SECONDS") or "").strip()
    if raw:
        try:
            return max(2.0, min(180.0, float(raw)))
        except ValueError:
            pass
    from app.services.remote_ocr_wakeup import is_remote_ocr_scale_to_zero_enabled

    if is_remote_ocr_scale_to_zero_enabled():
        return 90.0
    return 45.0


def compute_candidate_hash(
    text: str | None,
    *,
    source_sha256: str,
    is_image_only: bool = False,
) -> str:
    """Bind candidate snapshot hash to both normalized text and source image digest."""
    return _shared_compute_candidate_hash(
        text,
        source_sha256=source_sha256,
        is_image_only=is_image_only,
    )


def _valid_bbox(raw: object) -> list[float] | None:
    """Coerce list/tuple/dict bounding box into a valid normalized [x, y, w, h] inside [0.0, 1.0]."""
    vals: list[float] | None = None
    if isinstance(raw, (list, tuple)) and len(raw) == 4:
        try:
            vals = [float(v) for v in raw]
        except (TypeError, ValueError):
            return None
    elif isinstance(raw, dict):
        try:
            vals = [
                float(raw["x"]),
                float(raw["y"]),
                float(raw.get("w", raw.get("width", 0.0))),
                float(raw.get("h", raw.get("height", 0.0))),
            ]
        except (KeyError, TypeError, ValueError):
            return None
    if vals is None or not all(math.isfinite(v) for v in vals):
        return None
    x, y, w, h = vals
    if not (0.0 <= x <= 1.0 and 0.0 <= y <= 1.0 and w > 0.0 and h > 0.0):
        return None
    if x + w > 1.001 or y + h > 1.001:
        return None
    clamped_w = min(w, 1.0 - x)
    clamped_h = min(h, 1.0 - y)
    if clamped_w <= 0.0 or clamped_h <= 0.0:
        return None
    rx = round(x, 6)
    ry = round(y, 6)
    rw = round(min(clamped_w, 1.0 - rx), 6)
    rh = round(min(clamped_h, 1.0 - ry), 6)
    if rw <= 0.0 or rh <= 0.0:
        return None
    return [rx, ry, rw, rh]


def _extract_word_bbox_list(item: dict[str, Any]) -> list[float] | None:
    for key in ("bounding_box", "bbox", "BoundingBox"):
        box = _valid_bbox(item.get(key))
        if box is not None:
            return box
    return None


def align_edited_text_to_words(
    edited_text: str, base_words: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    return _shared_align_edited_text_to_words(edited_text, base_words)


def build_proofread_suggestions(
    ocr_words_or_text: list[dict[str, Any]] | str,
    proofread_text: str,
    uncertain_indices: set[int] | list[int] | None = None,
) -> list[dict[str, Any]]:
    """Canonical word-level proofread suggestions aligned with parent_private_book_pipeline."""
    if isinstance(ocr_words_or_text, str):
        tokens = [
            tok
            for tok in normalize_private_book_text(ocr_words_or_text).split()
            if tok and normalize_word(tok)
        ]
        ocr_words = [{"text": tok} for tok in tokens]
    else:
        ocr_words = [
            w
            for w in (ocr_words_or_text or [])
            if isinstance(w, dict) and normalize_word(str(w.get("text") or ""))
        ]
    return _shared_build_proofread_suggestions(ocr_words, proofread_text, uncertain_indices)


def _normalize_worker_words(raw_words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    for item in raw_words:
        text_val = unicodedata.normalize("NFC", str(item.get("text") or "")).strip()
        if not text_val or not normalize_word(text_val):
            continue
        box_list = _extract_word_bbox_list(item) or [0.02, 0.02, 0.08, 0.05]
        entry: dict[str, Any] = {
            "word_index": len(normalized),
            "line_index": max(0, int(item.get("line_index", 0) or 0)),
            "text": text_val,
            "normalized_text": normalize_word(text_val) or text_val.casefold(),
            "bounding_box": box_list,
            "bbox": box_list,
        }
        if item.get("ocr_confidence") is not None:
            entry["ocr_confidence"] = float(item["ocr_confidence"])
        if item.get("ocr_review_status") is not None:
            entry["ocr_review_status"] = str(item["ocr_review_status"])
        if item.get("ocr_score_source") is not None:
            entry["ocr_score_source"] = str(item["ocr_score_source"])
        if item.get("ocr_evidence") is not None:
            entry["ocr_evidence"] = item["ocr_evidence"]
        normalized.append(entry)
    return normalized


def _sanitize_error_message(message: str | None, *, max_len: int = 300) -> str | None:
    if not message:
        return None
    cleaned = _WHITESPACE_RE.sub(" ", str(message)).strip()
    if "token=" in cleaned.lower() or "sig=" in cleaned.lower() or "service_role" in cleaned.lower():
        return "Worker reported an inference error."
    return cleaned[:max_len]


def _post_ocr_concurrency_limit() -> int:
    raw = (os.getenv("VIREAD_POST_OCR_CONCURRENCY") or "").strip()
    if raw:
        try:
            parsed = int(raw)
        except ValueError:
            parsed = 1
        return max(1, min(8, parsed))
    # Protect Render Free 512 MB RAM and NullPool DB permits (DATABASE_CONCURRENCY_LIMIT=8)
    # so post-OCR image+LLM work never starves interactive child STT/TTS reading.
    if is_heavy_workers_disabled():
        return 1
    cloud_enabled = (os.getenv("OCR_CLOUD_CORRECTION_ENABLED") or "").strip().lower() in {
        "1", "true", "yes", "on",
    }
    private_cloud = (os.getenv("PRIVATE_BOOK_ALLOW_CLOUD_AI") or "").strip().lower() in {
        "1", "true", "yes", "on",
    }
    return 4 if (cloud_enabled and private_cloud) else 1


_ACTIVE_MODEL_MANIFEST_CACHE: tuple[float, tuple[str, str, str], dict[str, Any]] | None = None
_ACTIVE_MODEL_MANIFEST_CACHE_TTL_SECONDS = 600.0


def clear_active_model_manifest_cache() -> None:
    """Clear cached active VietOCR manifest + signed shard URLs."""
    global _ACTIVE_MODEL_MANIFEST_CACHE
    _ACTIVE_MODEL_MANIFEST_CACHE = None


async def _run_model_reload_wakeup(reason: str, bypass_coalesce: bool) -> bool:
    await asyncio.sleep(0)
    try:
        from app.services.remote_ocr_wakeup import send_remote_ocr_wakeup

        return await send_remote_ocr_wakeup(
            reason=reason,
            job_id=None,
            bypass_coalesce=bypass_coalesce,
        )
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        logger.warning(
            "Best-effort remote OCR model-reload wakeup failed (%s): %s",
            reason,
            type(exc).__name__,
        )
        return False


def trigger_remote_ocr_model_reload_wakeup(
    *,
    reason: str = "active_model_promoted",
    bypass_coalesce: bool = True,
) -> asyncio.Task[Any] | None:
    """Best-effort non-blocking remote OCR wakeup after active VietOCR promotion/rollback.

    Clears the active-model manifest RAM cache (and cached remote health snapshot) and,
    when a remote OCR worker URL is configured, schedules a non-blocking `POST /wakeup`
    so Quiet-Standby / Scale-to-Zero workers immediately resync the newly active model.
    Never blocks or raises on caller paths.
    """
    clear_active_model_manifest_cache()
    try:
        from app.services import remote_ocr_wakeup

        remote_ocr_wakeup._HEALTH_CACHE = None
        if not remote_ocr_wakeup.is_remote_worker_wakeup_configured():
            return None
        loop = asyncio.get_running_loop()
        task = loop.create_task(
            _run_model_reload_wakeup(reason=reason, bypass_coalesce=bypass_coalesce),
            name="remote_ocr_model_reload_wakeup",
        )
        remote_ocr_wakeup._WAKEUP_TASKS.add(task)
        task.add_done_callback(remote_ocr_wakeup._WAKEUP_TASKS.discard)
        return task
    except RuntimeError:
        return None
    except Exception as exc:
        logger.warning(
            "Could not schedule remote OCR model-reload wakeup: %s",
            type(exc).__name__,
        )
        return None


def _session_in_transaction(db: Any) -> bool:
    """Return True if `db` already had an open transaction before a read helper ran."""
    in_tx = getattr(db, "in_transaction", None)
    if callable(in_tx):
        try:
            return bool(in_tx())
        except Exception:
            return False
    return False


async def _release_clean_self_opened_transaction(db: Any, *, was_in_tx: bool) -> None:
    """Release a helper's read-only transaction; rollback expires attached ORM rows."""
    if was_in_tx:
        return
    if (
        getattr(db, "new", None)
        or getattr(db, "dirty", None)
        or getattr(db, "deleted", None)
    ):
        return
    try:
        await db.rollback()
    except Exception:
        pass


_POST_OCR_SEMAPHORE_KEY: tuple[int, int] | None = None


def _post_ocr_semaphore() -> asyncio.Semaphore:
    global _POST_OCR_SEMAPHORE, _POST_OCR_SEMAPHORE_KEY
    limit = _post_ocr_concurrency_limit()
    try:
        loop_id = id(asyncio.get_running_loop())
    except RuntimeError:
        loop_id = 0
    key = (loop_id, limit)
    if _POST_OCR_SEMAPHORE is None or _POST_OCR_SEMAPHORE_KEY != key:
        _POST_OCR_SEMAPHORE = asyncio.Semaphore(limit)
        _POST_OCR_SEMAPHORE_KEY = key
    return _POST_OCR_SEMAPHORE


async def _run_post_ocr_guarded(submission_id: UUID) -> None:
    sem = _post_ocr_semaphore()
    async with sem:
        try:
            await run_parent_submission_post_ocr(submission_id)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.exception(
                "Unhandled exception in lightweight Stage 2+3 runner for submission %s: %s",
                submission_id,
                type(exc).__name__,
            )


def schedule_parent_submission_post_ocr(submission_id: UUID) -> asyncio.Task[Any] | None:
    """Schedule Stage 2+3 post-OCR check cleanly without importing heavy ML modules."""
    if _has_live_post_ocr_task(submission_id):
        return None
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return None
    task = loop.create_task(
        _run_post_ocr_guarded(submission_id),
        name=f"parent_submission_post_ocr_{submission_id}",
    )
    _POST_OCR_TASKS.add(task)
    task.add_done_callback(_POST_OCR_TASKS.discard)
    return task


async def _run_delayed_post_ocr_wakeup(delay_seconds: float) -> None:
    global _POST_OCR_WAKEUP_TASK, _POST_OCR_WAKEUP_DEADLINE
    try:
        await asyncio.sleep(max(0.01, float(delay_seconds)))
        await reconcile_orphaned_parent_submissions(
            stale_after_seconds=0,
            max_attempts=max_post_ocr_attempts(),
            reschedule=True,
        )
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        logger.warning(
            "Delayed post-OCR wakeup reconciler failed: %s",
            type(exc).__name__,
        )
    finally:
        current = asyncio.current_task()
        if _POST_OCR_WAKEUP_TASK is current:
            _POST_OCR_WAKEUP_TASK = None
            _POST_OCR_WAKEUP_DEADLINE = 0.0


def _schedule_delayed_post_ocr_wakeup(delay_seconds: float) -> asyncio.Task[Any] | None:
    """Coalesce delayed wake-up timers so deferred submissions auto-resume once RetryAfter matures."""
    global _POST_OCR_WAKEUP_TASK, _POST_OCR_WAKEUP_DEADLINE
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return None
    wait_for = max(0.01, float(delay_seconds))
    target_deadline = loop.time() + wait_for
    if _POST_OCR_WAKEUP_TASK is not None and not _POST_OCR_WAKEUP_TASK.done():
        if _POST_OCR_WAKEUP_DEADLINE <= target_deadline + 0.5:
            return _POST_OCR_WAKEUP_TASK
        _POST_OCR_WAKEUP_TASK.cancel()
    _POST_OCR_WAKEUP_DEADLINE = target_deadline
    task = loop.create_task(
        _run_delayed_post_ocr_wakeup(wait_for),
        name="parent_submission_post_ocr_delayed_wakeup",
    )
    _POST_OCR_WAKEUP_TASK = task
    return task


async def shutdown_post_ocr_tasks(*, timeout_seconds: float = 5.0) -> None:
    global _POST_OCR_WAKEUP_TASK, _POST_OCR_WAKEUP_DEADLINE
    pending = [task for task in list(_POST_OCR_TASKS) if not task.done()]
    if _POST_OCR_WAKEUP_TASK is not None and not _POST_OCR_WAKEUP_TASK.done():
        pending.append(_POST_OCR_WAKEUP_TASK)
    _POST_OCR_WAKEUP_TASK = None
    _POST_OCR_WAKEUP_DEADLINE = 0.0
    if not pending:
        return
    for task in pending:
        task.cancel()
    await asyncio.wait(pending, timeout=timeout_seconds)


_TRANSIENT_POST_OCR_ERROR_CODES = {
    "PROVIDER_QUOTA",
    "PROVIDER_UNAVAILABLE",
    "PROVIDER_TIMEOUT",
    "PROVIDER_NETWORK",
    "ALL_PROVIDERS_FAILED",
    "CHILD_SAFETY_TIMEOUT",
    "DOCUMENT_TIMEOUT",
    "BUDGET_EXHAUSTED",
}

_NON_DEFERRABLE_POST_OCR_ERROR_CODES = {
    "NO_AI_PROVIDER_CONFIGURED",
    "PROVIDER_AUTHENTICATION",
    "MODEL_UNAVAILABLE",
    "INVALID_AI_CONFIGURATION",
    "INVALID_CHUNK_PLAN",
    "WORD_BOX_MISMATCH",
    "EMPTY_PROOFREAD_OUTPUT",
    "INVALID_SAFETY_RESPONSE",
    "INVALID_SAFETY_FINDINGS",
    # A report claiming success without evidence for every text segment
    # is a failed check. Transient provider failures have their own codes.
    "INCOMPLETE_CHUNK_COVERAGE",
    "SOURCE_IMAGE_HASH_MISMATCH",
}


def _is_transient_post_ocr_error(exc: Exception) -> bool:
    from app.services.ocr_ai.exceptions import OcrConfigurationError

    if isinstance(exc, OcrConfigurationError):
        return False
    code = str(getattr(exc, "code", "") or "").upper()
    if code in {
        "NO_AI_PROVIDER_CONFIGURED",
        "ALL_PROVIDERS_SKIPPED",
        "PROVIDER_AUTHENTICATION",
        "MODEL_UNAVAILABLE",
        "INVALID_AI_CONFIGURATION",
    }:
        return False
    status_code = getattr(exc, "status_code", None)
    if code in _TRANSIENT_POST_OCR_ERROR_CODES:
        return True
    if isinstance(status_code, int) and (status_code == 429 or 500 <= status_code < 600):
        return True
    if isinstance(exc, (TimeoutError, ConnectionError, httpx.TimeoutException, httpx.NetworkError, httpx.RemoteProtocolError)):
        return True
    msg = str(exc).lower()
    return (
        "timeout" in msg
        or "429" in msg
        or "503" in msg
        or "502" in msg
        or "504" in msg
        or "connection reset" in msg
        or "temporarily unavailable" in msg
    )


def _inspect_shared_circuit_breaker_for_post_ocr() -> tuple[float, bool, bool]:
    """Return (transient_cooldown_s, has_open_transient, all_open_are_auth_or_config)."""
    try:
        from app.services.ai_capability_router import get_shared_ai_circuit_breaker

        cb = get_shared_ai_circuit_breaker()
        snap = cb.snapshot() if hasattr(cb, "snapshot") else {}
    except Exception:
        return 0.0, False, False

    if not isinstance(snap, dict) or not snap:
        return 0.0, False, False

    open_entries = [
        entry
        for entry in snap.values()
        if isinstance(entry, dict) and str(entry.get("state") or "").upper() == "OPEN"
    ]
    if not open_entries:
        return 0.0, False, False

    auth_or_config_kinds = {"AUTH_FAILURE", "PERMISSION_FAILURE", "UNSUPPORTED_CAPABILITY"}
    transient_cooldowns: list[float] = []
    all_auth_or_config = True
    for entry in open_entries:
        kind = str(entry.get("last_error_kind") or "").upper()
        http_status = entry.get("last_http_status")
        is_auth_or_config = kind in auth_or_config_kinds or http_status in {401, 403, 404}
        if not is_auth_or_config:
            all_auth_or_config = False
            rem = float(entry.get("cooldown_remaining_seconds") or 0.0)
            if rem > 0.0:
                transient_cooldowns.append(rem)

    short_cooldowns = [c for c in transient_cooldowns if c <= 600.0]
    if short_cooldowns:
        cooldown = max(short_cooldowns)
    elif transient_cooldowns:
        cooldown = min(300.0, min(transient_cooldowns))
    else:
        cooldown = 0.0
    return cooldown, bool(transient_cooldowns or not all_auth_or_config), all_auth_or_config


def _events_indicate_auth_error(events: list[dict[str, Any]] | None) -> tuple[bool, bool]:
    """Return (any_auth_error, all_failed_are_auth_error)."""
    if not events:
        return False, False
    any_auth = False
    failed_count = 0
    auth_failed_count = 0
    for evt in events:
        if not isinstance(evt, dict):
            continue
        code = str(evt.get("error_code") or "").upper()
        http_status = evt.get("http_status")
        is_auth = code == "PROVIDER_AUTHENTICATION" or http_status in (401, 403)
        if is_auth:
            any_auth = True
        if evt.get("availability") is False or code:
            failed_count += 1
            if is_auth:
                auth_failed_count += 1
    return any_auth, (failed_count > 0 and failed_count == auth_failed_count)


def _should_defer_post_ocr_error(
    exc: Exception,
    events: list[dict[str, Any]] | None = None,
) -> tuple[bool, float]:
    """Decide whether a Stage 2/3 failure should defer with RetryAfter instead of failing closed."""
    from app.services.ocr_ai.exceptions import OcrConfigurationError

    if isinstance(exc, OcrConfigurationError):
        return False, 0.0
    code = str(getattr(exc, "code", "") or "").upper()
    if code in _NON_DEFERRABLE_POST_OCR_ERROR_CODES or "HASH_MISMATCH" in str(exc):
        return False, 0.0

    any_auth_evt, all_failed_auth = _events_indicate_auth_error(events)
    if all_failed_auth:
        return False, 0.0

    cb_cooldown, _has_open_transient, all_open_auth_or_config = (
        _inspect_shared_circuit_breaker_for_post_ocr()
    )

    if _is_transient_post_ocr_error(exc):
        return True, cb_cooldown

    if code == "ALL_PROVIDERS_SKIPPED":
        if any_auth_evt or all_open_auth_or_config:
            return False, 0.0
        return True, cb_cooldown

    return False, 0.0


def _compute_post_ocr_defer_delay_seconds(attempts: int, cb_cooldown: float = 0.0) -> float:
    raw_override = (os.getenv("VIREAD_POST_OCR_TEST_DEFER_SECONDS") or "").strip()
    if APP_ENVIRONMENT == "test" and raw_override:
        try:
            return max(0.01, min(300.0, float(raw_override)))
        except ValueError:
            pass
    jitter = random.uniform(2.0, 8.0)
    backoff = 20.0 * (2 ** min(max(0, int(attempts)), 4))
    delay = max(float(cb_cooldown) + jitter, backoff)
    return max(20.0, min(300.0, delay))


async def _release_parent_post_ocr_lease(submission_id: UUID, worker_id: str) -> None:
    try:
        async with AsyncSessionLocal() as db:
            locked = await db.scalar(
                select(ParentBookPageSubmission)
                .where(ParentBookPageSubmission.Id == submission_id)
                .with_for_update()
            )
            if locked is not None and locked.WorkerId == worker_id:
                locked.WorkerId = None
                locked.LeaseExpiresAt = None
                locked.UpdatedAt = datetime.now(timezone.utc)
                await db.commit()
            else:
                await db.rollback()
    except Exception:
        logger.warning(
            "Best-effort post-OCR lease release failed for submission %s",
            submission_id,
        )


async def _run_with_transient_retry(
    fn: Any,
    *,
    max_attempts: int = 3,
    base_delay_seconds: float | None = None,
) -> Any:
    delay_base = (
        0.01
        if APP_ENVIRONMENT == "test"
        else (1.0 if base_delay_seconds is None else max(0.0, float(base_delay_seconds)))
    )
    last_exc: Exception | None = None
    for attempt in range(1, max(1, int(max_attempts)) + 1):
        try:
            return await fn()
        except Exception as exc:
            last_exc = exc
            if attempt >= max_attempts or not _is_transient_post_ocr_error(exc):
                raise
            wait_for = delay_base * (2 ** (attempt - 1))
            if wait_for > 0:
                await asyncio.sleep(wait_for)
    assert last_exc is not None
    raise last_exc


async def run_parent_submission_post_ocr(
    submission_id: UUID,
    *,
    proofread_orchestrator: Any | None = None,
    safety_orchestrator: Any | None = None,
    download_bytes: Any | None = None,
) -> dict[str, Any]:
    """Run Stage 2 (AI proofread) & Stage 3 (child safety/quality) strictly using lightweight web deps."""
    from app.models import ParentBookPageSubmission
    from app.repositories.parent_private_book_repository import ParentPrivateBookRepository
    from app.services.ocr_ai.child_safety import (
        ChildSafetyError,
        build_private_book_child_safety_orchestrator,
        content_hash as safety_content_hash,
    )
    from app.services.ocr_ai.config import OcrCorrectionConfig
    from app.services.ocr_ai.orchestrator import OcrCorrectionOrchestrator, OcrOrchestrationError
    from app.services.ocr_ai.page_review import (
        UNAVAILABLE, book_context, complete_text_report, current_review, independent_text_safety_veto, review_page, reviewed_scope,
    )

    local_ai_enforced = not OcrCorrectionConfig.private_book_allow_cloud_ai()
    lease_worker_id = f"web-post-ocr-{os.getpid()}-{uuid4().hex}"
    lease_acquired = False
    lease_cleared = False

    async with AsyncSessionLocal() as db:
        row = await db.scalar(
            select(ParentBookPageSubmission)
            .where(ParentBookPageSubmission.Id == submission_id)
            .with_for_update(skip_locked=True)
        )
        if row is None or row.WorkflowStatus != "CHECKING":
            return {"status": "SKIPPED_NOT_CHECKING", "submission_id": str(submission_id)}
        if row.OcrStatus not in ("COMPLETED", "NO_TEXT_DETECTED"):
            return {"status": "WAITING_FOR_OCR", "submission_id": str(submission_id)}

        lease_now = datetime.now(timezone.utc)
        existing_lease_exp = row.LeaseExpiresAt
        if existing_lease_exp is not None and existing_lease_exp.tzinfo is None:
            existing_lease_exp = existing_lease_exp.replace(tzinfo=timezone.utc)
        existing_worker = str(row.WorkerId or "")
        if (
            existing_worker.startswith("web-post-ocr-")
            and existing_lease_exp is not None
            and existing_lease_exp > lease_now
        ):
            await db.rollback()
            return {"status": "SKIPPED_LEASED", "submission_id": str(submission_id)}

        row.WorkerId = lease_worker_id
        row.LeaseExpiresAt = lease_now + timedelta(seconds=DEFAULT_POST_OCR_LEASE_SECONDS)
        row.UpdatedAt = lease_now

        snapshot_book_id = row.BookId
        snapshot_version = int(row.SubmissionVersion)
        snapshot_candidate_hash = row.CandidateHash
        snapshot_source_sha256 = row.SourceSha256
        snapshot_storage_path = row.SourceStoragePath
        snapshot_ocr_text = str(row.OcrText or "")
        snapshot_ocr_words = list(row.OcrWordsJson or [])
        snapshot_ocr_meta = dict(row.OcrMetaJson or {}) if isinstance(row.OcrMetaJson, dict) else {}
        snapshot_is_image_only = bool(row.IsImageOnly)
        snapshot_proofread_status = str(row.ProofreadStatus)
        snapshot_uncertain = row.UncertainWordIndicesJson
        snapshot_tool_status = str(row.ToolCheckStatus)
        snapshot_candidate_text = str(row.CandidateText or "")
        snapshot_candidate_words = list(row.CandidateWordsJson or [])
        snapshot_committed_page_id = getattr(row, "CommittedPageId", None)
        snapshot_committed_revision_id = getattr(row, "CommittedRevisionId", None)
        snapshot_owner_parent_id = getattr(row, "OwnerParentId", None)
        snapshot_source_type = str(getattr(row, "SourceType", "") or "")
        snapshot_source_note = str(row.SourceNote or "")
        snapshot_attempts = int(row.Attempts or 0)
        snapshot_page_num = int(
            getattr(row, "TargetPageNumber", None)
            or getattr(row, "SourcePageNumber", None)
            or 1
        )
        committed_texts: list[tuple[int, str]] = []
        if snapshot_book_id is not None and hasattr(db, "execute"):
            try:
                committed_texts = await ParentPrivateBookRepository(db).list_committed_page_texts(
                    snapshot_book_id
                )
            except Exception:
                committed_texts = []
        await db.commit()
        lease_acquired = True

    try:
        # Lightweight CPU-only V2 content extraction (0 ML imports, <1s) when not yet recorded
        computed_smart_extraction_meta: dict[str, Any] | None = None
        computed_smart_extraction_obj: Any | None = None
        computed_smart_source_words: list[Any] = []
        proofread_input_text = snapshot_candidate_text or snapshot_ocr_text
        proofread_input_words = snapshot_candidate_words or snapshot_ocr_words
        if (
            not snapshot_is_image_only
            and snapshot_ocr_words
            and not isinstance(snapshot_ocr_meta.get("smart_ocr_extraction"), dict)
        ):
            try:
                from app.services.ocr_content_extraction import (
                    build_extraction_provenance_meta,
                    extract_ocr_content,
                    filter_word_dicts_by_extraction,
                    ocr_words_from_dicts,
                )
                from app.services.smart_studio_flags import SmartStudioFlags

                computed_smart_source_words = ocr_words_from_dicts(snapshot_ocr_words)
                if computed_smart_source_words:
                    computed_smart_extraction_obj = extract_ocr_content(
                        computed_smart_source_words,
                        page_number=max(1, snapshot_page_num),
                        flags=SmartStudioFlags.from_environment(),
                        book_id=snapshot_book_id,
                        book_page_id=snapshot_committed_page_id,
                        page_revision_id=snapshot_committed_revision_id,
                    )
                    computed_smart_extraction_meta = build_extraction_provenance_meta(
                        computed_smart_extraction_obj,
                        computed_smart_source_words,
                        allow_cloud_ai=not local_ai_enforced,
                    )
                    if (
                        computed_smart_extraction_obj.filter_mode == "active"
                        and computed_smart_extraction_obj.stats.exclude_blocks > 0
                        and computed_smart_extraction_obj.canonical_text.strip()
                        and snapshot_proofread_status in ("PENDING", "RUNNING", "FAILED")
                    ):
                        filtered_post_words = filter_word_dicts_by_extraction(
                            snapshot_ocr_words, computed_smart_extraction_obj
                        )
                        if filtered_post_words:
                            proofread_input_text = normalize_private_book_text(
                                computed_smart_extraction_obj.canonical_text
                            )
                            proofread_input_words = filtered_post_words
            except Exception as exc:
                logger.warning(
                    "Non-fatal post-OCR CPU extraction skipped for submission %s: %s",
                    submission_id,
                    type(exc).__name__,
                )

        image_bytes: bytes | None = None
        review_context: str | None = None
        # Stage 2: AI proofreading (privacy-safe local default; respects PRIVATE_BOOK_ALLOW_CLOUD_AI)
        if (
            not snapshot_is_image_only
            and snapshot_proofread_status in ("PENDING", "RUNNING", "FAILED")
        ):
            events: list[dict[str, object]] = []
            try:
                downloader = download_bytes or (
                    lambda path: storage_service.download_object(
                        path, bucket_name=SUPABASE_PRIVATE_BOOKS_BUCKET
                    )
                )
                image_bytes = await _run_with_transient_retry(
                    lambda: asyncio.to_thread(downloader, snapshot_storage_path),
                    max_attempts=3,
                )
                if hashlib.sha256(image_bytes).hexdigest() != snapshot_source_sha256:
                    raise RuntimeError("SOURCE_IMAGE_HASH_MISMATCH")

                # Filter standalone punctuation (e.g. Vietnamese dialogue dash '–'/'—')
                # identically to chunk_ocr_text(..., word_normalizer=normalize_word) so
                # word_boxes always match len(plan.tokens) 1-to-1 with zero WORD_BOX_MISMATCH.
                tokens = [
                    t
                    for t in _WHITESPACE_RE.split(normalize_private_book_text(proofread_input_text))
                    if t and normalize_word(t)
                ]
                filtered_ocr_words = [
                    w
                    for w in proofread_input_words
                    if isinstance(w, dict) and normalize_word(str(w.get("text") or ""))
                ]
                word_boxes: list[tuple[float, float, float, float]] = []
                for idx in range(len(tokens)):
                    box = None
                    if idx < len(filtered_ocr_words):
                        box = _extract_word_bbox_list(filtered_ocr_words[idx])
                    if box is None:
                        box = [0.0, 0.0, 1.0, 1.0]
                    word_boxes.append((box[0], box[1], box[2], box[3]))

                uncertain_set: set[int] = set()

                def _on_event(evt: dict[str, object]) -> None:
                    if evt.get("status") == "started":
                        return
                    if len(events) < 30:
                        events.append(
                            {
                                "provider": str(evt.get("provider") or "unknown"),
                                "model": evt.get("model"),
                                "stage": "PROOFREADING",
                                "chunk_id": evt.get("chunk_id"),
                                "availability": evt.get("availability"),
                                "error_code": evt.get("error_code"),
                                "http_status": evt.get("http_status"),
                                "duration_ms": evt.get("duration_ms"),
                            }
                        )

                def _on_uncertain(_chunk_id: int, indices: tuple[int, ...]) -> None:
                    uncertain_set.update(int(i) for i in indices)

                async def _invoke_proofread() -> str:
                    uncertain_set.clear()
                    orchestrator = proofread_orchestrator or OcrCorrectionOrchestrator(
                        OcrCorrectionConfig.from_environment_for_private_book()
                    )
                    return await orchestrator.correct(
                        proofread_input_text,
                        image_bytes,
                        word_boxes,
                        on_provider_event=_on_event,
                        on_uncertain_tokens=_on_uncertain,
                        word_normalizer=normalize_word,
                    )

                # The mandatory review below checks the final text as-is.
                proofread_text = (
                    proofread_input_text if preserve_draft_text()
                    else await _run_with_transient_retry(_invoke_proofread, max_attempts=3)
                )
                proofread_text = normalize_private_book_text(proofread_text)
                if not proofread_text:
                    raise OcrOrchestrationError("EMPTY_PROOFREAD_OUTPUT")
                proofread_hash = safety_content_hash(proofread_text)
                suggestions = build_proofread_suggestions(
                    proofread_input_words or proofread_input_text,
                    proofread_text,
                    uncertain_set,
                )
                aligned_words = align_edited_text_to_words(proofread_text, proofread_input_words)
                new_candidate_hash = compute_candidate_hash(
                    proofread_text,
                    source_sha256=snapshot_source_sha256,
                    is_image_only=False,
                )
            except Exception as exc:
                error_code = (
                    getattr(exc, "code", None)
                    if isinstance(exc, (OcrOrchestrationError, OcrConfigurationError))
                    else ("SOURCE_IMAGE_HASH_MISMATCH" if "HASH_MISMATCH" in str(exc) else "PROOFREAD_FAILED")
                ) or "PROOFREAD_FAILED"
                should_defer, cb_cooldown = _should_defer_post_ocr_error(exc, events)
                if should_defer and snapshot_attempts < max_post_ocr_attempts():
                    delay_seconds = _compute_post_ocr_defer_delay_seconds(
                        snapshot_attempts, cb_cooldown
                    )
                    retry_after = await _persist_parent_post_ocr_deferral(
                        submission_id=submission_id, expected_worker_id=lease_worker_id,
                        expected_version=snapshot_version,
                        expected_candidate_hash=snapshot_candidate_hash,
                        stage="PROOFREADING",
                        error_code=str(error_code)[:72],
                        delay_seconds=delay_seconds,
                        provider_events=events,
                    )
                    lease_cleared = True
                    if retry_after is not None:
                        _schedule_delayed_post_ocr_wakeup(delay_seconds)
                    return {
                        "status": "DEFERRED",
                        "stage": "PROOFREADING",
                        "error_code": error_code,
                        "retry_after": retry_after.isoformat() if retry_after else None,
                        "retry_after_seconds": round(delay_seconds, 2),
                    }
                await _persist_parent_post_ocr_failure(
                    submission_id=submission_id, expected_worker_id=lease_worker_id,
                    expected_version=snapshot_version,
                    expected_candidate_hash=snapshot_candidate_hash,
                    stage="PROOFREADING",
                    error_code=str(error_code)[:72],
                    provider_events=events,
                )
                lease_cleared = True
                return {"status": "CHECK_FAILED", "stage": "PROOFREADING", "error_code": error_code}

            async with AsyncSessionLocal() as db:
                locked = await db.scalar(
                    select(ParentBookPageSubmission)
                    .where(ParentBookPageSubmission.Id == submission_id)
                    .with_for_update()
                )
                if (
                    locked is None
                    or locked.WorkflowStatus != "CHECKING"
                    or int(locked.SubmissionVersion) != snapshot_version
                    or locked.CandidateHash != snapshot_candidate_hash
                    or locked.SourceSha256 != snapshot_source_sha256
                    or locked.SourceStoragePath != snapshot_storage_path
                    or locked.BookId != snapshot_book_id or locked.OwnerParentId != snapshot_owner_parent_id
                    or locked.WorkerId != lease_worker_id
                    or not locked.LeaseExpiresAt or locked.LeaseExpiresAt <= datetime.now(timezone.utc)
                ):
                    await db.rollback()
                    return {"status": "STALE_DISCARDED", "submission_id": str(submission_id)}

                now = datetime.now(timezone.utc)
                if computed_smart_extraction_meta is not None:
                    updated_ocr_meta = dict(locked.OcrMetaJson or {}) if isinstance(locked.OcrMetaJson, dict) else {}
                    updated_ocr_meta["smart_ocr_extraction"] = computed_smart_extraction_meta
                    locked.OcrMetaJson = updated_ocr_meta
                locked.ProofreadStatus = "COMPLETED"
                locked.ProofreadText = proofread_text
                locked.ProofreadHash = proofread_hash
                locked.ProofreadSuggestionsJson = suggestions
                locked.UncertainWordIndicesJson = sorted(uncertain_set)
                locked.ProofreadProviderEventsJson = events
                locked.ProofreadErrorCode = None
                locked.CandidateText = proofread_text
                locked.CandidateWordsJson = aligned_words
                locked.CandidateHash = new_candidate_hash
                locked.RetryAfter = None
                locked.SpellingAcceptedAt = (
                    now if not preserve_draft_text() and should_auto_accept_spelling(suggestions, uncertain_set) else None
                )
                locked.OptimisticLockVersion = int(locked.OptimisticLockVersion or 1) + 1
                locked.UpdatedAt = now
                if (
                    computed_smart_extraction_obj is not None
                    and snapshot_book_id is not None
                    and snapshot_committed_page_id is not None
                ):
                    from app.services.ocr_content_extraction import persist_extraction_savepoint_safe

                    await persist_extraction_savepoint_safe(
                        db,
                        book_id=snapshot_book_id,
                        page_id=snapshot_committed_page_id,
                        page_revision_id=snapshot_committed_revision_id,
                        owner_id=snapshot_owner_parent_id,
                        extraction=computed_smart_extraction_obj,
                        source_words=computed_smart_source_words,
                    )
                snapshot_candidate_text = proofread_text
                snapshot_candidate_hash = new_candidate_hash
                snapshot_proofread_status = "COMPLETED"
                snapshot_uncertain = sorted(uncertain_set)
                snapshot_tool_status = str(locked.ToolCheckStatus)
                await db.commit()

        # Stage 3: Deterministic rules + Duplicate detection + Child Safety + Rights check (fail-closed!)
        if snapshot_tool_status in ("PENDING", "RUNNING", "FAILED"):
            workflow_id = uuid4()
            text_to_check = normalize_private_book_text(snapshot_candidate_text)
            safety_events: list[dict[str, Any]] = []
            safety_confirmed = False
            text_veto: bool | None = None
            review_reason: str | None = None
            missing_text = snapshot_is_image_only or not text_to_check
            if missing_text:
                text_veto = False

            if snapshot_is_image_only:
                findings_payload = build_image_only_findings(snapshot_source_sha256)
                scope = {**build_tool_check_scope(
                    chunks_checked=0,
                    total_chunks=0,
                    requires_admin_visual_review=not final_text_only(),
                    local_ai_enforced=local_ai_enforced,
                ), "covers_all_chunks": False}
                suitability = "REVIEW_REQUIRED"
                policy_blocked = False
                tool_check_status = "NEEDS_MANUAL_REVIEW"
                is_clean = False
            elif not text_to_check:
                findings_payload = build_empty_text_findings(snapshot_source_sha256)
                scope = {**build_tool_check_scope(
                    chunks_checked=0,
                    total_chunks=0,
                    requires_admin_visual_review=not final_text_only(),
                    local_ai_enforced=local_ai_enforced,
                ), "covers_all_chunks": False}
                suitability = "REVIEW_REQUIRED"
                policy_blocked = False
                tool_check_status = "NEEDS_MANUAL_REVIEW"
                is_clean = False
            else:
                duplicate_page = find_text_duplicate(
                    text_to_check, committed_texts,
                    own_page_number=snapshot_page_num if snapshot_committed_page_id else None,
                )
                has_duplicate = duplicate_page is not None
                if not has_duplicate:
                    async with AsyncSessionLocal() as db:
                        if hasattr(db, "execute"):
                            has_duplicate, duplicate_page = find_staged_text_duplicate(
                                text_to_check, await ParentPrivateBookRepository(db).list_staged_duplicate_texts(
                                    snapshot_book_id, snapshot_owner_parent_id, submission_id,
                                ),
                            )
                        await db.rollback()
                if has_duplicate:
                    async with AsyncSessionLocal() as db:
                        locked = await db.scalar(
                            select(ParentBookPageSubmission)
                            .where(ParentBookPageSubmission.Id == submission_id)
                            .with_for_update()
                        )
                        if (
                            locked is None or locked.WorkflowStatus != "CHECKING"
                            or int(locked.SubmissionVersion) != snapshot_version
                            or locked.CandidateHash != snapshot_candidate_hash
                            or locked.SourceSha256 != snapshot_source_sha256
                            or locked.SourceStoragePath != snapshot_storage_path
                            or locked.BookId != snapshot_book_id or locked.OwnerParentId != snapshot_owner_parent_id
                            or locked.WorkerId != lease_worker_id
                            or not locked.LeaseExpiresAt or locked.LeaseExpiresAt <= datetime.now(timezone.utc)
                        ):
                            await db.rollback()
                            return {"status": "STALE_DISCARDED", "submission_id": str(submission_id)}
                        if pause_for_text_duplicate(locked, duplicate_page, datetime.now(timezone.utc)):
                            await db.commit()
                            lease_cleared = True
                            return {"status": "NEEDS_RECHECK", "submission_id": str(submission_id)}
                        await db.rollback()
                findings_payload = build_rule_findings(text_to_check)
                try:
                    safety_runner = safety_orchestrator or build_private_book_child_safety_orchestrator()
                    safety_result = await _run_with_transient_retry(
                        lambda: safety_runner.analyze(text_to_check),
                        max_attempts=3,
                    )
                    if not isinstance(safety_result, dict) or not safety_result.get("suitability"):
                        raise ChildSafetyError("INVALID_SAFETY_RESPONSE", [])
                    suitability = str(safety_result.get("suitability") or "REVIEW_REQUIRED")
                    raw_findings = safety_result.get("findings")
                    if not isinstance(raw_findings, list) or any(not isinstance(finding, dict) for finding in raw_findings):
                        raise ChildSafetyError("INVALID_SAFETY_FINDINGS", [])
                    raw_events = safety_result.get("provider_events")
                    if isinstance(raw_events, list):
                        safety_events = compact_provider_events(list(raw_events)[:20])
                    # Never infer chunk coverage from a truncated event log or
                    # manufacture a successful chunk when the provider sent none.
                    if not complete_text_report(safety_result, text_to_check):
                        raise ChildSafetyError("INCOMPLETE_CHUNK_COVERAGE", safety_events)
                    chunks_checked = safety_result["chunks_completed"]
                    total_chunks = safety_result["chunks_total"]
                    safety_confirmed = suitability == "SUITABLE" and raw_findings == []
                    formatted_safety, has_high_safety = format_safety_findings(
                        raw_findings, suitability=suitability
                    )
                    findings_payload.extend(formatted_safety)

                    # Run the same mandatory, independent review as local uploads.
                    # On a resumed job the original pixels must be fetched again.
                    review = None
                    if safety_confirmed:
                        # Check the existing independent text veto even when ordinary
                        # OCR rules would otherwise skip the full page review.
                        async with AsyncSessionLocal() as lookup:
                            book = await ParentPrivateBookRepository(lookup).get_owned_private_book(
                                snapshot_book_id, snapshot_owner_parent_id,
                            )
                            if book is None or book.ModerationStatus != "ACTIVE" or book.IsDeleted:
                                raise ChildSafetyError("SOURCE_BOOK_UNAVAILABLE", safety_events)
                            review_context = book_context(book.Title, book.Author)
                            await lookup.rollback()
                        text_veto = independent_text_safety_veto(text_to_check, review_context)
                        if (
                            snapshot_proofread_status == "COMPLETED" and isinstance(snapshot_uncertain, list)
                            and bool(snapshot_uncertain)
                            and snapshot_candidate_hash == compute_candidate_hash(text_to_check, source_sha256=snapshot_source_sha256)
                        ):
                            findings_payload.append({
                                "finding_id": workflow_id.hex, "source": "RULE", "category": "UNCERTAIN_SPELLING",
                                "severity": "MEDIUM", "content_type": "DESCRIPTION", "excerpt": "",
                                "explanation": "Còn chữ chưa chắc chắn.",
                                "recommendation": "Sửa chữ chưa đúng và kiểm tra lại trang.",
                            })
                        if text_veto:
                            # A known quality issue must never mask an independent
                            # potential child-safety issue. No further model can waive it.
                            findings_payload.append(build_independent_text_veto_finding(workflow_id))
                            has_high_safety = True
                            suitability = "REVIEW_REQUIRED"
                            review_reason = "CHECK_CONTENT"
                    if safety_confirmed and not findings_payload:
                        if (
                            snapshot_proofread_status != "COMPLETED" or snapshot_uncertain != []
                            or snapshot_candidate_hash != compute_candidate_hash(
                                text_to_check, source_sha256=snapshot_source_sha256
                            )
                        ):
                            raise ChildSafetyError("UNCERTAIN_SPELLING", safety_events)
                        if image_bytes is None:
                            fetch_image = download_bytes or (
                                lambda path: storage_service.download_object(
                                    path, bucket_name=SUPABASE_PRIVATE_BOOKS_BUCKET
                                )
                            )
                            image_bytes = await _run_with_transient_retry(
                                lambda: asyncio.to_thread(fetch_image, snapshot_storage_path),
                            )
                        review = await review_page(
                            image_bytes=image_bytes, expected_sha256=snapshot_source_sha256,
                            text=text_to_check, private=True, context=review_context,
                            text_report=safety_result,
                        )
                        review_reason = review.reason
                        if review.status == UNAVAILABLE:
                            raise ChildSafetyError(review.reason, safety_events)
                        if not review.approved or not current_review(
                            review.receipt, image_sha256=snapshot_source_sha256,
                            text=text_to_check, context=review_context,
                        ):
                            suitability = "REVIEW_REQUIRED"
                            has_high_safety = review.reason in {"CHECK_IMAGE", "CHECK_CONTENT"}
                            findings_payload.append({
                                "finding_id": workflow_id.hex, "source": "RULE",
                                "category": review.reason, "severity": "HIGH" if has_high_safety else "MEDIUM",
                                "content_type": "DESCRIPTION", "excerpt": "",
                                "explanation": "Trang chưa đạt đủ điều kiện để bé đọc.",
                                "recommendation": "Hãy kiểm tra lại chính tả và nội dung trước khi gửi lại.",
                            })
                except Exception as exc:
                    error_code = (
                        getattr(exc, "code", None)
                        or ("CHILD_SAFETY_TIMEOUT" if "timeout" in str(exc).lower() else "CHILD_SAFETY_CHECK_FAILED")
                    )
                    err_events = (
                        compact_provider_events(getattr(exc, "provider_events", None) or [])
                        if isinstance(exc, ChildSafetyError)
                        else safety_events
                    )
                    should_defer, cb_cooldown = _should_defer_post_ocr_error(exc, err_events)
                    if should_defer and snapshot_attempts < max_post_ocr_attempts():
                        delay_seconds = _compute_post_ocr_defer_delay_seconds(
                            snapshot_attempts, cb_cooldown
                        )
                        retry_after = await _persist_parent_post_ocr_deferral(
                            submission_id=submission_id, expected_worker_id=lease_worker_id,
                            expected_version=snapshot_version,
                            expected_candidate_hash=snapshot_candidate_hash,
                            stage="TOOL_CHECK",
                            error_code=str(error_code)[:72],
                            delay_seconds=delay_seconds,
                            provider_events=err_events,
                            workflow_id=workflow_id,
                        )
                        lease_cleared = True
                        if retry_after is not None:
                            _schedule_delayed_post_ocr_wakeup(delay_seconds)
                        return {
                            "status": "DEFERRED",
                            "stage": "TOOL_CHECK",
                            "error_code": error_code,
                            "retry_after": retry_after.isoformat() if retry_after else None,
                            "retry_after_seconds": round(delay_seconds, 2),
                        }
                    await _persist_parent_post_ocr_failure(
                        submission_id=submission_id, expected_worker_id=lease_worker_id,
                        expected_version=snapshot_version,
                        expected_candidate_hash=snapshot_candidate_hash,
                        stage="TOOL_CHECK",
                        error_code=str(error_code)[:72],
                        provider_events=err_events,
                        workflow_id=workflow_id,
                    )
                    lease_cleared = True
                    return {"status": "CHECK_FAILED", "stage": "TOOL_CHECK", "error_code": error_code}

                rights_finding = build_rights_declaration_finding(
                    source_type=snapshot_source_type,
                    source_note=snapshot_source_note,
                    source_sha256=snapshot_source_sha256,
                )
                if rights_finding is not None:
                    findings_payload.append(rights_finding)

                policy_blocked = bool(has_high_safety)
                is_clean = bool(
                    review and review.approved and review.receipt
                    and suitability == "SUITABLE" and not findings_payload and not policy_blocked
                )
                if is_clean:
                    scope = reviewed_scope(review.receipt, local_ai_enforced=local_ai_enforced)
                else:
                    scope = build_tool_check_scope(
                        chunks_checked=chunks_checked, total_chunks=total_chunks,
                        requires_admin_visual_review=not final_text_only(), local_ai_enforced=local_ai_enforced,
                    )
                tool_check_status = (
                    "PASSED"
                    if is_clean
                    else ("FLAGGED" if (findings_payload or suitability != "SUITABLE") else "NEEDS_MANUAL_REVIEW")
                )

            async with AsyncSessionLocal() as db:
                if is_clean:
                    book = await ParentPrivateBookRepository(db).get_owned_private_book(
                        snapshot_book_id, snapshot_owner_parent_id, lock=True,
                    )
                    if (
                        book is None or book.IsDeleted or book.ModerationStatus != "ACTIVE"
                        or book_context(book.Title, book.Author) != review_context
                    ):
                        await db.rollback()
                        return {"status": "STALE_DISCARDED", "submission_id": str(submission_id)}
                locked = await db.scalar(
                    select(ParentBookPageSubmission)
                    .where(ParentBookPageSubmission.Id == submission_id)
                    .with_for_update()
                )
                if (
                    locked is None
                    or locked.WorkflowStatus != "CHECKING"
                    or int(locked.SubmissionVersion) != snapshot_version
                    or locked.CandidateHash != snapshot_candidate_hash
                    or locked.SourceSha256 != snapshot_source_sha256
                    or locked.SourceStoragePath != snapshot_storage_path
                    or locked.BookId != snapshot_book_id or locked.OwnerParentId != snapshot_owner_parent_id
                    or locked.WorkerId != lease_worker_id
                    or not locked.LeaseExpiresAt or locked.LeaseExpiresAt <= datetime.now(timezone.utc)
                ):
                    await db.rollback()
                    return {"status": "STALE_DISCARDED", "submission_id": str(submission_id)}

                now = datetime.now(timezone.utc)
                if computed_smart_extraction_meta is not None and not isinstance(
                    (locked.OcrMetaJson or {}).get("smart_ocr_extraction")
                    if isinstance(locked.OcrMetaJson, dict)
                    else None,
                    dict,
                ):
                    updated_ocr_meta = (
                        dict(locked.OcrMetaJson or {})
                        if isinstance(locked.OcrMetaJson, dict)
                        else {}
                    )
                    updated_ocr_meta["smart_ocr_extraction"] = computed_smart_extraction_meta
                    locked.OcrMetaJson = updated_ocr_meta
                if is_clean and (
                    locked.UncertainWordIndicesJson != [] or locked.ProofreadStatus != "COMPLETED"
                    or locked.IsImageOnly or locked.OcrStatus != "COMPLETED"
                    or not current_review(
                        scope["page_review"], image_sha256=locked.SourceSha256,
                        text=locked.CandidateText, context=review_context,
                    )
                ):
                    await db.rollback()
                    return {"status": "STALE_DISCARDED", "submission_id": str(submission_id)}
                locked.ToolCheckStatus = tool_check_status
                if is_clean and preserve_draft_text() and not locked.ProofreadSuggestionsJson:
                    locked.SpellingAcceptedAt = now
                if missing_text and not locked.CandidateHash:
                    locked.CandidateHash = compute_candidate_hash(
                        "", source_sha256=snapshot_source_sha256, is_image_only=snapshot_is_image_only,
                    )
                locked.ToolCheckInputHash = locked.CandidateHash if missing_text else snapshot_candidate_hash
                locked.ToolCheckSuitability = suitability
                locked.ToolCheckScopeJson = scope
                locked.ToolCheckFindingsJson = findings_payload
                locked.ToolCheckProviderEventsJson = safety_events
                locked.ToolCheckErrorCode = None
                locked.ToolCheckPolicyBlocked = policy_blocked
                locked.ToolCheckWorkflowId = workflow_id
                locked.ToolCheckCompletedAt = now
                final_status = "PASSED_READY_TO_ADD" if is_clean else classify_parent_hold(
                    findings_payload, safety_confirmed=safety_confirmed, text_veto=text_veto,
                    review_reason=review_reason, policy_blocked=policy_blocked, missing_text=missing_text,
                )
                locked.WorkflowStatus = final_status
                locked.ToolCheckScopeJson = bind_parent_hold_scope(scope, locked, final_status)
                locked.WorkerId = None
                locked.LeaseExpiresAt = None
                locked.RetryAfter = None
                locked.OptimisticLockVersion = int(locked.OptimisticLockVersion or 1) + 1
                locked.UpdatedAt = now
                await db.commit()
                lease_cleared = True
                return {"status": final_status, "submission_id": str(submission_id)}

        return {"status": "COMPLETED", "submission_id": str(submission_id)}
    finally:
        if lease_acquired and not lease_cleared:
            try:
                await asyncio.shield(
                    _release_parent_post_ocr_lease(submission_id, lease_worker_id)
                )
            except BaseException:
                pass


async def _persist_parent_post_ocr_deferral(
    *,
    submission_id: UUID,
    expected_worker_id: str,
    expected_version: int,
    expected_candidate_hash: str | None,
    stage: str,
    error_code: str,
    delay_seconds: float,
    provider_events: list[dict[str, Any]] | None = None,
    workflow_id: UUID | None = None,
) -> datetime | None:
    async with AsyncSessionLocal() as db:
        locked = await db.scalar(
            select(ParentBookPageSubmission)
            .where(ParentBookPageSubmission.Id == submission_id)
            .with_for_update()
        )
        if (
            locked is None
            or locked.WorkflowStatus != "CHECKING"
            or locked.WorkerId != expected_worker_id
            or int(locked.SubmissionVersion) != expected_version
            or locked.CandidateHash != expected_candidate_hash
        ):
            await db.rollback()
            return None
        now = datetime.now(timezone.utc)
        retry_after = now + timedelta(seconds=max(0.01, float(delay_seconds)))
        if stage == "PROOFREADING":
            locked.ProofreadStatus = "PENDING"
            locked.ProofreadErrorCode = error_code
            if provider_events:
                locked.ProofreadProviderEventsJson = provider_events
        else:
            locked.ToolCheckStatus = "PENDING"
            locked.ToolCheckErrorCode = error_code
            if provider_events:
                locked.ToolCheckProviderEventsJson = provider_events
            if workflow_id is not None:
                locked.ToolCheckWorkflowId = workflow_id
        locked.WorkflowStatus = "CHECKING"
        locked.Attempts = int(locked.Attempts or 0) + 1
        locked.RetryAfter = retry_after
        locked.WorkerId = None
        locked.LeaseExpiresAt = None
        locked.OptimisticLockVersion = int(locked.OptimisticLockVersion or 1) + 1
        locked.UpdatedAt = now
        await db.commit()
        return retry_after


async def _persist_parent_post_ocr_failure(
    *,
    submission_id: UUID,
    expected_worker_id: str,
    expected_version: int,
    expected_candidate_hash: str | None,
    stage: str,
    error_code: str,
    provider_events: list[dict[str, Any]] | None = None,
    workflow_id: UUID | None = None,
) -> None:
    async with AsyncSessionLocal() as db:
        locked = await db.scalar(
            select(ParentBookPageSubmission)
            .where(ParentBookPageSubmission.Id == submission_id)
            .with_for_update()
        )
        if (
            locked is None
            or locked.WorkflowStatus != "CHECKING"
            or locked.WorkerId != expected_worker_id
            or int(locked.SubmissionVersion) != expected_version
            or locked.CandidateHash != expected_candidate_hash
        ):
            await db.rollback()
            return
        now = datetime.now(timezone.utc)
        if stage == "PROOFREADING":
            locked.ProofreadStatus = "FAILED"
            locked.ProofreadErrorCode = error_code
            if provider_events:
                locked.ProofreadProviderEventsJson = provider_events
        else:
            locked.ToolCheckStatus = "FAILED"
            locked.ToolCheckErrorCode = error_code
            locked.ToolCheckSuitability = None
            if provider_events:
                locked.ToolCheckProviderEventsJson = provider_events
            if workflow_id is not None:
                locked.ToolCheckWorkflowId = workflow_id
        locked.WorkflowStatus = "CHECK_FAILED"
        locked.WorkerId = None
        locked.LeaseExpiresAt = None
        locked.RetryAfter = None
        locked.OptimisticLockVersion = int(locked.OptimisticLockVersion or 1) + 1
        locked.UpdatedAt = now
        await db.commit()


def _has_live_post_ocr_task(submission_id: UUID) -> bool:
    expected_name = f"parent_submission_post_ocr_{submission_id}"
    return any(
        not task.done() and task.get_name() == expected_name
        for task in list(_POST_OCR_TASKS)
    )


async def reconcile_orphaned_parent_submissions(
    db: AsyncSession | None = None,
    *,
    stale_after_seconds: int = 90,
    max_attempts: int | None = None,
    limit: int = 50,
    reschedule: bool = True,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Reclaim `CHECKING` parent submissions orphaned after a Render web restart or due after RetryAfter.

    In `remote_worker` mode, Stage 2+3 post-OCR runs on the web tier without ML
    weights. If the web dyno restarts mid-stage, rows stay in `CHECKING` with
    `OcrStatus IN ('COMPLETED', 'NO_TEXT_DETECTED')` and pending proofread/tool
    check. This reconciler respects active `LeaseExpiresAt` and future `RetryAfter`
    windows, re-scheduling due rows (up to `max_attempts`) or failing them closed
    so no submission remains stuck forever.
    """
    current_time = now or datetime.now(timezone.utc)
    effective_max_attempts = (
        max_post_ocr_attempts() if max_attempts is None else max(1, int(max_attempts))
    )
    cutoff = current_time - timedelta(seconds=max(0, stale_after_seconds))
    reclaimed_ids: list[UUID] = []
    failed_ids: list[UUID] = []

    async def _reconcile_in_session(session: AsyncSession) -> None:
        query = (
            select(ParentBookPageSubmission)
            .where(
                ParentBookPageSubmission.WorkflowStatus == "CHECKING",
                ParentBookPageSubmission.OcrStatus.in_(("COMPLETED", "NO_TEXT_DETECTED")),
                or_(
                    ParentBookPageSubmission.ProofreadStatus.in_(("PENDING", "RUNNING")),
                    ParentBookPageSubmission.ToolCheckStatus.in_(("PENDING", "RUNNING")),
                ),
                or_(
                    ParentBookPageSubmission.RetryAfter.is_(None),
                    ParentBookPageSubmission.RetryAfter <= current_time,
                ),
                or_(
                    ParentBookPageSubmission.LeaseExpiresAt.is_(None),
                    ParentBookPageSubmission.LeaseExpiresAt <= current_time,
                ),
            )
            .order_by(ParentBookPageSubmission.UpdatedAt.asc())
            .limit(max(1, min(limit, 200)))
            .with_for_update(skip_locked=True)
        )
        rows = list((await session.scalars(query)).all())
        for row in rows:
            if _has_live_post_ocr_task(row.Id):
                continue
            retry_after = row.RetryAfter
            if retry_after is not None:
                if retry_after.tzinfo is None:
                    retry_after = retry_after.replace(tzinfo=timezone.utc)
                if retry_after > current_time:
                    continue
            lease_expires = row.LeaseExpiresAt
            if lease_expires is not None:
                if lease_expires.tzinfo is None:
                    lease_expires = lease_expires.replace(tzinfo=timezone.utc)
                if lease_expires > current_time:
                    continue

            is_due_deferred_retry = retry_after is not None and retry_after <= current_time
            updated_at = row.UpdatedAt
            if updated_at is not None and updated_at.tzinfo is None:
                updated_at = updated_at.replace(tzinfo=timezone.utc)
            if (
                not is_due_deferred_retry
                and stale_after_seconds > 0
                and updated_at is not None
                and updated_at > cutoff
            ):
                continue

            attempts = int(row.Attempts or 0)
            if attempts >= effective_max_attempts:
                if row.ProofreadStatus in ("PENDING", "RUNNING") and not bool(row.IsImageOnly):
                    row.ProofreadStatus = "FAILED"
                    row.ProofreadErrorCode = "POST_OCR_ORPHANED_MAX_ATTEMPTS"
                else:
                    row.ToolCheckStatus = "FAILED"
                    row.ToolCheckErrorCode = "POST_OCR_ORPHANED_MAX_ATTEMPTS"
                    row.ToolCheckSuitability = None
                row.WorkflowStatus = "CHECK_FAILED"
                row.WorkerId = None
                row.LeaseExpiresAt = None
                row.RetryAfter = None
                row.OptimisticLockVersion = int(row.OptimisticLockVersion or 1) + 1
                row.UpdatedAt = current_time
                failed_ids.append(row.Id)
            else:
                if row.ProofreadStatus == "RUNNING":
                    row.ProofreadStatus = "PENDING"
                if row.ToolCheckStatus == "RUNNING":
                    row.ToolCheckStatus = "PENDING"
                if not is_due_deferred_retry:
                    row.Attempts = attempts + 1
                row.WorkerId = None
                row.LeaseExpiresAt = None
                row.RetryAfter = None
                row.OptimisticLockVersion = int(row.OptimisticLockVersion or 1) + 1
                row.UpdatedAt = current_time
                reclaimed_ids.append(row.Id)

        if reclaimed_ids or failed_ids:
            await session.commit()

    if db is not None:
        await _reconcile_in_session(db)
    else:
        async with AsyncSessionLocal() as session:
            await _reconcile_in_session(session)

    if reschedule:
        for submission_id in reclaimed_ids:
            schedule_parent_submission_post_ocr(submission_id)

    return {
        "reclaimed_count": len(reclaimed_ids),
        "failed_count": len(failed_ids),
        "reclaimed_submission_ids": [str(item) for item in reclaimed_ids],
        "failed_submission_ids": [str(item) for item in failed_ids],
    }


class OcrInferenceJobService:
    """Backend orchestrator for durable OCR inference jobs and remote worker leases."""

    def __init__(self, db: AsyncSession):
        self.db = db
        self.repo = OcrInferenceJobRepository(db)

    async def persist_completed_scan(self, job: OcrInferenceJob) -> tuple[OcrInferenceJob, bool]:
        """Use the same retry boundary for local OCR and exact library references."""
        if job.JobKind != JOB_KIND_LOCAL_SCAN or job.Status not in {"SUCCEEDED", "DEAD_LETTER"}:
            raise ValueError("Expected a completed local scan")
        return await self._persist_job_with_idempotency_recovery(
            job, clean_idem=job.IdempotencyKey, job_kind=job.JobKind,
            owner_user_id=job.OwnerUserId, image_sha256=job.ImageSha256, page_id=None,
        )

    async def _persist_job_with_idempotency_recovery(
        self,
        job: OcrInferenceJob,
        *,
        clean_idem: str | None,
        job_kind: str,
        owner_user_id: UUID | None,
        image_sha256: str,
        page_id: UUID | None,
    ) -> tuple[OcrInferenceJob, bool]:
        """Insert a job while gracefully recovering from concurrent duplicate idempotency IntegrityError."""
        try:
            if hasattr(self.db, "begin_nested"):
                async with self.db.begin_nested():
                    await self.repo.create_job(job)
            else:
                await self.repo.create_job(job)
            return job, True
        except IntegrityError:
            if clean_idem is None:
                raise
            existing = await self.repo.get_by_idempotency(
                job_kind, owner_user_id, clean_idem
            )
            if existing is None:
                raise
            if (
                existing.ImageSha256 != image_sha256
                or (page_id is not None and existing.PageId not in (None, page_id))
                or (job_kind == JOB_KIND_LOCAL_SCAN and not scan_matches_upload(
                    existing, owner_user_id=owner_user_id, book_id=job.BookId,
                    image_sha256=image_sha256, processing_meta=job.ProcessingMeta,
                ))
            ):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Idempotency key already used for a different OCR payload.",
                )
            setattr(existing, "should_schedule_post_ocr", False)
            return existing, False

    async def _resolve_cache_key_components(
        self, processing_meta: dict[str, Any] | None = None
    ) -> tuple[str, str, str | None, str]:
        meta = dict(processing_meta or {})
        pointer = await self.repo.get_active_model_pointer()
        profile = str(
            meta.get("active_model_profile")
            or meta.get("expected_model_profile")
            or (pointer or {}).get("profile")
            or "ORIGINAL"
        )
        model_sha = str(
            meta.get("active_model_sha256")
            or (pointer or {}).get("checkpoint_sha256")
            or ORIGINAL_VIETOCR_SHA256
        ).lower()
        config_sha = meta.get("active_config_sha256")
        if config_sha is None and pointer and pointer.get("config_sha256"):
            config_sha = str(pointer["config_sha256"]).lower()
        pipeline_version = str(meta.get("pipeline_version") or OCR_PIPELINE_VERSION)
        return profile, model_sha, config_sha, pipeline_version

    async def _apply_parent_submission_ocr_result(
        self,
        *,
        job: OcrInferenceJob,
        worker_id: str,
        clean_full_text: str,
        normalized_words: list[dict[str, Any]],
        ocr_meta: dict[str, Any],
        no_text_detected: bool,
        model_profile: str | None,
        model_sha256: str | None,
        now: datetime,
    ) -> UUID:
        if job.SubmissionId is None:
            raise HTTPException(status_code=422, detail="SubmissionId missing on job.")
        sub = await self.db.scalar(
            select(ParentBookPageSubmission)
            .where(ParentBookPageSubmission.Id == job.SubmissionId)
            .with_for_update()
        )
        stale_reason: str | None = None
        if sub is None:
            stale_reason = "SUBMISSION_DELETED"
        elif sub.WorkflowStatus != "CHECKING":
            stale_reason = f"SUBMISSION_STATUS_{sub.WorkflowStatus}"
        elif sub.SourceSha256 != job.ImageSha256:
            stale_reason = "SOURCE_IMAGE_REPLACED"
        elif int(sub.SubmissionVersion) != int(job.ExpectedVersion):
            stale_reason = "SUBMISSION_VERSION_CHANGED"
        elif sub.CandidateHash != job.ExpectedCandidateHash:
            stale_reason = "SUBMISSION_EDITED_MID_JOB"

        if stale_reason is not None:
            job.Status = "CANCELLED"
            job.CancelledReason = stale_reason
            job.LeaseExpiresAt = None
            job.CompletedAt = now
            job.UpdatedAt = now
            await self.db.commit()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"code": "STALE_SUBMISSION_MODIFIED", "reason": stale_reason},
            )

        merged_meta = merge_ocr_metadata(sub, ocr_meta)
        merged_meta["remote_worker_id"] = worker_id
        if model_profile:
            merged_meta["vietocr_profile"] = model_profile
        if model_sha256:
            merged_meta["vietocr_sha256"] = model_sha256
        sub.OcrMetaJson = merged_meta
        sub.OcrErrorCode = None

        if no_text_detected:
            empty_hash = hashlib.sha256(b"").hexdigest()
            sub.OcrStatus = "NO_TEXT_DETECTED"
            sub.IsImageOnly = True
            sub.OcrText = ""
            sub.OcrWordsJson = []
            sub.OcrHash = empty_hash
            sub.ProofreadStatus = "SKIPPED"
            sub.ProofreadText = ""
            sub.ProofreadHash = empty_hash
            sub.ProofreadSuggestionsJson = []
            sub.UncertainWordIndicesJson = []
            sub.CandidateText = ""
            sub.CandidateWordsJson = []
            sub.CandidateHash = compute_candidate_hash(
                "", source_sha256=sub.SourceSha256, is_image_only=True
            )
        else:
            # Lightweight CPU-only V2 content extraction (0 ML imports, <1s, savepoint-guarded)
            candidate_text = clean_full_text
            candidate_words = normalized_words
            parent_extraction_obj: Any | None = None
            parent_source_words: list[Any] = []
            try:
                from app.services.ocr_content_extraction import (
                    build_extraction_provenance_meta,
                    extract_ocr_content,
                    filter_word_dicts_by_extraction,
                    ocr_words_from_dicts,
                )
                from app.services.smart_studio_flags import SmartStudioFlags

                parent_source_words = ocr_words_from_dicts(normalized_words)
                if parent_source_words:
                    page_num = max(
                        1,
                        int(
                            getattr(sub, "TargetPageNumber", None)
                            or getattr(sub, "SourcePageNumber", None)
                            or 1
                        ),
                    )
                    parent_extraction_obj = extract_ocr_content(
                        parent_source_words,
                        page_number=page_num,
                        flags=SmartStudioFlags.from_environment(),
                        book_id=sub.BookId,
                        book_page_id=getattr(sub, "CommittedPageId", None),
                        page_revision_id=getattr(sub, "CommittedRevisionId", None),
                    )
                    merged_meta["smart_ocr_extraction"] = build_extraction_provenance_meta(
                        parent_extraction_obj,
                        parent_source_words,
                        allow_cloud_ai=False,
                    )
                    sub.OcrMetaJson = merged_meta
                    if (
                        parent_extraction_obj.filter_mode == "active"
                        and parent_extraction_obj.stats.exclude_blocks > 0
                        and parent_extraction_obj.canonical_text.strip()
                    ):
                        filtered_parent_words = filter_word_dicts_by_extraction(
                            normalized_words, parent_extraction_obj
                        )
                        if filtered_parent_words:
                            candidate_text = normalize_private_book_text(
                                parent_extraction_obj.canonical_text
                            )
                            candidate_words = filtered_parent_words
            except Exception as exc:
                logger.warning(
                    "Non-fatal CPU extraction skipped in _apply_parent_submission_ocr_result: %s",
                    type(exc).__name__,
                )

            sub.OcrStatus = "COMPLETED"
            sub.IsImageOnly = False
            sub.OcrText = clean_full_text
            sub.OcrWordsJson = normalized_words
            sub.OcrHash = hashlib.sha256(
                " ".join(unicodedata.normalize("NFC", clean_full_text).split()).encode("utf-8")
            ).hexdigest()
            sub.ProofreadStatus = "PENDING"
            sub.CandidateText = candidate_text
            sub.CandidateWordsJson = candidate_words
            sub.CandidateHash = compute_candidate_hash(
                candidate_text, source_sha256=sub.SourceSha256, is_image_only=False
            )
            committed_page_id = getattr(sub, "CommittedPageId", None)
            if (
                parent_extraction_obj is not None
                and sub.BookId is not None
                and committed_page_id is not None
            ):
                from app.services.ocr_content_extraction import persist_extraction_savepoint_safe

                await persist_extraction_savepoint_safe(
                    self.db,
                    book_id=sub.BookId,
                    page_id=committed_page_id,
                    page_revision_id=getattr(sub, "CommittedRevisionId", None),
                    owner_id=getattr(sub, "OwnerParentId", None),
                    extraction=parent_extraction_obj,
                    source_words=parent_source_words,
                )

        sub.OptimisticLockVersion = int(sub.OptimisticLockVersion or 1) + 1
        sub.UpdatedAt = now
        return sub.Id

    async def enqueue_job(
        self,
        *,
        job_kind: str,
        image_path: str,
        image_sha256: str,
        owner_user_id: UUID | None = None,
        book_id: UUID | None = None,
        page_id: UUID | None = None,
        submission_id: UUID | None = None,
        local_scan_request_id: str | None = None,
        image_bucket: str | None = None,
        image_width: int | None = None,
        image_height: int | None = None,
        image_mime_type: str | None = None,
        priority: int = PRIORITY_ADMIN_OCR,
        idempotency_key: str | None = None,
        expected_version: int = 1,
        expected_candidate_hash: str | None = None,
        expected_verified_revision_id: UUID | None = None,
        expected_latest_revision_id: UUID | None = None,
        processing_meta: dict[str, Any] | None = None,
        max_attempts: int = DEFAULT_MAX_ATTEMPTS,
        schedule_post_ocr: bool = True,
    ) -> OcrInferenceJob:
        clean_idem = (idempotency_key or "").strip() or None
        if clean_idem is not None:
            existing = await self.repo.get_by_idempotency(
                job_kind, owner_user_id, clean_idem, lock=True
            )
            if existing is not None:
                if (
                    existing.ImageSha256 != image_sha256
                    or (page_id is not None and existing.PageId not in (None, page_id))
                    or (job_kind == JOB_KIND_LOCAL_SCAN and not scan_matches_upload(
                        existing, owner_user_id=owner_user_id, book_id=book_id,
                        image_sha256=image_sha256, processing_meta=processing_meta,
                    ))
                ):
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="Idempotency key already used for a different OCR payload.",
                    )
                setattr(existing, "should_schedule_post_ocr", False)
                return existing
        else:
            active_dup = await self.repo.find_active_duplicate_job(
                job_kind=job_kind,
                image_sha256=image_sha256,
                owner_user_id=owner_user_id,
                page_id=page_id,
                submission_id=submission_id,
            )
            if active_dup is not None and (
                job_kind != JOB_KIND_LOCAL_SCAN or scan_matches_upload(
                    active_dup, owner_user_id=owner_user_id, book_id=book_id,
                    image_sha256=image_sha256, processing_meta=processing_meta,
                )
            ):
                setattr(active_dup, "should_schedule_post_ocr", False)
                return active_dup

        if book_id is not None:
            book_row = await self.db.scalar(select(Book).where(Book.Id == book_id))
            if book_row is not None and (
                getattr(book_row, "IsDeleted", False)
                or book_row.LifecycleStatus == "RETIRED"
            ):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail={"code": "BOOK_SOFT_DELETED", "reason": "BOOK_SOFT_DELETED"},
                )

        now = datetime.now(timezone.utc)
        (
            active_profile,
            active_model_sha,
            active_config_sha,
            pipeline_version,
        ) = await self._resolve_cache_key_components(processing_meta)
        meta = dict(processing_meta or {})
        meta.setdefault("active_model_profile", active_profile)
        meta.setdefault("active_model_sha256", active_model_sha)
        meta.setdefault("active_config_sha256", active_config_sha)
        meta.setdefault("pipeline_version", pipeline_version)

        cached_hit: OcrInferenceJob | None = None
        if not meta.get("bypass_ocr_cache"):
            cached_hit = await self.repo.find_completed_cached_job(
                job_kind=job_kind,
                owner_user_id=owner_user_id,
                image_sha256=image_sha256,
                active_model_profile=active_profile,
                active_model_sha256=active_model_sha,
                active_config_sha256=active_config_sha,
                pipeline_version=pipeline_version,
                admin_job_kinds=ADMIN_JOB_KINDS,
                user_job_kinds=USER_SCOPED_JOB_KINDS,
            )

        if cached_hit is not None and isinstance(cached_hit.ResultPayload, dict):
            cached_payload = dict(cached_hit.ResultPayload)
            # OCR output is reusable. A child review is tied to its exact job,
            # owner, image and final text and must never travel as worker data.
            cached_payload.pop("reading_review", None)
            cached_words = _normalize_worker_words(list(cached_payload.get("words") or []))
            cached_text = unicodedata.normalize(
                "NFC", str(cached_payload.get("full_text") or "")
            ).strip()
            cached_no_text = bool(cached_payload.get("no_text_detected")) or (
                not cached_words and not cached_text
            )
            empty_scan = job_kind == JOB_KIND_LOCAL_SCAN and (cached_no_text or not cached_text)
            cached_meta = dict(cached_payload.get("ocr_meta") or {})
            cached_meta["ocr_cache_hit"] = True
            cached_meta["ocr_cache_source_job_id"] = str(cached_hit.Id)
            meta["ocr_cache_hit"] = True
            meta["ocr_cache_source_job_id"] = str(cached_hit.Id)

            job = OcrInferenceJob(
                Id=uuid4(),
                JobKind=job_kind,
                Status="SUCCEEDED",
                Priority=priority,
                IdempotencyKey=clean_idem,
                OwnerUserId=owner_user_id,
                BookId=book_id,
                PageId=page_id,
                SubmissionId=submission_id,
                LocalScanRequestId=local_scan_request_id,
                ImageBucket=image_bucket,
                ImagePath=image_path,
                ImageSha256=image_sha256,
                ImageWidth=image_width,
                ImageHeight=image_height,
                ImageMimeType=image_mime_type,
                ProcessingMeta=meta,
                ExpectedVersion=int(expected_version),
                ExpectedCandidateHash=expected_candidate_hash,
                ExpectedVerifiedRevisionId=expected_verified_revision_id,
                ExpectedLatestRevisionId=expected_latest_revision_id,
                FencingToken=0,
                WorkerId="ocr-cache",
                AttemptCount=0,
                ErrorCode="NO_TEXT_DETECTED" if empty_scan else None,
                MaxAttempts=max(1, min(20, int(max_attempts))),
                ResultPayload=cached_payload,
                ModelProfile=active_profile,
                ModelSha256=active_model_sha,
                EngineDiagnostics={"cache_hit": True, "source_job_id": str(cached_hit.Id)},
                DurationMs=0,
                CreatedAt=now,
                UpdatedAt=now,
                CompletedAt=now,
            )
            job, created = await self._persist_job_with_idempotency_recovery(
                job,
                clean_idem=clean_idem,
                job_kind=job_kind,
                owner_user_id=owner_user_id,
                image_sha256=image_sha256,
                page_id=page_id,
            )
            if not created:
                return job

            if job_kind in ADMIN_JOB_KINDS:
                from app.services.admin_ocr_service import AdminOcrService

                applied = await AdminOcrService(self.db).apply_remote_ocr_job_completion(
                    job=job,
                    full_text=cached_text,
                    words=cached_words,
                    ocr_meta=cached_meta,
                    no_text_detected=cached_no_text,
                    model_profile=active_profile,
                    model_sha256=active_model_sha,
                    now=now,
                )
                if applied.get("stale_reason"):
                    job.Status = "CANCELLED"
                    job.CancelledReason = str(applied["stale_reason"])
                    job.CompletedAt = now
                    job.UpdatedAt = now
                    if job.CancelledReason == "BOOK_SOFT_DELETED":
                        raise HTTPException(
                            status_code=status.HTTP_409_CONFLICT,
                            detail={"code": "BOOK_SOFT_DELETED", "reason": "BOOK_SOFT_DELETED"},
                        )
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail={"code": "STALE_TARGET_MODIFIED", "reason": job.CancelledReason},
                    )
                job.RevisionId = applied.get("revision_id")
                # This UPDATE follows an INSERT flush. An implicit SQL onupdate
                # expires UpdatedAt, which serialize_job reads synchronously.
                job.UpdatedAt = datetime.now(timezone.utc)
                setattr(job, "should_schedule_post_ocr", False)
            elif job_kind == JOB_KIND_PARENT_SUBMISSION:
                sub_id = await self._apply_parent_submission_ocr_result(
                    job=job,
                    worker_id="ocr-cache",
                    clean_full_text=cached_text,
                    normalized_words=cached_words,
                    ocr_meta=cached_meta,
                    no_text_detected=cached_no_text,
                    model_profile=active_profile,
                    model_sha256=active_model_sha,
                    now=now,
                )
                setattr(job, "should_schedule_post_ocr", True)
                if schedule_post_ocr:
                    schedule_parent_submission_post_ocr(sub_id)
            else:
                setattr(job, "should_schedule_post_ocr", False)
            return job

        # Queue admission control / backpressure (runs AFTER idempotency, active dedupe, and cache hits)
        count_active_fn = getattr(self.repo, "count_active_jobs", None)
        if callable(count_active_fn):
            max_global, max_per_user, reserved_slots = _queue_admission_limits()
            active_global, active_owner = await count_active_fn(
                owner_user_id=owner_user_id
            )
            if job_kind == JOB_KIND_LOCAL_SCAN:
                queue_full = active_global >= max_global
            else:
                non_interactive_cap = max(0, max_global - reserved_slots)
                queue_full = active_global >= non_interactive_cap or (
                    owner_user_id is not None and active_owner >= max_per_user
                )
            if queue_full:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail={
                        "code": "OCR_QUEUE_FULL",
                        "message": "Hàng chờ OCR đang đầy, vui lòng thử lại sau ít giây.",
                        "retry_after_seconds": 30,
                        "queue_depth": active_global,
                    },
                )

        job = OcrInferenceJob(
            Id=uuid4(),
            JobKind=job_kind,
            Status="QUEUED",
            Priority=priority,
            IdempotencyKey=clean_idem,
            OwnerUserId=owner_user_id,
            BookId=book_id,
            PageId=page_id,
            SubmissionId=submission_id,
            LocalScanRequestId=local_scan_request_id,
            ImageBucket=image_bucket,
            ImagePath=image_path,
            ImageSha256=image_sha256,
            ImageWidth=image_width,
            ImageHeight=image_height,
            ImageMimeType=image_mime_type,
            ProcessingMeta=meta,
            ExpectedVersion=int(expected_version),
            ExpectedCandidateHash=expected_candidate_hash,
            ExpectedVerifiedRevisionId=expected_verified_revision_id,
            ExpectedLatestRevisionId=expected_latest_revision_id,
            FencingToken=0,
            AttemptCount=0,
            MaxAttempts=max(1, min(20, int(max_attempts))),
            CreatedAt=now,
            UpdatedAt=now,
        )
        persisted, _created = await self._persist_job_with_idempotency_recovery(
            job,
            clean_idem=clean_idem,
            job_kind=job_kind,
            owner_user_id=owner_user_id,
            image_sha256=image_sha256,
            page_id=page_id,
        )
        setattr(persisted, "should_schedule_post_ocr", False)
        if str(persisted.Status or "").upper() == "QUEUED":
            from app.services.remote_ocr_wakeup import schedule_post_commit_ocr_wakeup

            schedule_post_commit_ocr_wakeup(
                self.db,
                job_id=persisted.Id,
                reason=f"enqueue:{job_kind}",
            )
        return persisted

    @staticmethod
    def _is_single_ocr_engine_ready(info: Any) -> bool:
        if not isinstance(info, dict):
            return False
        if info.get("error"):
            return False
        status_upper = str(info.get("status") or "").strip().upper()
        if status_upper in {"UNAVAILABLE", "FAILED"}:
            return False
        detail = str(info.get("detail_status") or "").strip().lower()
        verified = info.get("inference_verified") is True
        raw_loaded = info.get("loaded")
        loaded = raw_loaded is True
        if verified:
            return True
        if raw_loaded is False:
            return False
        unready_details = {"failed", "unavailable", "not_installed", "installed", "disabled"}
        if detail in unready_details:
            return False
        if loaded:
            return True
        ready_statuses = {"loaded", "inference_verified", "healthy"}
        return detail in ready_statuses

    @classmethod
    def _worker_has_ready_engine(cls, raw_engines: Any) -> bool:
        """Match collect_remote_ocr_health(): require every present primary neural engine to be ready."""
        if not isinstance(raw_engines, dict) or not raw_engines:
            return True
        primary_ids = ("paddleocr", "vietocr")
        if any(eng_id in raw_engines for eng_id in primary_ids):
            for eng_id in primary_ids:
                if eng_id in raw_engines and not cls._is_single_ocr_engine_ready(raw_engines.get(eng_id)):
                    return False
            return True
        return any(
            cls._is_single_ocr_engine_ready(info)
            for info in raw_engines.values()
            if isinstance(info, dict)
        )

    async def _is_worker_blocked_by_heartbeat(
        self,
        *,
        worker_id: str,
        now: datetime,
    ) -> bool:
        try:
            workers = await self.repo.list_worker_heartbeats(limit=50, now=now)
        except TypeError:
            if isinstance(self.db, AsyncSession):
                raise
            return False
        if not isinstance(workers, list):
            return False
        ttl = timedelta(seconds=worker_heartbeat_ttl_seconds())
        for worker in workers:
            if getattr(worker, "WorkerId", None) != worker_id:
                continue
            hb_at = getattr(worker, "LastHeartbeatAt", None)
            if not isinstance(hb_at, datetime):
                continue
            normalized_hb_at = (
                hb_at if hb_at.tzinfo is not None else hb_at.replace(tzinfo=timezone.utc)
            )
            if (now - normalized_hb_at) > ttl:
                return False
            status_upper = str(getattr(worker, "Status", "") or "").strip().upper()
            if status_upper in {"DEGRADED", "STARTING", "OFFLINE"}:
                return True
            raw_engines = getattr(worker, "Engines", None)
            if (
                isinstance(raw_engines, dict)
                and raw_engines
                and not self._worker_has_ready_engine(raw_engines)
            ):
                return True
            return False
        return False

    async def has_online_worker(self, *, probe_remote: bool = True) -> bool:
        """Use known heartbeat/cache state when this response no longer depends on OCR."""
        was_in_tx = _session_in_transaction(self.db)
        now = datetime.now(timezone.utc)
        ttl = timedelta(seconds=worker_heartbeat_ttl_seconds())
        workers = await self.repo.list_worker_heartbeats(limit=20)
        for worker in workers:
            if worker.LastHeartbeatAt is None:
                continue
            hb_at = (
                worker.LastHeartbeatAt
                if worker.LastHeartbeatAt.tzinfo is not None
                else worker.LastHeartbeatAt.replace(tzinfo=timezone.utc)
            )
            status_upper = str(worker.Status or "").upper()
            if (
                (now - hb_at) <= ttl
                and status_upper in {"IDLE", "BUSY"}
                and self._worker_has_ready_engine(getattr(worker, "Engines", None))
            ):
                await _release_clean_self_opened_transaction(self.db, was_in_tx=was_in_tx)
                return True

        from app.services.remote_ocr_wakeup import (
            is_remote_worker_wakeup_configured,
            peek_cached_remote_ocr_worker_health,
            probe_configured_remote_ocr_worker_health,
        )

        if not is_remote_worker_wakeup_configured():
            await _release_clean_self_opened_transaction(self.db, was_in_tx=was_in_tx)
            return False

        cache_valid, cached_probe = peek_cached_remote_ocr_worker_health()
        if cache_valid:
            await _release_clean_self_opened_transaction(self.db, was_in_tx=was_in_tx)
            return bool(cached_probe and cached_probe.get("online") and cached_probe.get("ready", True))

        await _release_clean_self_opened_transaction(self.db, was_in_tx=was_in_tx)
        if not probe_remote:
            return False
        probe = await probe_configured_remote_ocr_worker_health()
        return bool(probe and probe.get("online") and probe.get("ready", True))

    async def cancel_for_page(self, page_id: UUID, *, reason: str) -> int:
        return await self.repo.cancel_open_for_page(page_id, reason=reason)

    async def cancel_for_submission(self, submission_id: UUID, *, reason: str) -> int:
        return await self.repo.cancel_open_for_submission(submission_id, reason=reason)

    async def cancel_for_book(self, book_id: UUID, *, reason: str) -> int:
        return await self.repo.cancel_open_for_book(book_id, reason=reason)

    async def wait_for_job_completion(
        self,
        job_id: UUID,
        *,
        timeout_seconds: float | None = None,
        poll_interval_seconds: float | None = None,
    ) -> OcrInferenceJob:
        deadline = asyncio.get_running_loop().time() + float(
            timeout_seconds or remote_sync_wait_timeout_seconds()
        )
        attempt = 0
        while True:
            async with AsyncSessionLocal() as poll_db:
                row = await OcrInferenceJobRepository(poll_db).get(job_id)
                if row is None:
                    raise HTTPException(status_code=404, detail="OCR inference job not found.")
                if row.Status in ("SUCCEEDED", "DEAD_LETTER", "CANCELLED"):
                    return row
            remaining = deadline - asyncio.get_running_loop().time()
            if remaining <= 0:
                raise HTTPException(
                    status_code=status.HTTP_504_GATEWAY_TIMEOUT,
                    detail="Remote OCR worker did not finish before sync timeout; poll job status asynchronously.",
                )
            if poll_interval_seconds is not None:
                sleep_for = poll_interval_seconds
            elif APP_ENVIRONMENT == "test":
                sleep_for = 0.15
            else:
                # Adaptive backoff (1.5s -> 2.5s -> 4.0s) to protect Supabase pooler under concurrency.
                sleep_for = 1.5 if attempt < 4 else (2.5 if attempt < 10 else 4.0)
            attempt += 1
            await asyncio.sleep(min(sleep_for, remaining))

    async def reap_expired_leases(
        self,
        *,
        now: datetime | None = None,
        retry_delay_seconds: int = 0,
    ) -> dict[str, int]:
        """Independent stale-job lease reaper for cron & periodic reconciler."""
        current = now or datetime.now(timezone.utc)
        reclaimed, dead_lettered = await self.repo.reclaim_expired_leases(
            now=current,
            retry_delay_seconds=retry_delay_seconds,
        )
        for reclaimed_job in reclaimed:
            if (
                reclaimed_job.JobKind == JOB_KIND_PARENT_SUBMISSION
                and reclaimed_job.SubmissionId is not None
            ):
                sub = await self.db.scalar(
                    select(ParentBookPageSubmission)
                    .where(ParentBookPageSubmission.Id == reclaimed_job.SubmissionId)
                    .with_for_update()
                )
                if (
                    sub is not None
                    and sub.WorkflowStatus == "CHECKING"
                    and sub.OcrStatus == "RUNNING"
                ):
                    sub.OcrStatus = "PENDING"
                    sub.UpdatedAt = current
        for expired_job in dead_lettered:
            await self._propagate_dead_letter_to_target(
                expired_job,
                error_code="LEASE_EXPIRED_MAX_ATTEMPTS",
                now=current,
            )
        if reclaimed or dead_lettered:
            if reclaimed:
                from app.services.remote_ocr_wakeup import schedule_post_commit_ocr_wakeup

                schedule_post_commit_ocr_wakeup(
                    self.db,
                    job_id=reclaimed[0].Id,
                    reason="lease_reclaimed",
                )
            await self.db.commit()
            for expired_job in dead_lettered:
                if expired_job.JobKind == JOB_KIND_LOCAL_SCAN:
                    await self._cleanup_local_scan_temp_object(expired_job)
        return {
            "reclaimed": len(reclaimed),
            "dead_lettered": len(dead_lettered),
        }

    async def prune_stale_worker_heartbeats(
        self,
        *,
        max_age_hours: int = 24,
        now: datetime | None = None,
    ) -> int:
        """Delete stale ocr_worker_heartbeats older than max_age_hours."""
        pruned = await self.repo.prune_stale_worker_heartbeats(
            max_age_hours=max_age_hours,
            now=now,
        )
        if pruned > 0:
            await self.db.commit()
        return pruned

    async def record_worker_heartbeat(
        self,
        *,
        worker_id: str,
        hostname: str | None,
        app_version: str | None,
        git_sha: str | None,
        status_value: str,
        active_job_id: UUID | None,
        active_job_count: int,
        concurrency_limit: int,
        model_profile: str | None,
        model_sha256: str | None,
        engines: dict[str, Any],
        system_stats: dict[str, Any],
        last_error: str | None,
    ) -> OcrWorkerHeartbeat:
        allowed_status = {"STARTING", "IDLE", "BUSY", "DEGRADED", "OFFLINE"}
        normalized_status = status_value.strip().upper()
        if normalized_status not in allowed_status:
            normalized_status = "DEGRADED"
        row = await self.repo.upsert_worker_heartbeat(
            worker_id=worker_id.strip()[:120],
            hostname=(hostname or "").strip()[:120] or None,
            app_version=(app_version or "").strip()[:64] or None,
            git_sha=(git_sha or "").strip()[:64] or None,
            status=normalized_status,
            active_job_id=active_job_id,
            active_job_count=active_job_count,
            concurrency_limit=concurrency_limit,
            model_profile=(model_profile or "").strip()[:64] or None,
            model_sha256=(model_sha256 or "").strip().lower()[:64] or None,
            engines=engines,
            system_stats=system_stats,
            last_error=_sanitize_error_message(last_error),
        )
        await self.db.commit()
        if normalized_status in {"OFFLINE", "IDLE", "BUSY", "DEGRADED", "STARTING"}:
            from app.services.remote_ocr_wakeup import invalidate_remote_ocr_health_cache

            invalidate_remote_ocr_health_cache()
        return row

    async def _build_source_descriptor_async(
        self,
        *,
        job_id: UUID,
        worker_id: str,
        fencing_token: int,
        image_path: str,
        image_bucket: str | None,
        expires_in: int = 300,
    ) -> tuple[str | None, str]:
        fallback_path = (
            f"/internal/ocr-jobs/{job_id}/source"
            f"?worker_id={worker_id}&fencing_token={int(fencing_token)}"
        )
        local_dir = (os.getenv("VIREAD_LOCAL_STORAGE_DIR") or "").strip()
        if local_dir or APP_ENVIRONMENT == "test":
            return None, fallback_path
        try:
            signed = await asyncio.to_thread(
                storage_service.create_signed_image_url,
                image_path,
                bucket_name=image_bucket,
                ttl_seconds=expires_in,
            )
            return signed, fallback_path
        except Exception:
            return None, fallback_path

    async def claim_next_job(
        self,
        *,
        worker_id: str,
        lease_seconds: int = DEFAULT_LEASE_SECONDS,
    ) -> dict[str, Any] | None:
        now = datetime.now(timezone.utc)
        clean_worker_id = worker_id.strip()[:120]
        if await self._is_worker_blocked_by_heartbeat(worker_id=clean_worker_id, now=now):
            await self.db.rollback()
            return None
        bounded_lease = max(30, min(600, int(lease_seconds)))
        dead_lettered = await self.repo.dead_letter_exhausted_expired_leases(now=now)
        for expired_job in dead_lettered:
            await self._propagate_dead_letter_to_target(
                expired_job,
                error_code="LEASE_EXPIRED_MAX_ATTEMPTS",
                now=now,
            )

        job = await self.repo.claim_next_job(
            worker_id=clean_worker_id,
            lease_seconds=bounded_lease,
            now=now,
        )
        if job is None:
            if dead_lettered:
                await self.db.commit()
            else:
                await self.db.rollback()
            return None

        if job.JobKind == JOB_KIND_PARENT_SUBMISSION and job.SubmissionId is not None:
            sub = await self.db.scalar(
                select(ParentBookPageSubmission)
                .where(ParentBookPageSubmission.Id == job.SubmissionId)
                .with_for_update()
            )
            if (
                sub is not None
                and sub.WorkflowStatus == "CHECKING"
                and sub.OcrStatus in ("PENDING", "FAILED")
                and int(sub.SubmissionVersion) == int(job.ExpectedVersion)
                and sub.SourceSha256 == job.ImageSha256
            ):
                sub.OcrStatus = "RUNNING"
                sub.UpdatedAt = now

        job_id = job.Id
        job_kind = job.JobKind
        job_priority = int(job.Priority)
        job_fencing = int(job.FencingToken)
        job_attempt = int(job.AttemptCount)
        job_max_attempts = int(job.MaxAttempts)
        job_lease_iso = job.LeaseExpiresAt.isoformat() if job.LeaseExpiresAt else None
        job_sha = job.ImageSha256
        job_mime = job.ImageMimeType
        job_width = job.ImageWidth
        job_height = job.ImageHeight
        job_expected_ver = int(job.ExpectedVersion)
        job_image_path = job.ImagePath
        job_image_bucket = job.ImageBucket
        job_worker = job.WorkerId or worker_id
        job_proc_meta = job.ProcessingMeta or {}
        job_expected_profile = job_proc_meta.get("expected_model_profile")
        job_active_profile = job_proc_meta.get("active_model_profile")
        job_active_sha = job_proc_meta.get("active_model_sha256")

        # Commit DB transaction BEFORE calling Supabase Storage signed URL API so row locks
        # and ConcurrencyLimitedAsyncSession permits are never held across network I/O.
        await self.db.commit()

        signed_url, fallback_path = await self._build_source_descriptor_async(
            job_id=job_id,
            worker_id=job_worker,
            fencing_token=job_fencing,
            image_path=job_image_path,
            image_bucket=job_image_bucket,
            expires_in=bounded_lease + 180,
        )
        log_diagnostic(
            logger,
            logging.INFO,
            event="ocr_job_claimed",
            stage="worker_claim",
            job_id=str(job_id),
            job_kind=job_kind,
            worker_id=job_worker,
            fencing_token=job_fencing,
            attempt=job_attempt,
        )
        return {
            "job_id": str(job_id),
            "job_kind": job_kind,
            "priority": job_priority,
            "fencing_token": job_fencing,
            "attempt_count": job_attempt,
            "max_attempts": job_max_attempts,
            "lease_expires_at": job_lease_iso,
            "image_sha256": job_sha,
            "image_mime_type": job_mime,
            "image_width": job_width,
            "image_height": job_height,
            "expected_version": job_expected_ver,
            "source_url": signed_url,
            "source_fallback_path": fallback_path,
            "refresh_url_path": f"/internal/ocr-jobs/{job_id}/refresh-source-url",
            "expected_model_profile": job_expected_profile,
            "active_model_profile": job_active_profile,
            "active_model_sha256": job_active_sha,
        }

    async def _require_active_claim(
        self,
        *,
        job_id: UUID,
        worker_id: str,
        fencing_token: int,
    ) -> OcrInferenceJob:
        job = await self.repo.get(job_id, lock=True)
        if job is None:
            raise HTTPException(status_code=404, detail="OCR inference job not found.")
        if job.Status == "CANCELLED":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "code": "JOB_CANCELLED",
                    "cancelled_reason": job.CancelledReason or "CANCELLED",
                },
            )
        if job.Status not in ("CLAIMED", "RUNNING"):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"code": "JOB_NOT_ACTIVE", "status": job.Status},
            )
        if job.WorkerId != worker_id or int(job.FencingToken or 0) != int(fencing_token):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "code": "FENCING_TOKEN_MISMATCH",
                    "status": job.Status,
                    "current_fencing_token": int(job.FencingToken or 0),
                },
            )
        return job

    async def _is_book_deleted(self, book_id: UUID | None) -> bool:
        if book_id is None:
            return False
        book = await self.db.scalar(select(Book).where(Book.Id == book_id))
        if book is None:
            return False
        return bool(getattr(book, "IsDeleted", False) or book.LifecycleStatus == "RETIRED")

    async def _is_target_still_current(self, job: OcrInferenceJob) -> tuple[bool, str | None]:
        if await self._is_book_deleted(job.BookId):
            return False, "BOOK_SOFT_DELETED"

        if job.JobKind == JOB_KIND_PARENT_SUBMISSION and job.SubmissionId is not None:
            sub = await self.db.scalar(
                select(ParentBookPageSubmission).where(
                    ParentBookPageSubmission.Id == job.SubmissionId
                )
            )
            if sub is None:
                return False, "SUBMISSION_DELETED"
            if sub.WorkflowStatus != "CHECKING":
                return False, f"SUBMISSION_STATUS_{sub.WorkflowStatus}"
            if sub.SourceSha256 != job.ImageSha256:
                return False, "SOURCE_IMAGE_REPLACED"
            if int(sub.SubmissionVersion) != int(job.ExpectedVersion):
                return False, "SUBMISSION_VERSION_CHANGED"
            if sub.CandidateHash != job.ExpectedCandidateHash:
                return False, "SUBMISSION_EDITED_MID_JOB"
            return True, None

        if (
            job.JobKind in (JOB_KIND_ADMIN_UPLOAD, JOB_KIND_ADMIN_REUPLOAD, JOB_KIND_ADMIN_REPROCESS)
            and job.PageId is not None
        ):
            page = await self.db.scalar(select(BookPage).where(BookPage.Id == job.PageId))
            if page is None:
                return False, "PAGE_DELETED"
            if await self._is_book_deleted(page.BookId):
                return False, "BOOK_SOFT_DELETED"
            if page.LifecycleStatus == "RETIRED":
                return False, "PAGE_RETIRED"
            expected_page_path = (job.ProcessingMeta or {}).get("expected_page_image_path") or job.ImagePath
            if expected_page_path and page.ImagePath != expected_page_path:
                return False, "PAGE_IMAGE_REPLACED"
            if page.CurrentVerifiedRevisionId != job.ExpectedVerifiedRevisionId:
                return False, "VERIFIED_REVISION_CHANGED_MID_JOB"
            latest_rev_id = await self.db.scalar(
                select(PageRevision.Id)
                .where(PageRevision.PageId == page.Id)
                .order_by(PageRevision.CreatedAt.desc(), PageRevision.Id.desc())
                .limit(1)
            )
            if latest_rev_id != job.ExpectedLatestRevisionId:
                return False, "PAGE_REVISION_ADDED_MID_JOB"
            return True, None

        return True, None

    async def heartbeat_job(
        self,
        *,
        job_id: UUID,
        worker_id: str,
        fencing_token: int,
        lease_seconds: int = DEFAULT_LEASE_SECONDS,
        phase: str | None = None,
    ) -> dict[str, Any]:
        now = datetime.now(timezone.utc)
        job = await self.repo.get(job_id, lock=True)
        if job is None:
            raise HTTPException(status_code=404, detail="OCR inference job not found.")
        if job.Status == "CANCELLED":
            await self.db.rollback()
            return {
                "job_id": str(job.Id),
                "status": "CANCELLED",
                "cancelled": True,
                "cancelled_reason": job.CancelledReason or "CANCELLED",
                "fencing_token": int(job.FencingToken),
                "lease_expires_at": None,
            }
        if (
            job.Status not in ("CLAIMED", "RUNNING")
            or job.WorkerId != worker_id
            or int(job.FencingToken or 0) != int(fencing_token)
        ):
            await self.db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Fencing token mismatch or lease lost.",
            )

        still_current, stale_reason = await self._is_target_still_current(job)
        if not still_current:
            job.Status = "CANCELLED"
            job.CancelledReason = stale_reason or "TARGET_MODIFIED_MID_JOB"
            job.LeaseExpiresAt = None
            job.CompletedAt = now
            job.UpdatedAt = now
            await self.db.commit()
            return {
                "job_id": str(job.Id),
                "status": "CANCELLED",
                "cancelled": True,
                "cancelled_reason": job.CancelledReason,
                "fencing_token": int(job.FencingToken),
                "lease_expires_at": None,
            }

        bounded_lease = max(30, min(600, int(lease_seconds)))
        job.Status = "RUNNING"
        job.HeartbeatAt = now
        job.LeaseExpiresAt = now + timedelta(seconds=bounded_lease)
        job.UpdatedAt = now
        if phase:
            meta = dict(job.ProcessingMeta or {})
            meta["worker_phase"] = str(phase)[:64]
            job.ProcessingMeta = meta
        await self.repo.touch_worker_heartbeat(
            worker_id=worker_id.strip()[:120],
            status="BUSY",
            active_job_id=job.Id,
            active_job_count=1,
            now=now,
        )
        await self.db.commit()
        return {
            "job_id": str(job.Id),
            "status": job.Status,
            "cancelled": False,
            "cancelled_reason": None,
            "fencing_token": int(job.FencingToken),
            "lease_expires_at": job.LeaseExpiresAt.isoformat(),
        }

    async def refresh_source_url(
        self,
        *,
        job_id: UUID,
        worker_id: str,
        fencing_token: int,
        expires_in: int = 300,
    ) -> dict[str, Any]:
        job = await self._require_active_claim(
            job_id=job_id,
            worker_id=worker_id,
            fencing_token=fencing_token,
        )
        captured_id = job.Id
        captured_fencing = int(job.FencingToken)
        captured_sha = job.ImageSha256
        captured_path = job.ImagePath
        captured_bucket = job.ImageBucket
        # Release row lock & DB concurrency permit BEFORE calling Storage signed URL API.
        await self.db.rollback()
        signed_url, fallback_path = await self._build_source_descriptor_async(
            job_id=captured_id,
            worker_id=worker_id,
            fencing_token=captured_fencing,
            image_path=captured_path,
            image_bucket=captured_bucket,
            expires_in=expires_in,
        )
        return {
            "job_id": str(captured_id),
            "fencing_token": captured_fencing,
            "image_sha256": captured_sha,
            "source_url": signed_url,
            "source_fallback_path": fallback_path,
        }

    async def stream_job_source(
        self,
        *,
        job_id: UUID,
        worker_id: str,
        fencing_token: int,
    ) -> tuple[bytes, str]:
        job = await self._require_active_claim(
            job_id=job_id,
            worker_id=worker_id,
            fencing_token=fencing_token,
        )
        image_path = job.ImagePath
        image_bucket = job.ImageBucket
        expected_sha256 = job.ImageSha256
        mime_type = job.ImageMimeType or "application/octet-stream"
        await self.db.rollback()

        raw = await asyncio.to_thread(
            storage_service.download_object, image_path, bucket_name=image_bucket
        )
        if hashlib.sha256(raw).hexdigest() != expected_sha256:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Source image hash changed before worker download.",
            )
        return raw, mime_type

    async def complete_job(
        self,
        *,
        job_id: UUID,
        worker_id: str,
        fencing_token: int,
        source_sha256: str,
        full_text: str,
        words: list[dict[str, Any]],
        ocr_meta: dict[str, Any],
        no_text_detected: bool,
        model_profile: str | None,
        model_sha256: str | None,
        engine_diagnostics: dict[str, Any],
        duration_ms: int | None,
        schedule_post_ocr: bool = True,
    ) -> dict[str, Any]:
        now = datetime.now(timezone.utc)
        job = await self.repo.get(job_id, lock=True)
        if job is None:
            raise HTTPException(status_code=404, detail="OCR inference job not found.")

        if (
            job.Status == "SUCCEEDED"
            and job.WorkerId == worker_id
            and int(job.FencingToken or 0) == int(fencing_token)
        ):
            # Rollback expires ORM attributes even with expire_on_commit=False.
            replay = {
                "job_id": str(job.Id),
                "status": "SUCCEEDED",
                "idempotent_replay": True,
                "revision_id": str(job.RevisionId) if job.RevisionId else None,
                "submission_id": str(job.SubmissionId) if job.SubmissionId else None,
            }
            await self.db.rollback()
            return replay

        if job.Status == "CANCELLED":
            cancelled_reason = job.CancelledReason or "CANCELLED"
            await self.db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "code": "BOOK_SOFT_DELETED" if cancelled_reason == "BOOK_SOFT_DELETED" else "JOB_CANCELLED",
                    "cancelled_reason": cancelled_reason,
                },
            )
        if (
            job.Status not in ("CLAIMED", "RUNNING")
            or job.WorkerId != worker_id
            or int(job.FencingToken or 0) != int(fencing_token)
        ):
            await self.db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Fencing token mismatch; worker lease superseded.",
            )
        if await self._is_book_deleted(job.BookId):
            job.Status = "CANCELLED"
            job.CancelledReason = "BOOK_SOFT_DELETED"
            job.LeaseExpiresAt = None
            job.CompletedAt = now
            job.UpdatedAt = now
            await self.db.commit()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "code": "BOOK_SOFT_DELETED",
                    "reason": "BOOK_SOFT_DELETED",
                },
            )
        if str(source_sha256).lower() != str(job.ImageSha256).lower():
            job.Status = "CANCELLED"
            job.CancelledReason = "SOURCE_SHA256_MISMATCH"
            job.LeaseExpiresAt = None
            job.CompletedAt = now
            job.UpdatedAt = now
            await self.db.commit()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Completed OCR payload source_sha256 does not match queued image.",
            )

        normalized_words = _normalize_worker_words(words) if not no_text_detected else []
        clean_full_text = unicodedata.normalize("NFC", str(full_text or "")).strip()
        if not normalized_words and not clean_full_text:
            no_text_detected = True

        if job.JobKind == JOB_KIND_LOCAL_SCAN and (no_text_detected or not clean_full_text):
            # The task list intentionally does not load OCR payloads. Persist
            # this outcome so it cannot promise a review of a blank page.
            no_text_detected = True
            job.ErrorCode = "NO_TEXT_DETECTED"

        should_schedule_post_ocr_submission_id: UUID | None = None

        if job.JobKind in (
            JOB_KIND_ADMIN_UPLOAD,
            JOB_KIND_ADMIN_REUPLOAD,
            JOB_KIND_ADMIN_REPROCESS,
        ):
            from app.services.admin_ocr_service import AdminOcrService

            applied = await AdminOcrService(self.db).apply_remote_ocr_job_completion(
                job=job,
                full_text=clean_full_text,
                words=normalized_words,
                ocr_meta=dict(ocr_meta or {}),
                no_text_detected=bool(no_text_detected),
                model_profile=model_profile,
                model_sha256=model_sha256,
                now=now,
            )
            if applied.get("stale_reason"):
                job.Status = "CANCELLED"
                job.CancelledReason = str(applied["stale_reason"])
                job.LeaseExpiresAt = None
                job.CompletedAt = now
                job.UpdatedAt = now
                await self.db.commit()
                if job.CancelledReason == "BOOK_SOFT_DELETED":
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail={
                            "code": "BOOK_SOFT_DELETED",
                            "reason": "BOOK_SOFT_DELETED",
                        },
                    )
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail={
                        "code": "STALE_TARGET_MODIFIED",
                        "reason": job.CancelledReason,
                    },
                )
            job.RevisionId = applied.get("revision_id")

        elif job.JobKind == JOB_KIND_PARENT_SUBMISSION:
            should_schedule_post_ocr_submission_id = await self._apply_parent_submission_ocr_result(
                job=job,
                worker_id=worker_id,
                clean_full_text=clean_full_text,
                normalized_words=normalized_words,
                ocr_meta=dict(ocr_meta or {}),
                no_text_detected=bool(no_text_detected),
                model_profile=model_profile,
                model_sha256=model_sha256,
                now=now,
            )

        proc_meta = dict(job.ProcessingMeta or {})
        eff_profile = model_profile or proc_meta.get("active_model_profile") or "ORIGINAL"
        eff_model_sha = (
            model_sha256
            or proc_meta.get("active_model_sha256")
            or ORIGINAL_VIETOCR_SHA256
        )
        eff_config_sha = proc_meta.get("active_config_sha256")
        eff_pipeline = str(proc_meta.get("pipeline_version") or OCR_PIPELINE_VERSION)

        local_scan_extraction_summary: dict[str, Any] | None = None
        if job.JobKind == JOB_KIND_LOCAL_SCAN and not no_text_detected and normalized_words:
            try:
                from app.services.ocr_content_extraction import (
                    extract_ocr_content,
                    ocr_words_from_dicts,
                )
                from app.services.smart_studio_flags import SmartStudioFlags

                scan_words = ocr_words_from_dicts(normalized_words)
                if scan_words:
                    scan_ext = extract_ocr_content(
                        scan_words,
                        page_number=1,
                        flags=SmartStudioFlags.from_environment(),
                    )
                    local_scan_extraction_summary = {
                        "filter_mode": scan_ext.filter_mode,
                        "page_kind": scan_ext.page_kind,
                        "canonical_text": scan_ext.canonical_text,
                        "requires_review": bool(scan_ext.requires_review),
                        "exclude_blocks": scan_ext.stats.exclude_blocks,
                    }
            except Exception:
                local_scan_extraction_summary = None

        job.ResultPayload = {
            "full_text": clean_full_text,
            "words": normalized_words,
            "ocr_meta": dict(ocr_meta or {}),
            "no_text_detected": bool(no_text_detected),
            **(
                {"smart_ocr_extraction": local_scan_extraction_summary}
                if local_scan_extraction_summary is not None
                else {}
            ),
            "cache_key": {
                "image_sha256": job.ImageSha256,
                "active_model_profile": eff_profile,
                "active_model_sha256": eff_model_sha,
                "active_config_sha256": eff_config_sha,
                "pipeline_version": eff_pipeline,
            },
        }
        job.Status = "SUCCEEDED"
        job.ModelProfile = eff_profile
        job.ModelSha256 = eff_model_sha
        job.EngineDiagnostics = dict(engine_diagnostics or {})
        job.DurationMs = duration_ms
        job.LeaseExpiresAt = None
        job.CompletedAt = now
        job.UpdatedAt = now
        await self.repo.touch_worker_heartbeat(
            worker_id=worker_id.strip()[:120],
            status="IDLE",
            active_job_id=None,
            active_job_count=0,
            now=now,
            preserve_unhealthy_status=True,
        )
        await self.db.commit()

        if job.JobKind == JOB_KIND_LOCAL_SCAN:
            from app.jobs.scan_page_review import review_pending, schedule_scan_review

            if review_pending(job):
                schedule_scan_review(job)
            else:
                await self._cleanup_local_scan_temp_object(job)

        if schedule_post_ocr and should_schedule_post_ocr_submission_id is not None:
            schedule_parent_submission_post_ocr(should_schedule_post_ocr_submission_id)

        log_diagnostic(
            logger,
            logging.INFO,
            event="ocr_job_completed",
            stage="worker_complete",
            job_id=str(job.Id),
            job_kind=job.JobKind,
            worker_id=worker_id,
            fencing_token=int(fencing_token),
            duration_ms=duration_ms,
            word_count=len(normalized_words),
            no_text_detected=bool(no_text_detected),
        )
        return {
            "job_id": str(job.Id),
            "status": "SUCCEEDED",
            "idempotent_replay": False,
            "revision_id": str(job.RevisionId) if job.RevisionId else None,
            "submission_id": str(job.SubmissionId) if job.SubmissionId else None,
        }

    async def _propagate_dead_letter_to_target(
        self,
        job: OcrInferenceJob,
        *,
        error_code: str,
        now: datetime,
    ) -> None:
        if job.JobKind == JOB_KIND_PARENT_SUBMISSION and job.SubmissionId is not None:
            sub = await self.db.scalar(
                select(ParentBookPageSubmission)
                .where(ParentBookPageSubmission.Id == job.SubmissionId)
                .with_for_update()
            )
            if (
                sub is not None
                and sub.WorkflowStatus == "CHECKING"
                and int(sub.SubmissionVersion) == int(job.ExpectedVersion)
                and sub.SourceSha256 == job.ImageSha256
            ):
                sub.OcrStatus = "FAILED"
                sub.OcrErrorCode = error_code[:72]
                sub.WorkflowStatus = "CHECK_FAILED"
                sub.OptimisticLockVersion = int(sub.OptimisticLockVersion or 1) + 1
                sub.UpdatedAt = now
        elif (
            job.JobKind in (JOB_KIND_ADMIN_UPLOAD, JOB_KIND_ADMIN_REUPLOAD, JOB_KIND_ADMIN_REPROCESS)
            and job.PageId is not None
        ):
            page = await self.db.scalar(
                select(BookPage).where(BookPage.Id == job.PageId).with_for_update()
            )
            if page is not None and page.LifecycleStatus != "RETIRED":
                meta = dict(page.ProcessingMeta or {})
                meta["last_ocr_job_id"] = str(job.Id)
                meta["last_ocr_error_code"] = error_code[:72]
                if job.JobKind == JOB_KIND_ADMIN_UPLOAD:
                    # Preserve PostgreSQL CHECK (lifecyclestatus IN ('PROCESSING', 'ACTIVE', 'RETIRED')).
                    meta["ocr_failed"] = True
                    meta["ocr_dead_lettered_at"] = now.isoformat()
                page.ProcessingMeta = meta

    async def fail_job(
        self,
        *,
        job_id: UUID,
        worker_id: str,
        fencing_token: int,
        error_code: str,
        error_message: str | None = None,
        retryable: bool = True,
        engine_diagnostics: dict[str, Any] | None = None,
        retry_delay_seconds: int | None = None,
    ) -> dict[str, Any]:
        now = datetime.now(timezone.utc)
        job = await self.repo.get(job_id, lock=True)
        if job is None:
            raise HTTPException(status_code=404, detail="OCR inference job not found.")
        if job.Status == "CANCELLED":
            await self.db.rollback()
            return {
                "job_id": str(job.Id),
                "status": "CANCELLED",
                "fencing_token": int(job.FencingToken),
                "next_retry_at": None,
            }
        if (
            job.Status not in ("CLAIMED", "RUNNING")
            or job.WorkerId != worker_id
            or int(job.FencingToken or 0) != int(fencing_token)
        ):
            await self.db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Fencing token mismatch or lease lost.",
            )

        clean_code = (error_code or "OCR_WORKER_ERROR").strip()[:72]
        job.ErrorCode = clean_code
        job.ErrorMessage = _sanitize_error_message(error_message)
        if engine_diagnostics:
            job.EngineDiagnostics = dict(engine_diagnostics)
        job.LeaseExpiresAt = None
        job.UpdatedAt = now

        if retryable and int(job.AttemptCount or 0) < int(job.MaxAttempts or DEFAULT_MAX_ATTEMPTS):
            default_delay = min(300, 5 * (2 ** max(0, int(job.AttemptCount or 1) - 1)))
            raw_delay = retry_delay_seconds
            if raw_delay is None and isinstance(engine_diagnostics, dict):
                raw_delay = engine_diagnostics.get("retry_delay_seconds")
            if raw_delay is not None:
                try:
                    delay_seconds = max(5, min(300, int(raw_delay)))
                except (TypeError, ValueError):
                    delay_seconds = default_delay
            elif clean_code.upper().startswith("CUDA_"):
                delay_seconds = max(30, default_delay)
            else:
                delay_seconds = default_delay
            job.Status = "FAILED_RETRYABLE"
            job.RetryDelaySeconds = delay_seconds
            job.NextRetryAt = now + timedelta(seconds=delay_seconds)
            if job.JobKind == JOB_KIND_PARENT_SUBMISSION and job.SubmissionId is not None:
                sub = await self.db.scalar(
                    select(ParentBookPageSubmission)
                    .where(ParentBookPageSubmission.Id == job.SubmissionId)
                    .with_for_update()
                )
                if (
                    sub is not None
                    and sub.WorkflowStatus == "CHECKING"
                    and sub.OcrStatus == "RUNNING"
                ):
                    sub.OcrStatus = "PENDING"
                    sub.UpdatedAt = now
        else:
            job.Status = "DEAD_LETTER"
            job.RetryDelaySeconds = None
            job.NextRetryAt = None
            job.CompletedAt = now
            await self._propagate_dead_letter_to_target(job, error_code=clean_code, now=now)

        is_engine_or_cuda_error = clean_code.upper().startswith(
            ("CUDA_", "ENGINE_", "OCR_ENGINE_")
        )
        await self.repo.touch_worker_heartbeat(
            worker_id=worker_id.strip()[:120],
            status="DEGRADED" if is_engine_or_cuda_error else "IDLE",
            active_job_id=None,
            active_job_count=0,
            now=now,
            preserve_unhealthy_status=True,
        )
        await self.db.commit()
        if job.Status == "DEAD_LETTER" and job.JobKind == JOB_KIND_LOCAL_SCAN:
            await self._cleanup_local_scan_temp_object(job)
        return {
            "job_id": str(job.Id),
            "status": job.Status,
            "fencing_token": int(job.FencingToken),
            "next_retry_at": job.NextRetryAt.isoformat() if job.NextRetryAt else None,
        }

    async def _build_drive_artifact_router(self) -> Any:
        from app.services.viread_drive_connection_service import VireadDriveConnectionService

        try:
            return await VireadDriveConnectionService(self.db).build_artifact_router()
        except TypeError as exc:
            # Legacy unit tests may pass a synchronous MagicMock() as `db` and patch
            # `get_runtime_artifact_router()`. Never swallow real DB or Drive errors.
            if "can't be used in 'await' expression" not in str(exc):
                raise
            from app.services.training_storage.router import get_runtime_artifact_router

            return get_runtime_artifact_router()

    async def get_active_model_manifest(self) -> dict[str, Any]:
        global _ACTIVE_MODEL_MANIFEST_CACHE
        import copy as _copy
        import time as _time
        from app.services.training_storage.base import TrainingStorageError
        from app.services.training_storage.references import is_gdrive_ref

        was_in_tx = _session_in_transaction(self.db)
        pointer = await self.repo.get_active_model_pointer()

        profile = str((pointer or {}).get("profile") or "ORIGINAL")
        checkpoint_sha = str(
            (pointer or {}).get("checkpoint_sha256") or ORIGINAL_VIETOCR_SHA256
        ).lower()
        storage_path = (pointer or {}).get("storage_path")
        base: dict[str, Any] = {
            "model_family": str((pointer or {}).get("model_family") or "vietocr_v2"),
            "profile": profile,
            "checkpoint_sha256": checkpoint_sha,
            "storage_path": storage_path,
            "has_custom_config": False,
            "config_sha256": None,
            "config_signed_url": None,
            "shard_count": 0,
            "shards": [],
        }
        if not storage_path:
            await _release_clean_self_opened_transaction(self.db, was_in_tx=was_in_tx)
            return base

        cache_key = (profile, checkpoint_sha, str(storage_path))
        now_mono = _time.monotonic()
        if (
            _ACTIVE_MODEL_MANIFEST_CACHE is not None
            and _ACTIVE_MODEL_MANIFEST_CACHE[1] == cache_key
            and now_mono < _ACTIVE_MODEL_MANIFEST_CACHE[0]
        ):
            await _release_clean_self_opened_transaction(self.db, was_in_tx=was_in_tx)
            return _copy.deepcopy(_ACTIVE_MODEL_MANIFEST_CACHE[2])

        storage_ref = str(storage_path)
        artifact_router: Any | None = None
        if is_gdrive_ref(storage_ref):
            try:
                artifact_router = await self._build_drive_artifact_router()
            finally:
                # Release DB read transaction BEFORE any Google Drive network I/O.
                await _release_clean_self_opened_transaction(self.db, was_in_tx=was_in_tx)
        else:
            await _release_clean_self_opened_transaction(self.db, was_in_tx=was_in_tx)

        try:
            if artifact_router is not None:
                manifest_bytes = await asyncio.to_thread(artifact_router.get, storage_ref)
            else:
                manifest_bytes = await asyncio.to_thread(self._download_model_ref, storage_ref)
            manifest = json.loads(manifest_bytes.decode("utf-8"))
            if not isinstance(manifest, dict):
                raise ValueError("Active VietOCR manifest must be a JSON object")
        except TrainingStorageError as exc:
            logger.warning(
                "Failed reading active VietOCR manifest from Drive (%s): %s",
                exc.code,
                type(exc).__name__,
            )
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=f"Active VietOCR manifest unavailable from storage ({exc.code}).",
            ) from exc
        except HTTPException:
            raise
        except Exception as exc:
            logger.warning(
                "Failed reading active VietOCR manifest (%s): %s",
                "gdrive" if is_gdrive_ref(storage_ref) else "storage",
                type(exc).__name__,
            )
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Active VietOCR manifest unavailable from storage.",
            ) from exc

        local_dir = (os.getenv("VIREAD_LOCAL_STORAGE_DIR") or "").strip()
        can_sign_storage = not local_dir and APP_ENVIRONMENT != "test"

        def _maybe_sign_ref(ref_val: object) -> str | None:
            if not can_sign_storage or not isinstance(ref_val, str) or not ref_val.strip():
                return None
            if is_gdrive_ref(ref_val):
                return None
            try:
                return storage_service.create_signed_image_url(ref_val.strip(), ttl_seconds=900)
            except Exception:
                return None

        chunks = manifest.get("chunks") if isinstance(manifest.get("chunks"), list) else []
        config_info = manifest.get("config") if isinstance(manifest.get("config"), dict) else {}
        config_ref = config_info.get("storage_path")
        base["has_custom_config"] = bool(config_ref)
        base["config_sha256"] = config_info.get("sha256")
        base["config_signed_url"] = (
            await asyncio.to_thread(_maybe_sign_ref, config_ref) if config_ref else None
        )
        base["shard_count"] = len(chunks)

        shard_entries: list[dict[str, Any]] = []
        for idx, chunk in enumerate(chunks):
            if not isinstance(chunk, dict):
                continue
            shard_ref = chunk.get("path") or chunk.get("storage_path")
            signed_shard_url = (
                await asyncio.to_thread(_maybe_sign_ref, shard_ref) if shard_ref else None
            )
            shard_entries.append(
                {
                    "index": idx,
                    "sha256": chunk.get("sha256"),
                    "bytes": chunk.get("bytes"),
                    "signed_url": signed_shard_url,
                }
            )
        base["shards"] = shard_entries
        _ACTIVE_MODEL_MANIFEST_CACHE = (
            _time.monotonic() + _ACTIVE_MODEL_MANIFEST_CACHE_TTL_SECONDS,
            cache_key,
            _copy.deepcopy(base),
        )
        return base

    def _download_model_ref(self, ref: str) -> bytes:
        from app.services.training_storage.references import is_gdrive_ref

        if is_gdrive_ref(ref):
            from app.services.training_storage.router import get_runtime_artifact_router

            return get_runtime_artifact_router().get(ref)
        return storage_service.download_object(ref)

    @staticmethod
    def _resolve_manifest_artifact_target(
        manifest: dict[str, Any],
        *,
        kind: str,
        shard_index: int | None = None,
    ) -> tuple[str, str, int | None, str]:
        if kind == "config":
            config_info = manifest.get("config") or {}
            ref = config_info.get("storage_path")
            expected_sha = str(config_info.get("sha256") or "").lower()
            expected_bytes = config_info.get("bytes")
            if not ref:
                raise HTTPException(status_code=404, detail="Active VietOCR config not present.")
            return (
                str(ref),
                expected_sha,
                int(expected_bytes) if isinstance(expected_bytes, int) and expected_bytes >= 0 else None,
                "application/x-yaml",
            )
        if kind == "shard":
            chunks = manifest.get("chunks") or []
            if shard_index is None or shard_index < 0 or shard_index >= len(chunks):
                raise HTTPException(status_code=404, detail="Shard index out of range.")
            chunk = chunks[shard_index]
            if not isinstance(chunk, dict):
                raise HTTPException(status_code=404, detail="Shard entry is invalid.")
            ref = chunk.get("path") or chunk.get("storage_path")
            expected_sha = str(chunk.get("sha256") or "").lower()
            expected_bytes = chunk.get("bytes")
            if not ref:
                raise HTTPException(status_code=404, detail="Shard storage path missing.")
            return (
                str(ref),
                expected_sha,
                int(expected_bytes) if isinstance(expected_bytes, int) and expected_bytes >= 0 else None,
                "application/octet-stream",
            )
        raise HTTPException(status_code=400, detail="Unsupported artifact kind.")

    async def open_active_model_artifact_stream(
        self,
        *,
        kind: str,
        shard_index: int | None = None,
    ) -> tuple[Iterator[bytes], str, dict[str, str]]:
        """Stream active VietOCR checkpoint shards/config without buffering ~40 MiB Drive files in RAM."""
        from app.services.training_storage.base import TrainingStorageError
        from app.services.training_storage.references import is_gdrive_ref

        was_in_tx = _session_in_transaction(self.db)
        pointer = await self.repo.get_active_model_pointer()
        storage_path = (pointer or {}).get("storage_path")
        if not storage_path:
            await _release_clean_self_opened_transaction(self.db, was_in_tx=was_in_tx)
            raise HTTPException(status_code=404, detail="No custom active VietOCR artifact.")

        storage_ref = str(storage_path)
        artifact_router: Any | None = None
        if is_gdrive_ref(storage_ref):
            try:
                artifact_router = await self._build_drive_artifact_router()
            finally:
                # Release DB read transaction BEFORE any Drive metadata/download/streaming I/O.
                await _release_clean_self_opened_transaction(self.db, was_in_tx=was_in_tx)
        else:
            await _release_clean_self_opened_transaction(self.db, was_in_tx=was_in_tx)

        try:
            if artifact_router is not None:
                manifest_bytes = await asyncio.to_thread(artifact_router.get, storage_ref)
            else:
                manifest_bytes = await asyncio.to_thread(self._download_model_ref, storage_ref)
            manifest = json.loads(manifest_bytes.decode("utf-8"))
            if not isinstance(manifest, dict):
                raise ValueError("Active VietOCR manifest must be a JSON object")
        except TrainingStorageError as exc:
            raise HTTPException(
                status_code=exc.http_status or status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=f"Active VietOCR manifest unavailable ({exc.code}).",
            ) from exc
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Active VietOCR manifest unavailable from storage.",
            ) from exc

        ref, expected_sha, expected_bytes, media_type = self._resolve_manifest_artifact_target(
            manifest,
            kind=kind,
            shard_index=shard_index,
        )

        if is_gdrive_ref(ref):
            if artifact_router is None:
                tx_before_lazy = _session_in_transaction(self.db)
                try:
                    artifact_router = await self._build_drive_artifact_router()
                finally:
                    await _release_clean_self_opened_transaction(self.db, was_in_tx=tx_before_lazy)
            try:
                if hasattr(artifact_router, "open_stream_with_metadata"):
                    meta, chunk_iterator = await asyncio.to_thread(
                        artifact_router.open_stream_with_metadata,
                        ref,
                        expected_sha256=expected_sha or None,
                    )
                else:
                    meta = await asyncio.to_thread(artifact_router.get_metadata, ref)
                    if getattr(meta, "trashed", False):
                        raise HTTPException(
                            status_code=404,
                            detail="Requested active VietOCR artifact is unavailable.",
                        )
                    chunk_iterator = artifact_router.open_stream(
                        ref,
                        expected_sha256=expected_sha or None,
                        preloaded_meta=meta,
                    )
            except TrainingStorageError as exc:
                raise HTTPException(
                    status_code=exc.http_status or status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail=exc.code,
                ) from exc
            if getattr(meta, "trashed", False):
                raise HTTPException(
                    status_code=404,
                    detail="Requested active VietOCR artifact is unavailable.",
                )

            headers: dict[str, str] = {
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            }
            resolved_sha = expected_sha or str(getattr(meta, "sha256", "") or "").lower()
            if resolved_sha:
                headers["X-Content-Sha256"] = resolved_sha
            resolved_size = getattr(meta, "size_bytes", None)
            if resolved_size is None:
                resolved_size = expected_bytes
            if resolved_size is not None:
                headers["Content-Length"] = str(int(resolved_size))
            return chunk_iterator, media_type, headers

        # Supabase / legacy non-Drive path: preserve checksum verification and chunked response.
        payload = await asyncio.to_thread(self._download_model_ref, ref)
        actual_sha = hashlib.sha256(payload).hexdigest()
        if expected_sha and actual_sha != expected_sha:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Artifact SHA-256 verification failed on backend.",
            )

        def _chunk_iter() -> Iterator[bytes]:
            chunk_size = 65536
            view = memoryview(payload)
            for offset in range(0, len(view), chunk_size):
                yield bytes(view[offset : offset + chunk_size])

        headers = {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Content-Sha256": actual_sha,
            "Content-Length": str(len(payload)),
        }
        return _chunk_iter(), media_type, headers

    async def get_active_model_artifact_bytes(
        self, *, kind: str, shard_index: int | None = None
    ) -> tuple[bytes, str]:
        from app.services.training_storage.base import TrainingStorageError
        from app.services.training_storage.references import is_gdrive_ref

        was_in_tx = _session_in_transaction(self.db)
        pointer = await self.repo.get_active_model_pointer()
        storage_path = (pointer or {}).get("storage_path")
        if not storage_path:
            await _release_clean_self_opened_transaction(self.db, was_in_tx=was_in_tx)
            raise HTTPException(status_code=404, detail="No custom active VietOCR artifact.")

        storage_ref = str(storage_path)
        artifact_router: Any | None = None
        if is_gdrive_ref(storage_ref):
            try:
                artifact_router = await self._build_drive_artifact_router()
            finally:
                await _release_clean_self_opened_transaction(self.db, was_in_tx=was_in_tx)
        else:
            await _release_clean_self_opened_transaction(self.db, was_in_tx=was_in_tx)

        try:
            if artifact_router is not None:
                manifest_bytes = await asyncio.to_thread(artifact_router.get, storage_ref)
            else:
                manifest_bytes = await asyncio.to_thread(self._download_model_ref, storage_ref)
            manifest = json.loads(manifest_bytes.decode("utf-8"))
        except TrainingStorageError as exc:
            raise HTTPException(
                status_code=exc.http_status or status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=exc.code,
            ) from exc

        ref, expected_sha, _expected_bytes, _media_type = self._resolve_manifest_artifact_target(
            manifest,
            kind=kind,
            shard_index=shard_index,
        )

        if is_gdrive_ref(ref):
            if artifact_router is None:
                tx_before_lazy = _session_in_transaction(self.db)
                try:
                    artifact_router = await self._build_drive_artifact_router()
                finally:
                    await _release_clean_self_opened_transaction(self.db, was_in_tx=tx_before_lazy)
            try:
                payload = await asyncio.to_thread(artifact_router.get, ref)
            except TrainingStorageError as exc:
                raise HTTPException(
                    status_code=exc.http_status or status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail=exc.code,
                ) from exc
        else:
            payload = await asyncio.to_thread(self._download_model_ref, ref)

        actual_sha = hashlib.sha256(payload).hexdigest()
        if expected_sha and actual_sha != expected_sha:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Artifact SHA-256 verification failed on backend.",
            )
        return payload, actual_sha

    async def _safe_queue_positions(self, job_ids: list[UUID]) -> dict[UUID, int]:
        if not job_ids:
            return {}
        get_positions = getattr(self.repo, "get_queue_positions", None)
        if not callable(get_positions):
            return {}
        try:
            return dict(await get_positions(job_ids))
        except Exception:
            return {}

    async def populate_queue_status(self, payloads: list[dict[str, Any]]) -> bool:
        """Enrich serialized jobs after writes have committed or on a read-only path."""
        from app.services.ai_task_progress import compute_ocr_job_progress

        queued_ids = [
            UUID(payload["id"])
            for payload in payloads
            if str(payload["status"]).upper() in ("QUEUED", "FAILED_RETRYABLE")
        ]
        positions = {
            str(job_id): position
            for job_id, position in (await self._safe_queue_positions(queued_ids)).items()
        }
        await _release_clean_self_opened_transaction(self.db, was_in_tx=False)

        try:
            worker_online = await self.has_online_worker()
        except Exception as exc:
            await _release_clean_self_opened_transaction(self.db, was_in_tx=False)
            log_diagnostic(
                logger,
                logging.WARNING,
                event="ocr_job_worker_status_unavailable",
                stage="worker_health",
                exception=exc,
            )
            worker_online = False

        for payload in payloads:
            payload["worker_online"] = worker_online
            payload["queue_position"] = positions.get(payload["id"])
            payload["progress_pct"] = compute_ocr_job_progress(
                status=payload["status"],
                worker_phase=payload["worker_phase"],
                worker_online=worker_online,
            )[0]
        return worker_online

    async def get_job_status_payload(
        self,
        job_id: UUID,
        *,
        admin_only: bool = False,
    ) -> dict[str, Any]:
        job = await self.repo.get(job_id)
        if job is None or (admin_only and job.JobKind not in ADMIN_JOB_KINDS):
            raise HTTPException(status_code=404, detail="OCR inference job not found.")
        status_upper = str(job.Status or "").upper()
        if status_upper == "QUEUED":
            from app.services.remote_ocr_wakeup import (
                maybe_nudge_ocr_wakeup_for_stale_queued_job,
            )

            maybe_nudge_ocr_wakeup_for_stale_queued_job(
                job_id=job.Id,
                created_at=job.CreatedAt,
                reason="admin_poll_nudge",
            )
        payload = self.serialize_job(job)
        await self.populate_queue_status([payload])
        return payload

    async def list_book_jobs_payload(
        self,
        book_id: UUID,
        *,
        limit: int = 200,
        admin_only: bool = False,
    ) -> list[dict[str, Any]]:
        rows = await self.repo.list_for_book(book_id, limit=limit)
        if admin_only:
            rows = [row for row in rows if row.JobKind in ADMIN_JOB_KINDS]
        queued_row = next(
            (row for row in rows if str(row.Status or "").upper() == "QUEUED"),
            None,
        )
        if queued_row is not None:
            from app.services.remote_ocr_wakeup import (
                maybe_nudge_ocr_wakeup_for_stale_queued_job,
            )

            maybe_nudge_ocr_wakeup_for_stale_queued_job(
                job_id=queued_row.Id,
                created_at=queued_row.CreatedAt,
                reason="admin_book_poll_nudge",
            )
        payloads = [self.serialize_job(row) for row in rows]
        await self.populate_queue_status(payloads)
        return payloads

    async def retry_job(
        self,
        job_id: UUID,
        *,
        admin_only: bool = False,
    ) -> dict[str, Any]:
        job = await self.repo.get(job_id, lock=True)
        if job is None or (admin_only and job.JobKind not in ADMIN_JOB_KINDS):
            if job is not None:
                await self.db.rollback()
            raise HTTPException(status_code=404, detail="OCR inference job not found.")
        if job.Status in ACTIVE_JOB_STATUSES:
            positions = await self._safe_queue_positions([job.Id])
            serialized_active = self.serialize_job(job, queue_position=positions.get(job.Id))
            await self.db.rollback()
            return serialized_active
        if job.Status == "SUCCEEDED":
            await self.db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Completed OCR job cannot be retried directly.",
            )
        now = datetime.now(timezone.utc)
        job.Status = "QUEUED"
        job.AttemptCount = 0
        job.WorkerId = None
        job.ClaimedAt = None
        job.HeartbeatAt = None
        job.LeaseExpiresAt = None
        job.NextRetryAt = None
        job.RetryDelaySeconds = None
        job.ErrorCode = None
        job.ErrorMessage = None
        job.CancelledReason = None
        job.CompletedAt = None
        job.Priority = PRIORITY_RETRY
        job.UpdatedAt = now
        await self.db.commit()
        from app.services.remote_ocr_wakeup import trigger_ocr_wakeup_background

        trigger_ocr_wakeup_background(
            job_ids=[job.Id],
            reason="retry_job",
            session_factory_check_enabled=APP_ENVIRONMENT != "test",
        )
        positions = await self._safe_queue_positions([job.Id])
        return self.serialize_job(job, queue_position=positions.get(job.Id))

    async def _cleanup_local_scan_temp_object(self, job: OcrInferenceJob) -> None:
        image_path = str(getattr(job, "ImagePath", "") or "")
        if (
            not job.OwnerUserId or not image_path.startswith(f"local-scans/{job.OwnerUserId}/")
            or ".." in image_path or "\\" in image_path
            or job.ImageBucket not in {None, SUPABASE_PRIVATE_BOOKS_BUCKET}
        ):
            return
        meta = dict(getattr(job, "ProcessingMeta", None) or {})
        if meta.get("temp_image_cleaned"):
            return
        bucket = getattr(job, "ImageBucket", None) or SUPABASE_PRIVATE_BOOKS_BUCKET
        try:
            await asyncio.to_thread(
                storage_service.delete_object,
                image_path,
                bucket_name=bucket,
            )
            meta["temp_image_cleaned"] = True
            job.ProcessingMeta = meta
            try:
                job_id = getattr(job, "Id", None)
                if isinstance(self.db, AsyncSession) and job_id is not None:
                    persisted = await self.repo.lock_scan_cleanup_metadata(job_id)
                    if persisted is not None:
                        persisted_meta = dict(persisted.ProcessingMeta or {})
                        persisted_meta["temp_image_cleaned"] = True
                        persisted.ProcessingMeta = persisted_meta
                        persisted.UpdatedAt = datetime.now(timezone.utc)
                    await self.db.commit()
                elif hasattr(self.db, "commit"):
                    await self.db.commit()
            except Exception:
                try:
                    if hasattr(self.db, "rollback"):
                        await self.db.rollback()
                except Exception:
                    pass
        except Exception:
            pass

    async def cancel_job(
        self,
        job_id: UUID,
        *,
        reason: str = "ADMIN_CANCELLED",
        admin_only: bool = False,
    ) -> dict[str, Any]:
        job = await self.repo.get(job_id, lock=True)
        if job is None or (admin_only and job.JobKind not in ADMIN_JOB_KINDS):
            if job is not None:
                await self.db.rollback()
            raise HTTPException(status_code=404, detail="OCR inference job not found.")
        from app.jobs.scan_page_review import review_pending

        if job.Status not in ("SUCCEEDED", "CANCELLED") or (
            job.JobKind == JOB_KIND_LOCAL_SCAN and review_pending(job)
        ):
            now = datetime.now(timezone.utc)
            if job.JobKind == JOB_KIND_LOCAL_SCAN:
                job.FencingToken = int(job.FencingToken or 0) + 1
                job.ResultPayload = None
            job.Status = "CANCELLED"
            job.CancelledReason = reason[:80]
            job.LeaseExpiresAt = None
            job.CompletedAt = now
            job.UpdatedAt = now

            cleanup_path: str | None = None
            cleanup_bucket: str | None = None
            if job.JobKind == JOB_KIND_ADMIN_UPLOAD and job.PageId is not None:
                page = await self.db.scalar(
                    select(BookPage)
                    .where(BookPage.Id == job.PageId)
                    .with_for_update()
                )
                if (
                    page is not None
                    and page.LifecycleStatus == "PROCESSING"
                    and page.CurrentVerifiedRevisionId is None
                ):
                    page.LifecycleStatus = "RETIRED"
                    page_meta = dict(page.ProcessingMeta or {})
                    page_meta["cancelled_job_id"] = str(job.Id)
                    page_meta["cancelled_reason"] = job.CancelledReason
                    page.ProcessingMeta = page_meta

                    candidate_path = str(page.ImagePath or job.ImagePath or "").strip()
                    if candidate_path:
                        other_page_id = await self.db.scalar(
                            select(BookPage.Id)
                            .where(
                                BookPage.Id != page.Id,
                                BookPage.ImagePath == candidate_path,
                                BookPage.LifecycleStatus != "RETIRED",
                            )
                            .limit(1)
                        )
                        other_job_id = await self.db.scalar(
                            select(OcrInferenceJob.Id)
                            .where(
                                OcrInferenceJob.Id != job.Id,
                                OcrInferenceJob.ImagePath == candidate_path,
                                OcrInferenceJob.Status.in_(ACTIVE_JOB_STATUSES),
                            )
                            .limit(1)
                        )
                        if other_page_id is None and other_job_id is None:
                            cleanup_path = candidate_path
                            cleanup_bucket = getattr(job, "ImageBucket", None)

            # Cleanup may roll back its own metadata update and expire this row.
            # Only return the cancellation receipt after the commit succeeds.
            payload = self.serialize_job(job)
            await self.db.commit()
            if job.JobKind == JOB_KIND_LOCAL_SCAN:
                await self._cleanup_local_scan_temp_object(job)
            elif cleanup_path:
                try:
                    if cleanup_bucket:
                        await asyncio.to_thread(
                            storage_service.delete_object,
                            cleanup_path,
                            bucket_name=cleanup_bucket,
                        )
                    else:
                        await asyncio.to_thread(
                            storage_service.delete_object,
                            cleanup_path,
                        )
                except Exception:
                    pass
        else:
            # The worker finished first, or a previous cancellation already won.
            payload = self.serialize_job(job)
            await self.db.rollback()
        return payload

    @staticmethod
    def serialize_job(
        job: OcrInferenceJob,
        *,
        worker_online: bool | None = None,
        queue_position: int | None = None,
    ) -> dict[str, Any]:
        proc_meta = job.ProcessingMeta if isinstance(job.ProcessingMeta, dict) else {}
        raw_file_name = proc_meta.get("file_name")
        file_name = (
            str(raw_file_name).strip()[:180]
            if isinstance(raw_file_name, str) and raw_file_name.strip()
            else None
        )
        status_upper = str(job.Status or "").upper()
        from app.services.ai_task_progress import (
            compute_ocr_job_progress,
            extract_ocr_worker_phase,
        )

        worker_phase = extract_ocr_worker_phase(proc_meta)
        progress_pct, _progress_mode = compute_ocr_job_progress(
            status=job.Status,
            worker_phase=worker_phase,
            worker_online=worker_online,
        )
        payload: dict[str, Any] = {
            "id": str(job.Id),
            "job_kind": job.JobKind,
            "status": job.Status,
            "worker_phase": worker_phase,
            "progress_pct": progress_pct,
            "priority": int(job.Priority or 50),
            "book_id": str(job.BookId) if job.BookId else None,
            "page_id": str(job.PageId) if job.PageId else None,
            "revision_id": str(job.RevisionId) if job.RevisionId else None,
            "submission_id": str(job.SubmissionId) if job.SubmissionId else None,
            "file_name": file_name,
            "queue_position": (
                int(queue_position)
                if queue_position is not None and status_upper in ("QUEUED", "FAILED_RETRYABLE")
                else None
            ),
            "worker_id": job.WorkerId,
            "fencing_token": int(job.FencingToken or 0),
            "attempt_count": int(job.AttemptCount or 0),
            "max_attempts": int(job.MaxAttempts or 3),
            "error_code": job.ErrorCode,
            "error_message": job.ErrorMessage,
            "cancelled_reason": job.CancelledReason,
            "model_profile": job.ModelProfile,
            "model_sha256": job.ModelSha256,
            "duration_ms": job.DurationMs,
            "created_at": job.CreatedAt.isoformat() if job.CreatedAt else None,
            "updated_at": job.UpdatedAt.isoformat() if job.UpdatedAt else None,
            "completed_at": job.CompletedAt.isoformat() if job.CompletedAt else None,
        }
        if worker_online is not None:
            payload["worker_online"] = bool(worker_online)
        return payload
