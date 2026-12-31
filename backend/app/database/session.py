from __future__ import annotations

import asyncio
import logging
import os
import socket
import ssl
import sys
import threading
import time
from contextlib import asynccontextmanager
from typing import Any

from sqlalchemy import event, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DisconnectionError, IllegalStateChangeError, InterfaceError, OperationalError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import declarative_base
from sqlalchemy.pool import NullPool
from starlette.requests import HTTPConnection

from app.diagnostic_logging import log_diagnostic

from .config import (
    APP_ENVIRONMENT,
    DATABASE_COMMAND_TIMEOUT,
    DATABASE_CONCURRENCY_LIMIT,
    DATABASE_CONCURRENCY_WAIT_TIMEOUT,
    DATABASE_CONNECT_TIMEOUT,
    DATABASE_POOL_PRE_PING,
    DATABASE_POOL_RECYCLE_SECONDS,
    DATABASE_POOLER_MODE,
    DATABASE_SSL_REQUIRED,
    DATABASE_SSL_ROOT_CERT,
    DATABASE_URL,
)

logger = logging.getLogger(__name__)


class DatabaseConcurrencyLimitExceeded(RuntimeError):
    """Raised when a process has no database transaction slot before its deadline."""


class DatabaseConcurrencyLimiter:
    """Bound active database transactions for one application process."""

    def __init__(self, limit: int, wait_timeout: float) -> None:
        self._semaphore = asyncio.BoundedSemaphore(limit)
        self._wait_timeout = wait_timeout
        self._active = 0

    @property
    def active(self) -> int:
        return self._active

    async def acquire(self) -> None:
        try:
            await asyncio.wait_for(
                self._semaphore.acquire(),
                timeout=self._wait_timeout,
            )
        except TimeoutError as error:
            raise DatabaseConcurrencyLimitExceeded(
                "Database concurrency limit reached"
            ) from error
        self._active += 1

    def release(self) -> None:
        if self._active <= 0:
            raise RuntimeError("Database concurrency permit released more than once")
        self._active -= 1
        self._semaphore.release()


database_concurrency_limiter = DatabaseConcurrencyLimiter(
    DATABASE_CONCURRENCY_LIMIT,
    DATABASE_CONCURRENCY_WAIT_TIMEOUT,
)


