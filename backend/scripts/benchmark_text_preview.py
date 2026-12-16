"""Count DB reads and time verified previews on a disposable loopback database.

Run with APP_ENVIRONMENT=test and PARENT_PRIVATE_BOOK_TEST_ADMIN_URL set to
a dedicated local PostgreSQL admin database. Never prints a URL or book text.
From backend/: python -m scripts.benchmark_text_preview
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import math
import os
import statistics
import time
from urllib.parse import urlsplit
from uuid import uuid5

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession


class MeteredSession:
    """One controlled delay per SQL read. Leave transaction release untouched."""

    def __init__(self, db, delay_ms: int):
        self.db = db
        self.delay_ms = delay_ms
        self.selects = 0

    async def _read(self, operation, statement):
        if not statement.is_select:
            raise AssertionError("Unexpected write in text preview")
        self.selects += 1
        if self.delay_ms:
            await asyncio.sleep(self.delay_ms / 1000)
        return await operation(statement)

    async def execute(self, statement):
        return await self._read(self.db.execute, statement)

    async def scalar(self, statement):
        return await self._read(self.db.scalar, statement)

    async def rollback(self):
        await self.db.rollback()


async def measure_cover_sizes(conn, service, actor_id, book_id, first_page_id, revision, tokens):
    """Measure growth with the page count, including the first page and all references."""
    results = []
    previous = 1
    for page_count in (1, 24, 120):
        if page_count > previous:
            extra = [
                {"book": book_id, "page": uuid5(book_id, f"page-{i}"), "i": i,
                 "rev": uuid5(book_id, f"revision-{i}"), "source": revision,
                 "workflow": uuid5(book_id, f"review-{i}")}
                for i in range(previous + 1, page_count + 1)
            ]
            await conn.execute(text("""
                INSERT INTO bookpages (id, bookid, pagenumber, imagepath, width, height)
                VALUES (:page, :book, :i, 'not-sent.png', 1000, 1400)
            """), extra)
            await conn.execute(text("""
                INSERT INTO pagerevisions (
                    id, pageid, revisionno, verificationstatus, verifiedtext, contenthash, processingmeta
                )
                SELECT :rev, :page, '1', 'VERIFIED', verifiedtext, contenthash,
                       jsonb_set(processingmeta, '{admin_ai_workflow,workflow_id}',
                                 to_jsonb(cast(cast(:workflow as uuid) as text)))
                FROM pagerevisions WHERE id=:source
            """), extra)
            # A catalog volume is readable only when every page has a matching
            # completed review, including the same workflow ID and hashes.
            await conn.execute(text("""
                INSERT INTO adminaiworkflows (
                    id, pageid, bookid, pagerevisionid, actorid, idempotencykey, originaltext,
                    inputtext, imagepath, originalocrhash, admininputhash, candidatetext, candidatehash,
                    safetyinputhash, suitability, safetystatus, findings, status, stage,
                    safetyconfirmedat, safetyconfirmedby, ocrapprovedat, ocrapprovedby, finalapprovedtexthash
                )
                SELECT :workflow, :page, :book, :rev, actorid, gen_random_uuid(), originaltext,
                       inputtext, 'not-sent.png', originalocrhash, admininputhash, candidatetext, candidatehash,
                       safetyinputhash, suitability, safetystatus, findings, status, stage,
                       safetyconfirmedat, safetyconfirmedby, ocrapprovedat, ocrapprovedby, finalapprovedtexthash
                FROM adminaiworkflows WHERE pagerevisionid=:source
            """), extra)
            await conn.execute(text("""
                UPDATE bookpages SET currentverifiedrevisionid=:rev WHERE id=:page
            """), extra)
            await conn.execute(text("""
                INSERT INTO pagerevisionwords (
                    pagerevisionid, wordindex, lineindex, text, normalizedtext, boundingbox
                )
                SELECT :rev, wordindex, lineindex, text, normalizedtext, boundingbox
                FROM pagerevisionwords WHERE pagerevisionid=:source
            """), extra)
            await conn.commit()
        samples, hashes = [], set()
        for trial in range(13):
            async with AsyncSession(bind=conn, expire_on_commit=False) as db:
                meter = MeteredSession(db, 0)
                start = time.perf_counter()
                response = await service(meter).open_quiet_book(actor_id, book_id)
                data = response.model_dump_json(exclude={"pack": {"generated_at"}}).encode()
                elapsed = 1000 * (time.perf_counter() - start)
                assert meter.selects == 1 and len(response.pack.pages) == 1
                assert [r.page_number for r in response.page_refs] == list(range(1, page_count + 1))
                first = response.pack.pages[0]
                assert first.page_id == first_page_id and first.page_revision_id == revision
                assert [w.text for w in first.words] == tokens
                assert b"not-sent.png" not in data and b"word_evidence_v2" not in data
                if trial:
                    samples.append(round(elapsed, 3))
                    hashes.add(hashlib.sha256(data).hexdigest())
        assert len(hashes) == 1
        results.append({
            "book_pages": page_count, "words_per_page": len(tokens), "text_pages": 1,
            "selects": meter.selects, "bytes": len(data), "payload_sha256_without_clock": hashes.pop(),
            "median_ms": round(statistics.median(samples), 3),
            "p95_ms": sorted(samples)[math.ceil(.95 * len(samples)) - 1], "samples_ms": samples,
        })
        previous = page_count
    return results


async def benchmark(*, cover=False):
    url = urlsplit(os.environ.get("PARENT_PRIVATE_BOOK_TEST_ADMIN_URL", ""))
    if (
        os.getenv("APP_ENVIRONMENT") != "test"
        or url.scheme not in {"postgresql", "postgres"}
        or url.hostname not in {"127.0.0.1", "::1"}
        or url.query
    ):
        raise SystemExit("A dedicated, loopback-only PostgreSQL test server is required.")

    from parent_private_book_pg_fixture import (
        DisposablePrivateBookDatabase, PARENT_A, LEGACY_CATALOG_BOOK_ADMIN_CREATED,
        LEGACY_CATALOG_PAGE_ID, LEGACY_CATALOG_REV_ID,
    )
    from app.services.offline_reading_service import OfflineReadingService

    fixture = DisposablePrivateBookDatabase()
    fixture.setup()
    results = []
    try:
        async with fixture.engine.connect() as conn:
            for n in ((96,) if cover else (8, 96, 384)):
                revision = LEGACY_CATALOG_REV_ID
                tokens = ("Đồi chè xanh mướt. Bé đi bên bà. ".split() * (n // 8))
                assert len(tokens) == n
                # This deliberately inflates the review trail, which has no
                # bearing on the two layout fields needed by the quiet reader.
                review = [{"hash": hashlib.sha256(str(i).encode()).hexdigest(), "votes": ["đồi"] * 18} for i in range(n)]
                await conn.execute(text("""
                    UPDATE pagerevisions SET verifiedtext=:content,
                    processingmeta = processingmeta || cast(:meta AS jsonb)
                    WHERE id=:revision
                """), {
                    "content": " ".join(tokens), "revision": revision,
                    "meta": json.dumps({"word_evidence_v2": review, "paragraph_start_line_indices": [0]}),
                })
                await conn.execute(text("DELETE FROM pagerevisionwords WHERE pagerevisionid=:rev"), {"rev": revision})
                await conn.execute(text("""
                    INSERT INTO pagerevisionwords (id,pagerevisionid,wordindex,lineindex,text,normalizedtext,boundingbox)
                    VALUES (:id,:rev,:i,:line,:word,:norm,cast(:box AS jsonb))
                """), [
                    {"id": uuid5(revision, str(i)), "rev": revision, "i": i, "line": i // 8,
                     "word": word, "norm": word.lower(),
                     "box": json.dumps([0.1 * (i % 8), 0.018 * (i // 8), 0.08, 0.015])}
                    for i, word in reversed(list(enumerate(tokens)))
                ])
                await conn.commit()
                if cover:
                    return await measure_cover_sizes(
                        conn, OfflineReadingService, PARENT_A, LEGACY_CATALOG_BOOK_ADMIN_CREATED,
                        LEGACY_CATALOG_PAGE_ID, revision, tokens,
                    )
                for delay in (0, 40):
                    samples, hashes, reads = [], set(), set()
                    for trial in range(13):
                        async with AsyncSession(bind=conn, expire_on_commit=False) as db:
                            meter = MeteredSession(db, delay)
                            start = time.perf_counter()
                            pack = await OfflineReadingService(meter).build_offline_pack(
                                PARENT_A, LEGACY_CATALOG_BOOK_ADMIN_CREATED, text_only=True,
                                page_id=LEGACY_CATALOG_PAGE_ID, page_revision_id=revision,
                            )
                            data = pack.model_dump_json(exclude={"generated_at"}).encode()
                            elapsed = 1000 * (time.perf_counter() - start)
                            assert [w.text for w in pack.pages[0].words] == tokens
                            assert pack.pages[0].paragraph_start_line_indices == [0]
                            if trial:
                                samples.append(round(elapsed, 3))
                                hashes.add(hashlib.sha256(data).hexdigest())
                                reads.add(meter.selects)
                    assert len(hashes) == len(reads) == 1
                    results.append({
                        "words": n, "added_ms_per_select": delay, "selects": reads.pop(),
                        "payload_sha256_without_clock": hashes.pop(), "bytes": len(data),
                        "median_ms": round(statistics.median(samples), 3),
                        "p95_ms": sorted(samples)[math.ceil(.95 * len(samples)) - 1],
                        "samples_ms": samples,
                    })
    finally:
        await fixture.teardown()
    return results


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cover", action="store_true", help="Measure the cover on books with 1, 24 and 120 pages.")
    print(json.dumps(asyncio.run(benchmark(cover=parser.parse_args().cover)), ensure_ascii=False))
