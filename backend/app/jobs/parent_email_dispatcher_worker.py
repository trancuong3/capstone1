"""Unified background worker & on-demand dispatcher for ALL ViRead parent emails.

Orchestrates:
1. Real-time reading presence alerts (``reading_presence_alert_worker``) — every ~10s
2. Scheduled reading reminders (``reading_reminder_worker``) — every ~30s
3. Engagement digests, long-inactivity nudges, and milestone celebrations — every ~15m

Safe to run inside FastAPI lifespan AND concurrently with external cron triggers
(Vercel Cron / GitHub Actions): every delivery path uses PostgreSQL atomic
claiming (``FOR UPDATE SKIP LOCKED`` or unique ``dedupekey``) so duplicates are
never sent.
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import time
from datetime import datetime, timezone

from app.database import config as settings
from app.database.session import AsyncSessionLocal, engine
from app.diagnostic_logging import log_diagnostic
from app.jobs.reading_presence_alert_worker import process_due_alerts_once
from app.jobs.reading_reminder_worker import process_due_reminders_once
from app.providers.parent_email_transport import (
    active_email_provider,
    parent_email_automation_readiness,
)
from app.repositories.parent_email_notification_repository import (
    ParentEmailNotificationRepository,
)
from app.services.parent_email_notification_service import (
    ParentEmailNotificationService,
)
from app.services.worker_telemetry import (
    persist_worker_heartbeat_with_factory,
    persist_worker_heartbeats_batch_with_factory,
    record_worker_error,
    record_worker_success,
)

logger = logging.getLogger(__name__)
_WORKER_KEY = "parent_email_dispatcher"


def _worker_ready() -> tuple[bool, str]:
    ready, provider, reason = parent_email_automation_readiness()
    return ready, provider if ready else reason


async def _persist_dispatcher_heartbeat(
    worker_id: str,
    *,
    ok: bool,
    items_processed: int = 0,
    error_code: str | None = None,
    execution_mode: str = "cron_scheduled",
    source: str = "parent_email_cron",
) -> None:
    await persist_worker_heartbeat_with_factory(
        AsyncSessionLocal,
        worker_id,
        execution_mode=execution_mode,
        ok=ok,
        items_processed=items_processed,
        source=source,
        error_code=error_code,
        timeout_seconds=5.0,
    )


async def process_engagement_emails_once(
    now: datetime | None = None,
    *,
    budget_seconds: float | None = None,
) -> int:
    now = now or datetime.now(timezone.utc)
    async with AsyncSessionLocal() as session:
        service = ParentEmailNotificationService(
            ParentEmailNotificationRepository(session)
        )
        if budget_seconds is not None:
            return await service.dispatch_engagement_emails(
                now, budget_seconds=budget_seconds
            )
        return await service.dispatch_engagement_emails(now)


async def dispatch_all_once(
    now: datetime | None = None,
    *,
    scope: str = "all",
) -> dict[str, object]:
    now = now or datetime.now(timezone.utc)
    ready, provider_or_reason = _worker_ready()
    provider = active_email_provider()
    result: dict[str, object] = {
        "scope": scope,
        "delivery_configured": ready,
        "delivery_provider": provider,
        "presence_sent": 0,
        "reminders_sent": 0,
        "engagement_sent": 0,
        "checked_at": now,
    }
    if not ready:
        log_diagnostic(
            logger,
            logging.INFO,
            event="parent_email_dispatch_skipped_unconfigured",
            stage="dispatcher",
            error_code=provider_or_reason,
            scope=scope,
        )
        return result

    presence_error: str | None = None
    reminders_error: str | None = None
    engagement_error: str | None = None
    pending_heartbeats: list[dict[str, object]] = []

    def _queue_heartbeat(
        worker_id: str,
        *,
        ok: bool,
        items_processed: int = 0,
        error_code: str | None = None,
    ) -> None:
        pending_heartbeats.append(
            {
                "worker_id": worker_id,
                "execution_mode": "cron_scheduled",
                "ok": ok,
                "items_processed": items_processed,
                "error_code": error_code,
                "source": "parent_email_cron",
            }
        )

    if scope in ("all", "presence"):
        try:
            presence_sent = int(await process_due_alerts_once(now) or 0)
            result["presence_sent"] = presence_sent
            record_worker_success("reading_presence")
            _queue_heartbeat(
                "reading_presence",
                ok=True,
                items_processed=presence_sent,
            )
        except Exception as error:
            presence_error = type(error).__name__
            record_worker_error("reading_presence", error)
            _queue_heartbeat(
                "reading_presence",
                ok=False,
                items_processed=0,
                error_code=presence_error,
            )
            log_diagnostic(
                logger,
                logging.WARNING,
                event="parent_email_presence_dispatch_failed",
                stage="presence_dispatch",
                exception=error,
            )

    if scope in ("all", "reminders"):
        try:
            reminders_sent = int(await process_due_reminders_once(now) or 0)
            result["reminders_sent"] = reminders_sent
            record_worker_success("reading_reminder")
            _queue_heartbeat(
                "reading_reminder",
                ok=True,
                items_processed=reminders_sent,
            )
        except Exception as error:
            reminders_error = type(error).__name__
            record_worker_error("reading_reminder", error)
            _queue_heartbeat(
                "reading_reminder",
                ok=False,
                items_processed=0,
                error_code=reminders_error,
            )
            log_diagnostic(
                logger,
                logging.WARNING,
                event="parent_email_reminders_dispatch_failed",
                stage="reminders_dispatch",
                exception=error,
            )

    if scope in ("all", "engagement"):
        try:
            engagement_sent = int(await process_engagement_emails_once(now) or 0)
            result["engagement_sent"] = engagement_sent
            record_worker_success(_WORKER_KEY)
            _queue_heartbeat(
                _WORKER_KEY,
                ok=True,
                items_processed=engagement_sent,
            )
        except Exception as error:
            engagement_error = type(error).__name__
            record_worker_error(_WORKER_KEY, error)
            _queue_heartbeat(
                _WORKER_KEY,
                ok=False,
                items_processed=0,
                error_code=engagement_error,
            )
            log_diagnostic(
                logger,
                logging.WARNING,
                event="parent_email_engagement_dispatch_failed",
                stage="engagement_dispatch",
                exception=error,
            )
    else:
        # Scoped presence/reminders cron still exercised the parent_email_dispatcher entrypoint.
        scoped_err = presence_error if scope == "presence" else reminders_error
        scoped_items = int(
            result["presence_sent"]
            if scope == "presence"
            else result["reminders_sent"]
        )
        if scoped_err is not None:
            record_worker_error(_WORKER_KEY, scoped_err)
            _queue_heartbeat(
                _WORKER_KEY,
                ok=False,
                items_processed=0,
                error_code=scoped_err,
            )
        else:
            record_worker_success(_WORKER_KEY)
            _queue_heartbeat(
                _WORKER_KEY,
                ok=True,
                items_processed=scoped_items,
            )

    if pending_heartbeats:
        await persist_worker_heartbeats_batch_with_factory(
            AsyncSessionLocal,
            pending_heartbeats,
            timeout_seconds=6.0,
        )

    return result


async def run_worker(stop_event: asyncio.Event) -> None:
    """In-process FastAPI lifespan worker with clean shutdown and self-gating."""
    logged_unconfigured = False
    last_presence = 0.0
    last_reminders = 0.0
    last_engagement = 0.0

    while not stop_event.is_set():
        ready, reason = _worker_ready()
        if not ready:
            if not logged_unconfigured:
                logged_unconfigured = True
                log_diagnostic(
                    logger,
                    logging.INFO,
                    event="parent_email_worker_dormant",
                    stage="scheduler",
                    error_code=reason,
                )
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=60.0)
            except TimeoutError:
                pass
            continue

        logged_unconfigured = False
        mono = time.monotonic()
        now = datetime.now(timezone.utc)

        if mono - last_presence >= settings.READING_PRESENCE_POLL_SECONDS:
            last_presence = mono
            try:
                await process_due_alerts_once(now)
            except asyncio.CancelledError:
                raise
            except Exception as error:
                log_diagnostic(
                    logger,
                    logging.WARNING,
                    event="parent_email_presence_loop_failed",
                    stage="presence_dispatch",
                    exception=error,
                )

        if mono - last_reminders >= settings.READING_REMINDER_POLL_SECONDS:
            last_reminders = mono
            try:
                await process_due_reminders_once(now)
            except asyncio.CancelledError:
                raise
            except Exception as error:
                log_diagnostic(
                    logger,
                    logging.WARNING,
                    event="parent_email_reminders_loop_failed",
                    stage="reminders_dispatch",
                    exception=error,
                )

        if mono - last_engagement >= settings.PARENT_EMAIL_DIGEST_POLL_SECONDS:
            last_engagement = mono
            try:
                await process_engagement_emails_once(now)
                record_worker_success(_WORKER_KEY)
            except asyncio.CancelledError:
                raise
            except Exception as error:
                record_worker_error(_WORKER_KEY, error)
                log_diagnostic(
                    logger,
                    logging.WARNING,
                    event="parent_email_engagement_loop_failed",
                    stage="engagement_dispatch",
                    exception=error,
                )

        sleep_seconds = min(
            float(settings.READING_PRESENCE_POLL_SECONDS),
            float(settings.READING_REMINDER_POLL_SECONDS),
            10.0,
        )
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=max(2.0, sleep_seconds))
        except TimeoutError:
            pass


async def _run_cli(once: bool, scope: str) -> None:
    try:
        if once:
            await dispatch_all_once(scope=scope)
        else:
            await run_worker(asyncio.Event())
    finally:
        await engine.dispose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="ViRead unified parent email dispatcher worker."
    )
    parser.add_argument(
        "--once", action="store_true", help="Run a single dispatch pass and exit."
    )
    parser.add_argument(
        "--scope",
        choices=("all", "reminders", "presence", "engagement"),
        default="all",
    )
    args = parser.parse_args()
    asyncio.run(_run_cli(args.once, args.scope))
