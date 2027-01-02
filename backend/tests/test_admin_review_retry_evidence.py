"""Only the immediately adjacent automatic retry may reuse exact clean text proof."""
from __future__ import annotations

import asyncio
import hashlib
import os
import unittest
from contextlib import asynccontextmanager
from copy import deepcopy
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from app.jobs import admin_ai_workflow_worker as worker
from app.repositories import admin_ai_workflow_repository as repository
from app.services.ocr_ai.child_safety import ChildSafetyOrchestrator, SafetyProvider, content_hash
from app.services.ocr_ai.config import OcrCorrectionConfig
from app.services.ocr_ai import admin_review_retry as retry
from app.services.admin_ai_workflow_service import AdminAiWorkflowService
from tests.page_review_fixtures import text_report
from tests.test_page_review import fixture, inspector


TEXT = "Bé An đọc sách."


def completed_report(orchestrator):
    provider = orchestrator.providers[0]
    value = text_report(TEXT)
    value.update(status="PROVISIONAL", text_safety_status="PROVISIONAL",
                 image_safety_status="UNASSESSED_NO_VISION_MODEL")
    value["provider_events"][0].update(provider=provider.name, model=provider.model,
                                       duration_ms=250, retry_count=0, output_mode="json_schema")
    return value


class RetryEvidenceTests(unittest.IsolatedAsyncioTestCase):
    async def run_outage_then_recovery(self, *, mode="false", change=None, during_review=None,
                                       fail_again=False, sibling_held=None, outage_kind="source", terminal=False):
        image = fixture()
        image_sha = hashlib.sha256(image).hexdigest()
        clock = [datetime.now(timezone.utc)]
        workflow_id, actor_id, book_id, page_id, revision_id = [uuid4() for _ in range(5)]
        digest = content_hash(TEXT)
        row = SimpleNamespace(
            Id=workflow_id, ActorId=actor_id, BookId=book_id, PageId=page_id, PageRevisionId=revision_id,
            CandidateText=TEXT, CandidateHash=digest, CandidateVersion=1,
            SourceImageSha256=image_sha, ImagePath="synthetic/catalog/page.jpg", InputText=TEXT,
            OriginalOcrHash=digest, AdminInputHash=digest, InputWords=[],
            ImageSafetyStatus="UNASSESSED_NO_VISION_MODEL", SafetyInputHash=None,
            Suitability=None, SafetyStatus="PENDING", Findings=[], UncertainWordIndices=[],
            SafetyMetadata={}, SafetyHistory=[], ReviewEvents=[], ProviderEvents=[],
            ProofreadMetadata={}, CorrectionSuggestions=[], Stage="CHILD_SAFETY_SCANNING",
            Status="CHILD_SAFETY_SCANNING", WorkerId="worker-a", Attempts=5 if terminal else 1,
            TotalChunks=1, CompletedChunks=0, RetryAfter=None, ErrorCode=None,
            LeaseExpiresAt=clock[0]+timedelta(minutes=3), UpdatedAt=clock[0], CreatedAt=clock[0],
        )
        book = SimpleNamespace(Title="Nhà em", Author=None, IsDeleted=False, VisibilityScope="CATALOG")
        session = SimpleNamespace(scalar=AsyncMock(return_value=row), get=AsyncMock(return_value=book),
                                  commit=AsyncMock(), rollback=AsyncMock())

        @asynccontextmanager
        async def session_factory():
            yield session

        config = OcrCorrectionConfig(local_enabled=True, cloud_enabled=False)
        safety = ChildSafetyOrchestrator(config)
        safety.analyze = AsyncMock(return_value=completed_report(safety))
        vision = inspector()
        vision.inspect.return_value["printed_text"] = TEXT
        vision.read_print.return_value = TEXT
        if outage_kind == "final_review":
            vision.proofread.side_effect = [asyncio.TimeoutError(), {"child_safety": "SAFE", "spelling": "CORRECT"}]
        now = SimpleNamespace(now=lambda _: clock[0])
        with (
            patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": mode}),
            patch.object(worker, "datetime", now), patch.object(repository, "datetime", now),
            patch.object(worker, "AsyncSessionLocal", session_factory),
            patch.object(repository.AdminAiWorkflowRepository, "image_is_held",
                         new=AsyncMock(return_value=False, side_effect=sibling_held)),
            patch.object(worker, "_progress_loop", new=AsyncMock()),
            patch.object(worker, "build_child_safety_orchestrator", return_value=safety),
            patch.object(worker, "download_object", side_effect=([RuntimeError("synthetic storage outage"),
                          RuntimeError("second synthetic outage"), image] if fail_again else
                          [image, image] if outage_kind == "final_review" else
                          [RuntimeError("synthetic storage outage"), image])) as source,
            patch("app.services.ocr_ai.page_review.PageVision", return_value=vision),
            patch.object(worker, "_promote_reviewed", new_callable=AsyncMock) as promote,
            patch.object(worker, "_compute_retry_delay_seconds", return_value=35),
            patch.object(worker, "_schedule_delayed_admin_ai_wakeup"),
        ):
            await worker._process(workflow_id, "worker-a")
            self.assertEqual(row.ErrorCode, "AI_UNAVAILABLE" if outage_kind == "final_review" else "PAGE_IMAGE_UNAVAILABLE")
            self.assertNotIn("page_review", row.SafetyMetadata)
            self.first_failure_event = deepcopy(row.ReviewEvents[-1])
            promote.assert_not_awaited()
            if outage_kind == "source":
                vision.proofread.assert_not_awaited()
            else:
                vision.proofread.assert_awaited_once()
            if terminal:
                self.assertEqual(row.Status, "FAILED")
                return row, safety, vision, source, promote
            self.assertEqual(row.Status, "QUEUED")
            clock[0] += timedelta(seconds=36)
            if change is not None:
                change(row, book, clock, safety)
            if during_review is not None:
                during_review(row, book, vision, clock)
            self.assertEqual(await repository.AdminAiWorkflowRepository(session).claim_next("worker-b", lease_seconds=180), workflow_id)
            await worker._process(workflow_id, "worker-b")
            if fail_again:
                self.assertEqual(row.Status, "QUEUED")
                self.assertNotIn(retry.CHECKPOINT_KEY, row.ReviewEvents[-1])
                promote.assert_not_awaited()
                clock[0] += timedelta(seconds=36)
                self.assertEqual(await repository.AdminAiWorkflowRepository(session).claim_next("worker-c", lease_seconds=180), workflow_id)
                await worker._process(workflow_id, "worker-c")
            return row, safety, vision, source, promote

    async def test_clean_report_source_outage_then_retries_only_remaining_review(self):
        row, safety, vision, source, promote = await self.run_outage_then_recovery()
        self.assertEqual(safety.analyze.await_count, 1)
        self.assertEqual(source.call_count, 2)
        vision.proofread.assert_awaited_once()
        vision.inspect.assert_not_awaited()
        vision.read_print.assert_not_awaited()
        self.assertEqual(row.Status, "READY_FOR_ADMIN_REVIEW")
        self.assertEqual(row.SafetyMetadata["page_review"]["image_safety"], "NOT_CHECKED")
        self.assertEqual(len(row.ProviderEvents), 1)
        promote.assert_awaited_once()


    async def test_strict_mode_reuses_text_only_but_still_inspects_image_and_literal_print(self):
        row, safety, vision, source, promote = await self.run_outage_then_recovery(mode="true")
        self.assertEqual(safety.analyze.await_count, 1)
        self.assertEqual(source.call_count, 2)
        vision.inspect.assert_awaited()
        vision.read_print.assert_awaited_once()
        vision.proofread.assert_awaited_once()
        self.assertEqual(row.SafetyMetadata["page_review"]["image_safety"], "SAFE")
        promote.assert_awaited_once()

    async def test_identity_expiry_manual_action_and_provider_config_changes_require_a_fresh_scan(self):
        def manual(row, _book, clock, _safety):
            row.Status = "FAILED"
            AdminAiWorkflowService.prepare_retry(row, row.ActorId, clock[0])

        def provider(_row, _book, _clock, safety):
            safety.config = replace(safety.config, local=replace(safety.config.local, model="fixture-new-model"))
            safety.providers = [SafetyProvider("ollama_local", "fixture-new-model", "ollama")]
            safety.analyze.return_value = completed_report(safety)

        changes = {
            "actor": lambda row, *_: setattr(row, "ActorId", uuid4()),
            "book": lambda row, *_: setattr(row, "BookId", uuid4()),
            "page": lambda row, *_: setattr(row, "PageId", uuid4()),
            "revision": lambda row, *_: setattr(row, "PageRevisionId", uuid4()),
            "candidate version": lambda row, *_: setattr(row, "CandidateVersion", 2),
            "source path": lambda row, *_: setattr(row, "ImagePath", "synthetic/replaced/page.jpg"),
            "context": lambda _row, book, *_: setattr(book, "Title", "Tên mới"),
            "provider config": provider,
            "expiry": lambda _row, _book, clock, _safety: clock.__setitem__(0, clock[0]+timedelta(minutes=6)),
            "manual retry": manual,
            "manual same-version event": lambda row, *_: row.ReviewEvents.append({"event": "WORKFLOW_STAGE_RETRY_QUEUED"}),
            "missing provider evidence": lambda row, *_: row.ProviderEvents.clear(),
            "contradictory evidence": lambda row, *_: row.SafetyHistory.append({
                "reason": "PROOFREADING_CHANGED_CONTENT_HASH", "suitability": "NOT_RECOMMENDED",
                "findings": [{"category": "FIXTURE"}], "metadata": {"page_review_reason": "CHECK_CONTENT"},
            }),
        }
        for label, change in changes.items():
            with self.subTest(change=label):
                row, safety, vision, source, promote = await self.run_outage_then_recovery(change=change)
                self.assertEqual(safety.analyze.await_count, 2)
                self.assertEqual(source.call_count, 2)
                vision.inspect.assert_not_awaited()
                if label == "contradictory evidence":
                    self.assertEqual(row.SafetyMetadata.get("page_review_reason"), "CHECK_CONTENT")
                    promote.assert_not_awaited()

    async def test_switch_to_strict_mode_requires_a_fresh_scan_and_full_image_evidence(self):
        def switch(*_):
            os.environ["VIREAD_BOOK_IMAGE_REVIEW_ENABLED"] = "true"
        row, safety, vision, _source, promote = await self.run_outage_then_recovery(change=switch)
        self.assertEqual(safety.analyze.await_count, 2)
        vision.inspect.assert_awaited()
        vision.read_print.assert_awaited_once()
        self.assertEqual(row.SafetyMetadata["page_review"]["image_safety"], "SAFE")
        promote.assert_awaited_once()

    async def test_second_outage_does_not_renew_checkpoint_or_duplicate_provider_audit(self):
        row, safety, vision, source, promote = await self.run_outage_then_recovery(fail_again=True)
        self.assertEqual(safety.analyze.await_count, 2)
        self.assertEqual(source.call_count, 3)
        self.assertEqual(len(row.ProviderEvents), 2)
        self.assertIn(retry.CHECKPOINT_KEY, self.first_failure_event)
        self.assertNotIn(retry.CHECKPOINT_KEY, row.ReviewEvents[0])
        self.assertNotIn(retry.CHECKPOINT_KEY, row.ReviewEvents[1])
        vision.proofread.assert_awaited_once()
        promote.assert_awaited_once()

    async def test_terminal_and_downstream_ai_outage_never_create_a_checkpoint(self):
        row, safety, vision, source, promote = await self.run_outage_then_recovery(terminal=True)
        self.assertEqual(safety.analyze.await_count, 1)
        self.assertEqual(source.call_count, 1)
        self.assertIsNone(row.RetryAfter)
        self.assertNotIn(retry.CHECKPOINT_KEY, row.ReviewEvents[-1])
        vision.proofread.assert_not_awaited()
        promote.assert_not_awaited()
        row, safety, vision, source, promote = await self.run_outage_then_recovery(outage_kind="final_review")
        self.assertEqual(safety.analyze.await_count, 2)
        self.assertEqual(source.call_count, 2)
        self.assertEqual(vision.proofread.await_count, 2)
        self.assertNotIn(retry.CHECKPOINT_KEY, row.ReviewEvents[0])
        promote.assert_awaited_once()

    async def test_review_rollout_and_prompt_version_change_invalidate_checkpoint(self):
        with patch.object(retry, "_review_code_digest", side_effect=["a"*64, "b"*64]):
            row, safety, _vision, _source, _promote = await self.run_outage_then_recovery()
            self.assertEqual(safety.analyze.await_count, 2)
        with patch.object(worker, "CHILD_SAFETY_PROMPT_VERSION", "fixture-before"):
            def change(*_):
                worker.CHILD_SAFETY_PROMPT_VERSION = "fixture-after"
            row, safety, _vision, _source, _promote = await self.run_outage_then_recovery(change=change)
            self.assertEqual(safety.analyze.await_count, 2)

    async def test_changed_source_and_new_final_safety_hold_never_publish(self):
        row, safety, _vision, _source, promote = await self.run_outage_then_recovery(
            change=lambda row, *_: setattr(row, "SourceImageSha256", "e"*64),
        )
        self.assertEqual(safety.analyze.await_count, 2)
        self.assertEqual(row.SafetyMetadata["page_review_reason"], "IMAGE_CHANGED")
        self.assertNotIn("page_review", row.SafetyMetadata)
        promote.assert_not_awaited()

        def unsafe(_row, _book, vision, _clock):
            vision.proofread.return_value = {"child_safety": "UNSAFE", "spelling": "CORRECT"}
        row, safety, vision, _source, promote = await self.run_outage_then_recovery(during_review=unsafe)
        self.assertEqual(safety.analyze.await_count, 1)
        vision.proofread.assert_awaited_once()
        self.assertEqual(row.SafetyMetadata["page_review_reason"], "CHECK_CONTENT")
        self.assertNotIn("page_review", row.SafetyMetadata)
        promote.assert_not_awaited()

    async def test_final_lock_rechecks_the_cached_identity_and_sibling_hold(self):
        def edit_during_review(row, _book, vision, _clock):
            async def proofread(*_):
                row.CandidateVersion += 1
                return {"child_safety": "SAFE", "spelling": "CORRECT"}
            vision.proofread.side_effect = proofread
        row, safety, _vision, _source, promote = await self.run_outage_then_recovery(during_review=edit_during_review)
        self.assertEqual(safety.analyze.await_count, 1)
        self.assertEqual(row.Status, "QUEUED")
        self.assertNotIn("page_review", row.SafetyMetadata)
        self.assertEqual(row.ReviewEvents[-1]["event"], "WORKFLOW_RETRY_EVIDENCE_INVALIDATED")
        promote.assert_not_awaited()
        row, safety, _vision, _source, promote = await self.run_outage_then_recovery(sibling_held=[False, True])
        self.assertEqual(safety.analyze.await_count, 1)
        self.assertEqual(row.Status, "QUEUED")
        self.assertNotIn("page_review", row.SafetyMetadata)
        promote.assert_not_awaited()

    async def test_reuse_expires_during_a_long_final_review_and_is_not_promoted(self):
        def expire_during_review(row, _book, vision, clock):
            async def proofread(*_):
                clock[0] += timedelta(minutes=5)
                # Live heartbeat may extend the claim while the final
                # review is running; the cached stage's age is independent.
                row.LeaseExpiresAt = clock[0] + timedelta(minutes=3)
                return {"child_safety": "SAFE", "spelling": "CORRECT"}
            vision.proofread.side_effect = proofread
        row, safety, _vision, _source, promote = await self.run_outage_then_recovery(
            during_review=expire_during_review,
        )
        self.assertEqual(safety.analyze.await_count, 1)
        self.assertEqual(row.Status, "QUEUED")
        self.assertNotIn("page_review", row.SafetyMetadata)
        self.assertEqual(row.ReviewEvents[-1]["event"], "WORKFLOW_RETRY_EVIDENCE_INVALIDATED")
        promote.assert_not_awaited()

    async def test_internal_checkpoint_does_not_expose_text_or_source_and_public_audit_remains(self):
        row, _safety, _vision, _source, _promote = await self.run_outage_then_recovery()
        event = self.first_failure_event
        value = event[retry.CHECKPOINT_KEY]
        self.assertNotIn(retry.CHECKPOINT_KEY, row.ReviewEvents[0])
        self.assertNotIn(TEXT, str(value))
        self.assertNotIn(row.ImagePath, str(value))
        self.assertNotIn(str(row.ActorId), str(value))
        self.assertEqual(value["report"]["image_safety_status"], "UNASSESSED_NO_VISION_MODEL")
        visible = retry.public_review_history([event])
        self.assertNotIn(retry.CHECKPOINT_KEY, visible[0])
        self.assertEqual(visible[0]["error_code"], retry.SOURCE_OUTAGE)
        self.assertEqual(visible[0]["attempt"], 1)


