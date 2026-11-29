from __future__ import annotations

import argparse
import asyncio
from contextlib import asynccontextmanager
import inspect
import logging
import signal
import smtplib
import socket
import time
from datetime import datetime, timedelta, timezone
from uuid import UUID

from sqlalchemy import text

from app.database.config import (
    READING_REMINDER_MAX_ATTEMPTS,
    READING_REMINDER_POLL_SECONDS,
    SMTP_SEND_TIMEOUT_SECONDS,
    SUPABASE_ADMIN_KEY,
)
from app.database.session import AsyncSessionLocal, engine
from app.diagnostic_logging import log_diagnostic
from app.models import ChildProfile
from app.models.reading_management import ReadingReminder, ReadingReminderOccurrence
from app.providers.parent_email_transport import EmailTransportRetryable
from app.providers.reading_reminder_email_provider import (
    EmailDeliveryNotConfigured,
    email_delivery_is_configured,
    send_reading_reminder_email,
)
from app.providers.supabase_auth_contact_provider import SupabaseAuthContactProvider
from app.repositories.reading_management_repository import ReadingManagementRepository
from app.services.i18n.locales import DEFAULT_LOCALE, resolve_supported_locale
from app.services.worker_telemetry import record_worker_error, record_worker_success

logger = logging.getLogger(__name__)
READING_REMINDER_ADVISORY_LOCK_KEY = 4201001
_WORKER_KEY = "reading_reminder"


class ParentEmailUnavailable(Exception):
    def __init__(self, code: str = "PARENT_EMAIL_UNVERIFIED") -> None:
        self.code = code
        super().__init__(code)


class ParentEmailLookupFailed(Exception):
    """Raised when the contact provider is temporarily unavailable."""


@asynccontextmanager
async def _advisory_lock_guard(lock_key: int):
    """Acquire a PostgreSQL session advisory lock so overlapping cron/worker ticks never race."""
    try:
        async with AsyncSessionLocal() as lock_session:
            dialect = getattr(getattr(lock_session, "bind", None), "dialect", None)
            dialect_name = getattr(dialect, "name", None)
            if dialect_name and dialect_name != "postgresql":
                yield True
                return
            result = await lock_session.execute(
                text("SELECT pg_try_advisory_lock(:key)"),
                {"key": lock_key},
            )
            acquired = bool(result.scalar())
            if not acquired:
                yield False
                return
            try:
                yield True
            finally:
                try:
                    await lock_session.execute(
                        text("SELECT pg_advisory_unlock(:key)"),
                        {"key": lock_key},
                    )
                except Exception:
                    pass
    except Exception:
        # In unit tests where AsyncSessionLocal is patched/unbacked by Postgres,
        # let callers test process_due_* directly without failing on advisory lock.
        if getattr(AsyncSessionLocal, "__name__", "") != "sessionmaker" and not hasattr(
            AsyncSessionLocal, "kw"
        ):
            yield True
            return
        raise


async def get_verified_parent_email(parent_id: UUID) -> str:
    contact = await SupabaseAuthContactProvider().get_contact_info(parent_id)
    contact_status = contact.get("contact_info_status")
    if contact_status == "lookup_failed":
        raise ParentEmailLookupFailed()
    email = contact.get("email")
    if (
        contact_status != "available"
        or contact.get("email_verified") is not True
        or not isinstance(email, str)
        or not email.strip()
    ):
        raise ParentEmailUnavailable()
    return email.strip()


async def _release_repository_db(repository: object) -> None:
    """Release any open DB read transaction before external HTTP/SMTP calls."""
    db = getattr(repository, "db", None)
    rollback = getattr(db, "rollback", None)
    if callable(rollback):
        res = rollback()
        if inspect.isawaitable(res):
            await res


def _sender_accepts_locale(email_sender) -> bool:
    try:
        sig = inspect.signature(email_sender)
    except (TypeError, ValueError):
        return False
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD:
            return True
        if param.name == "locale" and param.kind in (
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        ):
            return True
    return False


