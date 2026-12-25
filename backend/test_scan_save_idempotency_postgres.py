"""Concurrent scan save contract against the existing disposable loopback DB.

This test is intended for backend CI's PostgreSQL service, never a live project.
"""
from __future__ import annotations

import asyncio
import os
import unittest
from urllib.parse import urlsplit
from unittest.mock import patch
from uuid import uuid4

os.environ.setdefault("APP_ENVIRONMENT", "test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from sqlalchemy import select

from app.database.config import SUPABASE_PRIVATE_BOOKS_BUCKET
from app.models import Book, BookPage, ParentBookPageSubmission
from parent_private_book_pg_fixture import DisposablePrivateBookDatabase, PARENT_A
from tests.page_review_fixtures import approve_fixture
from tests.test_feat1_scan_to_read_and_save import _make_png_bytes


class ScanSaveIdempotencyPostgresTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.fixture = DisposablePrivateBookDatabase()
        # Do not honor an external admin URL accidentally supplied to the test.
        if urlsplit(self.fixture.admin_url).hostname not in {"localhost", "127.0.0.1", "::1"}:
            raise RuntimeError("Disposable scan-save tests require a loopback PostgreSQL admin URL")
        self.fixture.setup()
        self.app = self.fixture.build_app()

    async def asyncTearDown(self):
        await self.fixture.teardown()

    async def _race(self, client, operation_id, left, right):
        reached = 0
        both = asyncio.Event()

        async def review_barrier(**kwargs):
            nonlocal reached
            reached += 1
            if reached == 2:
                both.set()
            # Both requests have passed their preflight idempotency read
            # before either can persist. Force the primary-key race.
            await asyncio.wait_for(both.wait(), timeout=15)
            return await approve_fixture(**kwargs)

        async def save(data):
            return await client.post(
                "/books/my-books/from-scan",
                files={"image": ("synthetic.png", _make_png_bytes(), "image/png")},
                data={
                    "operation_id": str(operation_id),
                    "ocr_text": "Con mèo nhỏ.",
                    "mode": "create_book",
                    "title": "Sách kiểm thử",
                    **data,
                },
            )
        with patch("app.services.parent_private_book_service.review_page", side_effect=review_barrier):
            return await asyncio.wait_for(asyncio.gather(save(left), save(right)), timeout=45)

    async def test_concurrent_replays_and_conflicting_reuses_leave_only_committed_images(self):
        async with self.fixture.client(self.app, "token-parent-a") as client:
            same_a, same_b = await self._race(client, uuid4(), {}, {})
            self.assertEqual(same_a.status_code, 201, same_a.text)
            self.assertEqual(same_b.status_code, 201, same_b.text)
            self.assertEqual(same_a.json(), same_b.json())
            book_id = same_a.json()["book_id"]

            # A separate owner-scoped key reused concurrently for different
            # input must not create a second book or report a false success.
            conflict_a, conflict_b = await self._race(
                client, uuid4(), {"title": "Sách A"}, {"title": "Sách B"},
            )
            self.assertEqual(sorted([conflict_a.status_code, conflict_b.status_code]), [201, 409])
            conflict = conflict_a if conflict_a.status_code == 409 else conflict_b
            self.assertEqual(conflict.json()["detail"], {"code": "SCAN_SAVE_OPERATION_CONFLICT"})

            append_a, append_b = await self._race(
                client, uuid4(),
                {"mode": "append_page", "target_book_id": book_id},
                {"mode": "append_page", "target_book_id": book_id},
            )
            self.assertEqual(append_a.status_code, 201, append_a.text)
            self.assertEqual(append_b.status_code, 201, append_b.text)
            self.assertEqual(append_a.json(), append_b.json())
            self.assertEqual(append_a.json()["page_number"], 2)

        async with self.fixture.sessions() as session:
            books = (await session.scalars(select(Book.Id).where(Book.OwnerParentId == PARENT_A))).all()
            pages = (await session.scalars(select(BookPage.ImagePath).where(BookPage.BookId.in_(books)))).all()
            submissions = (await session.scalars(select(ParentBookPageSubmission.Id).where(
                ParentBookPageSubmission.OwnerParentId == PARENT_A,
                ParentBookPageSubmission.WorkflowStatus == "ADDED_TO_BOOK",
            ))).all()
        self.assertEqual(len(books), 2)
        self.assertEqual(len(pages), 3)
        self.assertEqual(len(submissions), 3)
        bucket = self.fixture.storage_dir / SUPABASE_PRIVATE_BOOKS_BUCKET
        stored = {path.relative_to(bucket).as_posix() for path in bucket.rglob("*") if path.is_file()}
        self.assertEqual(stored, set(pages))


if __name__ == "__main__":
    unittest.main()
