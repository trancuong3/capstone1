from __future__ import annotations

import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from fastapi import HTTPException

from sqlalchemy import select
from sqlalchemy.dialects import postgresql

from app.models import Book
from app.repositories.book_repository import CatalogRepository
from app.services.admin_ai_workflow_service import AdminAiWorkflowService
from app.schemas.book_content_quality import BookQualityBookDecisionRequest
from app.services.book_content_quality_service import BookContentQualityService


def _run_async(coroutine):
    # The decision fake awaits only immediately-completing coroutines. Driving
    # it directly avoids a Windows Proactor socketpair dependency in unit tests.
    try:
        coroutine.send(None)
    except StopIteration as result:
        return result.value
    raise AssertionError("Decision fake unexpectedly yielded to an event loop")


def _row(page_number: int, *, finding: dict | None = None, suitability: str = "SUITABLE"):
    page_id = uuid4()
    revision_id = uuid4()
    workflow = SimpleNamespace(
        Id=uuid4(),
        PageId=page_id,
        PageRevisionId=revision_id,
        Status="READY_FOR_ADMIN_REVIEW",
        ImageSafetyStatus="UNASSESSED_NO_VISION_MODEL",
        SafetyStatus="PROVISIONAL",
        CandidateHash=AdminAiWorkflowService._hash(f"candidate-{page_number}"),
        CandidateText=f"candidate-{page_number}",
        SafetyInputHash=AdminAiWorkflowService._hash(f"candidate-{page_number}"),
        Suitability=suitability,
        Findings=[finding] if finding else [],
        ProofreadText=f"candidate-{page_number}",
        CorrectionSuggestions=[],
        OcrApprovedAt=None,
        OcrApprovedBy=None,
        FinalApprovedTextHash=None,
        SafetyConfirmedAt=None,
        SafetyConfirmedBy=None,
        ReviewEvents=[],
    )
    page = SimpleNamespace(
        Id=page_id,
        PageNumber=page_number,
        LifecycleStatus="ACTIVE",
        CurrentVerifiedRevisionId=revision_id,
    )
    revision = SimpleNamespace(
        Id=revision_id,
        VerificationStatus="VERIFIED",
        ContentHash=f"revision-{page_number}",
        VerifiedText=f"candidate-{page_number}",
        VerifiedBy=uuid4(),
        VerifiedAt=datetime.now(timezone.utc),
        ProcessingMeta={},
    )
    from tests.page_review_fixtures import bind_reviewed_fixture
    bind_reviewed_fixture(SimpleNamespace(Title="", Author=None), page, revision, workflow, revision.VerifiedBy)
    return page, revision, workflow, f"findings-{page_number}", f"metadata-{page_number}"


class _DecisionRepository:
    def __init__(self, row, *, include_rights: bool = True):
        self.row = row
        self.rows = [row]
        self.decisions = []
        self.book_row = SimpleNamespace(
            Id=uuid4(), Title="Sách Mẫu", Author="Tác giả Mẫu", LifecycleStatus="DRAFT"
        )
        from tests.page_review_fixtures import bind_reviewed_fixture
        page, revision, workflow, *_ = row
        if workflow is not None:
            bind_reviewed_fixture(self.book_row, page, revision, workflow, revision.VerifiedBy)
        self.rights_row = (
            SimpleNamespace(
                Id=uuid4(),
                BookId=self.book_row.Id,
                PageId=None,
                Scope="BOOK",
                Status="RIGHTS_REVIEWED",
                SourceDescription="Nguồn thư viện giáo dục mở",
                AuthorOrRightsHolder="Tác giả Mẫu",
                UsageBasis="OPEN_LICENSE",
                EvidenceUrlOrRef="https://open.example.org/license",
                Notes="Đã rà soát hồ sơ quyền sử dụng.",
                Version=1,
                ContentFingerprint=None,
                ReviewedBy=uuid4(),
                ReviewedByNameSnapshot="Admin test",
                ReviewedAt=datetime.now(timezone.utc),
            )
            if include_rights
            else None
        )
        self.committed = False
        self.commit_count = 0

    async def get_rights_evidence(self, _book_id, *, page_id=None, lock=False):
        return self.rights_row if page_id is None else None

    async def role(self, _actor_id):
        return "admin"

    async def book(self, _book_id, *, lock=False):
        return self.book_row

    async def book_assessment_rows(self, _book_id, *, lock=False):
        return self.rows

    async def book_decisions(self, _book_id):
        return list(self.decisions)

    async def profile_name(self, _actor_id):
        return "Admin test"

    async def add_book_decision(self, *, actor_id, book_id, action, metadata, request_id):
        event = SimpleNamespace(
            Id=uuid4(),
            ActorId=actor_id,
            ResourceId=book_id,
            Action=action,
            Metadata=metadata,
            RequestId=request_id,
            CreatedAt=datetime.now(timezone.utc),
        )
        self.decisions.append(event)
        return event

    async def commit(self):
        self.committed = True
        self.commit_count += 1

    async def rollback(self):
        return None