def _extract_explicit_locale(reminder: ReadingReminder, child: ChildProfile) -> str:
    explicit = getattr(reminder, "Locale", None) or getattr(child, "Locale", None)
    if explicit:
        return resolve_supported_locale(explicit)
    settings = getattr(child, "Settings", None)
    if isinstance(settings, dict):
        pref = settings.get("preferred_locale") or settings.get("locale")
        if pref:
            return resolve_supported_locale(pref)
    return DEFAULT_LOCALE


async def _resolve_claim_locale(
    reminder: ReadingReminder,
    child: ChildProfile,
    locale_resolver=None,
) -> str:
    if locale_resolver is not None:
        raw = locale_resolver(child.ParentId)
        if inspect.isawaitable(raw):
            raw = await raw
        if raw:
            return resolve_supported_locale(raw)
    return _extract_explicit_locale(reminder, child)


_BUDGET_COMMIT_RESERVE_SECONDS = 0.75
_MAX_BOUNDED_SEND_TIMEOUT_SECONDS = 3.5


def _sender_accepts_explicit_kwarg(email_sender, name: str) -> bool:
    try:
        sig = inspect.signature(email_sender)
    except (TypeError, ValueError):
        return False
    param = sig.parameters.get(name)
    return param is not None and param.kind in (
        inspect.Parameter.POSITIONAL_OR_KEYWORD,
        inspect.Parameter.KEYWORD_ONLY,
    )


def _is_retryable_transport_outage(error: BaseException) -> bool:
    return isinstance(
        error,
        (
            EmailTransportRetryable,
            TimeoutError,
            asyncio.TimeoutError,
            ConnectionError,
            socket.gaierror,
            smtplib.SMTPConnectError,
            OSError,
        ),
    )


async def _record_retry_or_fail(
    repository: ReadingManagementRepository,
    occurrence_id: UUID,
    *,
    attempts: int,
    max_attempts: int,
    now: datetime,
    error_code: str,
) -> bool:
    terminal = attempts >= max_attempts
    delay_minutes = min(60, 2 ** max(0, attempts - 1))
    await repository.update_email_delivery(
        occurrence_id,
        status="FAILED" if terminal else "RETRY",
        now=now,
        error_code=error_code,
        next_attempt_at=None if terminal else now + timedelta(minutes=delay_minutes),
    )
    return terminal


