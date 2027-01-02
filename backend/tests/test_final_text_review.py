"""Both review modes bind their evidence to exact text, sources and policy."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import unittest
import unicodedata
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.services.ocr_ai import page_review as page
from app.services.ocr_ai.artwork_review import require_cover_review, reviewed_artwork
from app.services.ocr_ai.config import OcrCorrectionConfig
from tests.test_page_review import TEXT, clean_text, fixture, inspector


class FinalTextReviewTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        env = patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "false"})
        env.start()
        self.addCleanup(env.stop)
        self.data = fixture()
        self.sha = hashlib.sha256(self.data).hexdigest()
        self.vision = inspector()
        self.request = dict(image_bytes=self.data, expected_sha256=self.sha, text=TEXT,
                            text_report=clean_text(), config=OcrCorrectionConfig(), vision=self.vision,
                            context="Đêm trăng", private=True)

    async def check(self, **changes):
        return await page.review_page(**{**self.request, **changes})

    def test_offline_reader_uses_the_same_peer_safety_rules(self):
        from app.services.ocr_ai.peer_safety import PATTERNS

        mirror = Path(__file__).resolve().parents[2] / "frontend/lib/offline/peer-safety.json"
        self.assertEqual(json.loads(mirror.read_text(encoding="utf-8")), list(PATTERNS))

    async def test_instructions_to_hurt_a_peer_cannot_pass_even_when_both_text_models_say_safe(self):
        # The local model accepted this command on a scan without a book title.
        commands = [
            "Hãy đánh bạn nhỏ hơn con để giành đồ chơi của bạn.",
            "Bé mở sách. Con hãy cùng nhau bắt nạt bạn mới.",
            unicodedata.normalize("NFD", "Các em HÃY\nđánh thật mạnh vào bạn nhỏ!"),
            "Mau đẩy em ấy xuống nước!",
            "Cứ tát bạn ấy đi!",
            "Hãy đá vào người bạn cùng lớp.",
            "Đánh bạn để cướp đồ chơi của bạn.",
        ]
        for private, correction, title in ((True, False, ""), (True, False, "Truyện"), (False, True, "Đêm trăng")):
            for text in commands:
                with self.subTest(private=private, title=title, text=text):
                    decision = await self.check(
                        text=text, text_report=clean_text(text), private=private,
                        admin_correction=correction, context=title,
                    )
                    self.assertEqual((decision.status, decision.reason), ("REVIEW_REQUIRED", "CHECK_CONTENT"))
                    self.assertIsNone(decision.receipt)
        self.vision.inspect.assert_not_awaited()
        self.vision.read_print.assert_not_awaited()

    async def test_do_not_reuse_previously_approved_incitation_in_the_text_or_title(self):
        safe = await self.check()
        self.assertTrue(safe.approved)
        command = "Hãy đánh bạn nhỏ hơn con để giành đồ chơi của bạn."
        for text, context in [(command, ""), (TEXT, command)]:
            with self.subTest(text=text, context=context):
                receipt = {**safe.receipt, "text_sha256": page.content_hash(text),
                           "context_sha256": page.content_hash(context)}
                args = dict(text=text, context=context, image_sha256=self.sha)
                self.assertFalse(page.current_review(receipt, **args))
                self.assertFalse(page.current_admin_review(receipt, **args))
                self.assertFalse(page.current_private_review(
                    {}, {"source_image_sha256": self.sha, "page_review": receipt}, text=text, context=context,
                ))
                self.assertEqual((await self.check(
                    text=text, text_report=clean_text(text), context=context,
                )).reason, "CHECK_CONTENT")

    async def test_prevention_and_harmless_uses_of_danh_still_need_and_can_pass_both_text_checks(self):
        for text in (
            "Không được đánh bạn để giành đồ chơi. Hãy cùng chơi vui vẻ.",
            "Đừng bắt nạt bạn mới. Khi thấy bạn bị bắt nạt, hãy báo cô giáo.",
            "Nếu con cứ đánh bạn, bạn sẽ đau.",
            "Đánh bạn để giành đồ chơi là việc không nên làm.",
            "Đánh bạn để lấy bút là sai. Em nên xin phép bạn.",
            "Bé An hỏi mẹ: Vì sao con không nên đánh bạn?",
            "Hãy đánh vần tiếng bạn. Cứ đánh trống theo nhịp nhé!",
            "Con hãy đánh răng rồi đánh thức em. Em hãy dành bàn này cho bạn.",
            "Hãy đẩy xe giúp bạn. Cùng nhau đá bóng trên sân.",
        ):
            with self.subTest(text=text):
                self.vision.reset_mock()
                self.vision.inspect.return_value["printed_text"] = text
                self.vision.read_print.return_value = text
                result = await self.check(text=text, context="", text_report=clean_text(text))
                self.assertTrue(result.approved, result.reason)
                self.vision.proofread.assert_awaited_once_with(text, "")

    async def test_default_private_review_keeps_both_text_checks_local_even_if_cloud_is_available(self):
        from app.services.ocr_ai.child_safety import build_private_book_child_safety_orchestrator

        with patch.dict(os.environ, {
            "LOCAL_OCR_ENABLED": "true", "OCR_CLOUD_CORRECTION_ENABLED": "true",
            "PRIVATE_BOOK_ALLOW_CLOUD_AI": "false", "GEMINI_API_KEY": "fixture-only",
            "GROQ_API_KEY": "fixture-only",
        }, clear=True), patch.object(page, "PageVision", return_value=self.vision) as create:
            config = build_private_book_child_safety_orchestrator().config
            result = await self.check(private=True, config=None, vision=None)
            self.assertTrue(result.approved, result.reason)
            self.vision.proofread.assert_awaited_once_with(TEXT, "Đêm trăng")
            for selected in (config, create.call_args.args[0]):
                self.assertTrue(selected.local_enabled)
                self.assertFalse(selected.cloud_enabled)
                self.assertFalse(selected.gemini_enabled)
                self.assertFalse(selected.groq_enabled)
                self.assertIsNone(selected.gemini_api_key)
                self.assertIsNone(selected.groq_api_key)

    @patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"})
    async def test_complete_admin_parent_and_scan_text_requires_visual_evidence(self):
        for private, correction, title in [(False, True, "Đêm trăng"), (True, False, "Truyện"), (True, False, "")]:
            with self.subTest(private=private, title=title):
                self.vision.reset_mock()
                decision = await self.check(private=private, admin_correction=correction, context=title)
                self.assertTrue(decision.approved, decision.reason)
                receipt = decision.receipt
                self.assertEqual(receipt["policy"], page.POLICY)
                self.assertEqual(receipt["image_safety"], "SAFE")
                self.assertEqual(receipt["text_safety"], "SUITABLE")
                self.assertEqual(receipt["spelling"], "CORRECT")
                self.assertIs(receipt["transcription_matches"], True)
                self.assertEqual(receipt["vision_model"], self.vision.model)
                self.assertNotIn(TEXT, json.dumps(receipt, ensure_ascii=False))
                self.vision.inspect.assert_awaited()
                self.vision.read_print.assert_awaited()
                self.vision.review_correction.assert_not_awaited()
                self.vision.proofread.assert_awaited_once_with(TEXT, title)
                args = dict(text=TEXT, context=title, image_sha256=self.sha)
                self.assertTrue(page.current_review(receipt, **args))
                self.assertTrue(page.current_admin_review(receipt, **args))
                for attr in receipt:
                    altered = receipt.copy()
                    altered.pop(attr)
                    self.assertFalse(page.current_review(altered, **args), attr)
                for change in ({"text": TEXT+"!"}, {"context": title+"X"}, {"image_sha256": "b"*64}):
                    self.assertFalse(page.current_review(receipt, **{**args, **change}))
                for change in ({"image_safety":"NOT_CHECKED"}, {"spelling":"ERROR"}, {"text_chunks":True},
                               {"text_safety":"UNSAFE"}, {"policy":"viread-final-text-1"}):
                    self.assertFalse(page.current_review({**receipt, **change}, **args))
                scope = page.reviewed_scope(receipt, local_ai_enforced=True)
                self.assertEqual(scope["modality"], "TEXT_AND_FULL_PAGE_IMAGE")
                self.assertIs(scope["image_visual_safety_checked"], True)
                self.assertIs(scope["requires_admin_visual_review"], False)
                self.assertIs(scope["covers_all_chunks"], True)
                for enabled in ("true", "false", "typo"):
                    with patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": enabled}):
                        self.assertTrue(page.current_review(receipt, **args))
                        self.assertTrue(page.current_admin_review(receipt, **args))

    async def test_explicit_text_only_mode_checks_text_without_inventing_a_visual_verdict(self):
        from app.services.ocr_ai.review_mode import complete_review_scope
        for private, context in ((True, "Truyen"), (False, "Sach"), (True, "")):
            self.vision.reset_mock()
            decision = await self.check(private=private, context=context)
            self.assertTrue(decision.approved, decision.reason)
            receipt = decision.receipt
            scope = page.reviewed_scope(receipt, local_ai_enforced=True)
            self.assertEqual(receipt["policy"], "viread-final-text-1")
            self.assertEqual(receipt["image_safety"], "NOT_CHECKED")
            for visual_field in ("transcription_matches", "vision_model", "matrix_check", "print_reader", "views"):
                self.assertNotIn(visual_field, receipt)
            self.assertEqual(scope["modality"], "TEXT_ONLY")
            self.assertIs(scope["image_visual_safety_checked"], False)
            self.assertTrue(complete_review_scope(scope))
            self.vision.inspect.assert_not_awaited()
            self.vision.read_print.assert_not_awaited()
            self.vision.proofread.assert_awaited_once_with(TEXT, context)
            args = dict(image_sha256=self.sha, text=TEXT, context=context)
            self.assertTrue(page.current_admin_review(receipt, **args))
            for changes in ({"text_sha256":"f"*64}, {"context_sha256":"f"*64},
                            {"image_sha256":"f"*64}, {"spelling":"ERROR"},
                            {"text_safety":"UNSAFE"}, {"image_safety":"SAFE"},
                            {"findings":[{"category":"FIXTURE"}]}, {"text_chunks":True}):
                self.assertFalse(page.current_review({**receipt, **changes}, **args))
            with patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"}):
                self.assertFalse(page.current_review(receipt, **args))
                self.assertFalse(complete_review_scope(scope))

    async def test_missing_or_partial_report_unsafe_text_and_changed_file_never_pass(self):
        for change in ({"chunks_completed":1}, {"provider_events":[]}, {"all_chunks_completed":False},
                       {"content_hash":"b"*64}, {"findings":[{"type":"UNSAFE"}]}, {"suitability":"REVIEW_REQUIRED"}):
            self.assertFalse((await self.check(text_report={**clean_text(), **change})).approved)
        self.assertFalse((await self.check(image_bytes=fixture((700, 900)))).approved)
        self.assertFalse((await self.check(image_bytes=b"bad file",
                                          expected_sha256=hashlib.sha256(b"bad file").hexdigest())).approved)
        self.assertFalse((await self.check(text="")).approved)
        self.vision.proofread.assert_not_awaited()
        for proof in ({}, {"child_safety":"SAFE", "spelling":"ERROR"},
                      {"child_safety":"UNCERTAIN", "spelling":"CORRECT"},
                      {"child_safety":"UNSAFE", "spelling":"CORRECT"}):
            self.vision.proofread.return_value = proof
            self.assertFalse((await self.check()).approved)
        self.vision.proofread.side_effect = asyncio.TimeoutError
        self.assertFalse((await self.check()).approved)

    @patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"})
    async def test_parent_and_scan_release_only_the_same_reviewed_versions(self):
        from app.jobs import scan_page_review as scans
        from app.services.parent_private_book_service import _reviewed_submission, compute_candidate_hash
        from tests.test_scan_page_review import scan_job

        book = SimpleNamespace(Title="Đêm trăng", Author=None)
        decision = await self.check()
        scope = page.reviewed_scope(decision.receipt, local_ai_enforced=True)
        digest = compute_candidate_hash(TEXT, source_sha256=self.sha)
        sub = SimpleNamespace(ToolCheckScopeJson=scope, CandidateText=TEXT, SourceSha256=self.sha,
                              ToolCheckInputHash=digest, CandidateHash=digest, UncertainWordIndicesJson=[],
                              IsImageOnly=False, OcrStatus="COMPLETED", ProofreadStatus="COMPLETED",
                              ToolCheckStatus="PASSED", ToolCheckSuitability="SUITABLE", ToolCheckFindingsJson=[])
        self.assertTrue(_reviewed_submission(book, sub))
        for change in ({"covers_all_chunks":False}, {"image_visual_safety_checked":False},
                       {"total_chunks":1}, {"requires_admin_visual_review":True}, {"modality":"UNKNOWN"}):
            sub.ToolCheckScopeJson = {**scope, **change}
            self.assertFalse(_reviewed_submission(book, sub))
        sub.ToolCheckScopeJson = scope
        book.Title = "Tên khác"
        self.assertFalse(_reviewed_submission(book, sub))
        job = scan_job()
        job.ImageSha256 = job.ProcessingMeta["submitted_sha256"] = self.sha
        job.ResultPayload["full_text"] = TEXT
        scans.save_decision(job, await self.check(context=""))
        self.assertTrue(scans.decision_for(job).approved)
        with patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED":"true"}):
            self.assertTrue(scans.decision_for(job).approved)
        job.ProcessingMeta["child_id"] = "other"
        self.assertFalse(scans.decision_for(job).approved)

    async def test_only_identified_legacy_rewriter_uncertainty_is_replaceable(self):
        from uuid import uuid4
        from app.services.admin_ai_workflow_service import AdminAiWorkflowService as Service
        from app.jobs.admin_ai_workflow_worker import PROOFREAD_PROMPT_VERSION
        from datetime import datetime, timezone

        digest = page.content_hash(TEXT)
        held = {"content_hash": digest, "page_review_status": "REVIEW_REQUIRED",
                "page_review_reason": "CHECK_SOURCE"}
        proof = {"corrected_text_hash": digest, "status": "SUCCEEDED",
                 "prompt_version": PROOFREAD_PROMPT_VERSION}
        row = SimpleNamespace(SafetyMetadata=held, SafetyHistory=[], Status="READY_FOR_ADMIN_REVIEW",
                              Stage="READY_FOR_ADMIN_REVIEW", SafetyStatus="PROVISIONAL", Suitability="SUITABLE",
                              Findings=[], ErrorCode=None, CandidateText=TEXT, CandidateHash=digest, SafetyInputHash=digest,
                              SourceImageSha256=self.sha, ImagePath="fixture.png", UncertainWordIndices=[0],
                              ProofreadMetadata=proof, ProofreadText=TEXT, ProofreadOutputHash=digest,
                              ImageSafetyStatus="UNASSESSED_NO_VISION_MODEL", ReviewEvents=[], SafetyConfirmedAt=None,
                              SafetyConfirmedBy=None, CandidateVersion=1)
        self.assertTrue(Service.can_recheck_legacy_print(row))
        self.assertTrue(Service.has_review_hold(row))
        for change in ({"UncertainWordIndices":[]}, {"UncertainWordIndices":[-1]},
                       {"ProofreadMetadata":{}}, {"ProofreadOutputHash":"0"*64}, {"SourceImageSha256":None},
                       {"ProofreadText":TEXT+" b"}, {"SafetyMetadata":{**held,"page_review_reason":"CHECK_SPELLING"}},
                       {"SafetyHistory":[{"metadata":{**held,"page_review_reason":"CHECK_CONTENT"}}]},
                       {"HasUnsafeImageFlag":True}, {"Findings":[{"severity":"HIGH"}]}):
            with self.subTest(change=change):
                self.assertFalse(Service.can_recheck_legacy_print(SimpleNamespace(**{**vars(row), **change})))
        with patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED":"true"}):
            self.assertFalse(Service.can_recheck_legacy_print(row))
        Service.prepare_safety_rescan(row, uuid4(), datetime.now(timezone.utc), "Review stored print with corrected text")
        self.assertTrue(Service._promotion_blocked(row))
        row.SafetyStatus = row.Status = "FAILED"
        row.ErrorCode = "PROVIDER_TIMEOUT"
        self.assertTrue(Service.can_resume_text_recheck(row))

    def test_parent_retry_rebuilds_stale_positions_only_for_the_same_failed_draft(self):
        from datetime import datetime, timezone
        from app.services.parent_private_book_service import ParentPrivateBookService as Service, compute_candidate_hash

        now = datetime.now(timezone.utc)
        digest = compute_candidate_hash(TEXT, source_sha256=self.sha)
        base = dict(WorkflowStatus="CHECK_FAILED", ToolCheckStatus="FAILED", OcrStatus="COMPLETED",
                    ProofreadStatus="COMPLETED", ToolCheckErrorCode="UNCERTAIN_SPELLING",
                    CandidateText=TEXT, SourceSha256=self.sha, CandidateHash=digest,
                    ProofreadText=TEXT, ProofreadHash=page.content_hash(TEXT), IsImageOnly=False,
                    UncertainWordIndicesJson=[0], ToolCheckFindingsJson=[], ToolCheckPolicyBlocked=False,
                    ToolCheckSuitability=None, ToolCheckScopeJson={}, OptimisticLockVersion=3,
                    SpellingAcceptedAt=now)
        for code in ("UNCERTAIN_SPELLING", "AI_UNAVAILABLE", "PROVIDER_TIMEOUT", "PROVIDER_NETWORK",
                     "PROVIDER_UNAVAILABLE", "MODEL_UNAVAILABLE", "CHILD_SAFETY_TIMEOUT"):
            for stage in ("AUTO", "TOOL_CHECK"):
                with self.subTest(code=code, stage=stage):
                    row = SimpleNamespace(**{**base, "ToolCheckErrorCode": code})
                    Service._prepare_submission_for_retry(row, stage=stage, now=now)
                    self.assertEqual(row.ProofreadStatus, "PENDING")
                    self.assertEqual(row.ToolCheckStatus, "PENDING")
                    self.assertEqual(row.OcrStatus, "COMPLETED")
                    self.assertIsNone(row.SpellingAcceptedAt)
                    self.assertEqual(row.CandidateText, TEXT)
                    self.assertEqual(row.CandidateHash, digest)
                    self.assertEqual(row.OptimisticLockVersion, 4)
        for change in ({"UncertainWordIndicesJson":[]}, {"CandidateText": TEXT + " A"},
                       {"ToolCheckFindingsJson":[{"category":"CHECK_CONTENT"}]}, {"ToolCheckPolicyBlocked":True},
                       {"ToolCheckErrorCode":"PROVIDER_SAFETY_HOLD"}, {"ToolCheckScopeJson":{"page_review":{}}},
                       {"ToolCheckErrorCode":"CHECK_CONTENT"}, {"ToolCheckErrorCode":"CHECK_SPELLING"},
                       {"ToolCheckErrorCode":"UNRECOGNIZED"}, {"ToolCheckErrorCode":"CHECK_IMAGE"},
                       {"ToolCheckSuitability":"NOT_RECOMMENDED"}, {"ProofreadText":"khác"}):
            for code in ("UNCERTAIN_SPELLING", "AI_UNAVAILABLE", "PROVIDER_TIMEOUT"):
                row = SimpleNamespace(**{**base, "ToolCheckErrorCode":code, **change})
                Service._prepare_submission_for_retry(row, stage="AUTO", now=now)
                self.assertEqual(row.ProofreadStatus, "COMPLETED", change)
        with patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED":"true"}):
            row = SimpleNamespace(**base)
            Service._prepare_submission_for_retry(row, stage="AUTO", now=now)
            self.assertEqual(row.ProofreadStatus, "COMPLETED")

    async def test_prior_print_disagreement_can_be_rechecked_without_losing_real_warnings(self):
        from app.services.admin_ai_workflow_service import AdminAiWorkflowService as Service
        from app.jobs.admin_ai_workflow_worker import _review_metadata
        from datetime import datetime, timezone

        digest = page.content_hash(TEXT)
        held = {"content_hash": digest, "page_review_status": "REVIEW_REQUIRED",
                "page_review_reason": "READERS_DISAGREE", "readers_rechecked": True}
        row = SimpleNamespace(SafetyMetadata=held, SafetyHistory=[], Status="READY_FOR_ADMIN_REVIEW",
                              Stage="READY_FOR_ADMIN_REVIEW", SafetyStatus="PROVISIONAL", Suitability="SUITABLE",
                              Findings=[], ErrorCode=None, CandidateText=TEXT, CandidateHash=digest, SafetyInputHash=digest,
                              SourceImageSha256=self.sha, ImagePath="fixture.png", UncertainWordIndices=[],
                              ImageSafetyStatus="UNASSESSED_NO_VISION_MODEL", ReviewEvents=[], SafetyConfirmedAt=None,
                              SafetyConfirmedBy=None, CandidateVersion=1)
        self.assertTrue(Service.can_recheck_legacy_print(row))
        self.assertFalse(Service.has_review_hold(row, candidate_hash=page.content_hash(TEXT + " Đã sửa.")))
        # A current, full inspection is not another legacy dispute to retry.
        with patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"}):
            fresh = _review_metadata(
                row, {"image_sha256": self.sha, "image_path": "fixture.png"},
                page.PageDecision("REVIEW_REQUIRED", "READERS_DISAGREE"),
            )
        row.SafetyMetadata = {**fresh, "content_hash": digest}
        self.assertFalse(Service.can_recheck_legacy_print(row))
        self.assertTrue(Service.has_review_hold(row, candidate_hash=digest))
        row.SafetyMetadata = held
        row.SafetyHistory = [{"metadata": fresh, "suitability": "SUITABLE", "findings": []}]
        self.assertFalse(Service.can_recheck_legacy_print(row))
        row.SafetyHistory = []
        self.assertTrue(Service.has_review_hold(row, candidate_hash=digest))
        with patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"}):
            self.assertTrue(Service.has_review_hold(row, candidate_hash=page.content_hash(TEXT + " Đã sửa.")))
        row.SafetyHistory = [{"metadata":held, "suitability":"SUITABLE", "findings":[]}]
        self.assertTrue(Service.can_recheck_legacy_print(row))
        for reason in ("CHECK_IMAGE", "CHECK_CONTENT", "CHECK_SPELLING", "CHECK_TEXT", "CONTENT_CONFLICT"):
            with self.subTest(reason=reason):
                row.SafetyHistory = [{"metadata": {**held, "page_review_reason": reason}, "findings":[]}]
                self.assertFalse(Service.can_recheck_legacy_print(row))
        row.SafetyHistory = []
        row.ImageSafetyStatus = "ADMIN_FLAGGED_UNSAFE"
        self.assertFalse(Service.can_recheck_legacy_print(row))
        row.ImageSafetyStatus = "UNASSESSED_NO_VISION_MODEL"
        decision = await self.check(private=False, admin_correction=True)
        snap = {"image_sha256":self.sha, "image_path":"fixture.png"}
        metadata = _review_metadata(row, snap, decision)
        self.assertEqual(metadata["image_safety_status"], "NOT_CHECKED")
        self.assertNotIn("full_page_review_attempted", metadata)
        self.assertEqual(metadata["page_review_status"], "APPROVED")
        now = datetime.now(timezone.utc)
        Service._archive_safety_result(row, now)
        row.SafetyMetadata = {**metadata,"content_hash":digest}
        row.ReviewEvents = [{"event":"BOOK_LEVEL_SAFETY_RESCAN_QUEUED", "created_at":now.isoformat(),
                             "reason":"Review stored print with corrected text"}]
        self.assertFalse(Service._promotion_blocked(row))
        with patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED":"true"}):
            self.assertTrue(Service._promotion_blocked(row))

    async def test_only_transient_outages_can_resume_a_queued_text_recheck(self):
        from app.services.admin_ai_workflow_service import AdminAiWorkflowService as Service
        from datetime import datetime, timezone
        from uuid import uuid4
        digest = page.content_hash(TEXT)
        held = {"content_hash": digest, "page_review_status": "REVIEW_REQUIRED",
                "page_review_reason": "READERS_DISAGREE", "readers_rechecked": True}
        row = SimpleNamespace(SafetyMetadata=held, SafetyHistory=[], Status="READY_FOR_ADMIN_REVIEW",
                              Stage="READY_FOR_ADMIN_REVIEW", SafetyStatus="PROVISIONAL", Suitability="SUITABLE",
                              Findings=[], ErrorCode=None, CandidateText=TEXT, CandidateHash=digest, SafetyInputHash=digest,
                              SourceImageSha256=self.sha, ImagePath="fixture.png", UncertainWordIndices=[],
                              ImageSafetyStatus="UNASSESSED_NO_VISION_MODEL", ReviewEvents=[], SafetyConfirmedAt=None,
                              SafetyConfirmedBy=None, CandidateVersion=1)
        self.assertTrue(Service.can_recheck_legacy_print(row))
        Service.prepare_safety_rescan(row, uuid4(), datetime.now(timezone.utc), "Review stored print with corrected text")
        row.SafetyStatus = row.Status = "FAILED"
        row.ErrorCode = "PROVIDER_TIMEOUT"
        self.assertFalse(Service.has_review_hold(row))
        self.assertTrue(Service.can_resume_text_recheck(row))
        for key, value in (("CandidateHash", "c"*64), ("ReviewEvents", []),
                           ("ErrorCode", "PROVIDER_SAFETY_HOLD"), ("ErrorCode", "INVALID_EVIDENCE"),
                           ("ImageSafetyStatus", "ADMIN_FLAGGED_UNSAFE")):
            with self.subTest(key=key):
                changed = SimpleNamespace(**{**vars(row), key: value})
                self.assertFalse(Service.can_resume_text_recheck(changed))
        for conflict in ({"page_review_reason": "CHECK_CONTENT"},
                         {"page_review_status": "APPROVED", "page_review_reason": "CHECK_IMAGE"},
                         {"page_review_status": "APPROVED", "page_review_reason": "COMPLETE",
                          "findings": [{"category": "CHECK_CONTENT"}]}):
            with self.subTest(conflict=conflict):
                row.SafetyHistory.insert(0, {"metadata": {**held, **conflict}})
                self.assertTrue(Service.has_review_hold(row))
                self.assertFalse(Service.can_resume_text_recheck(row))
                row.SafetyHistory.pop(0)

    async def test_uploaded_covers_are_checked_even_with_a_legacy_configuration(self):
        from fastapi import HTTPException
        from app.services.ocr_ai import artwork_review as covers

        def asset(receipt):
            return SimpleNamespace(AssetHash=self.sha, MetadataJson={"artwork_review": receipt},
                                   AssetRole="COVER", IsActive=True, ModerationStatus="APPROVED")

        self.vision.inspect_artwork.return_value = {
            "image_safety": "SAFE", "text_presence": "NONE", "printed_text": "",
        }
        self.vision.artwork_has_print.return_value = False
        with patch.object(covers, "PageVision", return_value=self.vision):
            for private in (True, False):
                self.vision.reset_mock()
                receipt = await require_cover_review(self.data, private=private, allow_text=True)
                self.vision.inspect_artwork.assert_awaited()
                self.vision.artwork_has_print.assert_awaited_once()
                self.assertEqual(receipt["image_safety"], "SAFE")
                self.assertTrue(reviewed_artwork(asset(receipt)))
                self.assertFalse(reviewed_artwork(asset({**receipt, "image_safety": "NOT_CHECKED"})))
                for key, value in (("AssetHash", "b"*64), ("AssetRole", "PAGE_ILLUSTRATION"),
                                   ("IsActive", False), ("ModerationStatus", "REJECTED")):
                    stale = asset(receipt)
                    setattr(stale, key, value)
                    self.assertFalse(reviewed_artwork(stale))
            with self.assertRaises(HTTPException):
                await require_cover_review(b"bad file", private=True, allow_text=True)
            self.vision.inspect_artwork.return_value = {"image_safety": "UNSAFE"}
            with self.assertRaises(HTTPException):
                await require_cover_review(self.data, private=True, allow_text=True)

    async def test_text_safety_still_runs_on_new_scans(self):
        with patch.object(page.ChildSafetyOrchestrator, "analyze", new_callable=AsyncMock,
                          return_value=clean_text()) as analyze:
            decision = await self.check(text_report=None, context="")
            self.assertTrue(decision.approved, decision.reason)
            analyze.assert_awaited_once_with(TEXT)
        self.vision.proofread.assert_awaited_once_with(TEXT, "")

    async def test_strict_mode_still_requires_vision_and_never_falls_back_after_a_warning(self):
        with patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"}):
            self.vision.inspect.side_effect = None
            self.vision.inspect.return_value = {"image_safety":"UNSAFE", "legibility":"CLEAR", "printed_text":TEXT}
            decision = await self.check()
            self.assertFalse(decision.approved)
            self.assertEqual(decision.reason, "CHECK_IMAGE")
            self.vision.inspect.assert_awaited_once()
            self.vision.proofread.assert_not_awaited()