class BookQualityAssessmentTests(unittest.TestCase):
    def test_contradictory_live_decision_blocks_an_otherwise_complete_admin_receipt(self):
        from app.services.ocr_ai.page_review import admin_page_review

        _, revision, workflow, *_ = _row(1)
        complete = {
            **workflow.SafetyMetadata, "page_review_status": "APPROVED",
            "image_safety_status": "AI_CONFIRMED_SAFE",
        }
        workflow.SafetyMetadata = complete
        self.assertIsNotNone(admin_page_review(workflow, revision, context="", require_persisted=True))
        for change in (
            {"page_review_status": "REVIEW_REQUIRED"}, {"image_safety_status": "UNASSESSED_NO_VISION_MODEL"},
            {"page_review_status": None}, {"image_safety_status": None}, {"all_chunks_completed": False},
            {"chunks_completed": 0}, {"content_hash": "f" * 64},
        ):
            with self.subTest(change=change):
                workflow.SafetyMetadata = {**complete, **change}
                self.assertIsNone(admin_page_review(workflow, revision, context="", require_persisted=True))

    def _review_hold(self, reason="CHECK_IMAGE"):
        row = _row(1)
        repository = _DecisionRepository(row)
        repository.db = repository
        workflow = row[2]
        workflow.SafetyHistory = []
        workflow.SafetyMetadata = {
            "content_hash": workflow.CandidateHash,
            "page_review_status": "REVIEW_REQUIRED",
            "page_review_reason": reason,
            "page_review_context_sha256": AdminAiWorkflowService._hash("Sách Mẫu\nTác giả Mẫu"),
        }
        workflow.OcrApprovedAt = workflow.OcrApprovedBy = None
        workflow.FinalApprovedTextHash = None
        return repository, workflow

    def test_refreshing_quality_never_retries_an_unchanged_page_verdict(self):
        for reason in ("CHECK_IMAGE", "CHECK_SPELLING", "CHECK_CONTENT", "READERS_DISAGREE"):
            with self.subTest(reason=reason):
                repo, workflow = self._review_hold(reason)
                with patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow"):
                    _run_async(BookContentQualityService(repo)._ensure_page_ai_workflows(
                        uuid4(), repo.book_row.Id,
                    ))
                self.assertEqual(workflow.Status, "READY_FOR_ADMIN_REVIEW")
                self.assertEqual(workflow.SafetyStatus, "PROVISIONAL")
                self.assertEqual(workflow.SafetyHistory, [])
                self.assertEqual(workflow.SafetyMetadata["page_review_reason"], reason)

    @patch.dict("os.environ", {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "false"})
    def test_whole_book_rescan_requeues_old_print_only_holds_for_the_current_revision(self):
        for legacy, eligible in [("READERS_DISAGREE", True), ("CHECK_FRAMING", True),
                                 ("CHECK_CONTENT", False), ("CHECK_IMAGE", False), ("CHECK_SPELLING", False)]:
            with self.subTest(legacy=legacy):
                repo, row = self._review_hold(legacy)
                row.ErrorCode = None
                row.UncertainWordIndices = []
                row.Stage = row.Status
                row.CandidateVersion = 1
                row.SafetyMetadata["readers_rechecked"] = True
                with patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow"):
                    _run_async(BookContentQualityService(repo).decide_book(
                        uuid4(), repo.book_row.Id,
                        BookQualityBookDecisionRequest(decision="REQUEST_RESCAN", reason="Kiểm tra lại sách."),
                    ))
                self.assertEqual(row.Status, "QUEUED" if eligible else "READY_FOR_ADMIN_REVIEW")
                self.assertEqual(len(row.SafetyHistory), int(eligible))
                if eligible:
                    self.assertEqual(row.Stage, "CHILD_SAFETY_SCANNING")
                    self.assertEqual(row.SafetyHistory[-1]["metadata"]["page_review_reason"], legacy)
                    self.assertIsNone(row.SafetyInputHash)

    def test_whole_book_rescan_retries_outage_but_preserves_review_and_human_holds(self):
        repo, held = self._review_hold("CHECK_CONTENT")
        blocked, retry = _row(2), _row(3)
        repo.rows.extend((blocked, retry))
        for workflow in (blocked[2], retry[2]):
            workflow.SafetyHistory = []
            workflow.SafetyMetadata = {}
        blocked[2].HasUnsafeImageFlag = True
        retry[2].Status = "FAILED"
        retry[2].Stage = "CHILD_SAFETY_SCANNING"
        retry[2].ErrorCode = "PROVIDER_TIMEOUT"
        with patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow"):
            _run_async(BookContentQualityService(repo).decide_book(
                uuid4(), repo.book_row.Id,
                BookQualityBookDecisionRequest(decision="REQUEST_RESCAN", reason="Kiểm tra lại sách."),
            ))
        self.assertEqual(retry[2].Status, "QUEUED")
        self.assertEqual(held.Status, "READY_FOR_ADMIN_REVIEW")
        self.assertEqual(blocked[2].Status, "READY_FOR_ADMIN_REVIEW")
        self.assertEqual(held.SafetyHistory, [])

    def test_fixing_metadata_can_recheck_spelling_but_never_clears_image_hold(self):
        for reason, expected in (("CHECK_SPELLING", "QUEUED"), ("CHECK_IMAGE", "READY_FOR_ADMIN_REVIEW")):
            with self.subTest(reason=reason):
                repo, workflow = self._review_hold(reason)
                repo.book_row.Title = "Tên sách đã sửa"
                with patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow"):
                    _run_async(BookContentQualityService(repo)._ensure_page_ai_workflows(
                        uuid4(), repo.book_row.Id,
                    ))
                self.assertEqual(workflow.Status, expected)

    def test_review_worker_binds_a_hold_to_the_title_and_author_without_copying_them(self):
        from app.jobs.admin_ai_workflow_worker import _review_metadata
        from app.services.ocr_ai.page_review import PageDecision

        _, workflow = self._review_hold()
        context = "Vườn nhỏ\nTác giả Mẫu"
        recorded = _review_metadata(workflow, {
            "image_sha256": workflow.SourceImageSha256, "image_path": workflow.ImagePath,
            "book_context": context,
        }, PageDecision("REVIEW_REQUIRED", "CHECK_SPELLING"))
        self.assertEqual(recorded.get("page_review_context_sha256"), AdminAiWorkflowService._hash(context))
        self.assertNotIn(context, str(recorded))

    def test_editing_ocr_cannot_clear_an_image_decision_or_restore_an_earlier_held_text(self):
        from unittest.mock import AsyncMock
        from app.schemas.admin_ai_workflow import AdminAiCandidateUpdate

        for historical in (False, True):
            with self.subTest(historical=historical):
                repo, workflow = self._review_hold("CHECK_CONTENT" if historical else "CHECK_IMAGE")
                workflow.CandidateVersion = 2
                workflow.CandidateHistory = []
                if historical:
                    workflow.SafetyHistory = [{"metadata": workflow.SafetyMetadata}]
                    workflow.SafetyMetadata = {}
                    workflow.CandidateText = "Bé đọc sách."
                    workflow.CandidateHash = AdminAiWorkflowService._hash(workflow.CandidateText)
                service = AdminAiWorkflowService(repo)
                service.repo.get = AsyncMock(return_value=workflow)
                repo.refresh = AsyncMock()
                service._response = AsyncMock()
                with (
                    patch("app.services.admin_ai_workflow_service.AdminOcrService.require_admin", new_callable=AsyncMock),
                    patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow"),
                    self.assertRaises(HTTPException) as raised,
                ):
                    _run_async(service.update_candidate(uuid4(), workflow.PageId, workflow.Id, AdminAiCandidateUpdate(
                        expected_candidate_version=2, candidate_text="candidate-1" if historical else "Bé đọc sách.",
                    )))
                self.assertEqual(raised.exception.status_code, 409)
                self.assertFalse(repo.committed)
                self.assertEqual(workflow.CandidateVersion, 2)

    def test_a_corrected_ocr_proposal_still_queues_the_entire_new_check(self):
        from unittest.mock import AsyncMock
        from app.schemas.admin_ai_workflow import AdminAiCandidateUpdate

        repo, workflow = self._review_hold("PRINT_DIFFERS")
        workflow.CandidateVersion = 2
        workflow.CandidateHistory = []
        service = AdminAiWorkflowService(repo)
        service.repo.get = AsyncMock(return_value=workflow)
        repo.refresh = AsyncMock()
        service._response = AsyncMock()
        with (
            patch("app.services.admin_ai_workflow_service.AdminOcrService.require_admin", new_callable=AsyncMock),
            patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow") as schedule,
        ):
            _run_async(service.update_candidate(uuid4(), workflow.PageId, workflow.Id, AdminAiCandidateUpdate(
                expected_candidate_version=2, candidate_text="Bé đọc sách.",
            )))
        self.assertEqual(workflow.Status, "QUEUED")
        self.assertEqual(workflow.Stage, "CHILD_SAFETY_SCANNING")
        self.assertIsNone(workflow.SafetyInputHash)
        self.assertIsNone(workflow.OcrApprovedAt)
        self.assertEqual(len(workflow.SafetyHistory), 1)
        schedule.assert_called_once()

    def test_book_scan_queues_existing_durable_ai_workflow_for_verified_page(self):
        page_id = uuid4()
        revision_id = uuid4()
        book_id = uuid4()
        page = SimpleNamespace(
            Id=page_id,
            PageNumber=3,
            LifecycleStatus="ACTIVE",
            CurrentVerifiedRevisionId=revision_id,
        )
        revision = SimpleNamespace(
            Id=revision_id,
            VerificationStatus="VERIFIED",
            VerifiedText="bé",
        )
        repository = SimpleNamespace(
            db=object(),
            book_assessment_rows=lambda *_args, **_kwargs: None,
        )

        async def assessment_rows(*_args, **_kwargs):
            return [(page, revision, None, None, None, None)]

        from unittest.mock import AsyncMock
        repository.book = AsyncMock(return_value=SimpleNamespace(Id=book_id, Title="Mẫu", Author=None))
        repository.book_assessment_rows = assessment_rows
        words = [
            SimpleNamespace(
                WordIndex=0,
                LineIndex=0,
                Text="bé",
                NormalizedText="bé",
                BoundingBox=[0.1, 0.1, 0.2, 0.2],
                OCRConfidence=0.9,
            )
        ]
        created = []

        class FakeOcrRepository:
            def __init__(self, _db):
                pass

            async def words(self, _revision_id):
                return words

        class FakeWorkflowRepository:
            def __init__(self, _db):
                pass

            async def by_input_snapshot(self, *_args):
                return None

        async def fake_start(_service, actor_id, target_page_id, payload):
            created.append((actor_id, target_page_id, payload))

        with (
            patch(
                "app.services.book_content_quality_service.AdminOcrRepository",
                FakeOcrRepository,
            ),
            patch(
                "app.services.book_content_quality_service.AdminAiWorkflowRepository",
                FakeWorkflowRepository,
            ),
            patch.object(AdminAiWorkflowService, "__init__", return_value=None),
            patch.object(AdminAiWorkflowService, "start", fake_start),
        ):
            _run_async(
                BookContentQualityService(repository)._ensure_page_ai_workflows(
                    uuid4(), book_id
                )
            )

        self.assertEqual(len(created), 1)
        self.assertEqual(created[0][1], page_id)
        self.assertEqual(created[0][2].draft_text, "bé")
        self.assertEqual(created[0][2].page_revision_id, revision_id)

    def test_assessment_aggregates_all_pages_without_history_page_limit(self):
        rows = [_row(number) for number in range(1, 251)]
        rights = SimpleNamespace(
            Id=uuid4(),
            Scope="BOOK",
            Status="RIGHTS_REVIEWED",
            SourceDescription="Nguồn mở",
            UsageBasis="OPEN_LICENSE",
            EvidenceUrlOrRef="https://example.org/rights",
            Version=1,
            ContentFingerprint=None,
        )

        assessment_without_rights = BookContentQualityService._assessment(rows, [])
        self.assertEqual(assessment_without_rights.status, "READY_FOR_CHILDREN")
        self.assertEqual(assessment_without_rights.copyright_status, "UNASSESSED")
        self.assertNotIn("RIGHTS_UNASSESSED", assessment_without_rights.blockers)

        assessment = BookContentQualityService._assessment(
            rows, [], rights_evidence=rights
        )

        self.assertEqual(assessment.page_count, 250)
        self.assertEqual(assessment.ocr_completed_pages, 250)
        self.assertEqual(assessment.proofreading_completed_pages, 250)
        self.assertEqual(assessment.child_safety_completed_pages, 250)
        self.assertEqual(assessment.processing_pages, 0)
        self.assertEqual(assessment.failed_pages, 0)
        self.assertEqual(assessment.stale_pages, 0)
        self.assertEqual(assessment.proofreading_status, "COMPLETED")
        self.assertEqual(assessment.child_safety_status, "COMPLETED")
        self.assertEqual(assessment.status, "READY_FOR_CHILDREN")
        self.assertEqual(assessment.copyright_status, "RIGHTS_REVIEWED")
        self.assertNotIn("RIGHTS_UNASSESSED", assessment.blockers)

    def test_safety_findings_are_grouped_and_high_blocks_child_approval(self):
        evidence = {
            "category": "VIOLENCE",
            "severity": "HIGH",
            "evidence_text": "câu trích dẫn thật",
            "explanation": "Mô tả bạo lực.",
            "recommendation": "Admin kiểm tra.",
        }
        rows = [_row(1, finding=evidence), _row(2, finding=evidence)]

        assessment = BookContentQualityService._assessment(rows, [])

        self.assertEqual(assessment.status, "REJECTED_FOR_CHILDREN")
        self.assertEqual(assessment.finding_count, 2)
        self.assertEqual(assessment.high_finding_count, 2)
        self.assertEqual(len(assessment.finding_groups), 1)
        self.assertEqual(assessment.finding_groups[0]["page_count"], 2)
        self.assertEqual(len(assessment.finding_groups[0]["examples"]), 2)

    def test_auto_publication_is_disabled_and_never_publishes_without_admin_decision(self):
        row = _row(1)
        repository = _DecisionRepository(row)
        service = BookContentQualityService(repository)

        published = _run_async(
            service.auto_publish_if_eligible(repository.book_row.Id)
        )

        self.assertFalse(published)
        self.assertFalse(repository.committed)
        self.assertEqual(repository.book_row.LifecycleStatus, "DRAFT")
        self.assertEqual(row[2].SafetyStatus, "PROVISIONAL")
        self.assertEqual(repository.decisions, [])

    def test_auto_publication_stays_disabled_even_when_proofread_matches_verified(self):
        row = _row(1)
        row[2].CorrectionSuggestions = [
            {"original": "ocr", "proposed": "candidate", "decision": "PENDING_ADMIN"}
        ]
        repository = _DecisionRepository(row)

        published = _run_async(
            BookContentQualityService(repository).auto_publish_if_eligible(
                repository.book_row.Id
            )
        )

        self.assertFalse(published)
        self.assertFalse(repository.committed)
        self.assertEqual(repository.book_row.LifecycleStatus, "DRAFT")

    def test_auto_publication_fails_closed_for_findings_review_and_pending_proofread(self):
        finding = {"category": "VIOLENCE", "severity": "LOW", "evidence_text": "evidence"}
        for row in (
            _row(1, finding=finding),
            _row(1, suitability="REVIEW_REQUIRED"),
        ):
            repository = _DecisionRepository(row)
            published = _run_async(
                BookContentQualityService(repository).auto_publish_if_eligible(
                    repository.book_row.Id
                )
            )
            self.assertFalse(published)
            self.assertFalse(repository.committed)
            self.assertEqual(row[2].SafetyStatus, "PROVISIONAL")

        changed = _row(1)
        changed[2].ProofreadText = "unverified proofread text"
        repository = _DecisionRepository(changed)
        published = _run_async(
            BookContentQualityService(repository).auto_publish_if_eligible(
                repository.book_row.Id
            )
        )
        self.assertFalse(published)
        self.assertFalse(repository.committed)

        unverified = _row(1)
        unverified[1].VerifiedBy = None
        repository = _DecisionRepository(unverified)
        published = _run_async(
            BookContentQualityService(repository).auto_publish_if_eligible(
                repository.book_row.Id
            )
        )
        self.assertFalse(published)
        self.assertFalse(repository.committed)

    def test_admin_cannot_approve_a_book_with_unresolved_safety_findings(self):
        row = _row(
            1,
            finding={
                "category": "VIOLENCE",
                "severity": "MEDIUM",
                "evidence_text": "câu trích dẫn thật",
            },
        )
        repository = _DecisionRepository(row)
        service = BookContentQualityService(repository)

        with self.assertRaises(HTTPException) as raised:
            _run_async(
                service.decide_book(
                    uuid4(),
                    repository.book_row.Id,
                    BookQualityBookDecisionRequest(
                        decision="APPROVE",
                        reason="Đã xem nội dung.",
                    ),
                )
            )

        self.assertEqual(raised.exception.status_code, 409)
        self.assertIn("chưa qua đủ kiểm tra", raised.exception.detail)
        self.assertFalse(repository.committed)

    def test_missing_workflow_is_processing_not_declared_safe_or_failed(self):
        page, revision, *_ = _row(1)
        rows = [(page, revision, None, None, None)]

        assessment = BookContentQualityService._assessment(rows, [])

        self.assertEqual(assessment.status, "PROCESSING")
        self.assertEqual(assessment.child_safety_status, "PROCESSING")
        self.assertEqual(assessment.proofreading_completed_pages, 0)
        self.assertEqual(assessment.child_safety_completed_pages, 0)
        self.assertEqual(assessment.processing_pages, 0)
        self.assertEqual(assessment.failed_pages, 0)
        self.assertEqual(assessment.finding_count, 0)
        self.assertFalse(assessment.rights_confirmed)

    def test_assessment_hash_changes_when_page_or_scan_fingerprint_changes(self):
        row = _row(1)
        original = BookContentQualityService._assessment([row], []).assessment_hash
        changed_fingerprint = (*row[:3], "new-findings-fingerprint", row[4])
        changed_content = (
            row[0],
            SimpleNamespace(**{**row[1].__dict__, "ContentHash": "changed"}),
            *row[2:],
        )

        self.assertNotEqual(
            original,
            BookContentQualityService._assessment([changed_fingerprint], []).assessment_hash,
        )
        self.assertNotEqual(
            original,
            BookContentQualityService._assessment([changed_content], []).assessment_hash,
        )

    def test_prior_book_approval_becomes_stale_when_assessment_hash_changes(self):
        row = _row(1)
        prior = BookContentQualityService._assessment([row], [])
        decision = SimpleNamespace(
            Id=uuid4(),
            Action="book.children.approved",
            Metadata={"assessment_hash": prior.assessment_hash, "rights_confirmed": True},
            CreatedAt=datetime.now(timezone.utc),
            ActorId=uuid4(),
        )
        new_revision_id = uuid4()
        changed_page = SimpleNamespace(
            **{**row[0].__dict__, "CurrentVerifiedRevisionId": new_revision_id}
        )
        changed = (
            changed_page,
            SimpleNamespace(
                **{
                    **row[1].__dict__,
                    "Id": new_revision_id,
                    "ContentHash": "new-content-hash",
                }
            ),
            *row[2:],
        )

        assessment = BookContentQualityService._assessment([changed], [decision])

        self.assertEqual(assessment.status, "STALE")
        self.assertIn("BOOK_APPROVAL_STALE", assessment.blockers)

    def test_public_book_gate_allows_verified_pages_and_blocks_explicit_rejection(self):
        statement = select(Book.Id).where(CatalogRepository.eligible_book())
        compiled_query = statement.compile(dialect=postgresql.dialect())
        compiled = str(compiled_query)
        parameters = compiled_query.params

        self.assertIn("auditlogs", compiled)
        self.assertIn("book.children.rejected", parameters.values())
        self.assertNotIn("book.children.approved", parameters.values())
        self.assertIn("adminaiworkflows.finalapprovedtexthash", compiled)
        self.assertIn("adminaiworkflows.safetyconfirmedat", compiled)
        self.assertNotIn("rights_confirmed", parameters.values())

    def test_book_approval_uses_current_verified_revision_without_per_page_reapproval(self):
        row = _row(1)
        _, revision, workflow, *_ = row
        repository = _DecisionRepository(row)
        actor_id = uuid4()
        service = BookContentQualityService(repository)

        result = _run_async(
            service.decide_book(
                actor_id,
                repository.book_row.Id,
                BookQualityBookDecisionRequest(
                    decision="APPROVE",
                    reason="Kết quả AI đã được xem ở cấp sách.",
                ),
            )
        )

        self.assertEqual(result.assessment.status, "APPROVED_BY_ADMIN")
        self.assertTrue(repository.committed)
        self.assertIsNotNone(workflow.OcrApprovedAt)
        self.assertEqual(revision.ProcessingMeta["admin_ai_workflow"]["candidate_hash"], workflow.CandidateHash)

    def test_book_approval_reports_page_when_proofread_candidate_is_not_saved_as_verified_revision(self):
        row = _row(7)
        row[1].VerifiedText = "old verified text"
        repository = _DecisionRepository(row)
        service = BookContentQualityService(repository)

        with self.assertRaises(HTTPException) as raised:
            _run_async(
                service.decide_book(
                    uuid4(),
                    repository.book_row.Id,
                    BookQualityBookDecisionRequest(
                        decision="APPROVE",
                        reason="Đã xem.",
                    ),
                )
            )

        self.assertEqual(raised.exception.status_code, 409)
        self.assertIn("trang 7", raised.exception.detail)
        self.assertIn("Candidate khác OCR VERIFIED", raised.exception.detail)

    def test_book_approval_confirms_safety_and_writes_audited_decision(self):
        row = _row(1)
        page, revision, workflow, *_ = row
        actor_id = uuid4()
        repository = _DecisionRepository(row)
        service = BookContentQualityService(repository)

        result = _run_async(
            service.decide_book(
                actor_id,
                repository.book_row.Id,
                BookQualityBookDecisionRequest(
                    decision="APPROVE",
                    reason="Đã xem kết quả Child Safety ở cấp sách.",
                ),
            )
        )

        self.assertTrue(repository.committed)
        self.assertEqual(repository.book_row.LifecycleStatus, "ACTIVE")
        self.assertEqual(workflow.SafetyStatus, "CONFIRMED")
        self.assertEqual(result.assessment.status, "APPROVED_BY_ADMIN")
        self.assertTrue(result.assessment.rights_confirmed)
        self.assertTrue(repository.decisions[0].Metadata["rights_confirmed"])
        self.assertEqual(repository.decisions[0].Metadata["rights_evidence_version"], 1)
        self.assertEqual(repository.decisions[0].Action, "book.children.approved")
        self.assertTrue(repository.decisions[0].Metadata["page_snapshot"])
        self.assertEqual(result.assessment.admin_approved_by_name, "Admin test")

    def test_repeating_the_same_book_approval_is_idempotent(self):
        row = _row(1)
        _, revision, workflow, *_ = row
        actor_id = uuid4()
        repository = _DecisionRepository(row)
        service = BookContentQualityService(repository)
        payload = BookQualityBookDecisionRequest(
            decision="APPROVE",
            reason="Đã xem kết quả Child Safety.",
        )

        first = _run_async(
            service.decide_book(actor_id, repository.book_row.Id, payload)
        )
        second = _run_async(
            service.decide_book(actor_id, repository.book_row.Id, payload)
        )

        self.assertEqual(first.assessment.status, "APPROVED_BY_ADMIN")
        self.assertEqual(second.assessment.status, "APPROVED_BY_ADMIN")
        self.assertEqual(repository.commit_count, 1)
        self.assertEqual(len(repository.decisions), 1)

    def test_retire_page_allows_stuck_processing_and_clears_stale_findings_and_workflows(self):
        from unittest.mock import AsyncMock, MagicMock
        from app.services.admin_ocr_service import AdminOcrService

        book_id = uuid4()
        page_id = uuid4()
        actor_id = uuid4()
        executed_sql: list[str] = []

        async def _fake_execute(stmt, _params=None):
            executed_sql.append(str(stmt))
            return MagicMock()

        fake_db = MagicMock()
        fake_db.execute = AsyncMock(side_effect=_fake_execute)
        fake_db.commit = AsyncMock()
        fake_db.rollback = AsyncMock()
        fake_db.refresh = AsyncMock()
        del fake_db.begin_nested  # exercise direct execute path

        page_obj = SimpleNamespace(
            Id=page_id,
            BookId=book_id,
            PageNumber=11,
            LifecycleStatus="PROCESSING",
        )
        book_obj = SimpleNamespace(Id=book_id, LifecycleStatus="ACTIVE")

        svc = AdminOcrService(fake_db)
        svc.require_admin = AsyncMock()
        svc.repo = MagicMock()
        svc.repo.page = AsyncMock(return_value=page_obj)
        svc.repo.book = AsyncMock(return_value=book_obj)
        svc.repo.set_page_lifecycle_status = MagicMock(
            side_effect=lambda p, st: setattr(p, "LifecycleStatus", st)
        )
        svc.repo.flush = AsyncMock()
        svc._renumber_active_pages = AsyncMock(return_value=False)

        result = _run_async(svc.retire_page(actor_id, page_id))

        self.assertEqual(result.lifecycle_status, "RETIRED")
        self.assertEqual(page_obj.LifecycleStatus, "RETIRED")
        self.assertTrue(any("bookqualityfindings" in s and "STALE" in s for s in executed_sql))
        self.assertTrue(any("adminaiworkflows" in s and "CANCELLED" in s for s in executed_sql))

    def test_retired_bad_page_excluded_from_assessment_and_book_becomes_ready(self):
        clean_page = _row(1)
        retired_bad_page = _row(2)
        retired_bad_page[0].LifecycleStatus = "RETIRED"
        retired_bad_page[2].Suitability = "NOT_RECOMMENDED"
        retired_bad_page[2].Findings = [{"severity": "HIGH", "category": "VIOLENCE"}]
        rights = SimpleNamespace(
            Id=uuid4(),
            Scope="BOOK",
            Status="RIGHTS_REVIEWED",
            SourceDescription="Nguồn mở",
            UsageBasis="OPEN_LICENSE",
            EvidenceUrlOrRef="https://example.org/rights",
            Version=1,
            ContentFingerprint=None,
        )
        assessment = BookContentQualityService._assessment(
            [clean_page, retired_bad_page],
            [],
            rights_evidence=rights,
        )
        self.assertEqual(assessment.page_count, 1)
        self.assertEqual(assessment.finding_count, 0)
        self.assertEqual(assessment.high_finding_count, 0)
        self.assertEqual(assessment.status, "READY_FOR_CHILDREN")


if __name__ == "__main__":
    unittest.main()
