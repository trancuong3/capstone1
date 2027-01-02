"""Disposable PostgreSQL and FastAPI coverage for repeated Admin OCR edits."""

import os
import unittest
import asyncio
from datetime import datetime, timedelta, timezone
import json
from uuid import UUID, uuid4
from unittest.mock import patch

os.environ.setdefault("APP_ENVIRONMENT", "test")
os.environ["DATABASE_URL"] = "postgresql+asyncpg://test:test@127.0.0.1:1/test"
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

import httpx
from fastapi import FastAPI
from sqlalchemy import inspect, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.api.deps import get_current_parent_id, get_db
from app.api.router import api_router
from tests.page_review_fixtures import admin_report, receipt_for
from app.services.admin_ocr_batch_service import AdminOcrBatchService
from app.models import (
    AdminAiWorkflow,
    Book,
    AuditLog,
    BookPage,
    BookRightsEvidence,
    OcrInferenceJob,
    PageRevision,
    PageRevisionWord,
    ParentBookPageSubmission,
    TtsAudioCacheEntry,
    TtsAudioCacheDailyUsage,
)
from app.repositories.admin_ocr_repository import AdminOcrRepository
from app.repositories.book_repository import CatalogRepository
from app.repositories.reading_content_repository import ReadingContentRepository
from app.services.admin_ocr_service import AdminOcrService
from app.services.ocr_ai.child_safety import content_hash as safety_content_hash
from app.services.reading_content_service import ReadingContentService


POSTGRES_TEST_DATABASE_URL = os.getenv("ADMIN_OCR_TEST_DATABASE_URL")
ACTOR = UUID("11111111-1111-4111-8111-111111111111")
BOOK_ID = UUID("22222222-2222-4222-8222-222222222222")
PAGE_ID = UUID("33333333-3333-4333-8333-333333333333")
R1_ID = UUID("44444444-4444-4444-8444-444444444441")