class ConcurrencyLimitedAsyncSession(AsyncSession):
    """AsyncSession that holds one process permit for each active DB transaction.

    A permit is acquired immediately before the first operation that may access
    PostgreSQL and released on commit, rollback, or close. This is deliberately
    transaction-scoped rather than held for the whole HTTP request, so external
    Storage/OCR work can run after the caller ends its database transaction.
    """

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._database_permit_acquired = False

    async def _ensure_database_permit(self) -> None:
        if self._database_permit_acquired:
            return
        try:
            await database_concurrency_limiter.acquire()
        except DatabaseConcurrencyLimitExceeded as error:
            log_diagnostic(
                logger,
                logging.WARNING,
                event="database_concurrency_limit_reached",
                stage="database_concurrency",
                limit=DATABASE_CONCURRENCY_LIMIT,
                wait_timeout_seconds=DATABASE_CONCURRENCY_WAIT_TIMEOUT,
                active=database_concurrency_limiter.active,
            )
            raise error
        self._database_permit_acquired = True

    async def _release_database_permit(self) -> None:
        if self._database_permit_acquired:
            self._database_permit_acquired = False
            database_concurrency_limiter.release()

    async def execute(self, *args: Any, **kwargs: Any):
        await self._ensure_database_permit()
        return await super().execute(*args, **kwargs)

    async def scalar(self, *args: Any, **kwargs: Any):
        await self._ensure_database_permit()
        return await super().scalar(*args, **kwargs)

    async def scalars(self, *args: Any, **kwargs: Any):
        await self._ensure_database_permit()
        return await super().scalars(*args, **kwargs)

    async def get(self, *args: Any, **kwargs: Any):
        await self._ensure_database_permit()
        return await super().get(*args, **kwargs)

    async def refresh(self, *args: Any, **kwargs: Any):
        await self._ensure_database_permit()
        return await super().refresh(*args, **kwargs)

    async def flush(self, *args: Any, **kwargs: Any):
        await self._ensure_database_permit()
        return await super().flush(*args, **kwargs)

    async def delete(self, *args: Any, **kwargs: Any):
        await self._ensure_database_permit()
        return await super().delete(*args, **kwargs)

    async def merge(self, *args: Any, **kwargs: Any):
        await self._ensure_database_permit()
        return await super().merge(*args, **kwargs)

    async def connection(self, *args: Any, **kwargs: Any):
        await self._ensure_database_permit()
        return await super().connection(*args, **kwargs)

    async def run_sync(self, *args: Any, **kwargs: Any):
        await self._ensure_database_permit()
        return await super().run_sync(*args, **kwargs)

    async def stream(self, *args: Any, **kwargs: Any):
        await self._ensure_database_permit()
        return await super().stream(*args, **kwargs)

    async def stream_scalars(self, *args: Any, **kwargs: Any):
        await self._ensure_database_permit()
        return await super().stream_scalars(*args, **kwargs)

    async def commit(self) -> None:
        await self._ensure_database_permit()
        try:
            await super().commit()
        except BaseException:
            try:
                await super().rollback()
            finally:
                await self._release_database_permit()
            raise
        else:
            await self._release_database_permit()

    async def rollback(self) -> None:
        try:
            await super().rollback()
        finally:
            await self._release_database_permit()

    async def close(self) -> None:
        try:
            await super().close()
        except IllegalStateChangeError:
            # Happens if the request task is cancelled/closed mid-checkout
            # (e.g. client disconnect or reload while `_connection_for_bind` is in flight).
            logger.debug("Ignored IllegalStateChangeError during interrupted session close")
        finally:
            await self._release_database_permit()


# SQLAlchemy's asyncpg dialect owns a prepared-statement cache separate from
# asyncpg's own statement cache. Disable both for Supavisor transaction mode.
database_url = make_url(DATABASE_URL)
database_query = dict(database_url.query)
database_query.pop("sslmode", None)
database_query.pop("sslrootcert", None)
database_query.pop("ssl", None)
database_query["prepared_statement_cache_size"] = "0"
sqlalchemy_database_url = database_url.set(query=database_query)

asyncpg_connect_args: dict[str, Any] = {
    "statement_cache_size": 0,
    "timeout": DATABASE_CONNECT_TIMEOUT,
    "command_timeout": DATABASE_COMMAND_TIMEOUT,
    "server_settings": {
        "application_name": "viread-api",
    },
}

if DATABASE_SSL_REQUIRED:
    # create_default_context enables certificate-chain and hostname validation.
    ssl_context = ssl.create_default_context(cafile=DATABASE_SSL_ROOT_CERT)
    if ssl_context.verify_mode != ssl.CERT_REQUIRED or not ssl_context.check_hostname:
        raise RuntimeError("Database SSL context must verify CA and hostname")
    asyncpg_connect_args["ssl"] = ssl_context

_running_test_cli = any(
    runner in (sys.argv[0] if sys.argv else "")
    for runner in ("unittest", "pytest")
)
_force_null_pool = (
    (os.getenv("DATABASE_FORCE_NULL_POOL") or "").strip().lower()
    in {"1", "true", "yes", "on"}
)
_use_null_pool = (
    _force_null_pool
    or APP_ENVIRONMENT == "test"
    or _running_test_cli
    or (
        DATABASE_POOLER_MODE == "local"
        and (sqlalchemy_database_url.host or "") in {"127.0.0.1", "localhost", "::1"}
    )
)

if _use_null_pool:
    engine = create_async_engine(
        sqlalchemy_database_url,
        echo=False,
        poolclass=NullPool,
        connect_args=asyncpg_connect_args,
    )