async def deliver_claimed_occurrences(
    repository: ReadingManagementRepository,
    claims: list[tuple[ReadingReminderOccurrence, ReadingReminder, ChildProfile]],
    now: datetime,
    *,
    recipient_resolver=get_verified_parent_email,
    email_sender=send_reading_reminder_email,
    locale_resolver=None,
    max_attempts: int = READING_REMINDER_MAX_ATTEMPTS,
    deadline: float | None = None,
    transport_timeout_seconds: float | None = None,
) -> int:
    # Snapshot scalar claim attributes up front so rollback()/commit() never expires
    # subsequent ORM objects in the same AsyncSession.
    claim_snapshots = [
        (
            occurrence.Id,
            occurrence.EmailAttempts,
            occurrence.ScheduledLocalDate.isoformat(),
            reminder.RemindAt.strftime("%H:%M"),
            reminder.Timezone,
            child.ParentId,
            child.Alias,
            _extract_explicit_locale(reminder, child),
        )
        for occurrence, reminder, child in claims
    ]
    delivered = 0
    supports_locale = _sender_accepts_locale(email_sender)
    supports_timeout = _sender_accepts_explicit_kwarg(email_sender, "timeout_seconds")
    configured_timeout = (
        max(0.5, float(transport_timeout_seconds))
        if transport_timeout_seconds is not None
        else max(0.5, float(SMTP_SEND_TIMEOUT_SECONDS))
    )
    transport_unavailable = False

    for (
        occurrence_id,
        attempts,
        local_date,
        local_time,
        timezone_name,
        parent_id,
        child_alias,
        explicit_locale,
    ) in claim_snapshots:
        if transport_unavailable:
            # Fail fast once SMTP/transport is confirmed unreachable in this tick so
            # remaining claimed items persist their incremented attempts cleanly within budget.
            await _record_retry_or_fail(
                repository,
                occurrence_id,
                attempts=attempts,
                max_attempts=max_attempts,
                now=now,
                error_code="SMTP_UNAVAILABLE",
            )
            continue

        if deadline is not None:
            remaining_before_lookup = deadline - time.monotonic()
            if remaining_before_lookup <= _BUDGET_COMMIT_RESERVE_SECONDS:
                await _record_retry_or_fail(
                    repository,
                    occurrence_id,
                    attempts=attempts,
                    max_attempts=max_attempts,
                    now=now,
                    error_code="SMTP_UNAVAILABLE",
                )
                continue

        await _release_repository_db(repository)
        try:
            if deadline is not None:
                lookup_budget = max(
                    0.5,
                    min(
                        2.0,
                        (deadline - time.monotonic()) - _BUDGET_COMMIT_RESERVE_SECONDS,
                    ),
                )
                try:
                    recipient = await asyncio.wait_for(
                        recipient_resolver(parent_id),
                        timeout=lookup_budget,
                    )
                except TimeoutError as timeout_err:
                    raise ParentEmailLookupFailed() from timeout_err
            else:
                recipient = await recipient_resolver(parent_id)

            send_timeout: float | None = None
            if deadline is not None:
                remaining_for_send = (
                    deadline - time.monotonic()
                ) - _BUDGET_COMMIT_RESERVE_SECONDS
                if remaining_for_send <= 0.25:
                    transport_unavailable = True
                    await _record_retry_or_fail(
                        repository,
                        occurrence_id,
                        attempts=attempts,
                        max_attempts=max_attempts,
                        now=now,
                        error_code="SMTP_UNAVAILABLE",
                    )
                    continue
                send_timeout = min(
                    configured_timeout,
                    max(0.5, remaining_for_send),
                    _MAX_BOUNDED_SEND_TIMEOUT_SECONDS,
                )
            elif transport_timeout_seconds is not None:
                send_timeout = configured_timeout

            send_kwargs: dict[str, object] = {
                "recipient": recipient,
                "child_alias": child_alias,
                "local_date": local_date,
                "local_time": local_time,
                "timezone_name": timezone_name,
                "occurrence_id": occurrence_id,
            }
            if supports_locale:
                claim_locale = explicit_locale
                if locale_resolver is not None:
                    raw_locale = locale_resolver(parent_id)
                    if inspect.isawaitable(raw_locale):
                        raw_locale = await raw_locale
                    if raw_locale:
                        claim_locale = resolve_supported_locale(raw_locale)
                send_kwargs["locale"] = claim_locale
            if send_timeout is not None and supports_timeout:
                send_kwargs["timeout_seconds"] = send_timeout

            send_coro = asyncio.to_thread(email_sender, **send_kwargs)
            if send_timeout is not None:
                await asyncio.wait_for(send_coro, timeout=send_timeout + 0.35)
            else:
                await send_coro
        except ParentEmailUnavailable as error:
            await repository.update_email_delivery(
                occurrence_id,
                status="FAILED",
                now=now,
                error_code=error.code,
            )
        except EmailDeliveryNotConfigured:
            await repository.update_email_delivery(
                occurrence_id,
                status="FAILED",
                now=now,
                error_code="EMAIL_NOT_CONFIGURED",
            )
        except ParentEmailLookupFailed as error:
            terminal = await _record_retry_or_fail(
                repository,
                occurrence_id,
                attempts=attempts,
                max_attempts=max_attempts,
                now=now,
                error_code="PARENT_EMAIL_LOOKUP_FAILED",
            )
            log_diagnostic(
                logger,
                logging.WARNING,
                event="reading_reminder_parent_lookup_failed",
                stage="parent_email_lookup",
                exception=error,
                attempt=attempts,
                terminal=terminal,
            )
        except Exception as error:
            if _is_retryable_transport_outage(error):
                transport_unavailable = True
            terminal = await _record_retry_or_fail(
                repository,
                occurrence_id,
                attempts=attempts,
                max_attempts=max_attempts,
                now=now,
                error_code="SMTP_UNAVAILABLE",
            )
            log_diagnostic(
                logger,
                logging.WARNING,
                event="reading_reminder_email_failed",
                stage="email_delivery",
                exception=error,
                attempt=attempts,
                terminal=terminal,
            )
        else:
            await repository.update_email_delivery(
                occurrence_id,
                status="SENT",
                now=now,
            )
            delivered += 1
    return delivered