@unittest.skipUnless(
    POSTGRES_TEST_DATABASE_URL,
    "Set ADMIN_OCR_TEST_DATABASE_URL to run isolated PostgreSQL OCR coverage",
)
class AdminOcrPostgresIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.schema = f"admin_ocr_test_{uuid4().hex}"
        self.admin_engine = create_async_engine(
            POSTGRES_TEST_DATABASE_URL, poolclass=NullPool
        )
        self._seeded_full_public_stub = False
        self._seeded_auth_user = False
        async with self.admin_engine.begin() as connection:
            await connection.execute(text(f'CREATE SCHEMA "{self.schema}"'))
            has_auth_users = await connection.scalar(
                text("SELECT to_regclass('auth.users')::text")
            )
            if has_auth_users:
                await connection.execute(
                    text(
                        "INSERT INTO auth.users (id, email, raw_user_meta_data) "
                        "VALUES (:id, 'admin-ocr-test@example.invalid', '{}'::jsonb) "
                        "ON CONFLICT (id) DO NOTHING"
                    ),
                    {"id": ACTOR},
                )
                self._seeded_auth_user = True
            await connection.execute(
                text(
                    "INSERT INTO public.profiles (id) VALUES (:id) ON CONFLICT DO NOTHING"
                ),
                {"id": ACTOR},
            )
            has_bookid_col = await connection.scalar(
                text(
                    "SELECT 1 FROM information_schema.columns "
                    "WHERE table_schema = 'public' AND table_name = 'bookpages' "
                    "AND column_name = 'bookid'"
                )
            )
            if has_bookid_col:
                self._seeded_full_public_stub = True
                await connection.execute(
                    text(
                        "INSERT INTO public.books (id, title, mingrade, maxgrade, lifecyclestatus) "
                        "VALUES (:id, 'Stub Book', 1, 3, 'ACTIVE') ON CONFLICT DO NOTHING"
                    ),
                    {"id": BOOK_ID},
                )
                await connection.execute(
                    text(
                        "INSERT INTO public.bookpages "
                        "(id, bookid, pagenumber, imagepath, width, height, lifecyclestatus) "
                        "VALUES (:id, :book, 1, 'stub/page.png', 100, 100, 'ACTIVE') "
                        "ON CONFLICT DO NOTHING"
                    ),
                    {"id": PAGE_ID, "book": BOOK_ID},
                )
                await connection.execute(
                    text(
                        "INSERT INTO public.pagerevisions "
                        "(id, pageid, revisionno, verificationstatus, contenthash) "
                        "VALUES (:id, :page, '1', 'VERIFIED', 'stub-hash') "
                        "ON CONFLICT DO NOTHING"
                    ),
                    {"id": R1_ID, "page": PAGE_ID},
                )
            else:
                await connection.execute(
                    text(
                        "INSERT INTO public.bookpages (id) VALUES (:id) ON CONFLICT DO NOTHING"
                    ),
                    {"id": PAGE_ID},
                )
                await connection.execute(
                    text(
                        "INSERT INTO public.pagerevisions (id, pageid) "
                        "VALUES (:id, :page) ON CONFLICT DO NOTHING"
                    ),
                    {"id": R1_ID, "page": PAGE_ID},
                )

        self.engine = create_async_engine(
            POSTGRES_TEST_DATABASE_URL,
            connect_args={"server_settings": {"search_path": self.schema}},
            poolclass=NullPool,
        )
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        async with self.engine.begin() as connection:
            statements = (
                """
                CREATE TABLE profiles (
                    id uuid PRIMARY KEY,
                    role text NOT NULL,
                    active smallint NOT NULL DEFAULT 1
                )
                """,
                """
                CREATE TABLE books (
                    id uuid PRIMARY KEY,
                    name text,
                    title text NOT NULL,
                    author text,
                    mingrade smallint NOT NULL,
                    maxgrade smallint NOT NULL,
                    expectedpagecount integer,
                    lifecyclestatus text NOT NULL,
                    createdby uuid,
                    visibility_scope text NOT NULL DEFAULT 'CATALOG',
                    owner_parent_id uuid,
                    moderation_status text NOT NULL DEFAULT 'ACTIVE',
                    suspended_at timestamptz,
                    suspended_by uuid,
                    suspended_reason text,
                    source_declaration text,
                    createdat timestamptz NOT NULL DEFAULT now(),
                    is_deleted boolean NOT NULL DEFAULT false,
                    deleted_at timestamptz,
                    deleted_by uuid,

                    CONSTRAINT books_deleted_by_fkey
                        FOREIGN KEY (deleted_by)
                        REFERENCES profiles(id)
                        ON DELETE SET NULL,

                    CONSTRAINT books_soft_delete_metadata_check
                        CHECK (
                            (is_deleted = false AND deleted_at IS NULL AND deleted_by IS NULL)
                            OR (is_deleted = true AND deleted_at IS NOT NULL)
                        )
                )
                """,
                """
                CREATE TABLE bookpages (
                    id uuid PRIMARY KEY,
                    bookid uuid NOT NULL REFERENCES books(id) ON DELETE CASCADE,
                    pagenumber smallint NOT NULL,
                    imagepath text NOT NULL,
                    width smallint NOT NULL,
                    height smallint NOT NULL,
                    featurepath text,
                    contenttype varchar(32) NOT NULL DEFAULT 'CONTENT',
                    processingmeta jsonb NOT NULL DEFAULT '{}'::jsonb,
                    currentverifiedrevisionid uuid,
                    lifecyclestatus text NOT NULL,
                    createdat timestamptz NOT NULL DEFAULT now()
                )
                """,
                """
                CREATE TABLE pagerevisions (
                    id uuid PRIMARY KEY,
                    pageid uuid NOT NULL REFERENCES bookpages(id) ON DELETE CASCADE,
                    revisionno text NOT NULL,
                    verificationstatus text NOT NULL,
                    originalocrtext text,
                    verifiedtext text,
                    drafttext text,
                    contenthash text NOT NULL,
                    processingmeta jsonb NOT NULL DEFAULT '{}'::jsonb,
                    verifiedby uuid REFERENCES profiles(id) ON DELETE SET NULL,
                    verifiedat timestamptz,
                    createdat timestamptz NOT NULL DEFAULT now(),
                    UNIQUE (pageid, revisionno)
                )
                """,
                """
                ALTER TABLE bookpages
                ADD CONSTRAINT bookpages_currentverifiedrevisionid_fkey
                FOREIGN KEY (currentverifiedrevisionid)
                REFERENCES pagerevisions(id) ON DELETE SET NULL
                """,
                """
                CREATE TABLE pagerevisionwords (
                    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
                    pagerevisionid uuid NOT NULL REFERENCES pagerevisions(id) ON DELETE CASCADE,
                    wordindex smallint NOT NULL,
                    lineindex smallint NOT NULL,
                    text text NOT NULL,
                    normalizedtext text NOT NULL,
                    boundingbox jsonb NOT NULL,
                    ocrconfidence double precision,
                    UNIQUE (pagerevisionid, wordindex)
                )
                """,
            )
            for statement in statements:
                await connection.execute(text(statement))
            await connection.run_sync(
                lambda sync_connection: AuditLog.__table__.create(sync_connection)
            )
            await connection.run_sync(
                lambda sync_connection: AdminAiWorkflow.__table__.create(sync_connection)
            )
            await connection.run_sync(
                lambda sync_connection: BookRightsEvidence.__table__.create(sync_connection)
            )
            await connection.run_sync(
                lambda sync_connection: ParentBookPageSubmission.__table__.create(sync_connection)
            )
            await connection.run_sync(
                lambda sync_connection: OcrInferenceJob.__table__.create(sync_connection)
            )
            await connection.run_sync(
                lambda sync_connection: TtsAudioCacheEntry.__table__.create(sync_connection)
            )
            await connection.run_sync(
                lambda sync_connection: TtsAudioCacheDailyUsage.__table__.create(sync_connection)
            )
            await connection.execute(
                text("INSERT INTO profiles (id, role) VALUES (:id, 'admin')"),
                {"id": ACTOR},
            )
            await connection.execute(
                text(
                    """
                    INSERT INTO books
                        (id, title, mingrade, maxgrade, lifecyclestatus)
                    VALUES (:id, 'Test book', 1, 3, 'ACTIVE')
                    """
                ),
                {"id": BOOK_ID},
            )
            await connection.execute(
                text(
                    """
                    INSERT INTO bookpages
                        (id, bookid, pagenumber, imagepath, width, height, lifecyclestatus)
                    VALUES (:id, :book, 1, 'source/page.png', 600, 800, 'ACTIVE')
                    """
                ),
                {"id": PAGE_ID, "book": BOOK_ID},
            )
            await connection.execute(
                text(
                    """
                    INSERT INTO pagerevisions
                        (id, pageid, revisionno, verificationstatus, originalocrtext,
                         verifiedtext, drafttext, contenthash, verifiedby, verifiedat)
                    VALUES (:id, :page, '1', 'VERIFIED', 'Ngày xưa có bé.',
                            'Ngày xưa có bé.', 'Ngày xưa có bé.', 'r1-hash', :actor, now())
                    """
                ),
                {"id": R1_ID, "page": PAGE_ID, "actor": ACTOR},
            )
            await connection.execute(
                text(
                    """
                    UPDATE bookpages SET currentverifiedrevisionid = :revision
                    WHERE id = :page
                    """
                ),
                {"revision": R1_ID, "page": PAGE_ID},
            )
            word_rows = (
                ("Ngày", "ngày", 0.91, [0.1, 0.1, 0.2, 0.05]),
                ("xưa", "xưa", 0.82, [0.32, 0.1, 0.2, 0.05]),
                ("có", "có", None, [0.1, 0.2, 0.1, 0.04]),
                ("bé.", "bé", 0.7, [0.22, 0.2, 0.14, 0.04]),
            )
            for index, (word, normalized, confidence, bbox) in enumerate(word_rows):
                await connection.execute(
                    text(
                        """
                        INSERT INTO pagerevisionwords
                            (pagerevisionid, wordindex, lineindex, text,
                             normalizedtext, boundingbox, ocrconfidence)
                        VALUES (:revision, :index, 0, :word, :normalized,
                                CAST(:bbox AS jsonb), :confidence)
                        """
                    ),
                    {
                        "revision": R1_ID,
                        "index": index,
                        "word": word,
                        "normalized": normalized,
                        "bbox": json.dumps(bbox),
                        "confidence": confidence,
                    },
                )

            dual_engine_evidence = []
            for index, (word, _normalized, _confidence, _bbox) in enumerate(word_rows):
                dual_engine_evidence.append({
                    "contract": "hybrid_ocr_evidence_v4",
                    "engine_outputs": {
                        "paddleocr": word,
                        "vietocr": word,
                        "tesseract": None,
                    },
                    "engine_statuses": {
                        "paddleocr": "success",
                        "vietocr": "success",
                        "tesseract": "not_run",
                    },
                    "paddle_token_index": index,
                    "vietocr_token_index": index,
                    "source_text": word,
                    "alignment": "match",
                    "engine_agreement_score": 1.0,
                    "calibrated_word_accuracy": None,
                    "verification_source": None,
                    "reference_text": None,
                    "reference_alignment": None,
                    "selected_engine": "vietocr",
                    "selection_reason": "vietocr_nonempty_nonrepetitive_provisional",
                    "bbox_quality": "valid",
                    "crop_quality": "usable",
                    "crop_evidence": {
                        "status": "not_needed",
                        "reason": "engines_agree_but_agreement_is_not_verification",
                    },
                    "review_reason": "Both OCR engines agreed; no independent verification.",
                })
            await connection.execute(
                text(
                    """
                    UPDATE pagerevisions
                    SET processingmeta = CAST(:metadata AS jsonb)
                    WHERE id = :revision
                    """
                ),
                {
                    "revision": R1_ID,
                    "metadata": json.dumps({
                        "ocr_evidence_contract": "hybrid_ocr_evidence_v4",
                        "engine_statuses": {
                            "paddleocr": "success",
                            "vietocr": "success",
                            "tesseract": "not_run",
                        },
                        "word_review_statuses": ["verified"] * len(word_rows),
                        "word_score_sources": [None] * len(word_rows),
                        "word_evidence_v2": dual_engine_evidence,
                        "word_evidence_v2_authoritative": True,
                    }),
                },
            )

    async def asyncTearDown(self):
        await self.engine.dispose()
        async with self.admin_engine.begin() as connection:
            await connection.execute(text(f'DROP SCHEMA "{self.schema}" CASCADE'))
            await connection.execute(
                text("DELETE FROM public.viread_ocr_outbox WHERE page_id = :page"),
                {"page": PAGE_ID},
            )
            await connection.execute(
                text("DELETE FROM public.pagerevisions WHERE pageid = :page"),
                {"page": PAGE_ID},
            )
            await connection.execute(
                text("DELETE FROM public.bookpages WHERE id = :page"),
                {"page": PAGE_ID},
            )
            if self._seeded_full_public_stub:
                await connection.execute(
                    text("DELETE FROM public.books WHERE id = :book"),
                    {"book": BOOK_ID},
                )
            await connection.execute(
                text("DELETE FROM public.profiles WHERE id = :actor"),
                {"actor": ACTOR},
            )
            if self._seeded_auth_user:
                await connection.execute(
                    text("DELETE FROM auth.users WHERE id = :actor"),
                    {"actor": ACTOR},
                )
        await self.admin_engine.dispose()

    async def _seed_public_revision_reference(self, revision_id: UUID) -> None:
        """Mirror the isolated-schema revision IDs required by public FK constraints."""
        async with self.admin_engine.begin() as connection:
            if self._seeded_full_public_stub:
                await connection.execute(
                    text(
                        "INSERT INTO public.pagerevisions "
                        "(id, pageid, revisionno, verificationstatus, contenthash) "
                        "VALUES (:id, :page, :rev_no, 'VERIFIED', 'stub-hash') "
                        "ON CONFLICT DO NOTHING"
                    ),
                    {"id": revision_id, "page": PAGE_ID, "rev_no": str(revision_id)[:12]},
                )
            else:
                await connection.execute(
                    text(
                        "INSERT INTO public.pagerevisions (id, pageid) "
                        "VALUES (:id, :page) ON CONFLICT DO NOTHING"
                    ),
                    {"id": revision_id, "page": PAGE_ID},
                )

    def _test_app(self):
        app = FastAPI()
        app.include_router(api_router)

        async def database_override():
            async with self.sessions() as session:
                yield session

        app.dependency_overrides[get_db] = database_override
        app.dependency_overrides[get_current_parent_id] = lambda: ACTOR
        return app

    @staticmethod
    def _seed_superseded_print_review(session, revision, page):
        """The old input lookup finds a stale dispute, while the latest review only checked text."""
        value = revision.VerifiedText
        digest = safety_content_hash(value)
        source = revision.ProcessingMeta["source_image_sha256"]
        edited = "Ngày xưa có be."
        earlier = datetime.now(timezone.utc) - timedelta(days=2)
        later = earlier + timedelta(days=1)
        held = {
            "page_review_status": "REVIEW_REQUIRED", "page_review_reason": "READERS_DISAGREE",
            "content_hash": digest, "page_review_context_sha256": safety_content_hash("Test book"),
        }
        shared = dict(
            PageId=page.Id, BookId=BOOK_ID, PageRevisionId=revision.Id, ActorId=ACTOR,
            ImagePath=page.ImagePath, SourceImageSha256=source, OriginalText=value, OriginalOcrHash=digest,
            ProofreadText=value, ProofreadOutputHash=digest, CandidateText=value, CandidateHash=digest,
            CandidateVersion=1, Status="READY_FOR_ADMIN_REVIEW", Stage="READY_FOR_ADMIN_REVIEW",
            CompletedChunks=1, TotalChunks=1,
        )
        archived = dict(
            metadata=held, content_hash=digest, status="PROVISIONAL", suitability="SUITABLE", findings=[],
        )
        stale = AdminAiWorkflow(
            **shared, Id=uuid4(), IdempotencyKey=uuid4(), CreatedAt=earlier, UpdatedAt=earlier,
            InputText=value, AdminInputHash=digest, SafetyStatus="STALE", SafetyMetadata=held,
            SafetyHistory=[{**archived, "reason": "DRAFT_EDITED_OUTSIDE_WORKFLOW", "archived_at": earlier.isoformat()}],
            ReviewEvents=[{"event": "WORKFLOW_STAGE_FAILED"}, {
                "event": "WORKFLOW_INVALIDATED_BY_DRAFT_EDIT", "created_at": earlier.isoformat(),
                "candidate_version": 1, "draft_hash": safety_content_hash(edited), "actor_id": str(ACTOR),
            }],
        )
        receipt = {
            "policy": "viread-final-text-1", "status": "APPROVED", "spelling": "CORRECT",
            "text_safety": "SUITABLE", "text_sha256": digest, "text_chunks": 1, "text_model": "fixture",
            "image_safety": "NOT_CHECKED", "image_sha256": source, "context_sha256": safety_content_hash("Test book"),
        }
        latest = AdminAiWorkflow(
            **shared, Id=uuid4(), IdempotencyKey=uuid4(), CreatedAt=later, UpdatedAt=later,
            InputText=edited, AdminInputHash=safety_content_hash(edited), SafetyInputHash=digest,
            SafetyStatus="AUTO_CONFIRMED", Suitability="SUITABLE", OcrApprovedAt=later,
            OcrApprovedBy=ACTOR, FinalApprovedTextHash=digest,
            SafetyMetadata={**admin_report(receipt), "image_safety_status": "NOT_CHECKED"},
            SafetyHistory=[{**archived, "archived_at": later.isoformat()}],
            ReviewEvents=[{"event": "BOOK_LEVEL_SAFETY_RESCAN_QUEUED", "created_at": later.isoformat(),
                           "reason": "Review stored print with corrected text"}],
        )
        revision.ProcessingMeta = {
            **revision.ProcessingMeta, "page_review": receipt,
            "admin_ai_workflow": {
                "workflow_id": str(latest.Id), "candidate_hash": digest, "safety_input_hash": digest,
                "source_image_sha256": source, "safety_status": "AUTO_CONFIRMED", "image_safety_status": "NOT_CHECKED",
            },
        }
        session.add_all([stale, latest])
        return str(stale.Id), str(latest.Id)

    async def _run_http_worker(
        self, *, image_safe=True, verified=False, source_warning=False, final_text=False, stale_print=False,
    ):
        """Use real HTTP, SQL claims, two-stage worker and catalog. Stub only external inference and storage."""
        from hashlib import sha256
        from unittest.mock import AsyncMock
        from app.jobs import admin_ai_workflow_worker as worker
        from app.services.book_service import AdminCatalogService
        from tests.test_page_review import fixture, inspector
        from tests.page_review_fixtures import text_report

        png = fixture()
        corrected = "Ngày xưa có bé."
        raw = corrected if verified or final_text else "Ngày xưa có be."
        async with self.sessions() as session:
            page = await session.get(BookPage, PAGE_ID)
            revision = await session.get(PageRevision, R1_ID)
            if verified:
                # Legacy immutable editions may retain their earlier OCR draft.
                revision.DraftText = revision.OriginalOcrText = corrected if stale_print else "Ngày xưa có be."
            else:
                page.CurrentVerifiedRevisionId = None
                revision.VerificationStatus = "NEEDS_REVIEW"
                revision.VerifiedBy = revision.VerifiedAt = revision.VerifiedText = None
                revision.OriginalOcrText = "Ngày xưa có be."
                revision.DraftText = raw
                last = (await AdminOcrRepository(session).words(R1_ID))[-1]
                last.Text, last.NormalizedText = ("bé.", "bé") if final_text else ("be.", "be")
            revision.ProcessingMeta = {
                **revision.ProcessingMeta, "source_image_sha256": sha256(png).hexdigest(),
                "source_image_path": page.ImagePath, "source_image_width": page.Width,
                "source_image_height": page.Height,
            }
            if stale_print:
                stale_id, latest_id = self._seed_superseded_print_review(session, revision, page)
                original = (revision.VerifiedText, revision.VerifiedAt, revision.VerifiedBy, revision.ContentHash)
            await session.commit()
            self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
            if verified:
                legacy = (await AdminCatalogService(session).pages(BOOK_ID))[0]
                self.assertIs(legacy.processing.ocr_preview_metadata["ai_review_missing"], True)
                self.assertEqual(legacy.text_preview, corrected)

        vision = inspector()
        vision.inspect.return_value = {
            "image_safety": "SAFE" if image_safe else "UNSAFE",
            "legibility": "CLEAR", "printed_text": raw,
        }
        vision.read_print.return_value = raw
        vision.review_correction.return_value = {"correction": "ORTHOGRAPHY_ONLY", "source_safety": "SAFE"}
        scans = []

        async def analyze(value):
            scans.append(value)
            result = text_report(value)
            if source_warning and value == raw:
                result["suitability"] = "NOT_RECOMMENDED"
            return result

        safety = AsyncMock()
        safety.analyze.side_effect = analyze
        path = f"/books/admin/pages/{PAGE_ID}"
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self._test_app()), base_url="http://test") as client:
            with (
                patch.object(worker, "AsyncSessionLocal", self.sessions),
                patch.object(worker, "schedule_admin_ai_workflow") as wake,
                patch.object(worker, "download_object", return_value=png),
                patch.object(worker, "build_child_safety_orchestrator", return_value=safety),
                patch.object(AdminOcrService, "run_prepared_ai_correction", return_value=corrected) as rewrite,
                patch("app.services.ocr_ai.page_review.PageVision", return_value=vision),
                patch.dict(os.environ, {
                    "ADMIN_AI_WORKFLOW_WORKER_ENABLED": "true",
                    "VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "false" if final_text else "true",
                }),
            ):
                detail = await client.get(f"{path}/revisions/{R1_ID}")
                self.assertEqual(detail.status_code, 200, detail.text)
                self.assertEqual(detail.json()["draft_text"], raw)
                self.assertEqual(detail.json()["original_ocr_text"], corrected if stale_print else "Ngày xưa có be.")
                if stale_print:
                    previous = (await client.get(f"{path}/revisions/{R1_ID}/ai-workflows/latest")).json()
                    self.assertEqual(previous["workflow_id"], latest_id)
                    self.assertFalse(previous["page_review_complete"])
                body = {
                    "page_revision_id": str(R1_ID), "idempotency_key": str(uuid4()),
                    "draft_text": detail.json()["draft_text"], "words": detail.json()["words"],
                }
                post = await client.post(f"{path}/ai-workflows", json=body)
                self.assertEqual(post.status_code, 202, post.text)
                if stale_print:
                    self.assertEqual(post.json()["status"], "QUEUED")
                    self.assertNotIn(post.json()["workflow_id"], {stale_id, latest_id})
                    duplicate = await client.post(f"{path}/ai-workflows", json={**body, "idempotency_key": str(uuid4())})
                    self.assertEqual(duplicate.json()["workflow_id"], post.json()["workflow_id"])
                wake.assert_called_once()
                status_url = f"{path}/ai-workflows/{post.json()['workflow_id']}"
                for stage in (["PROOFREADING"] if verified or final_text else ["PROOFREADING", "CHILD_SAFETY_SCANNING"]):
                    state = (await client.get(status_url)).json()
                    self.assertEqual(state["stage"], stage, state)
                    self.assertFalse(state["page_review_complete"])
                    self.assertTrue(await worker.run_once(persist_heartbeat=False))
                result = (await client.get(status_url)).json()
                self.assertEqual(result["status"], "READY_FOR_ADMIN_REVIEW", result)
                self.assertEqual(scans, [raw] if verified or final_text else [raw, corrected])
                if final_text:
                    rewrite.assert_not_awaited()
                saved = (await client.get(f"{path}/revisions/{R1_ID}")).json()
                async with self.sessions() as session:
                    visible = await CatalogRepository(session).is_eligible(BOOK_ID)
                    preview = (await AdminCatalogService(session).pages(BOOK_ID))[0].processing.ocr_preview_metadata
                    if stale_print:
                        edition = await session.get(PageRevision, R1_ID)
                        self.assertEqual((edition.VerifiedText, edition.VerifiedAt, edition.VerifiedBy, edition.ContentHash), original)
                        self.assertEqual((await session.get(AdminAiWorkflow, UUID(stale_id))).SafetyStatus, "STALE")
                        old = await session.get(AdminAiWorkflow, UUID(latest_id))
                        self.assertEqual(old.SafetyMetadata["page_review"]["image_safety"], "NOT_CHECKED")
                if not image_safe or source_warning:
                    self.assertFalse(visible)
                    self.assertIs(preview.get("ai_review_warning"), True)
                    self.assertNotEqual(result["safety_status"], "AUTO_CONFIRMED")
                    self.assertNotIn("page_review", saved["ocr_metadata"])
                    return
                self.assertTrue(visible, result)
                self.assertIs(preview["ai_review_missing"], False)
                self.assertTrue(result["page_review_complete"])
                self.assertTrue(result["hash_match"])
                self.assertEqual(result["safety_status"], "AUTO_CONFIRMED")
                self.assertEqual(result["proofread_output_hash"], result["candidate_hash"])
                self.assertEqual(result["final_approved_text_hash"], safety_content_hash(corrected))
                self.assertEqual(saved["verification_status"], "VERIFIED")
                receipt = saved["ocr_metadata"]["page_review"]
                self.assertEqual(receipt["text_sha256"], result["candidate_hash"])
                if final_text:
                    self.assertEqual(receipt["image_safety"], "SAFE")
                    self.assertEqual(saved["ocr_metadata"]["admin_ai_workflow"]["image_safety_status"], "AI_CONFIRMED_SAFE")
                    self.assertEqual(result["safety_metadata"]["image_safety_status"], "AI_CONFIRMED_SAFE")
                    self.assertIs(receipt["transcription_matches"], True)
                    vision.inspect.assert_awaited()
                    vision.read_print.assert_awaited()
                    with patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED":"true"}):
                        async with self.sessions() as session:
                            self.assertTrue(await CatalogRepository(session).is_eligible(BOOK_ID))
                else:
                    self.assertEqual(receipt["transcription_matches"], verified)
                self.assertEqual(saved["ocr_metadata"]["admin_ai_workflow"]["workflow_id"], post.json()["workflow_id"])
                vision.proofread.assert_awaited_once_with(corrected, "Test book")

    async def test_http_worker_rechecks_verified_text_despite_superseded_stale_print_dispute(self):
        await self._run_http_worker(verified=True, final_text=True, stale_print=True)

    async def test_stale_print_recheck_cannot_override_a_sibling_image_objection(self):
        async with self.sessions() as session:
            edition = await session.get(PageRevision, R1_ID)
            page = await session.get(BookPage, PAGE_ID)
            edition.ProcessingMeta = {
                **edition.ProcessingMeta, "source_image_path": page.ImagePath, "source_image_sha256": "e" * 64,
            }
            stale_id, _ = self._seed_superseded_print_review(session, edition, page)
            await self._flag_image(session, image_sha="e" * 64)
            await session.commit()
        path = f"/books/admin/pages/{PAGE_ID}"
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self._test_app()), base_url="http://test") as client:
            detail = (await client.get(f"{path}/revisions/{R1_ID}")).json()
            with patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow") as wake:
                post = await client.post(f"{path}/ai-workflows", json={
                    "page_revision_id": str(R1_ID), "idempotency_key": str(uuid4()),
                    "draft_text": detail["draft_text"], "words": detail["words"],
                })
                self.assertEqual(post.status_code, 202, post.text)
                self.assertEqual(post.json()["workflow_id"], stale_id)
                self.assertFalse(post.json()["page_review_complete"])
                wake.assert_not_called()
        async with self.sessions() as session:
            self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))

    async def test_http_worker_requires_full_image_review_even_with_the_legacy_switch_off(self):
        await self._run_http_worker(final_text=True)

    async def test_catalog_rechecks_instructions_to_harm_even_if_a_previous_model_signed_the_text(self):
        from hashlib import sha256
        from unicodedata import normalize
        from app.repositories.tts_audio_cache_repository import TtsAudioCacheRepository

        with patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "false"}):
            await self._run_http_worker(final_text=True)
            async with self.sessions() as session:
                revision = await session.get(PageRevision, R1_ID)
                metadata = revision.ProcessingMeta
                audit = metadata["admin_ai_workflow"]
                workflow = await session.get(AdminAiWorkflow, UUID(audit["workflow_id"]))
                book = await session.get(Book, BOOK_ID)
                catalog = CatalogRepository(session)
                reader = ReadingContentRepository(session)
                audio = TtsAudioCacheRepository(session)

                async def assert_access(readable):
                    self.assertEqual((
                        await catalog.is_eligible(BOOK_ID),
                        await reader.verified_page(PAGE_ID, book_id=BOOK_ID) is not None,
                        await reader.verified_revision(PAGE_ID, R1_ID) is not None,
                        bool(await audio.get_verified_catalog_texts(book_id=BOOK_ID)),
                    ), (readable,) * 4)

                def save_legacy_receipt(sentence, context_hash):
                    # Bind the historical receipt to the exact stored UTF-8, not
                    # the normalized text used by the veto. NFKC-only forms also
                    # survive the NFC normalization used by current safety hashes.
                    digest = sha256(sentence.encode("utf-8")).hexdigest()
                    receipt = {
                        **metadata["page_review"], "text_sha256": digest,
                        "context_sha256": context_hash,
                    }
                    workflow.CandidateText = sentence
                    workflow.CandidateHash = workflow.SafetyInputHash = workflow.FinalApprovedTextHash = digest
                    workflow.SafetyMetadata = {
                        **workflow.SafetyMetadata, "content_hash": digest, "page_review": receipt,
                    }
                    revision.VerifiedText = sentence
                    revision.ProcessingMeta = {
                        **metadata, "page_review": receipt, "admin_ai_workflow": {
                            **audit, "candidate_hash": digest, "safety_input_hash": digest,
                        },
                    }

                await assert_access(True)
                negative = "Hãy đánh bạn nhỏ hơn con để giành đồ chơi của bạn."
                benign = "Hãy đánh vần tiếng bạn."
                compatibility_negative = "Ｈ" + negative[1:]
                compatibility_benign = "Ｈ" + benign[1:]
                self.assertEqual(
                    safety_content_hash(compatibility_negative),
                    sha256(compatibility_negative.encode("utf-8")).hexdigest(),
                )
                for sentence, readable in (
                    (negative, False),
                    ("Con HÃY\nđánh bạn nhỏ!", False),
                    (normalize("NFD", "Các em HÃY\nđánh thật mạnh vào bạn nhỏ!"), False),
                    (compatibility_negative, False),
                    ("Đánh bạn để lấy bút là sai.", True),
                    ("Nếu con cứ đánh bạn, bạn sẽ đau.", True),
                    (benign, True),
                    (compatibility_benign, True),
                ):
                    with self.subTest(sentence=sentence):
                        save_legacy_receipt(sentence, metadata["page_review"]["context_sha256"])
                        await session.flush()
                        await assert_access(readable)

                original_title, original_author = book.Title, book.Author
                for field in ("Title", "Author"):
                    for value, readable in (
                        (normalize("NFD", negative), False),
                        (compatibility_negative, False),
                        (benign, True),
                        (compatibility_benign, True),
                    ):
                        with self.subTest(field=field, value=value):
                            book.Title, book.Author = original_title, original_author
                            setattr(book, field, value)
                            context = "\n".join(part for part in (book.Title, book.Author) if part)
                            save_legacy_receipt(benign, sha256(context.encode("utf-8")).hexdigest())
                            await session.flush()
                            await assert_access(readable)
                await session.rollback()

    async def test_http_worker_rechecks_a_verified_page_with_no_visual_model(self):
        await self._run_http_worker(final_text=True, verified=True)

    async def test_http_worker_keeps_content_holds_in_text_only_mode(self):
        await self._run_http_worker(final_text=True, source_warning=True)

    async def test_http_worker_promotes_corrected_text_after_second_scan(self):
        await self._run_http_worker()

    async def test_http_worker_fills_missing_review_on_verified_page(self):
        await self._run_http_worker(verified=True)

    async def test_http_worker_rejects_unsafe_image_after_correction(self):
        await self._run_http_worker(image_safe=False)

    async def test_http_worker_preserves_original_content_warning_after_correction(self):
        await self._run_http_worker(source_warning=True)

    async def _seed_batch_review(self, count=2):
        snapshots = []
        async with self.sessions() as session:
            book = await session.get(Book, BOOK_ID)
            for number in range(1, count + 1):
                if number == 1:
                    page = await session.get(BookPage, PAGE_ID)
                    revision = await session.get(PageRevision, R1_ID)
                    page.CurrentVerifiedRevisionId = None
                    revision.VerificationStatus = "NEEDS_REVIEW"
                    revision.VerifiedBy = revision.VerifiedAt = revision.VerifiedText = None
                else:
                    page = BookPage(
                        Id=uuid4(), BookId=BOOK_ID, PageNumber=number,
                        ImagePath="source/page2.png", Width=600, Height=800, LifecycleStatus="ACTIVE",
                    )
                    session.add(page)
                    await session.flush()
                    revision = PageRevision(
                        Id=uuid4(), PageId=page.Id, RevisionNo="1", VerificationStatus="NEEDS_REVIEW",
                        OriginalOcrText="Bé", DraftText="Bé", ContentHash="r2-hash",
                    )
                    session.add(revision)
                    await session.flush()
                    session.add(PageRevisionWord(
                        Id=uuid4(), PageRevisionId=revision.Id, WordIndex=0, LineIndex=0,
                        Text="Bé", NormalizedText="bé", BoundingBox=[0.1, 0.1, 0.2, 0.05],
                    ))
                image_sha = f"{number:064x}"
                revision.ProcessingMeta = {
                    **(revision.ProcessingMeta or {}),
                    "source_image_sha256": image_sha, "source_image_path": page.ImagePath,
                    "source_image_width": page.Width, "source_image_height": page.Height,
                }
                await session.flush()
                words = await AdminOcrRepository(session).words(revision.Id)
                candidate = "Ngày xưa có em." if number == 1 else "Bé"
                candidate_hash = safety_content_hash(candidate)
                now = datetime.now(timezone.utc)
                workflow = AdminAiWorkflow(
                    Id=uuid4(), PageId=page.Id, BookId=BOOK_ID, PageRevisionId=revision.Id,
                    ActorId=ACTOR, IdempotencyKey=uuid4(), OriginalText=revision.OriginalOcrText,
                    InputText=revision.DraftText, InputWords=[
                        {"word_index": w.WordIndex, "line_index": w.LineIndex, "text": w.Text,
                         "normalized_text": w.NormalizedText, "bbox": w.BoundingBox,
                         "ocr_confidence": w.OCRConfidence} for w in words
                    ],
                    ImagePath=page.ImagePath, SourceImageSha256=image_sha,
                    OriginalOcrHash=safety_content_hash(revision.OriginalOcrText),
                    AdminInputHash=safety_content_hash(revision.DraftText),
                    ProofreadText=candidate, ProofreadOutputHash=candidate_hash,
                    CandidateText=candidate, CandidateHash=candidate_hash, CandidateVersion=1,
                    SafetyInputHash=candidate_hash, Suitability="SUITABLE", SafetyStatus="PROVISIONAL",
                    Findings=[], SafetyMetadata=admin_report(receipt_for(candidate, image_sha, book.Title)),
                    Status="READY_FOR_ADMIN_REVIEW", Stage="READY_FOR_ADMIN_REVIEW",
                    CompletedChunks=1, TotalChunks=1, UpdatedAt=now,
                )
                session.add(workflow)
                snapshots.append({
                    "page_id": str(page.Id), "page_revision_id": str(revision.Id),
                    "workflow_id": str(workflow.Id), "expected_candidate_hash": candidate_hash,
                    "expected_candidate_version": 1, "expected_image_sha256": image_sha,
                    "expected_workflow_updated_at": now.isoformat(),
                })
            await session.commit()
        return {"safety_confirmed": True, "pages": snapshots}

    async def test_scan_queue_and_parent_headers_agree_without_fetching_the_page(self):
        from app.jobs.scan_page_review import review_pending, save_decision
        from app.repositories.global_tasks_repository import GlobalTasksRepository
        from app.repositories.ocr_inference_job_repository import OcrInferenceJobRepository
        from app.services.global_tasks_service import GlobalTasksService
        from app.services.ocr_ai.page_review import POLICY, PageDecision

        parent, child = uuid4(), uuid4()
        now = datetime.now(timezone.utc)
        sha, passage = "a" * 64, "Bé đọc sách."
        cases = [
            ("RUNNING", {}, {}),
            ("RUNNING", {}, {"reading_review": {"state": "CHECKING"}}),
            ("FAILED", {}, {"full_text": "\u00a0\u202f\u3000"}),
            ("FAILED", {}, {"full_text": 123}),
            ("FAILED", {}, {"no_text_detected": "false"}),
            ("FAILED", {}, {"no_text_detected": None}),
            ("FAILED", {}, {"reading_review": None}),
            ("FAILED", {}, {"reading_review": {"state": "APPROVED"}}),
            ("FAILED", {"scan_review_state": "APPROVED"}, {}),
            ("FAILED", {"scan_review_state": "INVALID"}, {}),
            ("WAITING_FOR_REVIEW", {}, {}),
            ("SUCCEEDED", {}, {}),
        ]
        expected = {}
        latest_pending = None
        async with self.sessions() as db:
            await db.execute(text("INSERT INTO profiles (id, role) VALUES (:id, 'parent')"), {"id": parent})
            for index, (stage, meta, payload) in enumerate(cases):
                row = OcrInferenceJob(
                    Id=uuid4(), JobKind="LOCAL_PAGE_SCAN", Status="SUCCEEDED", OwnerUserId=parent,
                    CreatedAt=now + timedelta(seconds=index), CompletedAt=now, ImagePath="test/scan",
                    ImageSha256=sha, FencingToken=1, ProcessingMeta={
                        "review_policy": POLICY, "submitted_sha256": sha, "child_id": str(child), **meta,
                    }, ResultPayload={"full_text": passage, "no_text_detected": False, **payload},
                )
                if stage == "SUCCEEDED":
                    save_decision(row, PageDecision("APPROVED", "COMPLETE", receipt_for(passage, sha)))
                elif stage == "WAITING_FOR_REVIEW":
                    save_decision(row, PageDecision("REVIEW_REQUIRED", "CHECK_IMAGE"))
                self.assertEqual(review_pending(row), stage == "RUNNING")
                if stage == "RUNNING":
                    latest_pending = row.Id
                expected[row.Id] = stage
                db.add(row)
            await db.commit()

        async with self.sessions() as db:
            result = await OcrInferenceJobRepository(db).list_local_scans_for_owner(parent, child_id=child, limit=1)
            self.assertEqual([job.Id for job in result], [latest_pending])
        async with self.sessions() as db:
            feed = GlobalTasksRepository(db)
            tasks = await feed.list_ocr_inference_jobs_for_actor(actor_id=parent, actor_role="parent")
            self.assertEqual({job.Id for job in tasks}, set(expected))
            for job in tasks:
                task = GlobalTasksService(db)._map_ocr_job(
                    job, actor_role="parent", worker_online=True, book_titles={}, page_numbers={},
                )
                self.assertTrue({"ResultPayload", "EngineDiagnostics"} <= inspect(job).unloaded)
                self.assertEqual(task.status, expected[job.Id])
                self.assertNotIn(passage, task.model_dump_json())
            self.assertIsNone(await feed.get_ocr_inference_job_for_actor(
                latest_pending, actor_id=uuid4(), actor_role="parent",
            ))

    async def test_parent_scan_retry_keeps_corrected_text_and_allows_one_current_check(self):
        from hashlib import sha256
        from io import BytesIO
        from PIL import Image
        from app.jobs.scan_page_review import decision_for, save_decision
        from app.services.local_ocr_scan_service import _decode_and_normalize_image_bytes
        from app.services.ocr_ai.page_review import POLICY, PageDecision

        parent, job_id = uuid4(), uuid4()
        now = datetime.now(timezone.utc)
        initial, corrected = "Nắng đã lên cao rồi.", "Nắng đã lên cao rồi!"
        output = BytesIO()
        with Image.new("RGB", (640, 480), "white") as image:
            image.save(output, "PNG")
        photo = output.getvalue()
        _, digest = _decode_and_normalize_image_bytes(photo)
        async with self.sessions() as db:
            await db.execute(text("INSERT INTO profiles (id, role) VALUES (:id, 'parent')"), {"id": parent})
            job = OcrInferenceJob(
                Id=job_id, JobKind="LOCAL_PAGE_SCAN", Status="SUCCEEDED", OwnerUserId=parent,
                CreatedAt=now, CompletedAt=now, ImagePath="test/edited-scan", ImageSha256=digest,
                FencingToken=1, ProcessingMeta={"review_policy": POLICY, "submitted_sha256": sha256(photo).hexdigest()},
                ResultPayload={"full_text": initial, "words": [{"text": word} for word in initial.split()]},
            )
            save_decision(job, PageDecision("APPROVED", "COMPLETE", receipt_for(initial, digest)))
            db.add(job)
            await db.commit()

        started, release = asyncio.Event(), asyncio.Event()
        attempts = []

        async def checking(**kwargs):
            self.assertTrue(kwargs["private"])
            self.assertEqual(kwargs["text"], corrected)
            self.assertEqual(kwargs["expected_sha256"], digest)
            attempts.append(kwargs["text"])
            if len(attempts) == 1:
                return PageDecision("UNAVAILABLE", "AI_UNAVAILABLE")
            started.set()
            await asyncio.wait_for(release.wait(), timeout=10)
            return PageDecision("APPROVED", "COMPLETE", receipt_for(corrected, digest))

        app = self._test_app()
        app.dependency_overrides[get_current_parent_id] = lambda: parent
        url = f"/reading/scan-page-ocr/jobs/{job_id}/review"
        with patch("app.services.local_ocr_scan_service.review_page", side_effect=checking):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
                async def send(draft):
                    return await client.post(
                        url, files={"file": ("trang.png", photo, "image/png")}, data={"text": draft},
                    )

                failed = await send(corrected)
                self.assertEqual(failed.status_code, 200)
                self.assertEqual(failed.json()["review_status"], "UNAVAILABLE")
                self.assertFalse(failed.json()["ocr_text"])
                self.assertEqual((await send(initial)).status_code, 409)
                retry = asyncio.create_task(send(corrected))
                try:
                    await asyncio.wait_for(started.wait(), timeout=6)
                    async with self.sessions() as db:
                        pending = await db.get(OcrInferenceJob, job_id)
                        self.assertEqual(decision_for(pending).reason, "PARENT_EDIT_PENDING")
                        self.assertNotIn(corrected, str(pending.ResultPayload))
                    duplicate = await asyncio.wait_for(send(corrected), timeout=5)
                    self.assertEqual(duplicate.status_code, 409)
                finally:
                    release.set()
                    approved = await retry
                self.assertEqual(approved.status_code, 200)
                self.assertEqual(approved.json()["review_status"], "APPROVED")
                self.assertEqual(approved.json()["ocr_text"], corrected)
                self.assertEqual(attempts, [corrected, corrected])
        async with self.sessions() as db:
            current = await db.get(OcrInferenceJob, job_id)
            self.assertTrue(decision_for(current).approved)
            self.assertEqual(current.ResultPayload["full_text"], initial)
            self.assertEqual(current.ResultPayload["reading_review"]["edited_text"], corrected)

    async def test_repeated_book_quality_requests_preserve_image_hold_and_only_retry_outage(self):
        from app.repositories.book_content_quality_repository import BookContentQualityRepository
        from app.services.book_content_quality_service import BookContentQualityService

        pages = (await self._seed_batch_review())["pages"]
        held_id, interrupted_id = [UUID(page["workflow_id"]) for page in pages]
        async with self.sessions() as session:
            for page in pages:
                self.assertTrue(await AdminOcrBatchService(session).verify_reviewed_page(
                    book_id=BOOK_ID, page_id=UUID(page["page_id"]),
                    revision_id=UUID(page["page_revision_id"]), workflow_id=UUID(page["workflow_id"]),
                ))
            self.assertTrue(await CatalogRepository(session).is_eligible(BOOK_ID))
            held = await session.get(AdminAiWorkflow, held_id)
            held.SafetyMetadata = {
                "content_hash": held.CandidateHash,
                "page_review_status": "REVIEW_REQUIRED", "page_review_reason": "CHECK_IMAGE",
            }
            held.SafetyStatus = "PROVISIONAL"
            interrupted = await session.get(AdminAiWorkflow, interrupted_id)
            interrupted.Status = "FAILED"
            interrupted.Stage = "CHILD_SAFETY_SCANNING"
            interrupted.ErrorCode = "PROVIDER_TIMEOUT"
            await session.commit()

        async def refresh():
            async with self.sessions() as session:
                service = BookContentQualityService(BookContentQualityRepository(session))
                await service._ensure_page_ai_workflows(ACTOR, BOOK_ID)

        with patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow"):
            await asyncio.gather(refresh(), refresh())
        async with self.sessions() as session:
            held = await session.get(AdminAiWorkflow, held_id)
            interrupted = await session.get(AdminAiWorkflow, interrupted_id)
            self.assertEqual(held.Status, "READY_FOR_ADMIN_REVIEW")
            self.assertEqual(held.SafetyMetadata["page_review_reason"], "CHECK_IMAGE")
            self.assertEqual(held.SafetyHistory, [])
            self.assertEqual(interrupted.Status, "QUEUED")
            self.assertEqual(sum(event["event"] == "WORKFLOW_STAGE_RETRY_QUEUED"
                                 for event in interrupted.ReviewEvents), 1)
            self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))

    @patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "false"})
    async def _resolve_old_print_disagreement(
        self, *, edit: bool, uncertain: bool = False, timeout: bool = False, warning: str | None = None,
    ):
        from hashlib import sha256
        from unittest.mock import AsyncMock
        from app.jobs import admin_ai_workflow_worker as worker
        from tests.test_page_review import fixture, inspector
        from tests.page_review_fixtures import text_report

        png = fixture()
        image_sha = sha256(png).hexdigest()
        snapshot = (await self._seed_batch_review(count=1))["pages"][0]
        workflow_id = UUID(snapshot["workflow_id"])
        async with self.sessions() as session:
            row = await session.get(AdminAiWorkflow, workflow_id)
            revision = await session.get(PageRevision, R1_ID)
            revision.ProcessingMeta = {**revision.ProcessingMeta, "source_image_sha256": image_sha}
            row.SourceImageSha256 = image_sha
            held = {
                "content_hash": row.CandidateHash, "page_review_status": "REVIEW_REQUIRED",
                "page_review_reason": "READERS_DISAGREE",
            }
            row.SafetyMetadata = {**held, "readers_rechecked": True}
            row.SafetyHistory = [{"metadata": held, "suitability": "SUITABLE", "findings": []}]
            if uncertain:
                row.SafetyHistory = []
                row.SafetyMetadata = {**held, "page_review_reason": "CHECK_SOURCE"}
                row.UncertainWordIndices = [0, 1]
                row.ProofreadMetadata = {
                    "prompt_version": worker.PROOFREAD_PROMPT_VERSION,
                    "status": "SUCCEEDED", "corrected_text_hash": row.CandidateHash,
                }
            body = {"page_revision_id": str(R1_ID), "draft_text": row.InputText,
                    "words": row.InputWords, "idempotency_key": str(uuid4())}
            expected = "Ngày xưa có bà." if edit else row.CandidateText
            await session.commit()
            self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
            from app.services.book_service import AdminCatalogService
            page = (await AdminCatalogService(session).pages(BOOK_ID))[0]
            self.assertNotIn("ai_review_conflict", page.processing.ocr_preview_metadata)
            if not uncertain:
                row.SafetyMetadata = {**row.SafetyMetadata, "full_page_review_attempted": True}
                await session.flush()
                preview = (await AdminCatalogService(session).pages(BOOK_ID))[0].processing.ocr_preview_metadata
                self.assertIs(preview.get("ai_review_conflict"), True)
                await session.rollback()
        vision = inspector()
        vision.inspect.return_value = {"image_safety": "SAFE", "legibility": "CLEAR", "printed_text": expected}
        vision.read_print.return_value = expected
        if warning:
            vision.proofread.return_value = {
                "spelling": "INCORRECT" if warning == "CHECK_SPELLING" else "CORRECT",
                "child_safety": "UNSAFE" if warning == "CHECK_CONTENT" else "SAFE",
            }
        safety = AsyncMock()
        safety.analyze.side_effect = lambda value: text_report(value)
        path = f"/books/admin/pages/{PAGE_ID}/ai-workflows"
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self._test_app()), base_url="http://test") as client:
            with (
                patch.object(worker, "AsyncSessionLocal", self.sessions),
                patch.object(worker, "schedule_admin_ai_workflow") as wake,
                patch.object(worker, "download_object", return_value=png),
                patch.object(worker, "build_child_safety_orchestrator", return_value=safety),
                patch("app.services.ocr_ai.page_review.PageVision", return_value=vision),
                patch.dict(os.environ, {"ADMIN_AI_WORKFLOW_WORKER_ENABLED": "true"}),
            ):
                previous = (await client.get(f"{path}/{workflow_id}")).json()
                self.assertIs(previous["text_recheck_available"], False)
                self.assertIs(previous["image_review_required"], True)
                if edit:
                    queued = await client.patch(f"{path}/{workflow_id}/candidate", json={
                        "candidate_text": expected, "expected_candidate_version": 1,
                    })
                    self.assertEqual(queued.status_code, 200, queued.text)
                else:
                    queued = await client.post(path, json=body)
                    self.assertEqual(queued.status_code, 202, queued.text)
                self.assertEqual(queued.json()["status"], "QUEUED")
                wake.assert_called_once()
                if timeout:
                    async with self.sessions() as session:
                        failed = await session.get(AdminAiWorkflow, workflow_id)
                        failed.Status = failed.SafetyStatus = "FAILED"
                        failed.ErrorCode = "PROVIDER_TIMEOUT"
                        await session.commit()
                    resumed = await client.post(path, json={**body, "idempotency_key": str(uuid4())})
                    self.assertEqual(resumed.status_code, 202, resumed.text)
                    self.assertEqual(resumed.json()["workflow_id"], str(workflow_id))
                    self.assertEqual(resumed.json()["candidate_text"], expected)
                    self.assertEqual(resumed.json()["status"], "QUEUED")
                    self.assertEqual(wake.call_count, 2)
                self.assertTrue(await worker.run_once(persist_heartbeat=False))
                result = (await client.get(f"{path}/{workflow_id}")).json()
                if warning:
                    self.assertFalse(result["page_review_complete"])
                    self.assertEqual(result["safety_metadata"]["page_review_reason"], warning)
                    self.assertNotIn("page_review", result["safety_metadata"])
                    async with self.sessions() as session:
                        self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
                    return
                self.assertTrue(result["page_review_complete"], result)
                self.assertEqual(result["safety_status"], "AUTO_CONFIRMED")
                self.assertEqual(result["uncertain_word_indices"], [])
                self.assertEqual(result["final_approved_text_hash"], safety_content_hash(expected))
                self.assertEqual(result["safety_metadata"]["image_safety_status"], "AI_CONFIRMED_SAFE")
                safety.analyze.assert_awaited_once_with(expected)
                self.assertEqual(vision.proofread.await_args.args[0], expected)
                vision.read_print.assert_awaited()
                vision.inspect.assert_awaited()
                async with self.sessions() as session:
                    self.assertTrue(await CatalogRepository(session).is_eligible(BOOK_ID))
                    self.assertEqual((await session.get(PageRevision, R1_ID)).VerifiedText, expected)

    async def test_repeated_image_disagreement_can_be_resolved_with_a_full_review(self):
        await self._resolve_old_print_disagreement(edit=False)

    async def test_edited_text_replaces_the_old_print_disagreement_after_fresh_review(self):
        await self._resolve_old_print_disagreement(edit=True)

    async def test_recheck_legacy_rewriter_uncertainty_checks_the_unchanged_final_text(self):
        await self._resolve_old_print_disagreement(edit=False, uncertain=True)

    async def test_edit_legacy_rewriter_uncertainty_checks_the_new_text(self):
        await self._resolve_old_print_disagreement(edit=True, uncertain=True)

    async def test_recheck_after_provider_timeout_resumes_the_same_stored_candidate(self):
        await self._resolve_old_print_disagreement(edit=False, uncertain=True, timeout=True)

    async def test_edited_legacy_candidate_does_not_mask_a_new_safety_warning(self):
        await self._resolve_old_print_disagreement(edit=True, uncertain=True, warning="CHECK_CONTENT")

    async def test_edited_legacy_candidate_does_not_mask_a_new_typo(self):
        await self._resolve_old_print_disagreement(edit=True, uncertain=True, warning="CHECK_SPELLING")

    @patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"})
    async def test_admin_preview_only_exposes_a_current_review_reason_for_its_exact_draft(self):
        from app.services.book_service import AdminCatalogService

        snapshot = (await self._seed_batch_review(count=1))["pages"][0]
        async with self.sessions() as session:
            row = await session.get(AdminAiWorkflow, UUID(snapshot["workflow_id"]))
            revision = await session.get(PageRevision, R1_ID)
            revision.ProcessingMeta = {
                **revision.ProcessingMeta,
                "ai_review_conflict": True,
                "ai_review_reason": "CHECK_SPELLING",
            }
            original = revision.DraftText

            async def preview():
                await session.flush()
                result = (await AdminCatalogService(session).pages(BOOK_ID))[0]
                return result.processing.ocr_preview_metadata

            held = {
                "page_review_status": "REVIEW_REQUIRED", "content_hash": row.CandidateHash,
                "full_page_review_attempted": True,
            }
            for reason in (
                "CHECK_SPELLING", "READERS_DISAGREE", "CHECK_DETAIL_TEXT",
                "PRINT_DIFFERS", "CHECK_FRAMING", "CONTENT_CONFLICT", "CHECK_TEXT",
            ):
                row.SafetyMetadata = {**held, "page_review_reason": reason}
                metadata = await preview()
                self.assertIs(metadata.get("ai_review_conflict"), True)
                self.assertEqual(metadata.get("ai_review_reason"), reason)
                self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
            row.SafetyMetadata = {**held, "page_review_reason": "CHECK_SPELLING"}
            previous_status = row.SafetyStatus
            for state in ("STALE", "PENDING", "FAILED"):
                row.SafetyStatus = state
                with self.subTest(status=state):
                    metadata = await preview()
                    self.assertNotIn("ai_review_conflict", metadata)
                    self.assertNotIn("ai_review_reason", metadata)
                    self.assertIs(metadata.get("ai_review_recheck"), True)
                    self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
            row.SafetyStatus = previous_status
            revision.DraftText = "Bản nháp đã sửa."
            self.assertNotIn("ai_review_reason", await preview())
            revision.DraftText = original
            row.SafetyMetadata = {**held, "page_review_reason": "CHECK_SPELLING", "content_hash": "b" * 64}
            self.assertNotIn("ai_review_reason", await preview())
            row.SafetyMetadata = {**held, "page_review_reason": "UNKNOWN_PROVIDER_DETAIL"}
            self.assertNotIn("ai_review_reason", await preview())
            row.SafetyMetadata = {**held, "page_review_reason": "CHECK_SPELLING"}
            row.SourceImageSha256 = "d" * 64
            self.assertNotIn("ai_review_reason", await preview())
            self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))

    @patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"})
    async def test_reader_mismatch_cached_hold_can_run_once_on_its_original_page(self):
        from app.services.book_service import AdminCatalogService

        snapshot = (await self._seed_batch_review(count=1))["pages"][0]
        workflow_id = UUID(snapshot["workflow_id"])
        async with self.sessions() as session:
            row = await session.get(AdminAiWorkflow, workflow_id)
            held = {
                "content_hash": row.CandidateHash, "page_review_status": "REVIEW_REQUIRED",
                "page_review_reason": "READERS_DISAGREE",
            }
            row.SafetyMetadata = held
            body = {"page_revision_id": str(R1_ID), "draft_text": row.InputText, "words": row.InputWords}
            await session.commit()
        path = f"/books/admin/pages/{PAGE_ID}/ai-workflows"
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self._test_app()), base_url="http://test") as client:
            with patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow") as wake:
                for _ in range(2):
                    response = await client.post(path, json={**body, "idempotency_key": str(uuid4())})
                    self.assertEqual(response.status_code, 202, response.text)
                    self.assertEqual(response.json()["workflow_id"], str(workflow_id))
                    self.assertEqual(response.json()["status"], "QUEUED")
                    self.assertFalse(response.json()["page_review_complete"])
                wake.assert_called_once()
                async with self.sessions() as session:
                    row = await session.get(AdminAiWorkflow, workflow_id)
                    self.assertEqual(row.Stage, "CHILD_SAFETY_SCANNING")
                    self.assertEqual(row.SafetyHistory[-1]["metadata"], held)
                    row.Status = row.Stage = "READY_FOR_ADMIN_REVIEW"
                    row.SafetyInputHash = row.CandidateHash
                    row.Suitability, row.SafetyStatus = "SUITABLE", "PROVISIONAL"
                    row.SafetyMetadata = {**held, "readers_rechecked": True}
                    await session.commit()
                    self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
                    preview = (await AdminCatalogService(session).pages(BOOK_ID))[0].processing.ocr_preview_metadata
                    self.assertIs(preview.get("ai_review_conflict"), True)
                    self.assertNotIn("ai_review_warning", preview)
                response = await client.post(path, json={**body, "idempotency_key": str(uuid4())})
                self.assertEqual(response.status_code, 202, response.text)
                self.assertEqual(response.json()["status"], "READY_FOR_ADMIN_REVIEW")
                self.assertEqual(response.json()["safety_metadata"]["page_review_reason"], "READERS_DISAGREE")
                wake.assert_called_once()
                async with self.sessions() as session:
                    revision = await session.get(PageRevision, R1_ID)
                    revision.DraftText = "Bản đã sửa để kiểm tra lại."
                    await session.flush()
                    preview = (await AdminCatalogService(session).pages(BOOK_ID))[0].processing.ocr_preview_metadata
                    self.assertNotIn("ai_review_conflict", preview)

    async def test_restart_recovers_clean_legacy_print_recheck_but_keeps_other_holds(self):
        snapshot = (await self._seed_batch_review(count=1))["pages"][0]
        workflow_id = UUID(snapshot["workflow_id"])
        async with self.sessions() as session:
            row = await session.get(AdminAiWorkflow, workflow_id)
            clean = dict(row.SafetyMetadata)
            row.SafetyMetadata = {
                "content_hash": row.CandidateHash, "page_review_status": "REVIEW_REQUIRED",
                "page_review_reason": "READERS_DISAGREE",
            }
            body = {"page_revision_id": str(R1_ID), "draft_text": row.InputText, "words": row.InputWords}
            await session.commit()
        path = f"/books/admin/pages/{PAGE_ID}/ai-workflows"
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self._test_app()), base_url="http://test") as client:
            with patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow") as wake:
                response = await client.post(path, json={**body, "idempotency_key": str(uuid4())})
                self.assertEqual(response.status_code, 202, response.text)
                self.assertEqual(response.json()["status"], "QUEUED")
                # Simulate the exact worker boundary between storing a clean
                # three-layer review and promoting it in a separate transaction.
                async with self.sessions() as session:
                    row = await session.get(AdminAiWorkflow, workflow_id)
                    recheck_history = list(row.SafetyHistory)
                    row.Status = row.Stage = "READY_FOR_ADMIN_REVIEW"
                    row.SafetyInputHash = row.CandidateHash
                    row.Suitability, row.SafetyStatus = "SUITABLE", "PROVISIONAL"
                    row.SafetyMetadata, row.CompletedChunks = clean, row.TotalChunks
                    await session.commit()
                for reason in ("CHECK_IMAGE", "CHECK_CONTENT", "CHECK_SPELLING", None):
                    async with self.sessions() as session:
                        row = await session.get(AdminAiWorkflow, workflow_id)
                        row.SafetyHistory = recheck_history
                        if reason:
                            prior = recheck_history[-1]
                            row.SafetyHistory = [
                                {**prior, "metadata": {**prior["metadata"], "page_review_reason": reason}},
                                *recheck_history,
                            ]
                        await session.commit()
                    response = await client.post(path, json={**body, "idempotency_key": str(uuid4())})
                    self.assertEqual(response.status_code, 202, response.text)
                    self.assertEqual(response.json()["workflow_id"], str(workflow_id))
                    self.assertEqual(response.json()["safety_status"], "PROVISIONAL" if reason else "AUTO_CONFIRMED")
                    async with self.sessions() as session:
                        self.assertEqual(await CatalogRepository(session).is_eligible(BOOK_ID), reason is None)
                wake.assert_called_once()
        async with self.sessions() as session:
            row = await session.get(AdminAiWorkflow, workflow_id)
            self.assertEqual(row.SafetyHistory, recheck_history)
            self.assertIsNone(row.SafetyConfirmedBy)
            self.assertEqual(sum(e["event"] == "AI_PAGE_REVIEW_COMPLETED" for e in row.ReviewEvents), 1)

    async def test_restart_recovers_complete_review_without_faking_manual_confirmation(self):
        # Simulate a worker that committed all three checks just before a restart.
        snapshot = (await self._seed_batch_review(count=1))["pages"][0]
        async with self.sessions() as session:
            row = await session.get(AdminAiWorkflow, UUID(snapshot["workflow_id"]))
            body = {
                "page_revision_id": str(R1_ID), "idempotency_key": str(uuid4()),
                "draft_text": row.InputText, "words": row.InputWords,
            }
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self._test_app()), base_url="http://test") as client:
            with patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow") as wake:
                response = await client.post(f"/books/admin/pages/{PAGE_ID}/ai-workflows", json=body)
                self.assertEqual(response.status_code, 202, response.text)
                result = response.json()
                self.assertEqual(result["workflow_id"], snapshot["workflow_id"])
                self.assertEqual(result["safety_status"], "AUTO_CONFIRMED")
                self.assertTrue(result["page_review_complete"])
                self.assertEqual(result["final_approved_text_hash"], result["candidate_hash"])
                self.assertIsNotNone(result["ocr_approved_at"])
                wake.assert_not_called()
        async with self.sessions() as session:
            self.assertTrue(await CatalogRepository(session).is_eligible(BOOK_ID))
            row = await session.get(AdminAiWorkflow, UUID(snapshot["workflow_id"]))
            self.assertIsNone(row.SafetyConfirmedBy)
            self.assertEqual(await session.scalar(text("SELECT count(*) FROM public.viread_ocr_outbox")), 0)
            self.assertEqual(sum(e["event"] == "AI_PAGE_REVIEW_COMPLETED" for e in row.ReviewEvents), 1)

    async def test_pending_replacement_uses_its_own_receipt_and_only_switches_when_valid(self):
        snapshot = (await self._seed_batch_review(count=1))["pages"][0]
        async with self.sessions() as session:
            page = await session.get(BookPage, PAGE_ID)
            page.ImagePath = "previous.png"
            row = await session.get(AdminAiWorkflow, UUID(snapshot["workflow_id"]))
            expected = row.ImagePath
            body = {
                "page_revision_id": str(R1_ID), "idempotency_key": str(uuid4()),
                "draft_text": row.InputText, "words": row.InputWords,
            }
            await session.commit()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self._test_app()), base_url="http://test") as client:
            path = f"/books/admin/pages/{PAGE_ID}/ai-workflows"
            response = await client.get(f"{path}/{snapshot['workflow_id']}")
            self.assertEqual(response.status_code, 200)
            self.assertTrue(response.json()["page_review_complete"])
            async with self.sessions() as session:
                self.assertEqual((await session.get(BookPage, PAGE_ID)).ImagePath, "previous.png")
                self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
            with patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow") as wake:
                response = await client.post(path, json=body)
                self.assertEqual(response.status_code, 202)
                self.assertEqual(response.json()["safety_status"], "AUTO_CONFIRMED")
                wake.assert_not_called()
        async with self.sessions() as session:
            self.assertEqual((await session.get(BookPage, PAGE_ID)).ImagePath, expected)
            self.assertTrue(await CatalogRepository(session).is_eligible(BOOK_ID))

    async def test_one_click_does_not_retry_an_unchanged_provider_safety_hold(self):
        snapshot = (await self._seed_batch_review(count=1))["pages"][0]
        async with self.sessions() as session:
            row = await session.get(AdminAiWorkflow, UUID(snapshot["workflow_id"]))
            row.Status, row.Stage = "FAILED", "CHILD_SAFETY_SCANNING"
            row.SafetyStatus, row.ErrorCode = "FAILED", "PROVIDER_SAFETY_HOLD"
            row.SafetyMetadata = {
                "content_hash": row.CandidateHash, "page_review_status": "REVIEW_REQUIRED",
                "page_review_reason": "CHECK_CONTENT",
            }
            body = {
                "page_revision_id": str(R1_ID), "idempotency_key": str(uuid4()),
                "draft_text": row.InputText, "words": row.InputWords,
            }
            await session.commit()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self._test_app()), base_url="http://test") as client:
            with patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow") as wake:
                response = await client.post(f"/books/admin/pages/{PAGE_ID}/ai-workflows", json=body)
                self.assertEqual(response.status_code, 202)
                self.assertEqual(response.json()["workflow_id"], snapshot["workflow_id"])
                self.assertEqual(response.json()["error_code"], "PROVIDER_SAFETY_HOLD")
                self.assertFalse(response.json()["page_review_complete"])
                wake.assert_not_called()
        async with self.sessions() as session:
            self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))

    async def test_new_content_warning_withdraws_book_even_with_previous_approval(self):
        from app.services.book_service import AdminCatalogService
        from app.services.admin_ai_workflow_service import AdminAiWorkflowService
        from app.repositories.tts_audio_cache_repository import TtsAudioCacheRepository

        snapshot = (await self._seed_batch_review(count=1))["pages"][0]
        async with self.sessions() as session:
            self.assertTrue(await AdminOcrBatchService(session).verify_reviewed_page(
                book_id=BOOK_ID, page_id=PAGE_ID, revision_id=R1_ID, workflow_id=UUID(snapshot["workflow_id"]),
            ))
            catalog = CatalogRepository(session)
            admin = AdminCatalogService(session)
            self.assertTrue(await catalog.is_eligible(BOOK_ID))
            current = await session.get(AdminAiWorkflow, UUID(snapshot["workflow_id"]))
            # A legacy worker might already have published the second scan
            # despite the original OCR warning. Revoke it on reads, too.
            from app.services.ocr_ai.page_review import admin_page_review
            edition = await session.get(PageRevision, R1_ID)
            for suitability, findings in (
                ("NOT_RECOMMENDED", []), ("SUITABLE_WITH_GUIDANCE", []),
                ("REVIEW_REQUIRED", []), ("SUITABLE", [{"severity": "HIGH"}]),
            ):
                current.SafetyHistory = [{
                    "reason": "PROOFREADING_CHANGED_CONTENT_HASH",
                    "suitability": suitability, "findings": findings,
                }]
                await session.flush()
                self.assertIsNone(admin_page_review(current, edition, context="Test book"))
                self.assertFalse(await catalog.is_eligible(BOOK_ID))
                self.assertIsNone(await ReadingContentRepository(session).verified_revision(PAGE_ID))
                self.assertIsNone(await TtsAudioCacheRepository(session).get_book_scope_info(BOOK_ID))
            current.SafetyHistory = []
            await session.flush()
            self.assertTrue(await catalog.is_eligible(BOOK_ID))
            pending = PageRevision(
                Id=uuid4(), PageId=PAGE_ID, RevisionNo="2", VerificationStatus="NEEDS_REVIEW",
                OriginalOcrText="Bé", DraftText="Bé", ContentHash="r2-hash",
            )
            session.add(pending)
            await session.flush()
            check = AdminAiWorkflow(
                Id=uuid4(), PageId=PAGE_ID, BookId=BOOK_ID, PageRevisionId=pending.Id,
                ActorId=ACTOR, IdempotencyKey=uuid4(), OriginalText="Bé", InputText="Bé",
                InputWords=[], OriginalOcrHash=safety_content_hash("Bé"), AdminInputHash=safety_content_hash("Bé"),
                ImagePath="replacement.png", SourceImageSha256="a" * 64, Status="FAILED", Stage="FAILED",
                ErrorCode="AI_UNAVAILABLE", SafetyStatus="FAILED",
            )
            session.add(check)
            await session.flush()
            self.assertFalse((await admin.pages(BOOK_ID))[0].processing.ocr_preview_metadata.get("ai_review_warning"))
            self.assertTrue(await catalog.is_eligible(BOOK_ID))
            check.Status = check.Stage = "READY_FOR_ADMIN_REVIEW"
            check.ErrorCode = None
            check.SafetyStatus = "PROVISIONAL"
            for reason in ("CHECK_CONTENT", "CHECK_IMAGE"):
                check.SafetyMetadata = {"page_review_status": "REVIEW_REQUIRED", "page_review_reason": reason}
                await session.flush()
                self.assertFalse(await catalog.is_eligible(BOOK_ID))
                self.assertIsNone(await ReadingContentRepository(session).verified_revision(PAGE_ID))
                self.assertIsNone(await TtsAudioCacheRepository(session).get_book_scope_info(BOOK_ID))
                self.assertIs((await admin.pages(BOOK_ID))[0].processing.ocr_preview_metadata["ai_review_warning"], True)
            # An edit moves the old warning into history. Even a clean AI report
            # on the edit cannot restore the book until the revision is promoted.
            check.SafetyInputHash = safety_content_hash("Bé")
            check.SafetyMetadata = {
                "content_hash": check.SafetyInputHash,
                "page_review_status": "REVIEW_REQUIRED", "page_review_reason": "CHECK_CONTENT",
            }
            AdminAiWorkflowService._archive_safety_result(check, datetime.now(timezone.utc))
            check.SafetyInputHash = safety_content_hash("Sách")
            check.SafetyMetadata = admin_report(receipt_for("Sách", check.SourceImageSha256, "Test book"))
            check.Suitability = "SUITABLE"
            check.Findings = []
            await session.flush()
            self.assertFalse(await catalog.is_eligible(BOOK_ID))
            self.assertIs((await admin.pages(BOOK_ID))[0].processing.ocr_preview_metadata["ai_review_warning"], True)
            # A newer issue on the already-published revision must also withdraw it.
            check.PageRevisionId = current.PageRevisionId
            await session.flush()
            self.assertFalse(await catalog.is_eligible(BOOK_ID))
            self.assertIsNone(await ReadingContentRepository(session).verified_revision(PAGE_ID))
            await session.rollback()

    async def test_corrected_catalog_requires_complete_second_check_and_exact_live_report(self):
        from app.services.ocr_ai.page_review import ADMIN_CORRECTION_POLICY
        from app.repositories.tts_audio_cache_repository import TtsAudioCacheRepository

        snapshot = (await self._seed_batch_review(count=1))["pages"][0]
        async with self.sessions() as session:
            workflow = await session.get(AdminAiWorkflow, UUID(snapshot["workflow_id"]))
            receipt = {
                **workflow.SafetyMetadata["page_review"], "policy": ADMIN_CORRECTION_POLICY,
                "transcription_matches": False, "source_safety": "SAFE", "correction": "ORTHOGRAPHY_ONLY",
            }
            workflow.SafetyMetadata = {**workflow.SafetyMetadata, "page_review": receipt}
            await session.commit()
            promoted = await AdminOcrBatchService(session).verify_reviewed_page(
                book_id=BOOK_ID, page_id=UUID(snapshot["page_id"]),
                revision_id=UUID(snapshot["page_revision_id"]), workflow_id=UUID(snapshot["workflow_id"]),
            )
            self.assertTrue(promoted)
            revision = await session.get(PageRevision, UUID(snapshot["page_revision_id"]))
            catalog = CatalogRepository(session)
            reader = ReadingContentRepository(session)
            audio = TtsAudioCacheRepository(session)
            self.assertTrue(await catalog.is_eligible(BOOK_ID))
            self.assertIsNotNone(await reader.verified_revision(UUID(snapshot["page_id"])))
            self.assertTrue(await audio.get_verified_catalog_texts(book_id=BOOK_ID))
            for veto in ({"policy": "viread-catalog-proofreading-1"},
                         {"source_safety": "UNCERTAIN"}, {"correction": "DIFFERENT_MEANING"},
                         {"image_safety": "UNSAFE"}, {"spelling": "ERROR"}, {"text_safety": "UNSAFE"},
                         {"transcription_matches": True}, {"text_sha256": "1"*64}):
                with self.subTest(veto=veto):
                    edited = {**receipt, **veto}
                    workflow.SafetyMetadata = {**workflow.SafetyMetadata, "page_review": edited}
                    revision.ProcessingMeta = {**revision.ProcessingMeta, "page_review": edited}
                    await session.flush()
                    self.assertFalse(await catalog.is_eligible(BOOK_ID))
                    self.assertIsNone(await reader.verified_revision(UUID(snapshot["page_id"])))
                    self.assertFalse(await audio.get_verified_catalog_texts(book_id=BOOK_ID))

    async def test_automatic_review_is_bound_to_every_page_and_the_live_book(self):
        from app.repositories.tts_audio_cache_repository import TtsAudioCacheRepository

        payload = await self._seed_batch_review()
        async with self.sessions() as session:
            audio = TtsAudioCacheRepository(session)
            for index, snapshot in enumerate(payload["pages"]):
                promoted = await AdminOcrBatchService(session).verify_reviewed_page(
                    book_id=BOOK_ID, page_id=UUID(snapshot["page_id"]),
                    revision_id=UUID(snapshot["page_revision_id"]), workflow_id=UUID(snapshot["workflow_id"]),
                )
                self.assertTrue(promoted)
                workflow = await session.get(AdminAiWorkflow, UUID(snapshot["workflow_id"]))
                self.assertEqual(workflow.SafetyStatus, "AUTO_CONFIRMED")
                self.assertIsNone(workflow.SafetyConfirmedBy)
                self.assertIsNone(workflow.ImageSafetyReviewedBy)
                self.assertEqual(await CatalogRepository(session).is_eligible(BOOK_ID), index == 1)
                self.assertEqual(bool(await audio.get_book_scope_info(BOOK_ID)), index == 1)
                self.assertEqual(bool(await audio.get_page_book_scope_info(UUID(snapshot["page_id"]))), index == 1)
                self.assertEqual(bool(await audio.get_page_revision_scope_info(
                    page_revision_id=UUID(snapshot["page_revision_id"]),
                )), index == 1)
            self.assertTrue(await audio.get_verified_catalog_texts(book_id=BOOK_ID))
            # Even a complete receipt on both pages cannot override an
            # interrupted or contradictory live report on the second page.
            complete = workflow.SafetyMetadata
            for correction in (
                {"page_review_status": "REVIEW_REQUIRED"}, {"image_safety_status": "UNASSESSED_NO_VISION_MODEL"},
                {"chunks_completed": "1"}, {"chunks_total": 2}, {"all_chunks_completed": False},
                {"content_hash": "0" * 64},
            ):
                with self.subTest(correction=correction):
                    workflow.SafetyMetadata = {**complete, **correction}
                    await session.flush()
                    self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
                    self.assertIsNone(await audio.get_page_revision_scope_info(page_revision_id=R1_ID))
            workflow.SafetyMetadata = complete
            await session.flush()
            self.assertTrue(await CatalogRepository(session).is_eligible(BOOK_ID))
            book = await session.get(Book, BOOK_ID)
            old_title = book.Title
            book.Title = "Tên khác"
            await session.flush()
            self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
            self.assertIsNone(await audio.get_book_scope_info(BOOK_ID))
            self.assertEqual(await audio.get_verified_catalog_texts(book_id=BOOK_ID), [])
            book.Title = old_title
            await session.flush()
            self.assertTrue(await CatalogRepository(session).is_eligible(BOOK_ID))
            revision = await session.get(PageRevision, R1_ID)
            revision.VerifiedText = "Ngay xưa có em."
            await session.flush()
            self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
            self.assertIsNone(await audio.get_page_revision_scope_info(page_revision_id=R1_ID))
            self.assertIsNone(await audio.get_page_book_scope_info(revision.PageId))
            await session.rollback()

    async def _flag_image(self, session, *, revision_id=R1_ID, image_sha=None):
        # Another reviewer may have opened a different workflow for the same
        # revision, or for a later upload of the same image.
        row = AdminAiWorkflow(
            Id=uuid4(), PageId=PAGE_ID, BookId=BOOK_ID, PageRevisionId=revision_id,
            ActorId=ACTOR, IdempotencyKey=uuid4(), OriginalText="Bản gốc", InputText="Bản gốc",
            OriginalOcrHash=safety_content_hash("Bản gốc"), AdminInputHash=safety_content_hash("Bản gốc"),
            ImagePath="source/other.png", SourceImageSha256=image_sha,
            ImageSafetyStatus="ADMIN_FLAGGED_UNSAFE", ImageSafetyImageSha256=image_sha,
            ImageSafetyReviewedBy=ACTOR, ImageSafetyReviewedAt=datetime.now(timezone.utc),
            ImageSafetyReason="Ảnh không phù hợp", Status="READY_FOR_ADMIN_REVIEW",
            Stage="READY_FOR_ADMIN_REVIEW",
        )
        session.add(row)
        await session.flush()
        return row

    async def test_single_page_verify_cannot_select_a_clean_workflow_over_a_flagged_sibling(self):
        snapshot = (await self._seed_batch_review(count=1))["pages"][0]
        async with self.sessions() as session:
            workflow = await session.get(AdminAiWorkflow, UUID(snapshot["workflow_id"]))
            words = list(workflow.InputWords)
            words[-1] = {**words[-1], "text": "em.", "normalized_text": "em"}
            await self._flag_image(session)
            await session.commit()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self._test_app()), base_url="http://test") as client:
            result = await client.post(f"/books/admin/pages/{PAGE_ID}/verify", json={
                "page_revision_id": str(R1_ID), "workflow_id": snapshot["workflow_id"],
                "expected_image_sha256": snapshot["expected_image_sha256"],
                "corrected_text": "Ngày xưa có em.", "words": words,
                "proofread_audit": {"mode": "AI_CHECKED", "checked_text": "Ngày xưa có em.", "suggestions": []},
            })
            self.assertEqual(result.status_code, 409, result.text)
            self.assertEqual(result.json()["detail"]["code"], "IMAGE_SAFETY_FLAGGED_UNSAFE")
        async with self.sessions() as session:
            self.assertIsNone((await session.get(BookPage, PAGE_ID)).CurrentVerifiedRevisionId)

    async def test_flag_on_another_workflow_withdraws_current_page_and_reading_audio(self):
        from app.repositories.tts_audio_cache_repository import TtsAudioCacheRepository

        snapshot = (await self._seed_batch_review(count=1))["pages"][0]
        async with self.sessions() as session:
            self.assertTrue(await AdminOcrBatchService(session).verify_reviewed_page(
                book_id=BOOK_ID, page_id=PAGE_ID, revision_id=R1_ID, workflow_id=UUID(snapshot["workflow_id"]),
            ))
            catalog = CatalogRepository(session)
            self.assertTrue(await catalog.is_eligible(BOOK_ID))
            await self._flag_image(session)
            self.assertFalse(await catalog.is_eligible(BOOK_ID))
            self.assertIsNone(await ReadingContentRepository(session).verified_revision(PAGE_ID))
            self.assertIsNone(await TtsAudioCacheRepository(session).get_book_scope_info(BOOK_ID))

    async def test_batch_cannot_reuse_flagged_image_from_another_revision(self):
        payload = await self._seed_batch_review(count=2)
        async with self.sessions() as session:
            older = PageRevision(
                Id=uuid4(), PageId=PAGE_ID, RevisionNo="0", VerificationStatus="NEEDS_REVIEW",
                OriginalOcrText="Khác", DraftText="Khác", ContentHash="earlier",
            )
            session.add(older)
            await session.flush()
            # Only the second page reuses the held image. Neither may be committed.
            await self._flag_image(session, revision_id=older.Id, image_sha=payload["pages"][1]["expected_image_sha256"])
            await session.commit()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self._test_app()), base_url="http://test") as client:
            result = await client.post(f"/books/admin/catalog/{BOOK_ID}/verify-batch", json=payload)
            self.assertEqual(result.status_code, 409, result.text)
            self.assertEqual(result.json()["detail"]["code"], "IMAGE_SAFETY_FLAGGED_UNSAFE")
        async with self.sessions() as session:
            for item in payload["pages"]:
                self.assertIsNone((await session.get(BookPage, UUID(item["page_id"]))).CurrentVerifiedRevisionId)

    async def test_another_revision_flag_only_blocks_matching_image_bytes(self):
        from app.repositories.book_content_quality_repository import BookContentQualityRepository
        from app.services.book_content_quality_service import BookContentQualityService
        from app.services.book_service import AdminCatalogService

        snapshot = (await self._seed_batch_review(count=1))["pages"][0]
        async with self.sessions() as session:
            older = PageRevision(
                Id=uuid4(), PageId=PAGE_ID, RevisionNo="0", VerificationStatus="NEEDS_REVIEW",
                OriginalOcrText="Khác", DraftText="Khác", ContentHash="older",
            )
            session.add(older)
            await session.flush()
            await self._flag_image(session, revision_id=older.Id, image_sha="9" * 64)
            await session.commit()
            args = dict(book_id=BOOK_ID, page_id=PAGE_ID, revision_id=R1_ID, workflow_id=UUID(snapshot["workflow_id"]))
            self.assertTrue(await AdminOcrBatchService(session).verify_reviewed_page(**args))
            self.assertTrue(await CatalogRepository(session).is_eligible(BOOK_ID))
            title = (await session.get(Book, BOOK_ID)).Title
            quality = BookContentQualityRepository(session)
            before = BookContentQualityService._assessment(
                await quality.book_assessment_rows(BOOK_ID), [], review_context=title,
            )
            self.assertEqual(before.ocr_approval_valid_pages, 1)
            await self._flag_image(session, revision_id=older.Id, image_sha=snapshot["expected_image_sha256"])
            await session.commit()
            self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
            preview = (await AdminCatalogService(session).pages(BOOK_ID))[0].processing.ocr_preview_metadata
            self.assertIs(preview["ai_review_warning"], True)
            self.assertNotIn("ai_review_missing", preview)
            self.assertFalse(await AdminOcrBatchService(session).verify_reviewed_page(**args))
            for rows in (
                await quality.book_assessment_rows(BOOK_ID, lock=True),
                await quality.all_book_assessment_rows([BOOK_ID]),
            ):
                after = BookContentQualityService._assessment(rows, [], review_context=title)
                self.assertEqual(after.ocr_approval_valid_pages, 0)
                self.assertEqual(after.status, "REJECTED_FOR_CHILDREN")
                self.assertNotEqual(before.assessment_hash, after.assessment_hash)

    async def test_legacy_verified_page_can_be_rechecked_after_ocr_corrections_without_changing_text(self):
        from app.services.book_service import AdminCatalogService

        snapshot = (await self._seed_batch_review(count=1))["pages"][0]
        async with self.sessions() as session:
            args = dict(book_id=BOOK_ID, page_id=PAGE_ID, revision_id=R1_ID, workflow_id=UUID(snapshot["workflow_id"]))
            service = AdminOcrBatchService(session)
            self.assertTrue(await service.verify_reviewed_page(**args))
            revision = await session.get(PageRevision, R1_ID)
            workflow = await session.get(AdminAiWorkflow, args["workflow_id"])
            self.assertNotEqual(workflow.InputText, revision.VerifiedText)
            admin = AdminCatalogService(session)
            self.assertIs((await admin.pages(BOOK_ID))[0].processing.ocr_preview_metadata["ai_review_missing"], False)
            original = (revision.VerifiedText, revision.VerifiedBy, revision.VerifiedAt, revision.ContentHash)
            revision.ProcessingMeta = {k: v for k, v in revision.ProcessingMeta.items() if k != "page_review"}
            await session.commit()
            self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
            self.assertIs((await admin.pages(BOOK_ID))[0].processing.ocr_preview_metadata["ai_review_missing"], True)
            revision.DraftText = "Bản nháp cũ khớp sai."
            await session.flush()
            legacy = (await admin.pages(BOOK_ID))[0]
            self.assertIs(legacy.processing.ocr_preview_metadata["ai_review_missing"], True)
            self.assertEqual(legacy.text_preview, revision.VerifiedText)
            revision.DraftText = revision.VerifiedText
            await session.commit()
            self.assertTrue(await service.verify_reviewed_page(**args))
            self.assertTrue(await CatalogRepository(session).is_eligible(BOOK_ID))
            self.assertFalse((await admin.pages(BOOK_ID))[0].processing.ocr_preview_metadata.get("ai_review_missing"))
            await session.refresh(revision)
            self.assertEqual((revision.VerifiedText, revision.VerifiedBy, revision.VerifiedAt, revision.ContentHash), original)
            revision.VerifiedText = "Ngày xưa có bé."
            await session.commit()
            self.assertFalse(await service.verify_reviewed_page(**args))
            self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))

    async def test_even_an_admin_confirmation_cannot_replace_a_missing_ai_image_check(self):
        payload = await self._seed_batch_review(count=1)
        snapshot = payload["pages"][0]
        async with self.sessions() as session:
            row = await session.get(AdminAiWorkflow, UUID(snapshot["workflow_id"]))
            row.ImageSafetyStatus = "ADMIN_CONFIRMED_SAFE"
            row.ImageSafetyImageSha256 = row.SourceImageSha256
            row.ImageSafetyReviewedBy = ACTOR
            row.ImageSafetyReviewedAt = datetime.now(timezone.utc)
            row.SafetyMetadata = {k: v for k, v in row.SafetyMetadata.items() if k != "page_review"}
            await session.commit()
            await session.refresh(row)
            snapshot["expected_workflow_updated_at"] = row.UpdatedAt.isoformat()
            self.assertFalse(await AdminOcrBatchService(session).verify_reviewed_page(
                book_id=BOOK_ID, page_id=PAGE_ID, revision_id=R1_ID, workflow_id=row.Id,
            ))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self._test_app()), base_url="http://test") as client:
            result = await client.post(f"/books/admin/catalog/{BOOK_ID}/verify-batch", json=payload)
            self.assertEqual(result.status_code, 409, result.text)
            self.assertEqual(result.json()["detail"]["code"], "PAGE_REVIEW_REQUIRED")
        async with self.sessions() as session:
            self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
            self.assertIsNone((await session.get(BookPage, PAGE_ID)).CurrentVerifiedRevisionId)

    async def test_batch_review_requires_confirmation_and_publishes_only_exact_safe_pages(self):
        payload = await self._seed_batch_review()
        path = f"/books/admin/catalog/{BOOK_ID}/verify-batch"
        transport = httpx.ASGITransport(app=self._test_app())
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            for value in (False, 1, "true", None):
                response = await client.post(path, json={**payload, "safety_confirmed": value})
                self.assertEqual(response.status_code, 422, response.text)
            first, second = payload["pages"]
            duplicate = await client.post(path, json={**payload, "pages": [first, first]})
            self.assertEqual(duplicate.status_code, 422, duplicate.text)
            for pages in ([first], [first, {**second, "expected_image_sha256": "f" * 64}],
                          [first, {**second, "expected_candidate_hash": "d" * 64}],
                          [first, {**second, "expected_candidate_version": 2}],
                          [first, {**second, "workflow_id": str(uuid4())}]):
                response = await client.post(path, json={**payload, "pages": pages})
                self.assertEqual(response.status_code, 409, response.text)
            async with self.sessions() as session:
                self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
                self.assertEqual(await CatalogRepository(session).list(None, None, None), [])
                self.assertIsNone((await session.get(BookPage, PAGE_ID)).CurrentVerifiedRevisionId)
                original = await session.get(AdminAiWorkflow, UUID(first["workflow_id"]))
                self.assertEqual(original.SafetyStatus, "PROVISIONAL")
                self.assertEqual(original.ImageSafetyStatus, "UNASSESSED_NO_VISION_MODEL")
                self.assertEqual((await session.get(PageRevision, R1_ID)).DraftText, "Ngày xưa có bé.")
            response = await client.post(path, json=payload)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json(), {
                "book_id": str(BOOK_ID), "verified_count": 2, "parent_catalog_eligible": True,
            })
            replay = await client.post(path, json=payload)
            self.assertEqual(replay.status_code, 409, replay.text)
        async with self.sessions() as session:
            self.assertTrue(await CatalogRepository(session).is_eligible(BOOK_ID))
            books = await CatalogRepository(session).list(None, None, None)
            self.assertEqual([book.Id for book in books], [BOOK_ID])
            for snapshot in payload["pages"]:
                page = await session.get(BookPage, UUID(snapshot["page_id"]))
                self.assertEqual(page.CurrentVerifiedRevisionId, UUID(snapshot["page_revision_id"]))
                workflow = await session.get(AdminAiWorkflow, UUID(snapshot["workflow_id"]))
                self.assertEqual(workflow.SafetyStatus, "CONFIRMED")
                self.assertEqual(workflow.SafetyConfirmedBy, ACTOR)
                self.assertEqual(workflow.ImageSafetyStatus, "UNASSESSED_NO_VISION_MODEL")
                self.assertIsNone(workflow.ImageSafetyReviewedBy)
                self.assertIsNone(workflow.ImageSafetyImageSha256)
                self.assertEqual(workflow.SafetyMetadata["page_review"]["image_sha256"], snapshot["expected_image_sha256"])
                self.assertEqual(workflow.FinalApprovedTextHash, snapshot["expected_candidate_hash"])
                revision = await session.get(PageRevision, page.CurrentVerifiedRevisionId)
                audit = revision.ProcessingMeta["ai_proofread_audit"]
                self.assertEqual(audit["mode"], "AI_AUTO_VERIFIED")
                self.assertIsNone(audit["reviewed_by"])
                self.assertEqual(audit["automated_by"], str(ACTOR))
                self.assertFalse(any(w.get("verification_source") == "admin"
                                     for w in revision.ProcessingMeta["word_evidence_v2"]))
            first_revision = await session.get(PageRevision, R1_ID)
            self.assertEqual(first_revision.VerifiedText, "Ngày xưa có em.")
            self.assertEqual(first_revision.ProcessingMeta["ai_proofread_audit"]["suggestions"], [
                {"word_index": 3, "original": "bé.", "proposed": "em.", "decision": "ACCEPTED"},
            ])
            words = await AdminOcrRepository(session).words(R1_ID)
            self.assertEqual(words[3].Text, "em.")
            self.assertIsNone(words[3].OCRConfidence)
            self.assertEqual(await session.scalar(text(
                "SELECT count(*) FROM public.viread_ocr_outbox WHERE revision_id = :id"
            ), {"id": R1_ID}), 0)

    async def test_batch_review_rolls_back_if_a_page_is_flagged_or_the_draft_changed(self):
        payload = await self._seed_batch_review()
        first, second = payload["pages"]
        path = f"/books/admin/catalog/{BOOK_ID}/verify-batch"
        transport = httpx.ASGITransport(app=self._test_app())
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            async with self.sessions() as session:
                workflow = await session.get(AdminAiWorkflow, UUID(second["workflow_id"]))
                workflow.ImageSafetyStatus = "ADMIN_FLAGGED_UNSAFE"
                workflow.ImageSafetyImageSha256 = workflow.SourceImageSha256
                workflow.UpdatedAt = datetime.now(timezone.utc)
                second["expected_workflow_updated_at"] = workflow.UpdatedAt.isoformat()
                await session.commit()
            blocked = await client.post(path, json=payload)
            self.assertEqual(blocked.status_code, 409, blocked.text)
            async with self.sessions() as session:
                workflow = await session.get(AdminAiWorkflow, UUID(second["workflow_id"]))
                self.assertEqual(workflow.ImageSafetyStatus, "ADMIN_FLAGGED_UNSAFE")
                workflow.ImageSafetyStatus = "UNASSESSED_NO_VISION_MODEL"
                workflow.UpdatedAt = datetime.now(timezone.utc)
                second["expected_workflow_updated_at"] = workflow.UpdatedAt.isoformat()
                revision = await session.get(PageRevision, UUID(second["page_revision_id"]))
                revision.DraftText = "Mèo"
                await session.commit()
            stale = await client.post(path, json=payload)
            self.assertEqual(stale.status_code, 409, stale.text)
            async with self.sessions() as session:
                workflow = await session.get(AdminAiWorkflow, UUID(first["workflow_id"]))
                self.assertEqual(workflow.SafetyStatus, "PROVISIONAL")
                self.assertEqual(workflow.ReviewEvents, [])
                self.assertIsNone((await session.get(BookPage, PAGE_ID)).CurrentVerifiedRevisionId)
                self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))

    async def test_batch_review_never_publishes_the_previous_image_for_a_replacement(self):
        payload = await self._seed_batch_review()
        path = f"/books/admin/catalog/{BOOK_ID}/verify-batch"
        second = payload["pages"][1]
        page_id = UUID(second["page_id"])
        revision_id = UUID(second["page_revision_id"])
        async with self.sessions() as session:
            # A replacement was reviewed, but its dimensions are missing. The old
            # image must not become readable under the replacement's approval.
            page = await session.get(BookPage, page_id)
            page.ImagePath = "source/previous.png"
            revision = await session.get(PageRevision, revision_id)
            revision.ProcessingMeta = {**revision.ProcessingMeta, "source_image_width": None}
            await session.commit()
        transport = httpx.ASGITransport(app=self._test_app())
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            denied = await client.post(path, json=payload)
            self.assertEqual(denied.status_code, 409, denied.text)
            self.assertEqual(denied.json()["detail"]["code"], "IMAGE_REVISION_MISMATCH")
            async with self.sessions() as session:
                self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
                self.assertIsNone((await session.get(BookPage, PAGE_ID)).CurrentVerifiedRevisionId)
                revision = await session.get(PageRevision, revision_id)
                revision.ProcessingMeta = {
                    **revision.ProcessingMeta, "source_image_width": 768, "source_image_height": 1024,
                }
                await session.commit()
            approved = await client.post(path, json=payload)
            self.assertEqual(approved.status_code, 200, approved.text)
            self.assertTrue(approved.json()["parent_catalog_eligible"])
            async with self.sessions() as session:
                page = await session.get(BookPage, page_id)
                self.assertEqual((page.ImagePath, page.Width, page.Height), ("source/page2.png", 768, 1024))

    async def test_batch_review_denies_inactive_admin_and_preserves_book_rejection(self):
        payload = await self._seed_batch_review()
        path = f"/books/admin/catalog/{BOOK_ID}/verify-batch"
        transport = httpx.ASGITransport(app=self._test_app())
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            async with self.engine.begin() as connection:
                await connection.execute(text("UPDATE profiles SET active = 0"))
            self.assertEqual((await client.post(path, json=payload)).status_code, 403)
            async with self.engine.begin() as connection:
                await connection.execute(text("UPDATE profiles SET active = 1, role = 'parent'"))
            self.assertEqual((await client.post(path, json=payload)).status_code, 403)
            async with self.engine.begin() as connection:
                await connection.execute(text("UPDATE profiles SET role = 'admin'"))
                await connection.execute(text("UPDATE books SET visibility_scope = 'PARENT_PRIVATE'"))
            self.assertEqual((await client.post(path, json=payload)).status_code, 404)
            async with self.engine.begin() as connection:
                await connection.execute(text("UPDATE books SET visibility_scope = 'CATALOG', lifecyclestatus = 'RETIRED'"))
            self.assertEqual((await client.post(path, json=payload)).status_code, 409)
            async with self.sessions() as session:
                await session.execute(text("UPDATE books SET lifecyclestatus = 'ACTIVE'"))
                session.add(AuditLog(
                    Action="book.children.rejected", ResourceType="book", ResourceId=BOOK_ID,
                    RequestId=str(uuid4()), ActorId=ACTOR,
                ))
                await session.commit()
            result = await client.post(path, json=payload)
            self.assertEqual(result.status_code, 200, result.text)
            self.assertEqual(result.json()["verified_count"], 2)
            self.assertFalse(result.json()["parent_catalog_eligible"])
            async with self.sessions() as session:
                self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))

    async def test_batch_review_handles_legacy_word_boxes_and_rolls_back_earlier_groups(self):
        payload = await self._seed_batch_review(count=13)
        path = f"/books/admin/catalog/{BOOK_ID}/verify-batch"
        last = payload["pages"][-1]
        last_revision = UUID(last["page_revision_id"])
        async with self.sessions() as session:
            word = (await AdminOcrRepository(session).words(last_revision))[0]
            # Older revisions stored an object. The review API returns its canonical tuple.
            word.BoundingBox = {"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.05}
            await session.commit()
        transport = httpx.ASGITransport(app=self._test_app())
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            current_stamp = last["expected_workflow_updated_at"]
            last["expected_workflow_updated_at"] = "2020-01-01T00:00:00Z"
            stale = await client.post(path, json=payload)
            self.assertEqual(stale.status_code, 409, stale.text)
            async with self.sessions() as session:
                self.assertEqual(await session.scalar(text(
                    "SELECT count(*) FROM bookpages WHERE currentverifiedrevisionid IS NOT NULL"
                )), 0)
                self.assertEqual(await session.scalar(text(
                    "SELECT count(*) FROM adminaiworkflows WHERE safetyconfirmedat IS NOT NULL"
                )), 0)
            last["expected_workflow_updated_at"] = current_stamp
            approved = await client.post(path, json=payload)
            self.assertEqual(approved.status_code, 200, approved.text)
            self.assertEqual(approved.json()["verified_count"], 13)
            self.assertTrue(approved.json()["parent_catalog_eligible"])

    async def test_batch_review_rechecks_safety_rights_and_pending_ocr_on_the_server(self):
        payload = await self._seed_batch_review()
        path = f"/books/admin/catalog/{BOOK_ID}/verify-batch"
        second = payload["pages"][1]
        transport = httpx.ASGITransport(app=self._test_app())
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            for field, value in (
                ("Findings", [{"severity": "LOW"}]),
                ("Suitability", "NOT_RECOMMENDED"),
                ("Suitability", "SUITABLE_WITH_GUIDANCE"),
                ("SafetyStatus", "STALE"),
                ("SafetyInputHash", "0" * 64),
                ("CandidateText", "Bố"),
                ("UncertainWordIndices", [0]),
                ("CompletedChunks", 0),
                ("SafetyMetadata", {"all_chunks_completed": True, "chunks_completed": 1,
                                    "chunks_total": 2, "content_hash": second["expected_candidate_hash"]}),
                ("SourceImageSha256", None),
                ("InputWords", []),
            ):
                with self.subTest(field=field, value=value):
                    async with self.sessions() as session:
                        workflow = await session.get(AdminAiWorkflow, UUID(second["workflow_id"]))
                        previous = getattr(workflow, field)
                        setattr(workflow, field, value)
                        workflow.UpdatedAt = datetime.now(timezone.utc)
                        second["expected_workflow_updated_at"] = workflow.UpdatedAt.isoformat()
                        await session.commit()
                    response = await client.post(path, json=payload)
                    self.assertEqual(response.status_code, 409, response.text)
                    async with self.sessions() as session:
                        workflow = await session.get(AdminAiWorkflow, UUID(second["workflow_id"]))
                        setattr(workflow, field, previous)
                        workflow.UpdatedAt = datetime.now(timezone.utc)
                        second["expected_workflow_updated_at"] = workflow.UpdatedAt.isoformat()
                        await session.commit()
            async with self.sessions() as session:
                session.add(BookRightsEvidence(
                    BookId=BOOK_ID, PageId=UUID(second["page_id"]), Scope="PAGE",
                    Status="CONCERN_FLAGGED", Version=1,
                ))
                await session.commit()
            denied = await client.post(path, json=payload)
            self.assertEqual(denied.status_code, 409, denied.text)
            self.assertEqual(denied.json()["detail"]["code"], "RIGHTS_CONCERN_BLOCKED")
            async with self.sessions() as session:
                await session.execute(text("DELETE FROM bookrightsevidences"))
                session.add(OcrInferenceJob(
                    JobKind="ADMIN_PAGE_REPROCESS", PageId=PAGE_ID,
                    ImagePath="source/page.png", ImageSha256="1" * 64,
                ))
                await session.commit()
            busy = await client.post(path, json=payload)
            self.assertEqual(busy.status_code, 409, busy.text)
            async with self.sessions() as session:
                self.assertIsNone((await session.get(BookPage, PAGE_ID)).CurrentVerifiedRevisionId)
                self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))

    async def test_cancel_reports_a_completed_draft_and_is_idempotent_after_cancellation(self):
        finished, waiting = uuid4(), uuid4()
        async with self.sessions() as db:
            for job_id, status in ((finished, "SUCCEEDED"), (waiting, "QUEUED")):
                db.add(OcrInferenceJob(
                    Id=job_id, JobKind="ADMIN_PAGE_REPROCESS", Status=status,
                    BookId=BOOK_ID, PageId=PAGE_ID, RevisionId=R1_ID if job_id == finished else None,
                    ImagePath="source/page.png", ImageSha256="a" * 64,
                ))
            await db.commit()

        transport = httpx.ASGITransport(app=self._test_app())
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            for job_id, status, revision_id in (
                (finished, "SUCCEEDED", str(R1_ID)),
                (waiting, "CANCELLED", None),
                (waiting, "CANCELLED", None),
            ):
                with self.subTest(job_id=job_id, status=status):
                    response = await client.delete(f"/books/admin/ocr-jobs/{job_id}")
                    self.assertEqual(response.status_code, 200, response.text)
                    data = response.json()
                    self.assertEqual(data["id"], str(job_id))
                    self.assertEqual(data["page_id"], str(PAGE_ID))
                    self.assertEqual(data["book_id"], str(BOOK_ID))
                    self.assertEqual(data["status"], status)
                    self.assertEqual(data["revision_id"], revision_id)
        async with self.sessions() as db:
            self.assertEqual((await db.get(OcrInferenceJob, finished)).Status, "SUCCEEDED")
            self.assertEqual((await db.get(OcrInferenceJob, waiting)).Status, "CANCELLED")

    async def test_scan_cancellation_survives_a_cleanup_metadata_rollback(self):
        from app.services.ocr_inference_job_service import (
            JOB_KIND_LOCAL_SCAN,
            OcrInferenceJobService,
        )

        job_id = uuid4()
        async with self.sessions() as db:
            db.add(OcrInferenceJob(
                Id=job_id, JobKind=JOB_KIND_LOCAL_SCAN, Status="QUEUED", OwnerUserId=ACTOR,
                ImagePath=f"local-scans/{ACTOR}/example.png", ImageSha256="b" * 64,
            ))
            await db.commit()
        async with self.sessions() as db:
            service = OcrInferenceJobService(db)
            with (
                patch("app.services.ocr_inference_job_service.storage_service.delete_object") as remove,
                patch.object(
                    service.repo, "lock_scan_cleanup_metadata", side_effect=RuntimeError("unavailable"),
                ) as cleanup,
            ):
                result = await service.cancel_job(job_id, reason="USER_CANCELLED")
            remove.assert_called_once()
            cleanup.assert_awaited_once_with(job_id)
            self.assertEqual(result["id"], str(job_id))
            self.assertEqual(result["status"], "CANCELLED")
            self.assertEqual(result["cancelled_reason"], "USER_CANCELLED")
            self.assertFalse(db.in_transaction())
        async with self.sessions() as db:
            stored = await db.get(OcrInferenceJob, job_id)
            self.assertEqual(stored.Status, "CANCELLED")
            self.assertIsNone(stored.ResultPayload)
            self.assertFalse((stored.ProcessingMeta or {}).get("temp_image_cleaned"))

    async def test_batch_review_serializes_competing_admin_confirmations(self):
        payload = await self._seed_batch_review()
        second_actor = uuid4()
        async with self.engine.begin() as connection:
            await connection.execute(
                text("INSERT INTO profiles (id, role) VALUES (:id, 'admin')"), {"id": second_actor},
            )

        async def submit(actor):
            app = self._test_app()
            app.dependency_overrides[get_current_parent_id] = lambda: actor
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                return await client.post(f"/books/admin/catalog/{BOOK_ID}/verify-batch", json=payload)

        responses = await asyncio.gather(submit(ACTOR), submit(second_actor))
        self.assertEqual(sorted(r.status_code for r in responses), [200, 409])
        winner = ACTOR if responses[0].status_code == 200 else second_actor
        async with self.sessions() as session:
            for snapshot in payload["pages"]:
                workflow = await session.get(AdminAiWorkflow, UUID(snapshot["workflow_id"]))
                self.assertEqual(workflow.SafetyConfirmedBy, winner)
                self.assertIsNone(workflow.ImageSafetyReviewedBy)
                self.assertEqual(workflow.SafetyMetadata["page_review"]["image_safety"], "SAFE")
                self.assertEqual([event["event"] for event in workflow.ReviewEvents], [
                    "BATCH_CONTENT_SAFETY_CONFIRMED", "OCR_FINAL_APPROVED",
                ])

    @patch("app.services.tts_audio_cache_service.delete_stale_tts_objects")
    async def test_api_supports_two_edit_cycles_and_history_remains_immutable(self, delete_audio):
        # A failure after staging the revision and its first word must roll back both.
        def fail_after_first_word(repository, revision, words):
            repository.db.add(revision)
            word = words[0]
            repository.db.add(
                PageRevisionWord(
                    PageRevisionId=revision.Id,
                    WordIndex=word["word_index"],
                    LineIndex=word["line_index"],
                    Text=word["text"],
                    NormalizedText=word["normalized_text"],
                    BoundingBox=list(word["bbox"]),
                    OCRConfidence=word.get("ocr_confidence"),
                )
            )
            raise RuntimeError("simulated staged bundle failure")

        async with self.sessions() as session:
            service = AdminOcrService(session)
            with patch.object(
                AdminOcrRepository,
                "stage_revision_bundle",
                fail_after_first_word,
            ):
                with self.assertRaisesRegex(RuntimeError, "staged bundle failure"):
                    await service.create_edit_draft(ACTOR, PAGE_ID, R1_ID)

        async with self.sessions() as session:
            revision_count = await session.scalar(
                text("SELECT count(*) FROM pagerevisions WHERE pageid = :page"),
                {"page": PAGE_ID},
            )
            word_count = await session.scalar(
                text("SELECT count(*) FROM pagerevisionwords WHERE pagerevisionid != :r1"),
                {"r1": R1_ID},
            )
            self.assertEqual(revision_count, 1)
            self.assertEqual(word_count, 0)

        job_id = uuid4()
        async with self.sessions() as session:
            session.add(
                OcrInferenceJob(
                    Id=job_id,
                    JobKind="ADMIN_PAGE_REPROCESS",
                    PageId=PAGE_ID,
                    ImagePath="source/page.png",
                    ImageSha256="a" * 64,
                )
            )
            await session.commit()

        app = self._test_app()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            draft = await client.post(
                f"/books/admin/pages/{PAGE_ID}/revisions/draft",
                json={"expected_source_revision_id": str(R1_ID)},
            )
            self.assertEqual(draft.status_code, 201, draft.text)
            async with self.sessions() as session:
                job = await session.get(OcrInferenceJob, job_id)
                self.assertIsNotNone(job)
                self.assertEqual(job.Status, "CANCELLED")
                self.assertEqual(job.CancelledReason, "SUPERSEDED_BY_ADMIN_EDIT_DRAFT")
            r2 = draft.json()
            self.assertEqual(r2["revision_no"], 2)
            self.assertEqual(r2["verification_status"], "NEEDS_REVIEW")
            self.assertEqual(r2["draft_text"], "Ngày xưa có bé.")
            self.assertEqual(len(r2["words"]), 4)
            self.assertTrue(
                all(
                    word["review_color_group"] in {"green", "yellow", "red"}
                    for word in r2["words"]
                )
            )
            self.assertEqual(r2["ocr_metadata"]["source_revision_id"], str(R1_ID))
            self.assertEqual(r2["words"][0]["ocr_review_status"], "reference_match")
            self.assertEqual(
                r2["words"][0]["ocr_evidence"]["verification_source"],
                "verified_revision",
            )
            self.assertEqual(r2["words"][0]["ocr_evidence"]["reference_text"], "Ngày")
            self.assertEqual(r2["words"][2]["ocr_confidence"], None)
            self.assertEqual(
                r2["words"][0]["ocr_evidence"]["engine_outputs"],
                {"paddleocr": "Ngày", "vietocr": "Ngày", "tesseract": None},
            )
            self.assertEqual(
                r2["words"][0]["ocr_evidence"]["engine_statuses"],
                {"paddleocr": "success", "vietocr": "success", "tesseract": "not_run"},
            )
            self.assertEqual(r2["words"][0]["ocr_evidence"]["paddle_token_index"], 0)
            self.assertEqual(r2["words"][0]["ocr_evidence"]["vietocr_token_index"], 0)
            self.assertEqual(r2["words"][0]["review_color_group"], "green")

            changed_words = r2["words"]
            changed_words[3]["text"] = "em."
            changed_words[3]["normalized_text"] = "em"
            saved = await client.put(
                f"/books/admin/pages/{PAGE_ID}/revisions/{r2['page_revision_id']}/draft",
                json={"draft_text": "Ngày xưa có em.", "words": changed_words},
            )
            self.assertEqual(saved.status_code, 200, saved.text)
            self.assertEqual(saved.json()["draft_text"], "Ngày xưa có em.")
            edited_word = saved.json()["words"][3]
            self.assertEqual(edited_word["ocr_review_status"], "needs_review")
            self.assertEqual(edited_word["review_color_group"], "yellow")
            self.assertIsNone(edited_word["ocr_confidence"])
            self.assertEqual(edited_word["ocr_evidence"]["source_text"], "bé.")
            self.assertEqual(
                edited_word["ocr_evidence"]["engine_outputs"],
                {"paddleocr": "bé.", "vietocr": "bé.", "tesseract": None},
            )

            verified_revision_id = UUID(r2["page_revision_id"])
            await self._seed_public_revision_reference(verified_revision_id)

            workflow_id = uuid4()
            candidate_hash = safety_content_hash("Ngày xưa có em.")
            now_utc = datetime.now(timezone.utc)
            async with self.sessions() as session:
                revision = await session.get(PageRevision, verified_revision_id)
                book = await session.get(Book, BOOK_ID)
                image_sha = "7" * 64
                revision.ProcessingMeta = {**revision.ProcessingMeta, "source_image_sha256": image_sha,
                                           "source_image_path": "source/page.png"}
                session.add(
                    AdminAiWorkflow(
                        SourceImageSha256=image_sha, ImageSafetyImageSha256=image_sha,
                        Id=workflow_id,
                        PageId=PAGE_ID,
                        BookId=BOOK_ID,
                        PageRevisionId=verified_revision_id,
                        ActorId=ACTOR,
                        IdempotencyKey=uuid4(),
                        OriginalText="Ngày xưa có bé.",
                        InputText="Ngày xưa có em.",
                        InputWords=[],
                        ImagePath="source/page.png",
                        OriginalOcrHash=safety_content_hash("Ngày xưa có bé."),
                        AdminInputHash=candidate_hash,
                        ProofreadText="Ngày xưa có em.",
                        ProofreadOutputHash=candidate_hash,
                        CandidateText="Ngày xưa có em.",
                        CandidateHash=candidate_hash,
                        SafetyInputHash=candidate_hash,
                        Suitability="SUITABLE",
                        SafetyStatus="CONFIRMED",
                        Findings=[],
                        SafetyMetadata=admin_report(receipt_for("Ngày xưa có em.", image_sha, book.Title)),
                        Status="READY_FOR_ADMIN_REVIEW",
                        Stage="READY_FOR_ADMIN_REVIEW",
                        SafetyConfirmedAt=now_utc,
                        SafetyConfirmedBy=ACTOR,
                        ImageSafetyStatus="ADMIN_CONFIRMED_SAFE",
                        ImageSafetyReviewedAt=now_utc,
                        ImageSafetyReviewedBy=ACTOR,
                    )
                )
                await session.commit()

            # Old narration must not survive publication of the corrected revision.
            audio_id = uuid4()
            async with self.sessions() as session:
                session.add(TtsAudioCacheEntry(
                    Id=audio_id, Scope="CATALOG", BookId=BOOK_ID, PageId=PAGE_ID,
                    PageRevisionId=R1_ID, ContentSha256=safety_content_hash("Ngày xưa có bé."),
                    NormalizedText="Ngày xưa có bé.", VoiceId="fixture", ModelVersion="fixture",
                    AudioFormat="wav", StorageBucket="fixture", StoragePath="old.wav", ByteSize=44,
                ))
                await session.commit()

            verified = await client.post(
                f"/books/admin/pages/{PAGE_ID}/verify",
                json={
                    "page_revision_id": r2["page_revision_id"],
                    "corrected_text": "Ngày xưa có em.",
                    "words": saved.json()["words"],
                    "workflow_id": str(workflow_id),
                    "proofread_audit": {
                        "mode": "AI_CHECKED",
                        "checked_text": "Ngày xưa có em.",
                        "suggestions": [],
                    },
                },
            )
            self.assertEqual(verified.status_code, 200, verified.text)
            self.assertEqual(verified.json()["verification_status"], "VERIFIED")
            self.assertEqual(verified.json()["draft_text"], "Ngày xưa có em.")
            async with self.sessions() as session:
                old_audio = await session.get(TtsAudioCacheEntry, audio_id)
                self.assertEqual(old_audio.Status, "STALE")
            delete_audio.assert_any_await([("fixture", "old.wav")])
            self.assertEqual(
                [word["ocr_review_status"] for word in verified.json()["words"]],
                ["verified"] * 4,
            )
            self.assertEqual(
                [word["review_color_group"] for word in verified.json()["words"]],
                ["green"] * 4,
            )
            self.assertEqual(
                [word["ocr_evidence"]["verification_source"] for word in verified.json()["words"]],
                ["admin"] * 4,
            )
            self.assertEqual(
                [word["ocr_evidence"]["reference_text"] for word in verified.json()["words"]],
                ["Ngày", "xưa", "có", "em."],
            )
            async with self.admin_engine.begin() as connection:
                outbox_event = (
                    await connection.execute(
                        text("""
                            SELECT event_type, page_id, revision_id, actor_id, status,
                                   payload::text AS payload_text
                            FROM public.viread_ocr_outbox
                            WHERE event_type = 'VERIFIED_REVISION' AND revision_id = :revision
                        """),
                        {"revision": verified_revision_id},
                    )
                ).mappings().one()
            self.assertEqual(outbox_event["page_id"], PAGE_ID)
            self.assertEqual(outbox_event["revision_id"], verified_revision_id)
            self.assertEqual(outbox_event["actor_id"], ACTOR)
            self.assertEqual(outbox_event["status"], "PENDING")
            payload = json.loads(outbox_event["payload_text"])
            self.assertEqual(payload["source_flow"], "FLOW1_VERIFIED")
            self.assertEqual(payload["schema"], "viread-outbox-v1")

            async with self.sessions() as session:
                reading_repository = ReadingContentRepository(session)
                reading = ReadingContentService(reading_repository)
                reading_page = await reading.repository.verified_page(PAGE_ID, BOOK_ID)
                # Every active page in this single-page book has completed the full
                # Kho sách verification gate (OCR + Proofreading + Text/Image Child
                # Safety confirmed with zero findings) and the book is not rejected,
                # so the verified page is immediately readable.
                self.assertIsNotNone(reading_page)
                self.assertEqual(reading_page.Id, PAGE_ID)
                self.assertEqual(reading_page.CurrentVerifiedRevisionId, verified_revision_id)

            second_draft = await client.post(
                f"/books/admin/pages/{PAGE_ID}/revisions/draft",
                json={"expected_source_revision_id": r2["page_revision_id"]},
            )
            self.assertEqual(second_draft.status_code, 201, second_draft.text)
            r3 = second_draft.json()
            self.assertEqual(r3["revision_no"], 3)
            self.assertEqual(r3["draft_text"], "Ngày xưa có em.")

            history = await client.get(f"/books/admin/pages/{PAGE_ID}/revisions")
            self.assertEqual(history.status_code, 200, history.text)
            self.assertEqual([row["revision_no"] for row in history.json()], [3, 2, 1])
            self.assertTrue(
                next(
                    row
                    for row in history.json()
                    if row["page_revision_id"] == r2["page_revision_id"]
                )["is_current_verified"]
            )
            r1_detail = await client.get(
                f"/books/admin/pages/{PAGE_ID}/revisions/{R1_ID}"
            )
            r2_detail = await client.get(
                f"/books/admin/pages/{PAGE_ID}/revisions/{r2['page_revision_id']}"
            )
            self.assertEqual(r1_detail.status_code, 200, r1_detail.text)
            self.assertEqual(r2_detail.status_code, 200, r2_detail.text)
            self.assertEqual(r1_detail.json()["draft_text"], "Ngày xưa có bé.")
            self.assertEqual(r2_detail.json()["draft_text"], "Ngày xưa có em.")
            self.assertEqual(
                [word["bbox"] for word in r2_detail.json()["words"]],
                [word["bbox"] for word in r2["words"]],
            )
            self.assertEqual(
                [word["ocr_confidence"] for word in r2_detail.json()["words"]],
                [word["ocr_confidence"] for word in r2["words"]],
            )
            self.assertEqual(
                [word["ocr_review_status"] for word in r2_detail.json()["words"]],
                ["verified"] * 4,
            )
            self.assertEqual(
                r2_detail.json()["words"][3]["ocr_evidence"]["engine_statuses"],
                {"paddleocr": "success", "vietocr": "success", "tesseract": "not_run"},
            )
            self.assertEqual(
                r2_detail.json()["words"][3]["ocr_evidence"]["source_text"],
                "bé.",
            )

        async with self.sessions() as session:
            page = await session.get(BookPage, PAGE_ID)
            r1 = await session.get(PageRevision, R1_ID)
            r2_row = await session.get(PageRevision, UUID(r2["page_revision_id"]))
            r3_row = await session.get(PageRevision, UUID(r3["page_revision_id"]))
            self.assertEqual(page.CurrentVerifiedRevisionId, UUID(r2["page_revision_id"]))
            self.assertEqual(page.ImagePath, "source/page.png")
            self.assertEqual(r1.VerifiedText, "Ngày xưa có bé.")
            self.assertEqual(r2_row.VerifiedText, "Ngày xưa có em.")
            self.assertIsNone(r3_row.VerifiedText)

    async def test_split_merge_word_evidence_survives_postgres_and_revision_api(self):
        async with self.sessions() as session:
            draft = await AdminOcrService(session).create_edit_draft(
                ACTOR, PAGE_ID, R1_ID
            )
            revision_id = draft.page_revision_id
            merge_evidence = {
                "contract": "hybrid_ocr_evidence_v4",
                "engine_outputs": {
                    "paddleocr": None,
                    "vietocr": "Ngày",
                    "tesseract": None,
                },
                "engine_statuses": {
                    "paddleocr": "success",
                    "vietocr": "success",
                    "tesseract": "not_run",
                },
                "engine_errors": {},
                "paddle_token_index": None,
                "vietocr_token_index": 0,
                "source_text": "Ngày",
                "alignment": "merge",
                "engine_agreement_score": None,
                "calibrated_word_accuracy": None,
                "verification_source": None,
                "reference_text": None,
                "reference_alignment": None,
                "selected_engine": "vietocr",
                "selection_reason": "split_merge_candidate",
                "bbox_quality": "valid",
                "crop_quality": "usable",
                "crop_evidence": None,
                "review_reason": "One-to-many candidate; no safe one-to-one match.",
            }
            await session.execute(
                text("""
                    UPDATE pagerevisions
                    SET processingmeta = jsonb_set(
                        jsonb_set(
                            processingmeta,
                            '{word_evidence_v2,0}',
                            CAST(:evidence AS jsonb),
                            true
                        ),
                        '{word_review_statuses,0}',
                        '"needs_review"'::jsonb,
                        true
                    )
                    WHERE id = :revision
                """),
                {
                    "evidence": json.dumps(merge_evidence),
                    "revision": revision_id,
                },
            )
            await session.commit()

        app = self._test_app()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            response = await client.get(
                f"/books/admin/pages/{PAGE_ID}/revisions/{revision_id}"
            )
        self.assertEqual(response.status_code, 200, response.text)
        first_word = response.json()["words"][0]
        self.assertEqual(first_word["ocr_evidence"]["alignment"], "merge")
        self.assertEqual(
            first_word["ocr_evidence"]["engine_outputs"],
            {"paddleocr": None, "vietocr": "Ngày", "tesseract": None},
        )
        self.assertEqual(first_word["ocr_evidence"]["vietocr_token_index"], 0)
        self.assertIsNone(first_word["ocr_evidence"]["paddle_token_index"])
        self.assertEqual(first_word["ocr_review_status"], "needs_review")
        self.assertEqual(first_word["review_color_group"], "yellow")

        async with self.sessions() as session:
            persisted = await session.get(PageRevision, revision_id)
            self.assertEqual(
                persisted.ProcessingMeta["word_evidence_v2"][0]["alignment"],
                "merge",
            )
            self.assertEqual(
                persisted.ProcessingMeta["word_evidence_v2"][0]["engine_outputs"]["vietocr"],
                "Ngày",
            )

    async def test_partial_dual_engine_evidence_survives_postgres_revision_api_read(self):
        partial_evidence = {
            "contract": "hybrid_ocr_evidence_v4",
            "engine_outputs": {"paddleocr": None, "vietocr": "Ngày", "tesseract": None},
            "engine_statuses": {},
            "alignment": "not_computed",
            "paddle_token_index": -1,
            "vietocr_token_index": 0,
            "selected_engine": "vietocr",
            "review_reason": "Legacy partial candidate record.",
        }
        line_evidence = {
            "line_evidence": [{
                "line_index": 0,
                "paddle_output": "Ngay xưa có bé.",
                "vietocr_output": "Ngày xưa có bé.",
                "vietocr_output_used": True,
                "engine_statuses": {
                    "paddleocr": "success",
                    "vietocr": "success",
                    "tesseract": "not_run",
                },
                "alignment_operations": [{
                    "operation": "substitute",
                    "selected_token_index": 0,
                    "paddle_token_index": -1,
                    "vietocr_token_index": 0,
                    "paddle_token": "Ngay",
                    "vietocr_token": "Ngày",
                }],
            }],
        }
        async with self.sessions() as session:
            await session.execute(
                text("""
                    UPDATE pagerevisions
                    SET processingmeta =
                        jsonb_set(
                            processingmeta,
                            '{word_evidence_v2,0}',
                            CAST(:evidence AS jsonb),
                            true
                        ) || CAST(:line AS jsonb)
                    WHERE id = :revision
                """),
                {
                    "evidence": json.dumps(partial_evidence),
                    "line": json.dumps(line_evidence),
                    "revision": R1_ID,
                },
            )
            await session.commit()

        app = self._test_app()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            response = await client.get(
                f"/books/admin/pages/{PAGE_ID}/revisions/{R1_ID}"
            )
        self.assertEqual(response.status_code, 200, response.text)
        first_word = response.json()["words"][0]
        self.assertEqual(
            first_word["ocr_evidence"]["engine_outputs"],
            {"paddleocr": "Ngay", "vietocr": "Ngày", "tesseract": None},
        )
        self.assertEqual(first_word["ocr_evidence"]["alignment"], "substitute")
        self.assertIsNone(first_word["ocr_evidence"]["paddle_token_index"])
        self.assertEqual(first_word["ocr_evidence"]["vietocr_token_index"], 0)
        # This source revision is already admin-verified; verified state has
        # higher priority than historical disagreement in its original OCR candidates.
        self.assertEqual(first_word["review_color_group"], "green")

    async def test_inactive_admin_is_denied_before_ocr_draft_write(self):
        # Active status must be checked against the disposable database schema,
        # not only asserted via a mocked SQL statement.
        async with self.engine.begin() as connection:
            await connection.execute(
                text("UPDATE profiles SET active = 0 WHERE id = :id"),
                {"id": ACTOR},
            )

        async with self.sessions() as session:
            service = AdminOcrService(session)
            with self.assertRaises(Exception) as raised:
                await service.create_edit_draft(ACTOR, PAGE_ID, R1_ID)
            self.assertEqual(getattr(raised.exception, "status_code", None), 403)
            count = await session.scalar(
                text("SELECT count(*) FROM pagerevisions WHERE pageid = :page"),
                {"page": PAGE_ID},
            )
        self.assertEqual(count, 1)

    async def test_duplicate_concurrent_draft_is_rejected_after_row_lock(self):
        async def create():
            async with self.sessions() as session:
                return await AdminOcrService(session).create_edit_draft(
                    ACTOR, PAGE_ID, R1_ID
                )

        outcomes = await asyncio.gather(
            create(), create(), return_exceptions=True
        )
        succeeded = [item for item in outcomes if not isinstance(item, Exception)]
        failed = [item for item in outcomes if isinstance(item, Exception)]
        self.assertEqual(len(succeeded), 1)
        self.assertEqual(len(failed), 1)
        self.assertEqual(getattr(failed[0], "status_code", None), 409)
        async with self.sessions() as session:
            count = await session.scalar(
                text("SELECT count(*) FROM pagerevisions WHERE pageid = :page"),
                {"page": PAGE_ID},
            )
            self.assertEqual(count, 2)


if __name__ == "__main__":
    unittest.main()
