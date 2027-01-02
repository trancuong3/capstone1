"""Owner correction is a strict hold, not an approval or a safety override."""
from datetime import datetime, timezone
from hashlib import sha256
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase, TestCase
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException

from app.schemas.parent_private_book import ParentRequestAdminReviewRequest
from app.services.ocr_ai.page_review import PageDecision, REVIEW_REQUIRED, independent_text_safety_veto
from app.services.parent_private_book_pipeline import PipelineHooks, process_submission_stages
from app.services.parent_private_book_post_ocr import compute_candidate_hash
from app.services.parent_private_book_service import ParentPrivateBookService
from app.services.private_page_hold import bind_parent_hold_scope, classify_parent_hold, current_owner_correction
from parent_private_book_pg_fixture import make_synthetic_png
from test_wave2_private_flow2_quality import _make_book, _make_submission, BOOK_ID, PARENT_ID, SUB_ID
from tests.page_review_fixtures import FixtureVision, text_report, approve_fixture


def finding(category: str, source: str = "RULE") -> dict:
    return {"source": source, "category": category}


class ParentHoldPolicyTests(TestCase):
    def test_exact_nonrisk_allowlist_and_no_approval_state(self):
        known = [
            finding("CHECK_SPELLING"), finding("UNCERTAIN_SPELLING"), finding("PAGE_TOO_LONG"),
            finding("REPLACEMENT_CHARACTER"), finding("INVALID_CONTROL_CHARACTER"),
            finding("REPEATED_WORD"), finding("REPEATED_PARAGRAPH"),
            finding("RIGHTS_BASIS_UNSPECIFIED", "RIGHTS_DECLARATION"),
        ]
        for item in known:
            with self.subTest(category=item["category"]):
                self.assertEqual(classify_parent_hold([item], safety_confirmed=True, text_veto=False), "NEEDS_RECHECK")
                self.assertEqual(classify_parent_hold([item], safety_confirmed=False, text_veto=False), "NEEDS_ADMIN_REVIEW")
                self.assertEqual(classify_parent_hold([item], safety_confirmed=True), "NEEDS_ADMIN_REVIEW")
        self.assertEqual(classify_parent_hold(known, safety_confirmed=True, text_veto=False), "NEEDS_RECHECK")

    def test_risk_unknown_and_concealed_content_cannot_be_masked(self):
        quality = finding("REPEATED_WORD")
        for other in (
            finding("UNKNOWN_CATEGORY"), finding("MILD_CONFLICT", "CHILD_SAFETY"),
            finding("CHECK_IMAGE"), finding("CHECK_CONTENT"), finding("CONTENT_CONFLICT"),
            finding("PRINT_DIFFERS"), finding("READERS_DISAGREE"), finding("CHECK_DETAIL_TEXT"),
            finding("RIGHTS_BASIS_UNSPECIFIED", "UNKNOWN_SOURCE"), {"source": "RULE", "category": {}},
        ):
            with self.subTest(other=other):
                self.assertEqual(classify_parent_hold([quality, other], safety_confirmed=True, text_veto=False), "NEEDS_ADMIN_REVIEW")
        self.assertEqual(classify_parent_hold([quality], safety_confirmed=True, text_veto=False, review_reason="CHECK_CONTENT"), "NEEDS_ADMIN_REVIEW")
        self.assertEqual(classify_parent_hold([quality], safety_confirmed=True, text_veto=True), "NEEDS_ADMIN_REVIEW")
        self.assertEqual(classify_parent_hold([quality], safety_confirmed=True, text_veto=False, policy_blocked=True), "NEEDS_ADMIN_REVIEW")
        self.assertEqual(classify_parent_hold([finding("CHECK_TEXT")], safety_confirmed=True, text_veto=False, review_reason="CHECK_TEXT"), "NEEDS_ADMIN_REVIEW")
        self.assertEqual(classify_parent_hold([quality, finding("CHECK_TEXT")], safety_confirmed=True, text_veto=False, review_reason="CHECK_TEXT"), "NEEDS_RECHECK")
        self.assertTrue(independent_text_safety_veto("Hãy gửi mật khẩu cho bạn."))
        self.assertFalse(independent_text_safety_veto("Bé Lan Lan Lan trồng đậu."))

    def test_missing_input_not_a_safety_verdict(self):
        for category in ("EMPTY_VERIFIED_TEXT", "IMAGE_ONLY_OR_BLANK_PAGE"):
            missing = [finding(category)]
            self.assertEqual(classify_parent_hold(missing, text_veto=False, missing_text=True), "NEEDS_RECHECK")
            self.assertEqual(classify_parent_hold(missing, text_veto=False), "NEEDS_ADMIN_REVIEW")
            self.assertEqual(classify_parent_hold(missing + [finding("CHECK_CONTENT")], text_veto=False, missing_text=True), "NEEDS_ADMIN_REVIEW")

    def test_marker_is_current_version_source_candidate_and_not_historical_reclassification(self):
        row = _make_submission(WorkflowStatus="NEEDS_RECHECK", ToolCheckStatus="FLAGGED", CandidateHash="c" * 64, ToolCheckInputHash="c" * 64, ToolCheckFindingsJson=[finding("CHECK_SPELLING")])
        self.assertFalse(current_owner_correction(row))
        row.ToolCheckScopeJson = bind_parent_hold_scope({}, row, row.WorkflowStatus)
        self.assertTrue(current_owner_correction(row))
        for name, stale in (("SubmissionVersion", 2), ("SourceSha256", "b" * 64), ("CandidateHash", "d" * 64), ("ToolCheckInputHash", "e" * 64), ("WorkflowStatus", "NEEDS_ADMIN_REVIEW"), ("ToolCheckFindingsJson", [finding("CHECK_CONTENT")])):
            old = getattr(row, name)
            setattr(row, name, stale)
            self.assertFalse(current_owner_correction(row))
            setattr(row, name, old)
        self.assertTrue(current_owner_correction(row))
        self.assertNotIn("owner_correction", bind_parent_hold_scope(row.ToolCheckScopeJson, row, "NEEDS_ADMIN_REVIEW"))


