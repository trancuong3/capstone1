"""Regression checks for child-facing page and cover approvals. Synthetic data only."""
import hashlib
import os
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

from fastapi import HTTPException

from app.services.ocr_ai import artwork_review as covers
from app.services.ocr_ai import page_review as pages
from app.services.ocr_ai.review_mode import (
    FINAL_TEXT_POLICY, UPLOADED_COVER_POLICY, complete_review_scope, final_text_only,
)
from tests.test_page_review import TEXT, clean_text, fixture, inspector
from test_book_quality_assessment import _row


class MandatoryVisualReviewTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.image = fixture()
        self.sha = hashlib.sha256(self.image).hexdigest()
        self.vision = inspector()
        self.enterContext(patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"}))

    async def review(self, *, private, context):
        return await pages.review_page(
            image_bytes=self.image, expected_sha256=self.sha, text=TEXT, context=context,
            private=private, admin_correction=not private, text_report=clean_text(), vision=self.vision,
        )

    def test_only_an_explicit_server_setting_can_select_text_only(self):
        for value in (None, "false", "0", "off", "no", "true", "typo"):
            with self.subTest(value=value), patch.dict(os.environ, {}, clear=True):
                if value is not None:
                    os.environ["VIREAD_BOOK_IMAGE_REVIEW_ENABLED"] = value
                self.assertEqual(final_text_only(), value in ("false", "0", "off", "no"))

    def test_unchecked_legacy_receipts_are_not_readable(self):
        receipt = dict(policy=FINAL_TEXT_POLICY, status="APPROVED", image_sha256=self.sha,
                       image_safety="NOT_CHECKED", text_sha256=pages.content_hash(TEXT),
                       context_sha256=pages.content_hash(""), spelling="CORRECT", text_safety="SUITABLE",
                       text_model="fixture", text_chunks=2)
        args = dict(image_sha256=self.sha, text=TEXT)
        self.assertFalse(pages.current_review(receipt, **args))
        self.assertFalse(pages.current_admin_review(receipt, **args))
        self.assertFalse(pages.current_private_review(
            {}, {"page_review": receipt, "source_image_sha256": self.sha}, text=TEXT, context="",
        ))
        scope = dict(page_review=receipt, modality="TEXT_ONLY", requires_admin_visual_review=False,
                     chunks_checked=2, total_chunks=2, image_visual_safety_checked=False)
        self.assertFalse(complete_review_scope(scope))
        self.assertFalse(complete_review_scope({**scope, "image_visual_safety_checked": True}))

    async def test_catalog_parent_and_scan_must_inspect_before_release(self):
        for private, context in ((False, "Sách"), (True, "Truyện"), (True, "")):
            with self.subTest(private=private, context=context):
                self.vision.reset_mock()
                result = await self.review(private=private, context=context)
                self.assertTrue(result.approved, result.reason)
                self.vision.inspect.assert_awaited()
                self.vision.read_print.assert_awaited()
                self.vision.proofread.assert_awaited_once_with(TEXT, context)
                self.assertEqual(result.receipt["image_safety"], "SAFE")

    def test_full_scope_requires_integer_counts_and_coverage(self):
        scope = dict(page_review={"image_safety": "SAFE", "text_chunks": 1},
                     modality="TEXT_AND_FULL_PAGE_IMAGE", image_visual_safety_checked=True,
                     requires_admin_visual_review=False, covers_all_chunks=True,
                     chunks_checked=1, total_chunks=1)
        self.assertTrue(complete_review_scope(scope))
        for changes in ({"total_chunks": True}, {"chunks_checked": 1.0}, {"covers_all_chunks": False},
                        {"total_chunks": 0, "chunks_checked": 0, "page_review": {"image_safety": "SAFE", "text_chunks": 0}}):
            with self.subTest(changes=changes):
                self.assertFalse(complete_review_scope({**scope, **changes}))

    def private_legacy_page(self):
        from app.services.parent_private_book_service import compute_candidate_hash
        from app.models.parent_private_book import ParentBookPageSubmission
        now = datetime.now(timezone.utc)
        book = SimpleNamespace(Id=uuid4(), LifecycleStatus="ACTIVE", ModerationStatus="ACTIVE",
                               Title="Đêm trăng", Author=None, MinGrade=1, MaxGrade=5, SuspendedReason=None,
                               SourceDeclaration="[SELF_AUTHORED]", CreatedAt=now)
        digest = compute_candidate_hash(TEXT, source_sha256=self.sha)
        receipt = dict(policy=FINAL_TEXT_POLICY, status="APPROVED", image_sha256=self.sha,
                       image_safety="NOT_CHECKED", text_sha256=pages.content_hash(TEXT),
                       context_sha256=pages.content_hash(pages.book_context(book.Title, book.Author)),
                       spelling="CORRECT", text_safety="SUITABLE", text_model="fixture", text_chunks=2)
        scope = dict(page_review=receipt, modality="TEXT_ONLY", image_visual_safety_checked=False,
                     requires_admin_visual_review=False, covers_all_chunks=True, chunks_checked=2, total_chunks=2)
        row = ParentBookPageSubmission(
            Id=uuid4(), BookId=book.Id, OwnerParentId=uuid4(), BatchId=uuid4(), BatchTotalPages=1,
            SourcePageNumber=1, TargetPageNumber=1, SourceFileName="trang.png", SourceFormat="IMAGE",
            ImageWidth=400, ImageHeight=600, SourceSha256=self.sha,
            SourceType="SELF_AUTHORED", SubmissionVersion=2, OptimisticLockVersion=3,
            WorkflowStatus="PASSED_READY_TO_ADD", OcrStatus="COMPLETED", OcrText=TEXT, IsImageOnly=False,
            ProofreadStatus="COMPLETED", ProofreadText=TEXT, ProofreadSuggestionsJson=[],
            UncertainWordIndicesJson=[], CandidateText=TEXT, CandidateHash=digest, ToolCheckInputHash=digest,
            ToolCheckStatus="PASSED", ToolCheckSuitability="SUITABLE", ToolCheckScopeJson=scope,
            ToolCheckFindingsJson=[], ToolCheckPolicyBlocked=False, CreatedAt=now, UpdatedAt=now,
        )
        row.SourceStoragePath = f"private-books/{row.OwnerParentId}/{book.Id}/staging/{row.Id}/test.png"
        return book, row

    async def test_private_legacy_review_can_only_requeue_from_the_saved_source(self):
        from app.services.parent_private_book_service import ParentPrivateBookService, ParentRetrySubmissionRequest
        book, row = self.private_legacy_page()
        svc = ParentPrivateBookService(AsyncMock())
        svc.repo = AsyncMock()
        svc.repo.role.return_value = "parent"
        svc.repo.get_owned_private_book.return_value = book
        svc.repo.get_owned_submission.return_value = row
        svc._sync_remote_ocr_for_submissions = AsyncMock(return_value=[row])
        svc._dispatch_post_ocr_if_ready = MagicMock()
        before = svc._serialize_submission(book, row, prebuilt_image_url="")
        original_path = row.SourceStoragePath
        self.assertEqual(before.workflow_status, "NEEDS_RECHECK")
        self.assertFalse(before.can_add_to_book)
        self.assertTrue(before.can_retry)
        self.assertNotIn("có thể thêm vào sách", before.tool_check_parent_notice or "")
        self.assertEqual(row.WorkflowStatus, "PASSED_READY_TO_ADD")  # GET cannot mutate the record
        summary = svc._serialize_book_summary(book, committed_count=0, submissions=[row], readable_for_children=False)
        self.assertEqual((summary.ready_to_add_count, summary.pending_submission_count), (0, 1))
        with patch.object(svc, "_serialize_submission_async", new=AsyncMock()):
            await svc.retry_submission(row.OwnerParentId, book.Id, row.Id, ParentRetrySubmissionRequest())
            svc.repo.get_owned_submission.assert_awaited_with(book.Id, row.Id, row.OwnerParentId, lock=True)
            svc.repo.commit.assert_awaited_once()
            self.assertEqual((row.WorkflowStatus, row.ToolCheckStatus), ("CHECKING", "PENDING"))
            self.assertEqual((row.CandidateText, row.SourceSha256, row.SourceStoragePath), (TEXT, self.sha, original_path))
            self.assertFalse(svc._serialize_submission(book, row, prebuilt_image_url="").can_add_to_book)
            with self.assertRaises(HTTPException) as retry:
                await svc.retry_submission(row.OwnerParentId, book.Id, row.Id, ParentRetrySubmissionRequest())
            self.assertEqual(retry.exception.status_code, 409)
            svc.repo.commit.assert_awaited_once()

    async def test_no_requeue_for_conflicts_and_current_pages_keep_their_approval(self):
        from app.services.parent_private_book_service import ParentPrivateBookService, ParentRetrySubmissionRequest
        svc = ParentPrivateBookService(AsyncMock())
        svc.repo = AsyncMock()
        svc.repo.role.return_value = "parent"
        for field, value in (("ToolCheckPolicyBlocked", True), ("ToolCheckFindingsJson", [{"source":"CHILD_SAFETY"}]),
                             ("ToolCheckStatus", "FLAGGED"), ("CandidateText", TEXT + " Khác."),
                             ("AdminDecision", "REJECT"), ("SourceSha256", "f" * 64), ("UncertainWordIndicesJson", [1]),
                             ("SourceStoragePath", "private-books/another-owner/test.png"),
                             ("ToolCheckErrorCode", "AI_UNAVAILABLE"), ("ToolCheckInputHash", "a" * 64)):
            with self.subTest(field=field):
                book, row = self.private_legacy_page()
                setattr(row, field, value)
                svc.repo.get_owned_private_book.return_value = book
                svc.repo.get_owned_submission.return_value = row
                dto = svc._serialize_submission(book, row, prebuilt_image_url="")
                self.assertFalse(dto.can_retry or dto.can_add_to_book)
                with self.assertRaises(HTTPException) as exc:
                    await svc.retry_submission(row.OwnerParentId, book.Id, row.Id, ParentRetrySubmissionRequest())
                self.assertEqual(exc.exception.status_code, 409)
        svc.repo.commit.assert_not_awaited()
        book, row = self.private_legacy_page()
        decision = await self.review(private=True, context=pages.book_context(book.Title, book.Author))
        row.ToolCheckScopeJson = pages.reviewed_scope(decision.receipt, local_ai_enforced=True)
        dto = svc._serialize_submission(book, row, prebuilt_image_url="")
        self.assertTrue(dto.can_add_to_book)
        self.assertFalse(dto.can_retry)
        row.ToolCheckErrorCode = "AI_UNAVAILABLE"
        dto = svc._serialize_submission(book, row, prebuilt_image_url="")
        self.assertFalse(dto.can_add_to_book or dto.can_retry)
        self.assertNotEqual(dto.workflow_status, "PASSED_READY_TO_ADD")

    async def test_parent_cannot_retry_unchanged_admin_hold_as_a_failed_check(self):
        from app.services.parent_private_book_service import ParentPrivateBookService, ParentRetrySubmissionRequest
        book, row = self.private_legacy_page()
        svc = ParentPrivateBookService(AsyncMock())
        svc.repo = AsyncMock()
        svc.repo.role.return_value = "parent"
        svc.repo.get_owned_private_book.return_value = book
        svc.repo.get_owned_submission.return_value = row
        svc._sync_remote_ocr_for_submissions = AsyncMock(return_value=[row])
        svc._dispatch_post_ocr_if_ready = MagicMock()
        row.WorkflowStatus = "NEEDS_RECHECK"
        row.AdminDecision = "REQUEST_CHANGES"
        dto = svc._serialize_submission(book, row, prebuilt_image_url="")
        self.assertFalse(dto.can_add_to_book or dto.can_retry)
        with self.assertRaises(HTTPException) as conflict:
            await svc.retry_submission(row.OwnerParentId, book.Id, row.Id, ParentRetrySubmissionRequest())
        self.assertEqual(conflict.exception.status_code, 409)
        self.assertEqual(row.WorkflowStatus, "NEEDS_RECHECK")
        svc.repo.commit.assert_not_awaited()
        svc._dispatch_post_ocr_if_ready.assert_not_called()

    async def test_old_automatic_pass_cannot_override_an_admin_hold(self):
        from app.services.parent_private_book_service import ParentPrivateBookService, _reviewed_submission
        book, row = self.private_legacy_page()
        decision = await self.review(private=True, context=pages.book_context(book.Title, book.Author))
        row.ToolCheckScopeJson = pages.reviewed_scope(decision.receipt, local_ai_enforced=True)
        svc = ParentPrivateBookService(AsyncMock())
        for negative in ("REQUEST_CHANGES", "REJECT", "SUSPEND"):
            row.AdminDecision = negative
            with self.subTest(decision=negative):
                self.assertFalse(_reviewed_submission(book, row))
                dto = svc._serialize_submission(book, row, prebuilt_image_url="")
                self.assertFalse(dto.can_add_to_book or dto.can_retry)

    async def test_batch_retry_checks_for_moderator_hold_again_under_the_lock(self):
        from app.services.parent_private_book_service import ParentPrivateBookService
        book, row = self.private_legacy_page()
        row.AdminDecision = "REQUEST_CHANGES"
        row.WorkflowStatus = "CHECK_FAILED"
        svc = ParentPrivateBookService(AsyncMock())
        svc.repo = AsyncMock()
        svc.repo.role.return_value = "parent"
        svc.repo.get_owned_private_book.return_value = book
        svc.repo.get_owned_submission.return_value = row
        svc.repo.list_submissions_for_book.return_value = [row]
        svc._sync_remote_ocr_for_submissions = AsyncMock(return_value=[row])
        svc._dispatch_post_ocr_if_ready = MagicMock()
        first = await svc.retry_failed_submissions(row.OwnerParentId, book.Id)
        self.assertEqual(first["retried_count"], 0)
        svc.repo.get_owned_submission.assert_not_awaited()
        svc.repo.list_submissions_for_book.return_value = [SimpleNamespace(
            Id=row.Id, OwnerParentId=row.OwnerParentId, WorkflowStatus="CHECK_FAILED", AdminDecision=None,
        )]
        blocked = await svc.retry_failed_submissions(row.OwnerParentId, book.Id)
        self.assertEqual((blocked["retried_count"], blocked["skipped_count"]), (0, 1))
        svc.repo.get_owned_submission.assert_awaited_once_with(book.Id, row.Id, row.OwnerParentId, lock=True)
        svc.repo.commit.assert_not_awaited()
        svc._dispatch_post_ocr_if_ready.assert_not_called()
        self.assertEqual(row.AdminDecision, "REQUEST_CHANGES")

    async def test_real_edit_starts_new_review_instead_of_clearing_the_hold_on_an_unchanged_retry(self):
        from app.services.parent_private_book_service import (
            ParentPrivateBookService, _reset_submission_for_full_recheck,
        )
        book, row = self.private_legacy_page()
        row.AdminDecision = "REQUEST_CHANGES"
        row.WorkflowStatus = "NEEDS_RECHECK"
        _reset_submission_for_full_recheck(row, now=datetime.now(timezone.utc), reset_ocr=False)
        self.assertIsNone(row.AdminDecision)
        self.assertEqual((row.SubmissionVersion, row.WorkflowStatus), (3, "CHECKING"))
        self.assertEqual((row.ProofreadStatus, row.ToolCheckStatus), ("PENDING", "PENDING"))
        self.assertFalse(row.ToolCheckScopeJson)
        dto = ParentPrivateBookService(AsyncMock())._serialize_submission(book, row, prebuilt_image_url="")
        self.assertFalse(dto.can_add_to_book or dto.can_retry)

    def test_bad_legacy_counts_are_readable_but_not_converted_to_positive_evidence(self):
        from app.services.parent_private_book_service import _build_scope
        dto = _build_scope({"chunks_checked": "unavailable", "total_chunks": True,
                            "image_visual_safety_checked": "false", "covers_all_chunks": "false"})
        self.assertEqual((dto.chunks_checked, dto.total_chunks), (0, 0))
        self.assertFalse(dto.covers_all_chunks or dto.image_visual_safety_checked)

    async def test_warning_or_vision_outage_never_releases_a_page(self):
        for unsafe in (True, False):
            self.vision.inspect.side_effect = None if unsafe else TimeoutError
            self.vision.inspect.return_value = {"image_safety": "UNSAFE"}
            for private, context in ((False, "Sách"), (True, "Truyện"), (True, "")):
                with self.subTest(unsafe=unsafe, private=private, context=context):
                    result = await self.review(private=private, context=context)
                    self.assertFalse(result.approved)
                    self.assertIsNone(result.receipt)

    async def test_admin_orthography_correction_still_obtains_a_full_visual_receipt(self):
        self.vision.read_print.return_value = "Nang da len cao roi. Be An vui lam."
        self.vision.review_correction.return_value = {"source_safety": "SAFE", "correction": "ORTHOGRAPHY_ONLY"}
        result = await self.review(private=False, context="Truyện")
        self.assertTrue(result.approved, result.reason)
        self.vision.review_correction.assert_awaited_once()
        self.assertEqual(result.receipt["policy"], pages.ADMIN_CORRECTION_POLICY)
        self.assertEqual(result.receipt["image_safety"], "SAFE")
        self.assertIs(result.receipt["transcription_matches"], False)

    def test_unchecked_uploaded_cover_is_not_readable(self):
        receipt = dict(policy=UPLOADED_COVER_POLICY, role="COVER", image_sha256=self.sha,
                       image_safety="NOT_CHECKED")
        asset = SimpleNamespace(AssetHash=self.sha, MetadataJson={"artwork_review": receipt},
                                AssetRole="COVER", IsActive=True, ModerationStatus="APPROVED")
        self.assertFalse(covers.reviewed_artwork(asset))

    async def test_cover_review_failure_never_falls_back_to_unchecked(self):
        with patch.object(covers, "check_artwork", return_value=None) as inspect:
            for private in (True, False):
                with self.subTest(private=private), self.assertRaises(HTTPException):
                    await covers.require_cover_review(self.image, private=private, allow_text=True)
            self.assertEqual(inspect.await_count, 2)

    def test_approved_live_report_with_conflicting_reason_is_rejected(self):
        _, revision, workflow, *_ = _row(1)
        self.assertIsNotNone(pages.admin_page_review(workflow, revision, context="", require_persisted=True))
        for reason in ("CHECK_IMAGE", "CHECK_CONTENT", "CHECK_SPELLING", "IMAGE_CHANGED", "UNKNOWN"):
            with self.subTest(reason=reason):
                workflow.SafetyMetadata["page_review_reason"] = reason
                self.assertIsNone(pages.admin_page_review(workflow, revision, context="", require_persisted=True))


    def test_reasons_and_explicit_nulls_match_in_python_and_read_only_sql(self):
        from sqlalchemy import JSON, create_engine, literal, select
        from app.policies.book_access import no_review_objection_sql
        from tests.page_review_fixtures import receipt_for, register_review_sqlite_functions

        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        with engine.connect() as connection:
            connection.exec_driver_sql("PRAGMA query_only=ON")
            register_review_sqlite_functions(connection.connection.driver_connection)
            from app.services.ocr_ai.review_mode import no_review_objection
            for malformed in (None, [], "COMPLETE", 42):
                with self.subTest(malformed=malformed):
                    predicate = no_review_objection_sql(literal(malformed, type_=JSON()))
                    self.assertFalse(no_review_objection(malformed))
                    self.assertIs(connection.scalar(select(predicate)), False)
            for change, expected in (
                ({}, True), ({"reason": "COMPLETE", "page_review_reason": None}, True),
                ({"reason": None, "findings": [], "suitability": "SUITABLE"}, True),
                ({"reason": "CHECK_IMAGE"}, False), ({"reason": "CHECK_CONTENT"}, False),
                ({"reason": "COMPLETE", "page_review_reason": "CHECK_IMAGE"}, False),
                ({"reason": "CHECK_IMAGE", "page_review_reason": "COMPLETE"}, False),
                ({"findings": None}, False), ({"suitability": None}, False),
                ({"findings": [{"category": "CHECK_IMAGE"}]}, False),
                ({"suitability": "NOT_RECOMMENDED"}, False),
            ):
                receipt = {**receipt_for(TEXT, self.sha), **change}
                with self.subTest(scope="python", change=change):
                    self.assertIs(pages.current_admin_review(receipt, image_sha256=self.sha, text=TEXT), expected)
                with self.subTest(scope="sql", change=change):
                    predicate = no_review_objection_sql(literal(receipt, type_=JSON()))
                    self.assertIs(connection.scalar(select(predicate)), expected)

    def test_admin_task_feed_does_not_show_a_conflicting_approval_as_complete(self):
        from app.services.global_tasks_service import GlobalTasksService

        _, _, row, *_ = _row(1)
        row.BookId, row.ActorId = uuid4(), uuid4()
        row.ErrorCode, row.CandidateVersion, row.Attempts = None, 1, 0
        row.SafetyStatus, row.SafetyConfirmedAt = "AUTO_CONFIRMED", row.OcrApprovedAt
        row.SafetyHistory = []
        row.TotalChunks = row.CompletedChunks = row.SafetyMetadata["chunks_total"]
        row.CreatedAt = row.UpdatedAt = row.OcrApprovedAt
        service = GlobalTasksService(SimpleNamespace())

        def item():
            return service._map_admin_workflow(row, book_titles={row.BookId: "Sách"}, page_numbers={row.PageId: 1})

        self.assertEqual((item().status, item().progress_pct), ("SUCCEEDED", 100))
        original = row.SafetyMetadata
        receipt = original["page_review"]
        for status in ("READY_FOR_ADMIN_REVIEW", "APPROVED", "COMPLETED", "VERIFIED"):
            for conflict in (
                {"page_review_reason": "CHECK_IMAGE"}, {"page_review_reason": "CHECK_CONTENT"},
                {"findings": [{"category": "CHECK_IMAGE"}]}, {"suitability": "NOT_RECOMMENDED"},
                {"page_review": {**receipt, "page_review_reason": "CHECK_IMAGE"}},
                {"page_review": {**receipt, "reason": "CHECK_IMAGE"}},
                {"image_safety_status": "NOT_CHECKED", "page_review": {
                    **receipt, "policy": FINAL_TEXT_POLICY, "image_safety": "NOT_CHECKED", "text_model": "fixture",
                }},
            ):
                with self.subTest(status=status, conflict=list(conflict)):
                    row.Status = status
                    row.SafetyMetadata = {**original, **conflict}
                    task = item()
                    self.assertEqual(task.status, "WAITING_FOR_REVIEW")
                    self.assertIsNone(task.completed_at)
                    self.assertIsNone(task.progress_pct)
                    self.assertIsNone(task.progress_completed)
                    self.assertNotIn(row.CandidateHash, task.model_dump_json())

    def test_a_new_review_cannot_replace_unresolved_workflow_findings(self):
        from app.services.admin_ai_workflow_service import AdminAiWorkflowService
        for field, value in (("Findings", [{"category": "CHECK_CONTENT"}]),
                             ("Suitability", "NOT_RECOMMENDED")):
            with self.subTest(field=field):
                _, revision, workflow, *_ = _row(1)
                setattr(workflow, field, value)
                self.assertTrue(AdminAiWorkflowService.has_review_hold(workflow))
                self.assertIsNone(pages.admin_page_review(workflow, revision, context="", require_persisted=True))

    def test_an_archived_image_hold_cannot_be_erased_by_an_approved_status(self):
        from app.services.admin_ai_workflow_service import AdminAiWorkflowService
        _, revision, workflow, *_ = _row(1)
        for status in ("APPROVED", "REVIEW_REQUIRED"):
            for reason in ("CHECK_IMAGE", "CHECK_CONTENT"):
                with self.subTest(status=status, reason=reason):
                    workflow.SafetyHistory = [{"metadata": {
                        "page_review_status": status, "page_review_reason": reason,
                    }}]
                    self.assertTrue(AdminAiWorkflowService.has_review_hold(workflow))
                    self.assertIsNone(pages.admin_page_review(workflow, revision, context="", require_persisted=True))

    def test_an_approved_report_cannot_override_a_live_objection(self):
        from app.services.admin_ai_workflow_service import AdminAiWorkflowService
        for conflict in ({"page_review_reason": "CHECK_IMAGE"}, {"page_review_reason": "CHECK_CONTENT"},
                         {"findings": [{"category": "CHECK_CONTENT"}]}, {"suitability": "NOT_RECOMMENDED"}):
            with self.subTest(conflict=conflict):
                _, revision, workflow, *_ = _row(1)
                workflow.SafetyMetadata.update(conflict)
                self.assertTrue(AdminAiWorkflowService.has_review_hold(workflow))
                self.assertIsNone(pages.admin_page_review(workflow, revision, context="", require_persisted=True))