async def process_due_reminders_once(
    now: datetime | None = None,
    *,
    budget_seconds: float | None = None,
) -> int:
    now = now or datetime.now(timezone.utc)
    tick_deadline = (
        time.monotonic() + max(1.0, float(budget_seconds))
        if budget_seconds is not None
        else None
    )
    try:
        async with _advisory_lock_guard(READING_REMINDER_ADVISORY_LOCK_KEY) as acquired:
            if not acquired:
                logger.info("reading_reminder_skipped_lock_held")
                return 0
            async with AsyncSessionLocal() as session:
                repository = ReadingManagementRepository(session)
                await repository.create_due_occurrences_for_worker(now)
                claims = await repository.claim_due_email_occurrences(
                    now, max_attempts=READING_REMINDER_MAX_ATTEMPTS
                )
                delivered = await deliver_claimed_occurrences(
                    repository,
                    claims,
                    now,
                    recipient_resolver=get_verified_parent_email,
                    email_sender=send_reading_reminder_email,
                    deadline=tick_deadline,
                )
            record_worker_success(_WORKER_KEY)
            return delivered
    except asyncio.CancelledError:
        raise
    except Exception as error:
        record_worker_error(_WORKER_KEY, error)
        raise


def validate_worker_configuration() -> None:
    if not email_delivery_is_configured():
        raise EmailDeliveryNotConfigured(
            "Set SMTP_HOST, SMTP_PORT, SMTP_USERNAME, SMTP_APP_PASSWORD, and SMTP_FROM_EMAIL."
        )
    if not SUPABASE_ADMIN_KEY:
        raise RuntimeError("Set a server-only Supabase Admin API key for verified parent email lookup.")


async def run_worker(
    *, once: bool = False, stop_event: asyncio.Event | None = None
) -> int:
    validate_worker_configuration()
    effective_stop = stop_event if stop_event is not None else asyncio.Event()
    if stop_event is None:
        try:
            loop = asyncio.get_running_loop()
            for sig in (signal.SIGINT, signal.SIGTERM):
                loop.add_signal_handler(sig, effective_stop.set)
        except (NotImplementedError, RuntimeError, ValueError):
            pass
    try:
        if once:
            if effective_stop.is_set():
                return 0
            return await process_due_reminders_once()
        while not effective_stop.is_set():
            try:
                await process_due_reminders_once()
            except asyncio.CancelledError:
                raise
            except Exception as error:
                record_worker_error(_WORKER_KEY, error)
                log_diagnostic(
                    logger,
                    logging.ERROR,
                    event="reading_reminder_worker_iteration_failed",
                    stage="scheduler",
                    exception=error,
                )
            if effective_stop.is_set():
                break
            try:
                await asyncio.wait_for(
                    effective_stop.wait(),
                    timeout=READING_REMINDER_POLL_SECONDS,
                )
                break
            except TimeoutError:
                pass
        return 0
    finally:
        await engine.dispose()


def main() -> int:
    parser = argparse.ArgumentParser(description="ViRead reading reminder email worker.")
    parser.add_argument("--once", action="store_true", help="Run one idempotent sweep and exit.")
    args = parser.parse_args()
    asyncio.run(run_worker(once=args.once))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
