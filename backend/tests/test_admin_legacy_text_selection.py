"""The configured policy may reuse only a current, already-approved text receipt."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from app.models import AdminAiWorkflow
from app.schemas.admin_ai_workflow import AdminAiWorkflowCreate
from app.services.admin_ai_workflow_service import AdminAiWorkflowService


@patch.dict("os.environ", {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "false"})
class LegacyReviewUpgradeTests(IsolatedAsyncioTestCase):
    def setUp(self):
        now = datetime.now(timezone.utc)
        digest = sha256("Trăng".encode()).hexdigest()
        image = "e" * 64
        self.actor, book_id, page_id, revision_id = (uuid4() for _ in range(4))
        self.page = SimpleNamespace(Id=page_id, BookId=book_id, ImagePath="source.png",
                                    LifecycleStatus="ACTIVE", CurrentVerifiedRevisionId=revision_id)
        self.payload = AdminAiWorkflowCreate(
            page_revision_id=revision_id, idempotency_key=uuid4(), draft_text="Trăng",
            words=[dict(word_index=0, line_index=0, text="Trăng", normalized_text="trăng", bbox=[0, 0, 1, 1])],
        )
        common = dict(
            PageId=page_id, BookId=book_id, PageRevisionId=revision_id, ImagePath=self.page.ImagePath,
            SourceImageSha256=image, HasUnsafeImageFlag=False, ImageSafetyStatus="UNASSESSED_NO_VISION_MODEL",
            OriginalOcrHash=digest, CandidateText="Trăng", CandidateHash=digest, CandidateVersion=1,
            ProofreadText="Trăng", ProofreadOutputHash=digest, UncertainWordIndices=[], Findings=[],
            Status="READY_FOR_ADMIN_REVIEW", Stage="READY_FOR_ADMIN_REVIEW",
            CompletedChunks=1, TotalChunks=1, UpdatedAt=now,
        )
        print_hold = dict(content_hash=digest, page_review_status="REVIEW_REQUIRED",
                          page_review_reason="READERS_DISAGREE")
        archived = dict(content_hash=digest, status="PROVISIONAL", suitability="SUITABLE",
                        findings=[], metadata=print_hold, archived_at=now.isoformat())
        self.stale = AdminAiWorkflow(
            **common, Id=uuid4(), InputText="Trăng", AdminInputHash=digest, SafetyStatus="STALE",
            CreatedAt=now - timedelta(days=1), SafetyMetadata=deepcopy(print_hold),
            SafetyHistory=[{**deepcopy(archived), "reason": "DRAFT_EDITED_OUTSIDE_WORKFLOW"}],
            ReviewEvents=[dict(event="WORKFLOW_INVALIDATED_BY_DRAFT_EDIT", created_at=now.isoformat())],
        )
        receipt = dict(status="APPROVED", policy="viread-final-text-1", text_sha256=digest,
                       image_sha256=image, spelling="CORRECT", text_safety="SUITABLE", image_safety="NOT_CHECKED",
                       text_chunks=1, text_model="fixture", context_sha256=sha256(b"").hexdigest())
        self.approved = AdminAiWorkflow(
            **common, Id=uuid4(), InputText="Trang", AdminInputHash=sha256(b"Trang").hexdigest(),
            CreatedAt=now, SafetyStatus="AUTO_CONFIRMED", Suitability="SUITABLE", SafetyInputHash=digest,
            OcrApprovedAt=now, FinalApprovedTextHash=digest,
            SafetyMetadata=dict(content_hash=digest, page_review_status="APPROVED", page_review=receipt,
                                image_safety_status="NOT_CHECKED", chunks_total=1,
                                chunks_completed=1, all_chunks_completed=True),
            SafetyHistory=[
                dict(status="PROVISIONAL", suitability="SUITABLE", findings=[], content_hash="b" * 64,
                     metadata=dict(content_hash="b" * 64)), archived,
            ],
            ReviewEvents=[dict(event="BOOK_LEVEL_SAFETY_RESCAN_QUEUED", created_at=now.isoformat(),
                               reason="Review stored print with corrected text")],
        )
        self.revision = SimpleNamespace(
            Id=revision_id, PageId=page_id, VerifiedText="Trăng", DraftText="Trăng", OriginalOcrText="Trang",
            VerificationStatus="VERIFIED", ProcessingMeta=dict(
                page_review=deepcopy(receipt), source_image_path=self.page.ImagePath, source_image_sha256=image,
                admin_ai_workflow=dict(workflow_id=str(self.approved.Id), safety_status="AUTO_CONFIRMED",
                                       image_safety_status="NOT_CHECKED", candidate_hash=digest,
                                       safety_input_hash=digest, source_image_sha256=image),
            ),
        )
        self.added = []
        self.service = AdminAiWorkflowService(SimpleNamespace(
            commit=AsyncMock(), rollback=AsyncMock(), add=self.added.append,
            refresh=AsyncMock(side_effect=lambda row: setattr(row, "CandidateVersion", 0)),
        ))
        self.service.repo = AsyncMock()
        self.service.repo.by_idempotency.return_value = None
        self.service.repo.by_input_snapshot.return_value = self.stale
        self.service.repo.lock_batch_workflows.return_value = [self.approved, self.stale]
        self.service.repo.current_review_source.return_value = (
            SimpleNamespace(Title="", Author=None), self.page, self.revision,
        )

    async def start(self):
        service = "app.services.admin_ai_workflow_service."
        with (
            patch(service + "AdminOcrService.require_admin", new_callable=AsyncMock),
            patch(service + "AdminOcrService.prepare_ai_correction",
                  return_value=SimpleNamespace(draft_text=self.payload.draft_text,
                                               image_path=self.page.ImagePath, total_chunks=1)),
            patch(service + "AdminOcrRepository.revision", return_value=self.revision),
            patch(service + "AdminOcrRepository.page", return_value=self.page),
            patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow"),
        ):
            return await self.service.start(self.actor, self.page.Id, self.payload)

    async def test_stale_older_input_cannot_trap_a_verified_text_only_edition(self):
        previous = deepcopy((self.stale.SafetyHistory, self.approved.SafetyHistory, self.revision.ProcessingMeta))
        result = await self.start()
        self.assertEqual(result.workflow_id, self.approved.Id)
        self.assertTrue(result.page_review_complete)
        self.assertFalse(result.image_review_required)
        self.assertEqual(self.added, [])
        self.service.db.commit.assert_not_awaited()
        self.assertEqual(previous, (self.stale.SafetyHistory, self.approved.SafetyHistory, self.revision.ProcessingMeta))

    async def test_same_saved_approval_remains_current_only_in_text_mode(self):
        self.approved.AdminInputHash = self.approved.CandidateHash
        self.approved.InputText = self.approved.CandidateText
        self.service.repo.by_input_snapshot.return_value = self.approved
        self.service.repo.lock_batch_workflows.return_value = [self.approved]
        result = await self.start()
        self.assertEqual(result.workflow_id, self.approved.Id)
        self.assertTrue(result.page_review_complete)
        with patch.dict("os.environ", {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"}):
            self.assertIsNone(await self.service._verified_text_review_snapshot(
                self.approved, self.revision, self.approved.CandidateText,
                self.approved.CandidateHash, self.approved.SourceImageSha256,
            ))
            self.assertFalse(await self.service._review_complete(self.approved))
        self.assertEqual(self.added, [])

    async def test_explicit_objections_changed_sources_and_new_decisions_stay_held(self):
        for obj, field, value in (
            (self.stale, "HasUnsafeImageFlag", True),
            (self.stale, "CandidateHash", "c" * 64),
            (self.stale, "SafetyHistory", []),
            (self.stale, "ReviewEvents", [{"event": "WORKFLOW_INVALIDATED_BY_DRAFT_EDIT", "created_at": "later"}]),
            (self.approved, "ReviewEvents", []),
            (self.approved, "ProofreadOutputHash", "c" * 64),
            (self.approved, "Findings", [{"category": "CHECK_CONTENT"}]),
            (self.approved, "SourceImageSha256", "c" * 64),
            (self.approved, "SafetyInputHash", "c" * 64),
            (self.approved, "ImageSafetyStatus", "ADMIN_FLAGGED_UNSAFE"),
            (self.revision, "VerifiedText", "Trang"),
        ):
            with self.subTest(field=field), patch.object(obj, field, value):
                self.assertEqual((await self.start()).workflow_id, self.stale.Id)
        for record in (self.stale.SafetyMetadata, self.stale.SafetyHistory[0]["metadata"],
                       self.approved.SafetyHistory[-1]["metadata"]):
            for change in (
                {"full_page_review_attempted": True}, {"page_review_reason": "CHECK_IMAGE"},
                {"page_review_reason": "CHECK_CONTENT"}, {"page_review_reason": "CHECK_SPELLING"},
                {"page_review_reason": "CONTENT_CONFLICT"}, {"reason": "CHECK_IMAGE"},
                {"content_hash": "d" * 64}, {"findings": [{"category": "CHECK_CONTENT"}]},
            ):
                with self.subTest(change=change), patch.dict(record, change):
                    self.assertEqual((await self.start()).workflow_id, self.stale.Id)
        self.assertEqual(self.added, [])

    async def test_a_sibling_veto_or_in_flight_job_cannot_be_superseded(self):
        for status, code in (("FAILED", "PROVIDER_SAFETY_HOLD"), ("QUEUED", None)):
            other = AdminAiWorkflow(Id=uuid4(), CreatedAt=datetime.now(timezone.utc), Status=status,
                                    ErrorCode=code, HasUnsafeImageFlag=False, SafetyHistory=[])
            self.service.repo.lock_batch_workflows.return_value = [other, self.approved, self.stale]
            with self.subTest(status=status):
                self.assertEqual((await self.start()).workflow_id, self.stale.Id)
        self.assertEqual(self.added, [])

    async def test_a_sibling_original_ocr_warning_survives_a_changed_text_hash(self):
        earlier = AdminAiWorkflow(
            Id=uuid4(), CreatedAt=self.stale.CreatedAt, Status="FAILED", HasUnsafeImageFlag=False,
            SafetyHistory=[dict(reason="PROOFREADING_CHANGED_CONTENT_HASH", suitability="NOT_RECOMMENDED",
                                findings=[{"category": "CHECK_CONTENT"}], metadata={"content_hash": "a" * 64})],
        )
        self.service.repo.lock_batch_workflows.return_value = [self.approved, self.stale, earlier]
        self.assertEqual((await self.start()).workflow_id, self.stale.Id)
        self.assertEqual(self.added, [])
