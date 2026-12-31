"""Transaction boundaries for admin uploads queued ahead of the OCR worker."""
from __future__ import annotations

import asyncio
import hashlib
import io
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi import UploadFile

from app.models import Book, BookPage, OcrInferenceJob
from app.repositories.ocr_inference_job_repository import ACTIVE_JOB_STATUSES
from app.services.admin_ocr_service import AdminOcrService
from app.services.book_content_quality_service import BookContentQualityService
from app.services.ocr_inference_job_service import JOB_KIND_ADMIN_REUPLOAD, OcrInferenceJobService
from app.services.storage_service import StorageUploadFailure
from test_ocr_inference_jobs import FakeAsyncSession, InMemoryDbState


class AdminQueuedUploadCleanupTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.state = InMemoryDbState()
        self.db = FakeAsyncSession(self.state)
        self.actor = uuid4()
        self.book = Book(Id=uuid4(), LifecycleStatus="ACTIVE", IsDeleted=False)
        self.state.tables[Book].append(self.book)
        self.pages = self.state.tables[BookPage]
        self.jobs = self.state.tables[OcrInferenceJob]
        self.service = AdminOcrService(self.db)
        self.service.require_admin = AsyncMock()
        self.service.repo.book = AsyncMock(return_value=self.book)
        self.service.repo.page = AsyncMock(
            side_effect=lambda page_id, **_: next((p for p in self.pages if p.Id == page_id), None)
        )
        self.service.repo.next_active_page_number = AsyncMock(return_value=1)
        self.service._read_validate_image = AsyncMock(return_value=(b"fixture", "image/png", "png", 20, 40))
        self.stored = set()
        self.upload = self.enterContext(patch(
            "app.services.admin_ocr_service.upload_object",
            side_effect=lambda path, *_: self.stored.add(path),
        ))
        self.deleted = self.enterContext(patch(
            "app.services.admin_ocr_service.delete_object", side_effect=self.stored.discard,
        ))
        self.enterContext(patch("app.services.remote_ocr_wakeup.schedule_post_commit_ocr_wakeup"))
        self.enterContext(patch("app.services.remote_ocr_wakeup.is_remote_worker_wakeup_configured", return_value=False))

    @staticmethod
    def image():
        return UploadFile(file=io.BytesIO(b"fixture"), filename="fixture.png")

    async def submit(self):
        return await self.service.enqueue_upload_page_job(self.actor, self.book.Id, self.image())

    async def test_cancel_before_queue_commit_removes_only_unclaimed_page_and_object(self):
        with patch.object(OcrInferenceJobService, "enqueue_job", side_effect=asyncio.CancelledError):
            with self.assertRaises(asyncio.CancelledError):
                await self.submit()
        self.assertFalse(self.pages)
        self.assertFalse(self.jobs)
        self.assertFalse(self.stored)

    async def test_cancelling_during_storage_waits_for_the_write_before_deletion(self):
        entered = asyncio.Event()
        finish = asyncio.Event()

        async def delayed_call(fn, *args):
            if fn is self.upload:
                entered.set()
                await finish.wait()
            return fn(*args)

        with patch("app.services.admin_ocr_service.run_in_threadpool", new=delayed_call):
            task = asyncio.create_task(self.submit())
            await asyncio.wait_for(entered.wait(), timeout=2)
            task.cancel()
            await asyncio.sleep(0)
            task.cancel()
            finish.set()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.upload.assert_called_once()
        self.deleted.assert_called_once_with(self.upload.call_args.args[0])
        self.assertFalse(self.pages)
        self.assertFalse(self.stored)

    async def test_committed_upload_survives_lost_commit_acknowledgement(self):
        commit = self.db.commit

        async def commit_and_lose_ack():
            await commit()
            if self.jobs:
                raise RuntimeError("job committed, acknowledgement lost")

        with patch.object(self.db, "commit", side_effect=commit_and_lose_ack):
            with self.assertRaisesRegex(RuntimeError, "acknowledgement lost"):
                await self.submit()
        self.assertEqual(len(self.jobs), 1)
        self.assertEqual([p.Id for p in self.pages], [self.jobs[0].PageId])
        self.assertEqual(self.stored, {self.jobs[0].ImagePath})
        self.deleted.assert_not_called()

    async def test_cancel_after_reservation_commit_cleans_placeholder_without_storage(self):
        commit = self.db.commit
        first = True

        async def interrupted_commit():
            nonlocal first
            await commit()
            if first:
                first = False
                raise asyncio.CancelledError()

        with patch.object(self.db, "commit", side_effect=interrupted_commit):
            with self.assertRaises(asyncio.CancelledError):
                await self.submit()
        self.assertFalse(self.pages)
        self.upload.assert_not_called()
        self.deleted.assert_not_called()

    async def test_ambiguous_replacement_failure_cleans_candidate_only(self):
        page = BookPage(Id=uuid4(), BookId=self.book.Id, ImagePath="books/current.png", LifecycleStatus="ACTIVE")
        self.pages.append(page)
        self.stored.add(page.ImagePath)

        def ambiguous_upload(path, *_):
            self.stored.add(path)
            raise StorageUploadFailure("acknowledgement lost", cleanup_may_be_needed=True)

        self.upload.side_effect = ambiguous_upload
        with self.assertRaises(StorageUploadFailure):
            await self.service.enqueue_reupload_ocr_job(self.actor, page.Id, self.image())
        self.assertEqual(self.stored, {"books/current.png"})
        self.assertFalse(self.jobs)

    async def test_replacement_lost_ack_does_not_delete_the_queued_image(self):
        page = BookPage(Id=uuid4(), BookId=self.book.Id, ImagePath="books/current.png", LifecycleStatus="ACTIVE")
        self.pages.append(page)
        self.stored.add(page.ImagePath)
        commit = self.db.commit

        async def commit_then_cancel():
            await commit()
            raise asyncio.CancelledError()

        with patch.object(self.db, "commit", side_effect=commit_then_cancel):
            with self.assertRaises(asyncio.CancelledError):
                await self.service.enqueue_reupload_ocr_job(self.actor, page.Id, self.image())
        self.assertEqual(len(self.jobs), 1)
        self.assertEqual(self.stored, {"books/current.png", self.jobs[0].ImagePath})
        self.deleted.assert_not_called()

    async def test_replacement_definite_storage_rejection_does_not_attempt_delete(self):
        page = BookPage(Id=uuid4(), BookId=self.book.Id, ImagePath="books/current.png", LifecycleStatus="ACTIVE")
        self.pages.append(page)
        self.upload.side_effect = StorageUploadFailure("not configured", cleanup_may_be_needed=False)
        with self.assertRaises(StorageUploadFailure):
            await self.service.enqueue_reupload_ocr_job(self.actor, page.Id, self.image())
        self.deleted.assert_not_called()
        self.assertFalse(self.jobs)

    async def test_replayed_replacement_does_not_cancel_job_committed_during_upload(self):
        page = BookPage(Id=uuid4(), BookId=self.book.Id, ImagePath="books/current.png", LifecycleStatus="ACTIVE")
        self.pages.append(page)
        upload_id = uuid4()
        existing = OcrInferenceJob(
            Id=uuid4(), PageId=page.Id, BookId=self.book.Id, OwnerUserId=self.actor,
            Status="QUEUED", JobKind=JOB_KIND_ADMIN_REUPLOAD, ImagePath="books/first.png",
            ImageSha256=hashlib.sha256(b"fixture").hexdigest(),
            IdempotencyKey=f"admin_reupload:{page.Id}:{upload_id}", ProcessingMeta={},
        )

        def first_request_completed(path, *_):
            self.stored.update({path, existing.ImagePath})
            self.jobs.append(existing)

        self.upload.side_effect = first_request_completed
        result = await self.service.enqueue_reupload_ocr_job(
            self.actor, page.Id, self.image(), upload_id=upload_id,
        )
        self.assertEqual(result["id"], str(existing.Id))
        self.assertEqual(existing.Status, "QUEUED")
        self.assertEqual(self.jobs, [existing])
        self.assertEqual(self.stored, {existing.ImagePath})

    async def test_replaying_completed_replacement_preserves_newer_queued_job(self):
        page = BookPage(Id=uuid4(), BookId=self.book.Id, ImagePath="books/current.png", LifecycleStatus="ACTIVE")
        self.pages.append(page)
        upload_id = uuid4()
        completed = OcrInferenceJob(
            Id=uuid4(), PageId=page.Id, BookId=self.book.Id, OwnerUserId=self.actor,
            Status="SUCCEEDED", JobKind=JOB_KIND_ADMIN_REUPLOAD, ImagePath="books/first.png",
            ImageSha256=hashlib.sha256(b"fixture").hexdigest(),
            IdempotencyKey=f"admin_reupload:{page.Id}:{upload_id}", ProcessingMeta={},
        )
        newer = OcrInferenceJob(
            Id=uuid4(), PageId=page.Id, BookId=self.book.Id, OwnerUserId=self.actor,
            Status="QUEUED", JobKind=JOB_KIND_ADMIN_REUPLOAD, ImagePath="books/second.png",
            ImageSha256=hashlib.sha256(b"newer").hexdigest(),
            IdempotencyKey=f"admin_reupload:{page.Id}:{uuid4()}", ProcessingMeta={},
        )

        def finish_first_and_queue_second(path, *_):
            # Both become visible after the duplicate request's preflight.
            self.stored.update({path, completed.ImagePath, newer.ImagePath})
            self.jobs.extend([completed, newer])

        self.upload.side_effect = finish_first_and_queue_second
        result = await self.service.enqueue_reupload_ocr_job(
            self.actor, page.Id, self.image(), upload_id=upload_id,
        )
        self.assertEqual(result["id"], str(completed.Id))
        self.assertEqual(completed.Status, "SUCCEEDED")
        self.assertEqual(newer.Status, "QUEUED")
        self.assertIsNone(newer.CancelledReason)
        self.assertEqual(self.jobs, [completed, newer])
        self.assertEqual(self.stored, {completed.ImagePath, newer.ImagePath})
        self.deleted.assert_called_once_with(self.upload.call_args.args[0])

    async def test_book_cleanup_excludes_every_live_ocr_status_by_page(self):
        execute = AsyncMock()
        service = BookContentQualityService(SimpleNamespace(db=SimpleNamespace(execute=execute)))
        await service._cleanup_abandoned_and_retired_book_artifacts(self.book.Id)
        query = next(str(c.args[0]) for c in execute.await_args_list if "UPDATE public.bookpages" in str(c.args[0]))
        self.assertIn("public.ocr_inference_jobs", query)
        self.assertIn("page_id = p.id", query)
        for state in ACTIVE_JOB_STATUSES:
            self.assertIn(f"'{state}'", query)