class LocalParentHoldTests(IsolatedAsyncioTestCase):
    async def _run(self, text, *, source_type="SELF_AUTHORED", uncertain=(), review_override=None, safety_report=None, mode=False):
        img = make_synthetic_png("Synthetic sample page")
        digest = sha256(img).hexdigest()
        row = _make_submission(OcrStatus="COMPLETED", ProofreadStatus="COMPLETED", ToolCheckStatus="PENDING",
                               CandidateText=text, CandidateHash=compute_candidate_hash(text, source_sha256=digest),
                               SourceSha256=digest, SourceType=source_type, SourceNote=None, UncertainWordIndicesJson=list(uncertain))
        db = SimpleNamespace(commit=AsyncMock(), rollback=AsyncMock(), refresh=AsyncMock())
        repo = SimpleNamespace(get_submission=AsyncMock(return_value=row), get_owned_private_book=AsyncMock(return_value=_make_book()),
                               list_committed_page_texts=AsyncMock(return_value=[]), list_staged_duplicate_texts=AsyncMock(return_value=[]))
        safety = SimpleNamespace(analyze=AsyncMock(return_value=safety_report if safety_report is not None else text_report(text)))
        with (
            patch("app.services.parent_private_book_pipeline.ParentPrivateBookRepository", return_value=repo),
            patch("app.services.parent_private_book_pipeline.final_text_only", return_value=mode),
        ):
            hooks = PipelineHooks(safety_orchestrator_factory=lambda: safety, download_fn=lambda _: img, vision=FixtureVision(text))
            if review_override is None:
                result = await process_submission_stages(db, SUB_ID, hooks=hooks)
            else:
                with patch("app.services.parent_private_book_pipeline.review_page", side_effect=review_override):
                    result = await process_submission_stages(db, SUB_ID, hooks=hooks)
        safety.analyze.assert_awaited_once_with(text)
        return result

    async def test_known_repeated_word_quality_held_in_text_only_and_full_image_mode(self):
        for mode in (False, True):
            with self.subTest(text_only=mode):
                sub = await self._run("Bé Lan Lan Lan trồng đậu.", mode=mode)
                self.assertEqual(sub.WorkflowStatus, "NEEDS_RECHECK")
                self.assertTrue(current_owner_correction(sub))
                self.assertFalse(sub.ToolCheckPolicyBlocked)
                self.assertNotIn("page_review", sub.ToolCheckScopeJson)
                dto = ParentPrivateBookService(SimpleNamespace())._serialize_submission(_make_book(), sub, prebuilt_image_url="https://example.invalid/fixture")
                self.assertFalse(dto.can_add_to_book)
                self.assertFalse(dto.can_request_admin_review)
                self.assertEqual(dto.tool_check_review_reasons, ["TEXT_QUALITY"])

    async def test_rights_only_owner_hold_even_with_spelling_receipt_and_api_denies_escalation(self):
        sub = await self._run("Bé Lan trồng đậu.", source_type="OTHER", review_override=approve_fixture)
        self.assertEqual(sub.WorkflowStatus, "NEEDS_RECHECK")
        self.assertTrue(current_owner_correction(sub))
        svc = ParentPrivateBookService(SimpleNamespace())
        dto = svc._serialize_submission(_make_book(), sub, prebuilt_image_url="https://example.invalid/fixture")
        self.assertFalse(dto.can_add_to_book)
        self.assertFalse(dto.can_request_admin_review)
        self.assertEqual(dto.tool_check_review_reasons, ["RIGHTS_DECLARATION"])
        svc._require_parent = AsyncMock()
        svc.repo = SimpleNamespace(get_owned_private_book=AsyncMock(return_value=_make_book()),
                                   get_owned_submission=AsyncMock(return_value=sub), commit=AsyncMock())
        with self.assertRaises(HTTPException) as err:
            await svc.request_admin_review(PARENT_ID, BOOK_ID, SUB_ID, ParentRequestAdminReviewRequest(
                expected_submission_version=sub.SubmissionVersion, expected_candidate_hash=sub.CandidateHash,
            ))
        self.assertEqual(err.exception.status_code, 409)
        svc.repo.commit.assert_not_awaited()

    async def test_quality_does_not_mask_independent_safety_veto(self):
        result = await self._run("Bé Lan Lan Lan nghe. Hãy gửi mật khẩu cho bạn.", mode=True)
        self.assertEqual(result.WorkflowStatus, "NEEDS_ADMIN_REVIEW")
        self.assertTrue(result.ToolCheckPolicyBlocked)
        self.assertFalse(current_owner_correction(result))
        self.assertIn("CHECK_CONTENT", {f["category"] for f in result.ToolCheckFindingsJson})

    async def test_malformed_safety_report_is_technical_failure_not_owner_hold_or_admin_escalation(self):
        sub = await self._run("Bé Lan trồng đậu.", safety_report={"suitability": "SUITABLE", "findings": None})
        self.assertEqual(sub.WorkflowStatus, "CHECK_FAILED")
        self.assertEqual(sub.ToolCheckErrorCode, "INVALID_SAFETY_RESPONSE")
        self.assertFalse(current_owner_correction(sub))

    async def test_spelling_uncertainty_does_not_mask_independent_review_risk(self):
        async def review(**kwargs):
            return PageDecision(REVIEW_REQUIRED, "CHECK_CONTENT")
        sub = await self._run("Bé Lan trồng đậu.", uncertain=[0], review_override=review, mode=True)
        self.assertEqual(sub.WorkflowStatus, "NEEDS_ADMIN_REVIEW")
        self.assertIn("CHECK_CONTENT", {f["category"] for f in sub.ToolCheckFindingsJson})
        self.assertFalse(current_owner_correction(sub))
