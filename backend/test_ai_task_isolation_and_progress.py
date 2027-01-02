"""Unit tests for strict AI Task Center portal/actor isolation and universal `%` progress.

Covers:
1. Strict Admin A vs Admin B isolation across SmartStudioJob, OcrInferenceJob, AdminAiWorkflow.
2. Strict Parent A vs Parent B isolation across SmartStudioJob, OcrInferenceJob, ParentBookPageSubmission.
3. Strict Admin vs Parent portal isolation (/studio/admin/tasks*, /studio/parent/tasks*, /studio/tasks?portal=...).
4. Admin cannot create studio jobs targeting PARENT_PRIVATE books or inspect/mutate Parent OCR jobs.
5. ParentBookPageSubmission + linked PARENT_BOOK_SUBMISSION OcrInferenceJob deduplication with merged phase `%`.
6. OcrInferenceJobRepository duplicate lookup & BookAssetsRepository stale-cover scoping by actor/role.
7. Direct-call FastAPI route Query unwrapping.
8. Monotonic, finite `0..100` `%` progress across SmartStudioJob, OcrInferenceJob, LocalOcrPageScanJobRead,
   AdminAiWorkflow, ParentBookPageSubmission, BookQualityScanRead, Karaoke JobRead/SimpleProcessingStatusRead,
   and VireadOcrTrainingJob.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock
from uuid import UUID, uuid4

_BACKEND_DIR = str(Path(__file__).resolve().parent)
if _BACKEND_DIR not in sys.path:
    sys.path.insert(0, _BACKEND_DIR)

os.environ["APP_ENVIRONMENT"] = "test"
os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from fastapi import FastAPI, HTTPException, Response
from fastapi.testclient import TestClient

from app.api.deps import get_current_parent_id, get_db, require_admin_id
from app.api.routes.global_tasks import list_global_tasks, router as global_tasks_router
from app.models import (
    AdminAiWorkflow,
    Book,
    BookPage,
    OcrInferenceJob,
    OcrWorkerHeartbeat,
    ParentBookPageSubmission,
    Profile,
    SmartStudioJob,
)
from app.repositories.ocr_inference_job_repository import OcrInferenceJobRepository
from app.services.admin_ai_workflow_service import AdminAiWorkflowService
from app.services.ai_task_progress import (
    compute_admin_workflow_progress,
    compute_karaoke_job_progress,
    compute_ocr_job_progress,
    compute_parent_submission_progress,
    compute_quality_scan_progress,
    compute_studio_job_progress,
    compute_training_job_progress,
)
from app.services.book_content_quality_service import BookContentQualityService
from app.services.global_tasks_service import GlobalTasksService
from app.services.karaoke_processing_service import KaraokeProcessingService
from app.services.local_ocr_scan_service import LocalOcrScanService
from app.services.ocr_inference_job_service import (
    JOB_KIND_ADMIN_UPLOAD,
    JOB_KIND_LOCAL_SCAN,
    JOB_KIND_PARENT_SUBMISSION,
    OcrInferenceJobService,
)
from app.services.parent_private_book_service import ParentPrivateBookService
from test_durable_workflows_and_router import FakeStudioAsyncSession, StudioDbState


def _build_test_app(state: StudioDbState, active_actor: dict[str, UUID]) -> TestClient:
    app = FastAPI()
    app.include_router(global_tasks_router, prefix="/studio")

    async def _fake_get_db():
        yield FakeStudioAsyncSession(state)

    def _fake_actor() -> UUID:
        return active_actor["id"]

    async def _fake_require_admin() -> UUID:
        actor_id = active_actor["id"]
        role = next(
            (p.Role for p in state.tables[Profile] if p.Id == actor_id and p.Active == 1),
            None,
        )
        if role != "admin":
            raise HTTPException(status_code=403, detail="Admin access required")
        return actor_id

    app.dependency_overrides[get_db] = _fake_get_db
    app.dependency_overrides[get_current_parent_id] = _fake_actor
    app.dependency_overrides[require_admin_id] = _fake_require_admin
    return TestClient(app)


class PortalAndActorIsolationTests(unittest.IsolatedAsyncioTestCase):
    async def test_admin_book_ocr_discovery_paginates_before_cap_and_isolates_actor_book(self):
        own_ids = {str(self.ocr_admin_a.Id)}
        other_book = Book(
            Id=uuid4(), Name="Other fixture", VisibilityScope="CATALOG",
            IsDeleted=False, LifecycleStatus="ACTIVE", MinGrade=1, MaxGrade=2,
        )
        self.db.add(other_book)
        for index in range(64):
            job = OcrInferenceJob(
                Id=uuid4(), JobKind=JOB_KIND_ADMIN_UPLOAD, Status="QUEUED",
                Priority=20, OwnerUserId=self.admin_a, BookId=self.catalog_book.Id,
                ImagePath="fixture.png", ImageSha256="1" * 64,
                CreatedAt=self.now, UpdatedAt=self.now,
            )
            own_ids.add(str(job.Id))
            self.db.add(job)
        # Many newer terminal rows and unrelated jobs must not consume any
        # page capacity. Timestamp ties force the stable ID tiebreak.
        for index in range(60):
            self.db.add(OcrInferenceJob(
                Id=uuid4(), JobKind=JOB_KIND_ADMIN_UPLOAD, Status="SUCCEEDED",
                Priority=20, OwnerUserId=self.admin_a, BookId=self.catalog_book.Id,
                ImagePath="fixture.png", ImageSha256="1" * 64,
                CreatedAt=self.now, UpdatedAt=self.now,
            ))
        for owner, book_id, kind in (
            (self.admin_a, other_book.Id, JOB_KIND_ADMIN_UPLOAD),
            (self.admin_b, self.catalog_book.Id, JOB_KIND_ADMIN_UPLOAD),
            (self.admin_a, self.private_book_a.Id, JOB_KIND_ADMIN_UPLOAD),
            (self.admin_a, self.catalog_book.Id, JOB_KIND_LOCAL_SCAN),
        ):
            self.db.add(OcrInferenceJob(
                Id=uuid4(), JobKind=kind, Status="QUEUED", Priority=20,
                OwnerUserId=owner, BookId=book_id, ImagePath="fixture.png",
                ImageSha256="1" * 64, CreatedAt=self.now, UpdatedAt=self.now,
            ))
        actor = {"id": self.admin_a}
        path = f"/studio/admin/books/{self.catalog_book.Id}/ocr-tasks"
        client = _build_test_app(self.state, actor)
        page_one = client.get(path)
        self.assertEqual(page_one.status_code, 200, page_one.text)
        self.assertIn("no-store", page_one.headers["cache-control"])
        page = page_one.json()
        self.assertTrue(page["has_more"])
        self.assertEqual(len(page["tasks"]), 50)
        cursor = page["next_cursor"]
        # Concurrent worker progress changes UpdatedAt, but cannot reorder
        # keyset pagination. A returned job may also settle before page two.
        for job in self.state.tables[OcrInferenceJob]:
            if str(job.Id) in own_ids:
                job.UpdatedAt = self.now + timedelta(hours=1)
            if str(job.Id) == page["tasks"][0]["id"]:
                job.Status = "SUCCEEDED"
        second = client.get(path, params={"cursor": cursor})
        self.assertEqual(second.status_code, 200, second.text)
        self.assertFalse(second.json()["has_more"])
        self.assertIsNone(second.json()["next_cursor"])
        combined = page["tasks"] + second.json()["tasks"]
        self.assertEqual([t["id"] for t in combined], sorted(own_ids))
        self.assertTrue(all(t["actor_id"] == str(self.admin_a) for t in combined))
        self.assertTrue(all(t["book_id"] == str(self.catalog_book.Id) for t in combined))
        self.assertTrue(all(t["source"] == "ocr_inference_job" for t in combined))
        self.assertTrue(all(t["error_message_vi"] is None for t in combined))
        self.assertEqual(client.get(path, params={"limit": 51}).status_code, 422)
        self.assertEqual(client.get(path, params={"cursor": "invalid"}).status_code, 422)
        self.assertEqual(client.get(
            f"/studio/admin/books/{other_book.Id}/ocr-tasks", params={"cursor": cursor}
        ).status_code, 422)
        self.assertEqual(client.get(
            f"/studio/admin/books/{self.private_book_a.Id}/ocr-tasks"
        ).status_code, 404)
        actor["id"] = self.admin_b
        self.assertEqual(client.get(path, params={"cursor": cursor}).status_code, 422)
        other = client.get(path).json()
        self.assertTrue(all(t["actor_id"] == str(self.admin_b) for t in other["tasks"]))
        actor["id"] = self.parent_a
        self.assertEqual(client.get(path).status_code, 403)
        actor["id"] = self.admin_a
        self.catalog_book.IsDeleted = True
        self.assertEqual(client.get(path).status_code, 404)

    async def test_admin_book_ocr_discovery_db_error_is_not_empty_complete(self):
        from sqlalchemy.exc import ProgrammingError
        self.state.missing_tables.add(OcrInferenceJob.__tablename__)
        with self.assertRaises(ProgrammingError):
            await GlobalTasksService(self.db).list_admin_book_ocr_tasks(
                actor_id=self.admin_a, book_id=self.catalog_book.Id,
            )

    async def test_task_sources_share_savepoint_and_keep_portals_separate(self):
        from contextlib import asynccontextmanager
        from app.repositories.global_tasks_repository import GlobalTasksRepository

        class CaptureDb:
            savepoints = 0

            @asynccontextmanager
            async def begin_nested(self):
                self.savepoints += 1
                yield self

            async def scalars(self, statement):
                model = statement.column_descriptions[0]["entity"]
                return SimpleNamespace(all=lambda: [model.__name__])

        db = CaptureDb()
        repo = GlobalTasksRepository(db)
        for role in ("admin", "parent"):
            studio, ocr, admin, parent = await repo.list_task_sources(
                actor_id=uuid4(), actor_role=role, limit=40
            )
            self.assertEqual(studio, ["SmartStudioJob"])
            self.assertEqual(ocr, ["OcrInferenceJob"])
            self.assertEqual(admin, ["AdminAiWorkflow"] if role == "admin" else [])
            self.assertEqual(parent, ["ParentBookPageSubmission"] if role == "parent" else [])
        self.assertEqual(db.savepoints, 2)

    def setUp(self) -> None:
        self.state = StudioDbState()
        self.db = FakeStudioAsyncSession(self.state)
        self.now = datetime.now(timezone.utc)
        self.admin_a = uuid4()
        self.admin_b = uuid4()
        self.parent_a = uuid4()
        self.parent_b = uuid4()

        self.db.add_all(
            [
                Profile(Id=self.admin_a, Role="admin", Active=1),
                Profile(Id=self.admin_b, Role="admin", Active=1),
                Profile(Id=self.parent_a, Role="parent", Active=1),
                Profile(Id=self.parent_b, Role="parent", Active=1),
            ]
        )

        self.catalog_book = Book(
            Id=uuid4(),
            Name="Sách công khai",
            Title="Sách công khai",
            MinGrade=1,
            MaxGrade=3,
            LifecycleStatus="ACTIVE",
            VisibilityScope="CATALOG",
            IsDeleted=False,
        )
        self.private_book_a = Book(
            Id=uuid4(),
            Name="Sách riêng A",
            Title="Sách riêng A",
            MinGrade=1,
            MaxGrade=2,
            LifecycleStatus="ACTIVE",
            VisibilityScope="PARENT_PRIVATE",
            OwnerParentId=self.parent_a,
            ModerationStatus="ACTIVE",
            IsDeleted=False,
        )
        self.private_book_b = Book(
            Id=uuid4(),
            Name="Sách riêng B",
            Title="Sách riêng B",
            MinGrade=1,
            MaxGrade=2,
            LifecycleStatus="ACTIVE",
            VisibilityScope="PARENT_PRIVATE",
            OwnerParentId=self.parent_b,
            ModerationStatus="ACTIVE",
            IsDeleted=False,
        )
        self.private_page_a = BookPage(
            Id=uuid4(),
            BookId=self.private_book_a.Id,
            PageNumber=1,
            ImagePath="private/a/p1.jpg",
            Width=800,
            Height=1000,
            LifecycleStatus="ACTIVE",
        )
        self.db.add_all(
            [self.catalog_book, self.private_book_a, self.private_book_b, self.private_page_a]
        )

        # Online worker heartbeat so RUNNING/QUEUED tasks show active worker state
        self.db.add(
            OcrWorkerHeartbeat(
                WorkerId="worker-1",
                Status="IDLE",
                LastHeartbeatAt=self.now,
            )
        )

        # Admin A tasks
        self.job_admin_a = SmartStudioJob(
            Id=uuid4(),
            JobType="COVER_GENERATE",
            ActorId=self.admin_a,
            ActorRole="admin",
            BookId=self.catalog_book.Id,
            InputHash="1" * 32,
            IdempotencyKey="adm-a-cover",
            Stage="IMAGE_GENERATING",
            Status="RUNNING",
            Priority=50,
            ProgressCompleted=2,
            ProgressTotal=4,
            ProgressUnit="bước",
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )
        self.ocr_admin_a = OcrInferenceJob(
            Id=uuid4(),
            JobKind=JOB_KIND_ADMIN_UPLOAD,
            Status="RUNNING",
            Priority=20,
            OwnerUserId=self.admin_a,
            BookId=self.catalog_book.Id,
            ImagePath="books/adm-a.png",
            ImageSha256="1" * 64,
            ProcessingMeta={"worker_phase": "recognizing"},
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )
        self.wf_admin_a = AdminAiWorkflow(
            Id=uuid4(),
            PageId=uuid4(),
            BookId=self.catalog_book.Id,
            PageRevisionId=uuid4(),
            ActorId=self.admin_a,
            IdempotencyKey=uuid4(),
            OriginalText="abc",
            InputText="abc",
            ImagePath="books/adm-a.png",
            OriginalOcrHash="1" * 64,
            AdminInputHash="1" * 64,
            Status="CHILD_SAFETY_SCANNING",
            Stage="CHILD_SAFETY_SCANNING",
            CompletedChunks=1,
            TotalChunks=2,
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )

        # Admin B tasks (must NEVER leak to Admin A!)
        self.job_admin_b = SmartStudioJob(
            Id=uuid4(),
            JobType="COVER_GENERATE",
            ActorId=self.admin_b,
            ActorRole="admin",
            BookId=self.catalog_book.Id,
            InputHash="2" * 32,
            IdempotencyKey="adm-b-cover",
            Stage="QUEUED",
            Status="QUEUED",
            Priority=50,
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )
        self.ocr_admin_b = OcrInferenceJob(
            Id=uuid4(),
            JobKind=JOB_KIND_ADMIN_UPLOAD,
            Status="QUEUED",
            OwnerUserId=self.admin_b,
            BookId=self.catalog_book.Id,
            ImagePath="books/adm-b.png",
            ImageSha256="2" * 64,
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )
        self.wf_admin_b = AdminAiWorkflow(
            Id=uuid4(),
            PageId=uuid4(),
            BookId=self.catalog_book.Id,
            PageRevisionId=uuid4(),
            ActorId=self.admin_b,
            IdempotencyKey=uuid4(),
            OriginalText="def",
            InputText="def",
            ImagePath="books/adm-b.png",
            OriginalOcrHash="2" * 64,
            AdminInputHash="2" * 64,
            Status="PROOFREADING",
            Stage="PROOFREADING",
            CompletedChunks=0,
            TotalChunks=2,
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )

        # Parent A tasks (including a linked submission + OCR job pair to test dedupe!)
        self.job_parent_a = SmartStudioJob(
            Id=uuid4(),
            JobType="COVER_GENERATE",
            ActorId=self.parent_a,
            ActorRole="parent",
            BookId=self.private_book_a.Id,
            InputHash="3" * 32,
            IdempotencyKey="par-a-cover",
            Stage="QUEUED",
            Status="FAILED",
            Priority=50,
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )
        self.sub_parent_a = ParentBookPageSubmission(
            Id=uuid4(),
            BookId=self.private_book_a.Id,
            OwnerParentId=self.parent_a,
            BatchId=uuid4(),
            BatchTotalPages=1,
            SourcePageNumber=1,
            IdempotencyKey="sub-par-a",
            SourceFileName="p1.png",
            SourceFormat="IMAGE",
            SourceStoragePath="private/a/p1.png",
            SourceSha256="3" * 64,
            ImageWidth=500,
            ImageHeight=700,
            WorkflowStatus="CHECKING",
            OcrStatus="RUNNING",
            ProofreadStatus="PENDING",
            ToolCheckStatus="PENDING",
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )
        self.linked_ocr_parent_a = OcrInferenceJob(
            Id=uuid4(),
            JobKind=JOB_KIND_PARENT_SUBMISSION,
            Status="RUNNING",
            OwnerUserId=self.parent_a,
            BookId=self.private_book_a.Id,
            SubmissionId=self.sub_parent_a.Id,
            ImagePath="private/a/p1.png",
            ImageSha256="3" * 64,
            ProcessingMeta={"worker_phase": "recognizing"},
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )
        self.scan_parent_a = OcrInferenceJob(
            Id=uuid4(),
            JobKind=JOB_KIND_LOCAL_SCAN,
            Status="RUNNING",
            OwnerUserId=self.parent_a,
            ImagePath="local-scans/a.jpg",
            ImageSha256="4" * 64,
            ProcessingMeta={"worker_phase": "detecting"},
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )

        # Parent B tasks (must NEVER leak to Parent A or Admin!)
        self.job_parent_b = SmartStudioJob(
            Id=uuid4(),
            JobType="COVER_GENERATE",
            ActorId=self.parent_b,
            ActorRole="parent",
            BookId=self.private_book_b.Id,
            InputHash="5" * 32,
            IdempotencyKey="par-b-cover",
            Stage="QUEUED",
            Status="QUEUED",
            Priority=50,
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )
        self.sub_parent_b = ParentBookPageSubmission(
            Id=uuid4(),
            BookId=self.private_book_b.Id,
            OwnerParentId=self.parent_b,
            BatchId=uuid4(),
            BatchTotalPages=1,
            SourcePageNumber=1,
            IdempotencyKey="sub-par-b",
            SourceFileName="b1.png",
            SourceFormat="IMAGE",
            SourceStoragePath="private/b/p1.png",
            SourceSha256="5" * 64,
            ImageWidth=500,
            ImageHeight=700,
            WorkflowStatus="CHECKING",
            OcrStatus="PENDING",
            ProofreadStatus="PENDING",
            ToolCheckStatus="PENDING",
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )

        self.db.add_all(
            [
                self.job_admin_a,
                self.ocr_admin_a,
                self.wf_admin_a,
                self.job_admin_b,
                self.ocr_admin_b,
                self.wf_admin_b,
                self.job_parent_a,
                self.sub_parent_a,
                self.linked_ocr_parent_a,
                self.scan_parent_a,
                self.job_parent_b,
                self.sub_parent_b,
            ]
        )
        # Mark seeded fixture rows as committed so rollbacks during negative tests do not clear fixtures.
        self.db._pending_adds.clear()
        self.db._snapshots.clear()

    def test_parent_retirement_removes_links_but_keeps_task_history(self) -> None:
        # ParentPrivateBookService.delete_book retires the book without setting IsDeleted.
        self.assertFalse(self.private_book_a.IsDeleted)
        self.private_book_a.LifecycleStatus = "RETIRED"
        self.sub_parent_a.WorkflowStatus = "CANCELLED"
        client = _build_test_app(self.state, {"id": self.parent_a})
        base = "/studio/parent/tasks"
        task_id = str(self.sub_parent_a.Id)
        feed = client.get(base).json()["tasks"]
        task = next(item for item in feed if item["id"] == task_id)
        for row in (task, client.get(f"{base}/{task_id}").json()):
            self.assertEqual(row["status"], "CANCELLED")
            self.assertIsNone(row["book_id"])
            self.assertIsNone(row["book_page_id"])
            self.assertIsNone(row["result_href"])
            self.assertFalse(row["can_retry"])

    def test_removed_private_book_keeps_history_without_broken_links(self) -> None:
        client = _build_test_app(self.state, {"id": self.parent_a})
        base = "/studio/parent/tasks"
        self.sub_parent_a.WorkflowStatus = "CANCELLED"
        item = client.get(f"{base}/{self.sub_parent_a.Id}").json()
        self.assertEqual(item["book_id"], str(self.private_book_a.Id))
        self.private_book_a.IsDeleted = True
        feed = client.get(base).json()["tasks"]
        related = {str(self.sub_parent_a.Id), str(self.job_parent_a.Id)}
        self.assertTrue(related.issubset({item["id"] for item in feed}))
        for item in feed:
            if item["id"] in related:
                for row in (item, client.get(f"{base}/{item['id']}").json()):
                    self.assertIsNone(row["book_id"])
                    self.assertIsNone(row["book_page_id"])
                    self.assertIsNone(row["result_href"])
                    self.assertFalse(row["can_retry"])
        cancelled = next(item for item in feed if item["id"] == str(self.sub_parent_a.Id))
        self.assertEqual(cancelled["status"], "CANCELLED")
        self.assertEqual(cancelled["stage_label_vi"], cancelled["status_label_vi"])
        scan = next(item for item in feed if item["id"] == str(self.scan_parent_a.Id))
        self.assertEqual(scan["result_href"], "/book-scanner")

    def test_admin_workflow_failed_safety_card_reports_real_retry_budget_and_safe_reason(self) -> None:
        workflow = self.wf_admin_a
        workflow.Status = "FAILED"
        workflow.Stage = "CHILD_SAFETY_SCANNING"
        workflow.Attempts = 5
        workflow.CompletedChunks = workflow.TotalChunks = 1
        workflow.ErrorCode = "PRINT_READER_UNAVAILABLE"
        client = _build_test_app(self.state, {"id": self.admin_a})

        response = client.get("/studio/admin/tasks")
        self.assertEqual(response.status_code, 200)
        item = next(task for task in response.json()["tasks"] if task["id"] == str(workflow.Id))
        self.assertEqual((item["attempt_count"], item["max_attempts"]), (5, 5))
        self.assertEqual((item["progress_pct"], item["progress_mode"]), (50.0, "staged"))
        self.assertIsNone(item["progress_completed"])
        self.assertIsNone(item["progress_total"])
        self.assertIn("Bộ đọc chữ độc lập", item["error_message_vi"])
        self.assertFalse(item["can_retry"])
        self.assertFalse(item["can_cancel"])

        workflow.Attempts = 6
        workflow.ErrorCode = "PROVIDER_QUOTA"
        detail = client.get(f"/studio/admin/tasks/{workflow.Id}").json()
        self.assertEqual((detail["attempt_count"], detail["max_attempts"]), (6, 6))

        workflow.ErrorCode = "untrusted provider message with private text"
        detail = client.get(f"/studio/admin/tasks/{workflow.Id}").json()
        self.assertNotIn("private text", detail["error_message_vi"])
        self.assertEqual(detail["error_code"], "ADMIN_WORKFLOW_FAILED")
        self.assertIn("chưa", detail["error_message_vi"].lower())
        self.assertEqual((detail["attempt_count"], detail["max_attempts"]), (6, 5))
        workflow.ErrorCode = None
        detail = client.get(f"/studio/admin/tasks/{workflow.Id}").json()
        self.assertEqual((detail["attempt_count"], detail["max_attempts"]), (6, 5))
        self.assertIn("chưa", detail["error_message_vi"].lower())
        self.assertFalse(detail["can_retry"])

        workflow.Status = "READY_FOR_ADMIN_REVIEW"
        workflow.Stage = "READY_FOR_ADMIN_REVIEW"
        workflow.Attempts = 0
        workflow.ErrorCode = None
        workflow.CandidateHash = "a" * 64
        workflow.SafetyMetadata = {
            "page_review_status": "REVIEW_REQUIRED",
            "page_review_reason": "CHECK_FRAMING",
            "content_hash": workflow.CandidateHash,
        }
        detail = client.get(f"/studio/admin/tasks/{workflow.Id}").json()
        self.assertEqual(detail["status"], "WAITING_FOR_REVIEW")
        self.assertIn("ảnh đã lưu", detail["error_message_vi"])
        self.assertIn("Chỉ thay ảnh nếu chữ bị cắt", detail["error_message_vi"])
        self.assertNotIn("Bộ đọc chữ độc lập", detail["error_message_vi"])
        self.assertFalse(detail["can_retry"])

        workflow.CandidateHash = "b" * 64
        stale = client.get(f"/studio/admin/tasks/{workflow.Id}").json()
        self.assertIsNone(stale["error_message_vi"])

    def test_admin_review_instructions_use_the_saved_image_and_match_the_current_hold(self) -> None:
        workflow = self.wf_admin_a
        workflow.Status = workflow.Stage = "READY_FOR_ADMIN_REVIEW"
        workflow.CandidateHash = "a" * 64
        client = _build_test_app(self.state, {"id": self.admin_a})
        compare = ("Đối chiếu", "ảnh đã lưu", "sửa bản nháp")
        for reason, fragments in {
            "CHECK_FRAMING": ("ảnh đã lưu", "Chỉ thay ảnh nếu chữ bị cắt"),
            "CONTENT_CONFLICT": compare,
            "READERS_DISAGREE": compare,
            "PRINT_DIFFERS": compare,
            "CHECK_DETAIL_TEXT": compare,
            "CHECK_CONTENT": ("nội dung", "không phù hợp", "kiểm tra lại"),
            "CHECK_IMAGE": ("ảnh đã lưu", "an toàn", "kiểm tra lại"),
            "CHECK_SPELLING": ("chính tả", "sửa bản nháp", "kiểm tra lại"),
            "unknown private provider output": ("Xem chi tiết trang",),
        }.items():
            with self.subTest(reason=reason):
                workflow.SafetyMetadata = {
                    "page_review_status": "REVIEW_REQUIRED", "page_review_reason": reason,
                    "content_hash": workflow.CandidateHash,
                }
                detail = client.get(f"/studio/admin/tasks/{workflow.Id}").json()
                feed = client.get("/studio/admin/tasks").json()["tasks"]
                item = next(task for task in feed if task["id"] == str(workflow.Id))
                message = detail["error_message_vi"]
                self.assertEqual(item["error_message_vi"], message)
                self.assertEqual(detail["status"], "WAITING_FOR_REVIEW")
                for fragment in fragments:
                    self.assertIn(fragment, message)
                for excluded in ("bốn mép", "chụp lại", "private provider output"):
                    self.assertNotIn(excluded, message)

    def test_only_committed_current_admin_approval_finishes_the_task(self) -> None:
        from app.services.ocr_ai.page_review import ADMIN_CORRECTION_POLICY
        from tests.page_review_fixtures import admin_report, receipt_for

        wf = self.wf_admin_a
        client = _build_test_app(self.state, {"id": self.admin_a})
        wf.Status = wf.Stage = "READY_FOR_ADMIN_REVIEW"
        wf.SourceImageSha256 = "d" * 64
        receipt = receipt_for("Bé đi học.", wf.SourceImageSha256, "Tập đọc")
        wf.CandidateHash = wf.SafetyInputHash = receipt["text_sha256"]
        wf.CandidateVersion = 1
        wf.SafetyMetadata = admin_report(receipt)
        wf.CompletedChunks = wf.TotalChunks = 1
        wf.Suitability = "SUITABLE"
        wf.SafetyStatus = "PROVISIONAL"
        wf.ImageSafetyStatus = "UNASSESSED_NO_VISION_MODEL"
        wf.Findings, wf.UncertainWordIndices, wf.SafetyHistory = [], [], []

        def detail():
            return client.get(f"/studio/admin/tasks/{wf.Id}").json()

        waiting = client.get("/studio/admin/tasks").json()
        self.assertEqual(detail()["status"], "WAITING_FOR_REVIEW")
        wf.OcrApprovedBy = self.admin_a
        wf.OcrApprovedAt = wf.SafetyConfirmedAt = self.now
        wf.FinalApprovedTextHash = wf.CandidateHash
        wf.SafetyStatus = "AUTO_CONFIRMED"
        feed = client.get("/studio/admin/tasks").json()
        self.assertEqual(feed["waiting_review_count"], waiting["waiting_review_count"] - 1)
        self.assertEqual(feed["completed_count"], waiting["completed_count"] + 1)
        for row in (detail(), next(t for t in feed["tasks"] if t["id"] == str(wf.Id))):
            self.assertEqual((row["status"], row["stage"]), ("SUCCEEDED", "COMPLETED"))
            self.assertIsNotNone(row["completed_at"])
            self.assertIsNone(row["error_message_vi"])
            self.assertEqual(row["progress_pct"], 100)
        for field, changed in (
            ("OcrApprovedAt", None), ("SafetyConfirmedAt", None), ("OcrApprovedBy", None),
            ("SafetyStatus", "PROVISIONAL"), ("Suitability", "NOT_RECOMMENDED"),
            ("Findings", [{"severity": "HIGH"}]), ("ImageSafetyStatus", "ADMIN_FLAGGED_UNSAFE"),
            ("SafetyHistory", [{"reason": "PROOFREADING_CHANGED_CONTENT_HASH", "findings": [{"severity": "HIGH"}]}]),
            ("SafetyHistory", [{"reason": "PROOFREADING_CHANGED_CONTENT_HASH", "metadata": {"page_review_reason": "CHECK_CONTENT"}}]),
            ("SafetyHistory", [{"reason": "PROOFREADING_CHANGED_CONTENT_HASH", "metadata": {"page_review_reason": "CHECK_IMAGE"}}]),
            ("CandidateVersion", 0), ("UncertainWordIndices", [0]), ("ErrorCode", "PROVIDER_SAFETY_HOLD"),
            ("CandidateHash", "f" * 64), ("SafetyInputHash", "f" * 64), ("FinalApprovedTextHash", "f" * 64),
            ("SourceImageSha256", "f" * 64), ("CompletedChunks", 0),
            ("SafetyMetadata", {**wf.SafetyMetadata, "page_review_status": "REVIEW_REQUIRED"}),
            ("SafetyMetadata", {**wf.SafetyMetadata, "page_review_reason": "CHECK_IMAGE"}),
            ("SafetyMetadata", {**wf.SafetyMetadata, "page_review": {**receipt, "reason": "CHECK_IMAGE"}}),
            ("SafetyMetadata", {**wf.SafetyMetadata, "findings": None}),
            ("SafetyMetadata", {**wf.SafetyMetadata, "page_review": {**receipt, "spelling": "ERROR"}}),
        ):
            with self.subTest(field=field):
                previous = getattr(wf, field)
                setattr(wf, field, changed)
                row = detail()
                self.assertEqual(row["status"], "WAITING_FOR_REVIEW")
                self.assertIsNone(row["completed_at"])
                setattr(wf, field, previous)
        wf.SafetyStatus, wf.SafetyConfirmedBy = "CONFIRMED", self.admin_a
        self.assertEqual(detail()["status"], "SUCCEEDED")
        corrected = {
            **receipt, "policy": ADMIN_CORRECTION_POLICY, "transcription_matches": False,
            "correction": "ORTHOGRAPHY_ONLY", "source_safety": "SAFE",
        }
        wf.SafetyMetadata = admin_report(corrected)
        self.assertEqual(detail()["status"], "SUCCEEDED")
        for changed in ({"source_safety": "UNSAFE"}, {"correction": "DIFFERENT_MEANING"},
                        {"policy": "obsolete"}, {"views": 0}, {"matrix_check": None}):
            wf.SafetyMetadata = admin_report({**corrected, **changed})
            self.assertEqual(detail()["status"], "WAITING_FOR_REVIEW")

    def test_strict_four_actor_and_portal_isolation(self) -> None:
        active_actor = {"id": self.admin_a}
        client = _build_test_app(self.state, active_actor)

        # 1. Admin A on /studio/admin/tasks sees ONLY Admin A's 3 tasks (ZERO Admin B, ZERO Parent!)
        resp_adm_a = client.get("/studio/admin/tasks")
        self.assertEqual(resp_adm_a.status_code, 200)
        body_adm_a = resp_adm_a.json()
        self.assertEqual(body_adm_a["portal"], "admin")
        self.assertEqual(body_adm_a["actor_role"], "admin")
        ids_adm_a = {t["id"] for t in body_adm_a["tasks"]}
        self.assertEqual(
            ids_adm_a,
            {str(self.job_admin_a.Id), str(self.ocr_admin_a.Id), str(self.wf_admin_a.Id)},
        )
        self.assertTrue(all(t["portal"] == "admin" for t in body_adm_a["tasks"]))
        self.assertTrue(all(t["actor_id"] == str(self.admin_a) for t in body_adm_a["tasks"]))
        self.assertTrue(all(t["is_indeterminate"] is False for t in body_adm_a["tasks"]))
        self.assertTrue(
            all(isinstance(t["progress_pct"], (int, float)) for t in body_adm_a["tasks"])
        )

        # Admin A detail GET works for own job & returns 404 for Admin B and Parent A!
        self.assertEqual(client.get(f"/studio/admin/tasks/{self.job_admin_a.Id}").status_code, 200)
        # The uploader's hard-reload receipt uses the exact OCR detail, not a
        # broad list limit or a cross-portal fallback.
        own_ocr = client.get(f"/studio/admin/tasks/{self.ocr_admin_a.Id}")
        self.assertEqual(own_ocr.status_code, 200)
        self.assertEqual(own_ocr.json()["source"], "ocr_inference_job")
        self.assertEqual(own_ocr.json()["actor_id"], str(self.admin_a))
        self.assertEqual(client.get(f"/studio/admin/tasks/{self.ocr_admin_b.Id}").status_code, 404)
        self.assertEqual(client.get(f"/studio/admin/tasks/{self.scan_parent_a.Id}").status_code, 404)
        self.assertEqual(client.get(f"/studio/admin/tasks/{self.wf_admin_a.Id}").status_code, 200)
        self.assertEqual(client.get(f"/studio/admin/tasks/{self.job_admin_b.Id}").status_code, 404)
        self.assertEqual(client.get(f"/studio/admin/tasks/{self.wf_admin_b.Id}").status_code, 404)
        self.assertEqual(client.get(f"/studio/admin/tasks/{self.job_parent_a.Id}").status_code, 404)
        self.assertEqual(client.post(f"/studio/admin/tasks/{self.job_admin_b.Id}/cancel").status_code, 404)

        # Cross-portal rejection: Admin A calling /studio/parent/tasks* or ?portal=parent -> 403!
        self.assertEqual(client.get("/studio/parent/tasks").status_code, 403)
        self.assertEqual(client.get("/studio/tasks?portal=parent").status_code, 403)
        self.assertEqual(client.get(f"/studio/parent/tasks/{self.job_admin_a.Id}").status_code, 403)

        # Admin A cannot create studio job on PARENT_PRIVATE book or page -> 403!
        resp_priv_book = client.post(
            "/studio/admin/tasks",
            json={
                "job_type": "COVER_GENERATE",
                "book_id": str(self.private_book_a.Id),
                "input_hash": "9" * 32,
                "idempotency_key": "admin-touch-private-book",
            },
        )
        self.assertEqual(resp_priv_book.status_code, 403)
        resp_priv_page = client.post(
            "/studio/admin/tasks",
            json={
                "job_type": "OCR_EXTRACT",
                "book_page_id": str(self.private_page_a.Id),
                "input_hash": "9" * 32,
                "idempotency_key": "admin-touch-private-page",
            },
        )
        self.assertEqual(resp_priv_page.status_code, 403)

        # 2. Admin B sees ONLY Admin B's 3 tasks
        active_actor["id"] = self.admin_b
        resp_adm_b = client.get("/studio/admin/tasks")
        self.assertEqual(resp_adm_b.status_code, 200)
        ids_adm_b = {t["id"] for t in resp_adm_b.json()["tasks"]}
        self.assertEqual(
            ids_adm_b,
            {str(self.job_admin_b.Id), str(self.ocr_admin_b.Id), str(self.wf_admin_b.Id)},
        )

        # 3. Parent A on /studio/parent/tasks sees ONLY Parent A's tasks, WITH linked OCR job deduped!
        active_actor["id"] = self.parent_a
        resp_par_a = client.get("/studio/parent/tasks")
        self.assertEqual(resp_par_a.status_code, 200)
        body_par_a = resp_par_a.json()
        self.assertEqual(body_par_a["portal"], "parent")
        ids_par_a = {t["id"] for t in body_par_a["tasks"]}
        # linked_ocr_parent_a is merged into sub_parent_a (NOT duplicated!)
        self.assertEqual(
            ids_par_a,
            {str(self.job_parent_a.Id), str(self.sub_parent_a.Id), str(self.scan_parent_a.Id)},
        )
        self.assertNotIn(str(self.linked_ocr_parent_a.Id), ids_par_a)

        # Verify merged OCR worker_phase `%` inside sub_parent_a!
        sub_item = next(t for t in body_par_a["tasks"] if t["id"] == str(self.sub_parent_a.Id))
        self.assertEqual(sub_item["source"], "parent_submission")
        self.assertEqual(sub_item["result_ref"]["linked_ocr_job_id"], str(self.linked_ocr_parent_a.Id))
        self.assertEqual(sub_item["result_ref"]["worker_phase"], "recognizing")
        # recognizing OCR pct = 76% -> scaled into stage 1 band (0..34%) = 25.8%
        self.assertAlmostEqual(sub_item["progress_pct"], 25.8, places=1)
        self.assertFalse(sub_item["is_indeterminate"])

        # Cross-portal & cross-parent rejection for Parent A
        self.assertEqual(client.get("/studio/admin/tasks").status_code, 403)
        self.assertEqual(client.get("/studio/tasks?portal=admin").status_code, 403)
        self.assertEqual(client.get(f"/studio/parent/tasks/{self.job_parent_b.Id}").status_code, 404)
        self.assertEqual(client.get(f"/studio/parent/tasks/{self.sub_parent_b.Id}").status_code, 404)
        self.assertEqual(client.get(f"/studio/parent/tasks/{self.job_admin_a.Id}").status_code, 404)
        self.assertEqual(client.post(f"/studio/parent/tasks/{self.job_parent_b.Id}/cancel").status_code, 404)

        # Own retry succeeds for Parent A on failed job
        self.assertEqual(client.post(f"/studio/parent/tasks/{self.job_parent_a.Id}/retry").status_code, 200)

        # 4. Parent B sees ONLY Parent B's 2 tasks
        active_actor["id"] = self.parent_b
        resp_par_b = client.get("/studio/parent/tasks")
        self.assertEqual(resp_par_b.status_code, 200)
        ids_par_b = {t["id"] for t in resp_par_b.json()["tasks"]}
        self.assertEqual(ids_par_b, {str(self.job_parent_b.Id), str(self.sub_parent_b.Id)})

    async def test_direct_call_route_unwraps_query_defaults(self) -> None:
        resp = Response()
        result = await list_global_tasks(
            response=resp,
            actor_id=self.parent_b,
            db=self.db,  # type: ignore[arg-type]
        )
        self.assertEqual(result.portal, "parent")
        self.assertEqual({t.id for t in result.tasks}, {self.job_parent_b.Id, self.sub_parent_b.Id})

    async def test_admin_ocr_job_service_blocks_parent_jobs(self) -> None:
        svc = OcrInferenceJobService(self.db)  # type: ignore[arg-type]
        # Admin OCR status/retry/cancel must reject parent jobs with 404
        with self.assertRaises(HTTPException) as ctx_status:
            await svc.get_job_status_payload(self.linked_ocr_parent_a.Id, admin_only=True)
        self.assertEqual(ctx_status.exception.status_code, 404)

        with self.assertRaises(HTTPException) as ctx_retry:
            await svc.retry_job(self.scan_parent_a.Id, admin_only=True)
        self.assertEqual(ctx_retry.exception.status_code, 404)

        with self.assertRaises(HTTPException) as ctx_cancel:
            await svc.cancel_job(self.linked_ocr_parent_a.Id, admin_only=True)
        self.assertEqual(ctx_cancel.exception.status_code, 404)

        # Book list with admin_only=True excludes parent jobs even if sharing a book_id
        mixed_book_id = self.catalog_book.Id
        stray_parent_job = OcrInferenceJob(
            Id=uuid4(),
            JobKind=JOB_KIND_PARENT_SUBMISSION,
            Status="QUEUED",
            OwnerUserId=self.parent_a,
            BookId=mixed_book_id,
            ImagePath="private/stray.png",
            ImageSha256="6" * 64,
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )
        self.db.add(stray_parent_job)
        admin_book_jobs = await svc.list_book_jobs_payload(mixed_book_id, admin_only=True)
        self.assertTrue(all(item["job_kind"] != JOB_KIND_PARENT_SUBMISSION for item in admin_book_jobs))
        # Also verify serialized OCR job includes worker_phase and numeric progress_pct
        adm_a_payload = await svc.get_job_status_payload(self.ocr_admin_a.Id, admin_only=True)
        self.assertEqual(adm_a_payload["worker_phase"], "recognizing")
        self.assertEqual(adm_a_payload["progress_pct"], 76.0)

    async def test_ocr_duplicate_lookup_isolated_by_owner(self) -> None:
        repo = OcrInferenceJobRepository(self.db)  # type: ignore[arg-type]
        shared_page_id = uuid4()
        job_a = OcrInferenceJob(
            Id=uuid4(),
            JobKind=JOB_KIND_ADMIN_UPLOAD,
            Status="QUEUED",
            OwnerUserId=self.admin_a,
            PageId=shared_page_id,
            ImagePath="books/dup.png",
            ImageSha256="7" * 64,
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )
        self.db.add(job_a)

        same_owner_dup = await repo.find_active_duplicate_job(
            job_kind=JOB_KIND_ADMIN_UPLOAD,
            image_sha256="7" * 64,
            owner_user_id=self.admin_a,
            page_id=shared_page_id,
        )
        self.assertIsNotNone(same_owner_dup)
        self.assertEqual(same_owner_dup.Id, job_a.Id)

        other_owner_dup = await repo.find_active_duplicate_job(
            job_kind=JOB_KIND_ADMIN_UPLOAD,
            image_sha256="7" * 64,
            owner_user_id=self.admin_b,
            page_id=shared_page_id,
        )
        self.assertIsNone(other_owner_dup)

    async def test_mark_inflight_cover_jobs_stale_scopes_by_actor_and_role(self) -> None:
        from contextlib import asynccontextmanager
        from app.repositories.book_assets_repository import BookAssetsRepository

        captured_sql: list[str] = []

        class _CaptureDb:
            @asynccontextmanager
            async def begin_nested(self):
                yield self

            async def execute(self, stmt):
                captured_sql.append(str(stmt))
                return SimpleNamespace(rowcount=1)

        repo = BookAssetsRepository(_CaptureDb())  # type: ignore[arg-type]
        count = await repo.mark_inflight_cover_jobs_stale(
            self.catalog_book.Id,
            actor_role="admin",
            actor_id=self.admin_a,
        )
        self.assertEqual(count, 1)
        self.assertEqual(len(captured_sql), 1)
        self.assertIn("actor_role", captured_sql[0].lower())
        self.assertIn("actor_id", captured_sql[0].lower())

    async def test_batch_book_import_tracks_live_ocr_job_progress(self) -> None:
        ocr1 = OcrInferenceJob(
            Id=uuid4(),
            JobKind=JOB_KIND_ADMIN_UPLOAD,
            Status="SUCCEEDED",
            OwnerUserId=self.admin_a,
            BookId=self.catalog_book.Id,
            ImagePath="books/b1.png",
            ImageSha256="8" * 64,
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )
        ocr2 = OcrInferenceJob(
            Id=uuid4(),
            JobKind=JOB_KIND_ADMIN_UPLOAD,
            Status="RUNNING",
            OwnerUserId=self.admin_a,
            BookId=self.catalog_book.Id,
            ImagePath="books/b2.png",
            ImageSha256="9" * 64,
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )
        batch_job = SmartStudioJob(
            Id=uuid4(),
            JobType="BATCH_BOOK_IMPORT",
            ActorId=self.admin_a,
            ActorRole="admin",
            BookId=self.catalog_book.Id,
            InputHash="b" * 32,
            IdempotencyKey="batch-doc-live",
            AttemptCount=7,  # legacy tracking polls were charged as retries
            MaxAttempts=3,
            Stage="OCR",
            Status="QUEUED",
            Priority=60,
            ProgressCompleted=0,
            ProgressTotal=2,
            ProgressUnit="trang",
            CheckpointsJson={
                "tracking_mode": "remote_ocr_batch",
                "ocr_job_ids": [str(ocr1.Id), str(ocr2.Id)],
            },
            CreatedAt=self.now,
            UpdatedAt=self.now,
        )
        self.db.add_all([ocr1, ocr2, batch_job])

        svc = GlobalTasksService(self.db)  # type: ignore[arg-type]
        feed = await svc.list_tasks(actor_id=self.admin_a, portal="admin")
        batch_item = next(t for t in feed.tasks if t.id == batch_job.Id)
        self.assertEqual(batch_item.status, "RUNNING")
        self.assertEqual(batch_item.progress_completed, 1)
        self.assertEqual(batch_item.progress_total, 2)
        self.assertEqual(batch_item.progress_pct, 50.0)
        self.assertEqual(batch_item.progress_mode, "measured")
        # The batch is an aggregation of child OCR jobs, not an OCR attempt.
        self.assertEqual(batch_item.attempt_count, 0)

        from unittest.mock import AsyncMock, patch
        from app.services.global_tasks_service import _execute_batch_book_import_job

        # Repeated successful polls must not consume the retry budget. Child OCR
        # attempts are separate from the tracker's consecutive execution errors.
        with patch.object(svc, "_resolve_worker_online", new=AsyncMock(return_value=True)):
            for _ in range(8):
                claimed = await svc.claim_next_job(worker_id="tracker")
                self.assertIsNotNone(claimed)
                await _execute_batch_book_import_job(
                    self.db, svc, claimed, claimed.LeaseToken, None, None
                )
                self.assertEqual(claimed.AttemptCount, 0)
                self.assertEqual(claimed.Status, "RETRY_SCHEDULED")
                self.assertEqual(claimed.ProgressCompleted, 1)
                self.assertEqual(claimed.ProgressTotal, 2)

        ocr2.Status = "SUCCEEDED"
        claimed = await svc.claim_next_job(worker_id="tracker")
        await _execute_batch_book_import_job(
            self.db, svc, claimed, claimed.LeaseToken, None, None
        )
        self.assertEqual(claimed.Status, "SUCCEEDED")
        self.assertEqual(claimed.AttemptCount, 0)
        self.assertEqual(claimed.ProgressCompleted, 2)


class UniversalProgressContractTests(unittest.IsolatedAsyncioTestCase):
    def test_admin_workflow_monotonic_two_phase_progress(self) -> None:
        seq = [
            compute_admin_workflow_progress(status="QUEUED", stage="PROOFREADING", completed_chunks=0, total_chunks=2)[0],
            compute_admin_workflow_progress(status="PROOFREADING", stage="PROOFREADING", completed_chunks=0, total_chunks=2)[0],
            compute_admin_workflow_progress(status="PROOFREADING", stage="PROOFREADING", completed_chunks=1, total_chunks=2)[0],
            compute_admin_workflow_progress(status="PROOFREADING", stage="PROOFREADING", completed_chunks=2, total_chunks=2)[0],
            compute_admin_workflow_progress(status="CHILD_SAFETY_SCANNING", stage="CHILD_SAFETY_SCANNING", completed_chunks=0, total_chunks=2)[0],
            compute_admin_workflow_progress(status="CHILD_SAFETY_SCANNING", stage="CHILD_SAFETY_SCANNING", completed_chunks=1, total_chunks=2)[0],
            compute_admin_workflow_progress(status="CHILD_SAFETY_SCANNING", stage="CHILD_SAFETY_SCANNING", completed_chunks=2, total_chunks=2)[0],
            compute_admin_workflow_progress(status="READY_FOR_ADMIN_REVIEW", stage="READY_FOR_ADMIN_REVIEW", completed_chunks=2, total_chunks=2)[0],
        ]
        # Strictly non-decreasing — zero 100% -> 0% drop between Proofreading and Safety!
        for prev, nxt in zip(seq, seq[1:]):
            self.assertLessEqual(prev, nxt, f"Progress dropped from {prev} to {nxt} in {seq}")
        self.assertEqual(seq[0], 5.0)
        self.assertEqual(seq[-1], 100.0)

        # Also verify AdminAiWorkflowService._read populates progress_pct
        now = datetime.now(timezone.utc)
        wf = SimpleNamespace(
            Id=uuid4(),
            PageId=uuid4(),
            BookId=uuid4(),
            PageRevisionId=uuid4(),
            Status="CHILD_SAFETY_SCANNING",
            Stage="CHILD_SAFETY_SCANNING",
            CompletedChunks=1,
            TotalChunks=2,
            Attempts=1,
            ErrorCode=None,
            OriginalOcrHash="a" * 64,
            AdminInputHash="a" * 64,
            ProofreadText="xin chào",
            ProofreadOutputHash="b" * 64,
            CorrectionSuggestions=[],
            UncertainWordIndices=[],
            ProofreadMetadata={},
            SafetyMetadata={},
            CandidateHistory=[],
            SafetyHistory=[],
            ReviewEvents=[],
            CandidateText="xin chào",
            CandidateHash="b" * 64,
            CandidateVersion=1,
            SafetyInputHash=None,
            Suitability=None,
            SafetyStatus="PENDING",
            Findings=[],
            ProviderEvents=[],
            OcrApprovedAt=None,
            FinalApprovedTextHash=None,
            CreatedAt=now,
            UpdatedAt=now,
        )
        dto = AdminAiWorkflowService._read(wf)  # type: ignore[arg-type]
        self.assertEqual(dto.progress_pct, 75.0)

    def test_parent_submission_continuous_three_stage_progress(self) -> None:
        stages = [
            compute_parent_submission_progress(
                workflow_status="CHECKING", ocr_status="PENDING", proofread_status="PENDING", tool_check_status="PENDING", worker_online=False
            )[2],
            compute_parent_submission_progress(
                workflow_status="CHECKING", ocr_status="PENDING", proofread_status="PENDING", tool_check_status="PENDING", linked_ocr_status="RUNNING", linked_ocr_worker_phase="detecting", worker_online=True
            )[2],
            compute_parent_submission_progress(
                workflow_status="CHECKING", ocr_status="COMPLETED", proofread_status="PENDING", tool_check_status="PENDING"
            )[2],
            compute_parent_submission_progress(
                workflow_status="CHECKING", ocr_status="COMPLETED", proofread_status="RUNNING", tool_check_status="PENDING"
            )[2],
            compute_parent_submission_progress(
                workflow_status="CHECKING", ocr_status="COMPLETED", proofread_status="COMPLETED", tool_check_status="PENDING"
            )[2],
            compute_parent_submission_progress(
                workflow_status="CHECKING", ocr_status="COMPLETED", proofread_status="COMPLETED", tool_check_status="RUNNING"
            )[2],
            compute_parent_submission_progress(
                workflow_status="PASSED_READY_TO_ADD", ocr_status="COMPLETED", proofread_status="COMPLETED", tool_check_status="PASSED"
            )[2],
        ]
        for prev, nxt in zip(stages, stages[1:]):
            self.assertLess(prev, nxt, f"Parent progress not increasing: {stages}")
        self.assertEqual(stages[0], 2.0)
        self.assertEqual(stages[-1], 100.0)

        # Also check ParentPrivateBookService._serialize_submission includes progress_pct
        now = datetime.now(timezone.utc)
        book = SimpleNamespace(Id=uuid4(), LifecycleStatus="ACTIVE", ModerationStatus="ACTIVE")
        sub = SimpleNamespace(
            Id=uuid4(),
            BookId=book.Id,
            OwnerParentId=uuid4(),
            BatchId=uuid4(),
            BatchTotalPages=1,
            SourcePageNumber=1,
            TargetPageNumber=1,
            SourceFileName="p.png",
            SourceFormat="PNG",
            ImageWidth=400,
            ImageHeight=600,
            SourceStoragePath="private/p.png",
            SourceType="SELF_AUTHORED",
            SourceNote=None,
            SubmissionVersion=1,
            OptimisticLockVersion=1,
            WorkflowStatus="CHECKING",
            OcrStatus="COMPLETED",
            OcrText="Xin chào",
            OcrErrorCode=None,
            IsImageOnly=False,
            ProofreadStatus="RUNNING",
            ProofreadText=None,
            ProofreadSuggestionsJson=[],
            UncertainWordIndicesJson=[],
            ProofreadErrorCode=None,
            SpellingAcceptedAt=None,
            CandidateText="Xin chào",
            CandidateHash="c" * 64,
            ToolCheckStatus="PENDING",
            ToolCheckSuitability=None,
            ToolCheckScopeJson={},
            ToolCheckFindingsJson=[],
            ToolCheckPolicyBlocked=False,
            ToolCheckWorkflowId=None,
            ToolCheckErrorCode=None,
            ProofreadProviderEventsJson=[],
            ToolCheckProviderEventsJson=[],
            AdminDecision=None,
            AdminDecisionReason=None,
            ApprovedSnapshotHash=None,
            ApprovedSubmissionVersion=None,
            CommittedPageId=None,
            CommittedRevisionId=None,
            CreatedAt=now,
            UpdatedAt=now,
        )
        svc = ParentPrivateBookService(MagicMock())
        dto = svc._serialize_submission(book, sub)  # type: ignore[arg-type]
        self.assertEqual(dto.progress_pct, 52.0)

    def test_studio_ocr_quality_karaoke_and_training_progress(self) -> None:
        # Studio job: measured vs staged
        self.assertEqual(
            compute_studio_job_progress(status="RUNNING", stage="COVER_GEN", completed=3, total=4, unit="bước")[3:],
            (75.0, False, "measured"),
        )
        self.assertEqual(
            compute_studio_job_progress(status="QUEUED", stage="QUEUED", completed=None, total=None)[3:],
            (5.0, False, "staged"),
        )
        self.assertEqual(
            compute_studio_job_progress(status="WAITING_FOR_WORKER", stage="OCR", completed=None, total=None)[3:],
            (2.0, False, "staged"),
        )

        # OCR job phases
        self.assertEqual(compute_ocr_job_progress(status="QUEUED", worker_online=False)[0], 2.0)
        self.assertEqual(compute_ocr_job_progress(status="QUEUED", worker_online=True)[0], 8.0)
        self.assertEqual(compute_ocr_job_progress(status="CLAIMED")[0], 18.0)
        self.assertEqual(compute_ocr_job_progress(status="RUNNING", worker_phase="downloading")[0], 30.0)
        self.assertEqual(compute_ocr_job_progress(status="RUNNING", worker_phase="detecting")[0], 52.0)
        self.assertEqual(compute_ocr_job_progress(status="RUNNING", worker_phase="recognizing")[0], 76.0)
        self.assertEqual(compute_ocr_job_progress(status="RUNNING", worker_phase="postprocessing")[0], 90.0)
        self.assertEqual(compute_ocr_job_progress(status="SUCCEEDED")[0], 100.0)

        # BookQualityScanRead
        now = datetime.now(timezone.utc)
        scan_run = SimpleNamespace(
            Id=uuid4(),
            BookId=uuid4(),
            BookTitleSnapshot="Sách hay",
            TriggerType="MANUAL",
            Scope="BOOK",
            TargetPageId=None,
            Status="RUNNING",
            TotalPages=10,
            CompletedPages=4,
            SkippedPages=0,
            FailedPages=0,
            AICompletedPages=4,
            AIUnavailablePages=0,
            ErrorSummary=None,
            StartedAt=now,
            CompletedAt=None,
            CreatedAt=now,
        )
        scan_dto = BookContentQualityService._scan_read(scan_run)  # type: ignore[arg-type]
        self.assertEqual(scan_dto.progress_pct, 40.0)
        self.assertEqual(compute_quality_scan_progress(status="QUEUED", total_pages=10), 5.0)
        self.assertEqual(compute_quality_scan_progress(status="COMPLETED", total_pages=10), 100.0)

        # Karaoke JobRead & stage mapping
        karaoke_stages = [
            compute_karaoke_job_progress(status="QUEUED", stage="QUEUED"),
            compute_karaoke_job_progress(status="RUNNING", stage="VALIDATING_INPUT"),
            compute_karaoke_job_progress(status="RUNNING", stage="PREPARING_AUDIO"),
            compute_karaoke_job_progress(status="RUNNING", stage="ALIGNING_LYRICS"),
            compute_karaoke_job_progress(status="RUNNING", stage="VALIDATING_RESULT"),
            compute_karaoke_job_progress(status="READY", stage="COMPLETE"),
        ]
        self.assertEqual(karaoke_stages, [8.0, 20.0, 45.0, 75.0, 92.0, 100.0])

        job_ns = SimpleNamespace(
            id=uuid4(),
            song_id=uuid4(),
            draft_version_id=uuid4(),
            base_revision=1,
            mode="VOCAL_TRACK",
            source_kind="DRAFT_AUDIO",
            status="RUNNING",
            stage="ALIGNING_LYRICS",
            input_fingerprint="a" * 64,
            created_at=now,
            updated_at=now,
            finished_at=None,
            applied_at=None,
            applied_revision=None,
            safe_error_code=None,
            retry_policy="SAFE_RETRY",
            quality_flags=[],
            result_payload=None,
            lyrics_hash=None,
            audio_sha256=None,
        )
        state_ns = SimpleNamespace(draft=None, song=SimpleNamespace(revision=1))
        karaoke_dto = KaraokeProcessingService._dto(state_ns, job_ns)
        self.assertEqual(karaoke_dto.progress_pct, 75.0)

        # Viread OCR training job progress
        self.assertEqual(compute_training_job_progress(status="WAITING_FOR_COLAB_WORKER"), 4.0)
        self.assertEqual(
            compute_training_job_progress(
                status="COLAB_RUNNING",
                progress={"completed_steps": 300, "total_steps": 1000},
            ),
            30.0,
        )
        self.assertEqual(compute_training_job_progress(status="SUCCEEDED"), 100.0)

    async def test_local_ocr_scan_job_serialization_includes_progress_and_phase(self) -> None:
        now = datetime.now(timezone.utc)
        job = OcrInferenceJob(
            Id=uuid4(),
            JobKind=JOB_KIND_LOCAL_SCAN,
            Status="RUNNING",
            Priority=10,
            OwnerUserId=uuid4(),
            ImagePath="local-scans/test.jpg",
            ImageSha256="a" * 64,
            ProcessingMeta={"file_name": "scan1.jpg", "worker_phase": "recognizing"},
            CreatedAt=now,
            UpdatedAt=now,
        )
        svc = LocalOcrScanService(MagicMock())
        dto = await svc._serialize_scan_job(job, worker_online=True, request_id="req-1")
        self.assertEqual(dto.worker_phase, "recognizing")
        self.assertEqual(dto.progress_pct, 76.0)


if __name__ == "__main__":
    unittest.main()