elif DATABASE_POOLER_MODE == "transaction":
    # Bounded pool sized to match DATABASE_CONCURRENCY_LIMIT avoids QueuePool
    # exhaustion under concurrent health/API probes across Supavisor transaction
    # pooler (port 6543) while prepared statements remain disabled.
    # pool_pre_ping defaults False here (DATABASE_POOL_PRE_PING=true overrides)
    # so warm checkouts avoid a synchronous extra cross-region SELECT 1 RTT;
    # pool_recycle=180 + asyncpg connection lifecycle guard staleness.
    _tx_pool_size = max(2, min(DATABASE_CONCURRENCY_LIMIT, 4))
    _tx_max_overflow = max(2, DATABASE_CONCURRENCY_LIMIT - _tx_pool_size)
    _tx_pool_timeout = max(10.0, float(DATABASE_CONCURRENCY_WAIT_TIMEOUT))
    engine = create_async_engine(
        sqlalchemy_database_url,
        echo=False,
        pool_size=_tx_pool_size,
        max_overflow=_tx_max_overflow,
        pool_timeout=_tx_pool_timeout,
        pool_recycle=DATABASE_POOL_RECYCLE_SECONDS,
        pool_pre_ping=DATABASE_POOL_PRE_PING,
        pool_use_lifo=True,
        connect_args=asyncpg_connect_args,
    )
else:
    _base_pool_size = max(2, min(DATABASE_CONCURRENCY_LIMIT, 4))
    _max_overflow = max(2, DATABASE_CONCURRENCY_LIMIT - _base_pool_size)
    engine = create_async_engine(
        sqlalchemy_database_url,
        echo=False,
        pool_size=_base_pool_size,
        max_overflow=_max_overflow,
        pool_timeout=DATABASE_CONCURRENCY_WAIT_TIMEOUT,
        pool_recycle=DATABASE_POOL_RECYCLE_SECONDS,
        pool_pre_ping=DATABASE_POOL_PRE_PING,
        pool_use_lifo=True,
        connect_args=asyncpg_connect_args,
    )

def _evict_closed_asyncpg_connection(
    dbapi_connection: Any,
    _connection_record: Any,
    _connection_proxy: Any,
) -> None:
    """0-RTT checkout guard: evict already-closed asyncpg sockets before query execution.

    When `DATABASE_POOL_PRE_PING=False` (default on Supavisor transaction pooler),
    this avoids a cross-region SELECT 1 round-trip on healthy connections while
    still forcing transparent reconnect if Supavisor closed an idle socket.
    """
    raw_conn = getattr(dbapi_connection, "_connection", None)
    is_closed = getattr(raw_conn, "is_closed", None)
    if callable(is_closed) and is_closed():
        raise DisconnectionError("asyncpg connection already closed before checkout")


if not _use_null_pool:
    event.listen(engine.sync_engine, "checkout", _evict_closed_asyncpg_connection)

AsyncSessionLocal = async_sessionmaker(
    bind=engine,
    class_=ConcurrencyLimitedAsyncSession,
    expire_on_commit=False,
)

Base = declarative_base()


@asynccontextmanager
async def local_api_database_state(*, hosted: bool):
    """Keep loopback connections on the serving event loop, never in CLI or worker sessions."""
    if (
        hosted
        or APP_ENVIRONMENT != "development"
        or _running_test_cli
        or _force_null_pool
        or DATABASE_POOLER_MODE != "local"
        or sqlalchemy_database_url.host not in {"127.0.0.1", "localhost", "::1"}
        or "host" in sqlalchemy_database_url.query
    ):
        yield None
        return

    # ASGI copies the lifespan state to requests on this loop. Do not rebind
    # AsyncSessionLocal globally: background jobs may use separate event loops.
    retained = min(4, DATABASE_CONCURRENCY_LIMIT)
    local_engine = create_async_engine(
        sqlalchemy_database_url,
        pool_size=retained,
        max_overflow=DATABASE_CONCURRENCY_LIMIT - retained,
        pool_timeout=DATABASE_CONCURRENCY_WAIT_TIMEOUT,
        pool_recycle=DATABASE_POOL_RECYCLE_SECONDS,
        pool_pre_ping=DATABASE_POOL_PRE_PING,
        pool_use_lifo=True,
        connect_args=asyncpg_connect_args,
    )
    event.listen(local_engine.sync_engine, "checkout", _evict_closed_asyncpg_connection)
    try:
        yield {"viread_local_api_engine": local_engine}
    finally:
        await local_engine.dispose()


