"""Regression checks for OCR commit boundaries and task-list memory usage."""

import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

from sqlalchemy.dialects import postgresql
from sqlalchemy.exc import MissingGreenlet

from app.models import OcrInferenceJob
from app.repositories.global_tasks_repository import GlobalTasksRepository
from app.repositories.ocr_inference_job_repository import OcrInferenceJobRepository
from app.services.admin_ocr_service import AdminOcrService
from app.services.ocr_inference_job_service import OcrInferenceJobService


class TaskMemoryTests(unittest.IsolatedAsyncioTestCase):
    async def test_status_queries_skip_ocr_words_history_and_diagnostics(self):
        rows = Mock()
        rows.all.return_value = []
        db = SimpleNamespace(scalars=AsyncMock(return_value=rows))
        tasks = GlobalTasksRepository(db)
        actor = uuid4()
        await tasks.list_ocr_inference_jobs_for_actor(actor_id=actor, actor_role="admin")
        await tasks.list_ocr_inference_jobs_by_ids([uuid4()], actor_id=actor)
        await tasks.list_admin_workflows(actor_id=actor)
        await tasks.list_parent_submissions(actor_id=actor)
        await tasks.get_page_numbers({uuid4()})
        await OcrInferenceJobRepository(db).list_for_book(uuid4())
        sql = [
            str(call.args[0].compile(dialect=postgresql.dialect())).lower()
            for call in db.scalars.await_args_list
        ]
        self.assertEqual(len(sql), 6)
        # The feed may compare history in the database. No history values
        # may be projected into Python, even for a completed admin task.
        original_warning = "jsonb_path_exists(adminaiworkflows.safetyhistory,"
        self.assertEqual(sql[2].count(original_warning), 1)
        for statement in sql:
            statement = statement.replace(original_warning, "jsonb_path_exists(", 1)
            for column in (
                "result_payload", "engine_diagnostics", "inputwords", "candidatehistory",
                "safetyhistory", "ocr_words_json", "candidate_words_json", "proofread_suggestions_json",
            ):
                self.assertNotIn(column, statement)
        for index in (0, 1):
            self.assertIn("owner_user_id", sql[index].split("where")[-1])
        self.assertIn("processing_meta", sql[0])
        self.assertNotIn("processing_meta", sql[1])
        self.assertNotIn("processingmeta", sql[4])
        self.assertIn("processing_meta", sql[5])

    async def test_admin_responses_snapshot_job_before_commit_expires_attributes(self):
        for flow in ("upload", "reprocess", "reupload"):
            with self.subTest(flow=flow):
                actor, book, page = uuid4(), uuid4(), uuid4()
                now = datetime.now(timezone.utc)
                queued = None
                expired = False

                async def commit():
                    nonlocal expired
                    if queued is not None:
                        expired = True

                async def enqueue_job(**fields):
                    nonlocal queued
                    queued = OcrInferenceJob(
                        Id=uuid4(), JobKind=fields["job_kind"], Status="QUEUED",
                        PageId=fields["page_id"], BookId=book, ImagePath=fields["image_path"],
                        CreatedAt=now, UpdatedAt=now, ProcessingMeta={},
                    )
                    return queued

                def snapshot(job):
                    if expired:
                        raise MissingGreenlet("post-commit refresh attempted")
                    return OcrInferenceJobService.serialize_job(job)

                db = SimpleNamespace(commit=commit, rollback=AsyncMock())
                svc = AdminOcrService(db)
                svc.require_admin = AsyncMock()
                svc._read_validate_image = AsyncMock(return_value=(b"image", "image/png", "png", 2, 2))
                svc.repo = SimpleNamespace(
                    book=AsyncMock(return_value=SimpleNamespace(Id=book, LifecycleStatus="ACTIVE")),
                    page=AsyncMock(return_value=SimpleNamespace(
                        Id=page, BookId=book, LifecycleStatus="ACTIVE", CurrentVerifiedRevisionId=None,
                        Width=2, Height=2, ImagePath="books/page.png",
                    )),
                    revisions=AsyncMock(return_value=[SimpleNamespace(
                        Id=uuid4(), ProcessingMeta={"source_image_sha256": "a" * 64},
                    )]),
                    next_active_page_number=AsyncMock(return_value=1),
                    stage_page_reservation=Mock(), flush=AsyncMock(),
                )
                jobs = SimpleNamespace(
                    enqueue_job=enqueue_job, serialize_job=snapshot, cancel_for_page=AsyncMock(),
                    populate_queue_status=AsyncMock(),
                )
                upload = SimpleNamespace(filename="image.png", close=AsyncMock())
                with (
                    patch("app.services.admin_ocr_service.OcrInferenceJobService", return_value=jobs),
                    patch("app.services.admin_ocr_service.upload_object"),
                ):
                    if flow == "upload":
                        result = await svc.enqueue_upload_page_job(actor, book, upload)
                    elif flow == "reprocess":
                        result = await svc.enqueue_reprocess_job(actor, page)
                    else:
                        result = await svc.enqueue_reupload_ocr_job(actor, page, upload)
                self.assertTrue(expired)
                self.assertEqual(result["id"], str(queued.Id))
                self.assertEqual(result["updated_at"], now.isoformat())
                jobs.populate_queue_status.assert_awaited_once()
