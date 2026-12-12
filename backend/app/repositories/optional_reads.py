"""Run read-only lookups sequentially on one session, sharing a savepoint."""

from __future__ import annotations

import inspect
import logging
from collections.abc import Awaitable, Callable, Sequence
from contextlib import nullcontext
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

logger = logging.getLogger(__name__)
RowReader = Callable[[], Awaitable[list[Any]]]


async def read_optional_sources(
    db: AsyncSession,
    readers: Sequence[RowReader],
    *,
    optional_error: Callable[[Exception], bool],
) -> list[list[Any]]:
    """Keep successful snapshots, skip only the failed source and resume.

    Each reader must materialize its result without writes. A missing table
    rolls back only its savepoint on AsyncSession. Legacy adapters with no
    savepoint support must reset their failed read before the next lookup.
    """
    results: list[list[Any]] = []
    while len(results) < len(readers):
        begin = getattr(db, "begin_nested", None)
        scope = begin() if callable(begin) else None
        has_savepoint = inspect.iscoroutinefunction(getattr(scope, "__aenter__", None))
        if not has_savepoint:
            # Lightweight read-only adapters may have no transaction support.
            scope = nullcontext()
        reading = False
        try:
            async with scope:
                while len(results) < len(readers):
                    reading = True
                    results.append(await readers[len(results)]())
                    reading = False
        except Exception as exc:
            # Transaction setup/cleanup failures are never missing data.
            if not reading or not optional_error(exc):
                raise
            if not has_savepoint:
                rollback = getattr(db, "rollback", None)
                if callable(rollback):
                    pending = rollback()
                    if inspect.isawaitable(pending):
                        await pending
            logger.debug("Optional read %d unavailable (%s)", len(results), type(exc).__name__)
            results.append([])
    return results
