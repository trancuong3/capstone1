"""Bounded stage diagnostics for durable catalog review; never include page data."""
from __future__ import annotations

import asyncio
import logging
import math
import time
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from typing import Iterator
from uuid import UUID

from app.diagnostic_logging import log_diagnostic


_MAX_DURATION_MS = 24 * 60 * 60 * 1000
_STAGES = frozenset({
    "claim_queue_wait", "claim_expired_lease_wait", "workflow_age_at_claim",
    "retry_delay_scheduled", "proofread_model", "text_safety", "source_download",
    "final_review", "final_review_repeat", "promotion",
})
_OUTCOMES = frozenset({
    "completed", "passed", "held", "unavailable", "failed", "cancelled",
    "skipped", "scheduled", "reused",
})
_MODES = frozenset({"TEXT_ONLY", "FULL_IMAGE"})


def elapsed_since(now: datetime, *timestamps: object) -> float | None:
    """Use the last valid readiness timestamp; unlike total age this excludes backoff."""
    if not isinstance(now, datetime) or now.tzinfo is None or now.utcoffset() is None:
        return None
    try:
        valid = [stamp for stamp in timestamps if isinstance(stamp, datetime)
                 and stamp.tzinfo is not None and stamp.utcoffset() is not None]
        if not valid:
            return None
        return (now - max(valid)).total_seconds() * 1000
    except (OverflowError, TypeError, ValueError):
        return None


def record_admin_review_timing(
    logger: logging.Logger, stage: str, duration_ms: float, *,
    workflow_id: object = None, attempt: object = None, mode: object = None,
    outcome: str = "completed",
) -> None:
    """Only fixed enum labels, bounded numbers and an existing workflow UUID.

    No exception body, title, OCR text, image path, provider details, or actor ID
    is accepted. Telemetry is best effort and must not affect a review verdict.
    """
    if stage not in _STAGES or outcome not in _OUTCOMES:
        return
    if type(duration_ms) not in (float, int):
        return
    if isinstance(duration_ms, float) and not math.isfinite(duration_ms):
        return
    clamped = duration_ms < 0 or duration_ms > _MAX_DURATION_MS
    elapsed = int(min(_MAX_DURATION_MS, max(0, duration_ms)))
    identity = None
    if isinstance(workflow_id, UUID):
        identity = str(workflow_id)
    elif isinstance(workflow_id, str):
        try:
            identity = str(UUID(workflow_id))
        except ValueError:
            pass
    try:
        log_diagnostic(
            logger, logging.INFO, event="admin_review_latency_v1", stage=stage,
            duration_ms=elapsed, duration_clamped=clamped, outcome=outcome,
            workflow_id=identity,
            attempt=attempt if type(attempt) is int and 1 <= attempt <= 100 else None,
            mode=mode if isinstance(mode, str) and mode in _MODES else None,
        )
    except Exception:
        # A logging handler must never change review or retry behavior.
        pass


@dataclass
class StageTiming:
    outcome: str = "completed"


@contextmanager
def measure_admin_review_stage(
    logger: logging.Logger, stage: str, *, workflow_id: object = None,
    attempt: object = None, mode: object = None,
) -> Iterator[StageTiming]:
    """Measure elapsed wall time across async I/O without logging request material."""
    started = time.monotonic_ns()
    result = StageTiming()
    try:
        yield result
    except asyncio.CancelledError:
        result.outcome = "cancelled"
        raise
    except BaseException:
        result.outcome = "failed"
        raise
    finally:
        record_admin_review_timing(
            logger, stage, (time.monotonic_ns() - started) / 1_000_000,
            workflow_id=workflow_id, attempt=attempt, mode=mode, outcome=result.outcome,
        )