async def get_db(connection: HTTPConnection = None):
    """Yield one request-scoped session; permits are held only during DB transactions."""
    local_engine = getattr(connection.state, "viread_local_api_engine", None) if connection is not None else None
    factory_args = {"bind": local_engine} if local_engine is not None else {}
    async with AsyncSessionLocal(**factory_args) as session:
        yield session


_DNS_CACHE_TTL_SECONDS = 300.0
_dns_cache_lock = threading.Lock()
_dns_cache: dict[tuple[str, int], float] = {}


def clear_database_dns_cache() -> None:
    """Clear the short-lived DNS probe cache (intended for tests or failover)."""
    with _dns_cache_lock:
        _dns_cache.clear()


async def probe_database_connection(*, timeout: float | None = None) -> dict[str, Any]:
    """Verify DNS resolution (briefly cached) and read-only SELECT 1 connectivity without exposing secrets."""
    effective_timeout = (
        DATABASE_CONNECT_TIMEOUT if timeout is None else max(0.5, float(timeout))
    )
    started_at = time.perf_counter()
    host = sqlalchemy_database_url.host
    port = sqlalchemy_database_url.port or 5432
    dns_resolved = False

    try:
        if host:
            cache_key = (host, port)
            now = time.monotonic()
            with _dns_cache_lock:
                expires_at = _dns_cache.get(cache_key)
                dns_cached = expires_at is not None and now < expires_at
            if not dns_cached:
                loop = asyncio.get_running_loop()
                await asyncio.wait_for(
                    loop.getaddrinfo(host, port, type=socket.SOCK_STREAM),
                    timeout=effective_timeout,
                )
                with _dns_cache_lock:
                    _dns_cache[cache_key] = time.monotonic() + _DNS_CACHE_TTL_SECONDS
        dns_resolved = True

        async def _select_one() -> bool:
            async with AsyncSessionLocal() as session:
                if isinstance(session, AsyncSession):
                    # AUTOCOMMIT avoids BEGIN + ROLLBACK around read-only SELECT 1
                    # (cuts 3 cross-region round-trips down to 1 single RTT).
                    await session.connection(
                        execution_options={"isolation_level": "AUTOCOMMIT"}
                    )
                return (await session.scalar(text("SELECT 1"))) == 1

        async def _select_one_with_stale_retry() -> bool:
            try:
                return await _select_one()
            except (DisconnectionError, InterfaceError, OperationalError, ConnectionError, OSError):
                # Recover seamlessly if a pooled idle connection was dropped mid-flight
                # when DATABASE_POOL_PRE_PING=False.
                return await _select_one()

        ok = await asyncio.wait_for(_select_one_with_stale_retry(), timeout=effective_timeout)
        return {
            "ok": bool(ok),
            "dns_resolved": dns_resolved,
            "ssl_enabled": "ssl" in asyncpg_connect_args,
            "pool_class": type(engine.pool).__name__,
            "pooler_mode": DATABASE_POOLER_MODE,
            "port": port,
            "latency_ms": int((time.perf_counter() - started_at) * 1000),
            "error_type": None if ok else "UnexpectedProbeResult",
        }
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        return {
            "ok": False,
            "dns_resolved": dns_resolved,
            "ssl_enabled": "ssl" in asyncpg_connect_args,
            "pool_class": type(engine.pool).__name__,
            "pooler_mode": DATABASE_POOLER_MODE,
            "port": port,
            "latency_ms": int((time.perf_counter() - started_at) * 1000),
            "error_type": type(exc).__name__,
        }