class CheckpointEvidenceValidationTests(unittest.TestCase):
    def test_only_unambiguous_complete_positive_configured_provider_evidence_is_checkpointed(self):
        safety = ChildSafetyOrchestrator(OcrCorrectionConfig(local_enabled=True, cloud_enabled=False))
        report = completed_report(safety)
        snapshot = {"retry_row_binding": "b"*64, "book_context": "Nhà em", "candidate_hash": content_hash(TEXT),
                    "review_events": [], "attempts": 1}
        now = datetime.now(timezone.utc)
        def make(value):
            return retry.make_checkpoint(snapshot, TEXT, safety, value, checked_at=now,
                                         prompt_version=worker.CHILD_SAFETY_PROMPT_VERSION)
        self.assertIsNotNone(make(report))
        for name, patch_value in (
            ("missing chunks", {"chunks_completed": 0}),
            ("incomplete", {"all_chunks_completed": False}),
            ("nonpositive", {"suitability": "REVIEW_REQUIRED"}),
            ("findings", {"findings": [{"category": "FIXTURE"}]}),
            ("contradictory image", {"image_safety_status": "AI_CONFIRMED_SAFE"}),
            ("extra raw payload", {"raw_response": "fixture private body"}),
            ("different text", {"content_hash": "f"*64}),
        ):
            with self.subTest(name=name):
                self.assertIsNone(make({**report, **patch_value}))
        for name, patch_value in (
            ("unknown provider", {"provider": "unknown"}),
            ("unknown model", {"model": "unknown"}),
            ("provider failure", {"availability": False}),
            ("fallback schema", {"output_mode": "json_fallback"}),
            ("provider retry", {"retry_count": 1}),
            ("extra raw payload", {"raw_response": "fixture private body"}),
        ):
            with self.subTest(name=name):
                self.assertIsNone(make({**report, "provider_events": [{**report["provider_events"][0], **patch_value}]}))
        self.assertIsNone(make({**report, "provider_events": report["provider_events"]*2}))
        failure = {**report["provider_events"][0], "availability": False, "http_status": 503,
                   "error_code": "PROVIDER_UNAVAILABLE", "successful_chunks": 0, "failed_chunks": 1}
        self.assertIsNone(make({**report, "provider_events": [failure, *report["provider_events"]]}))
