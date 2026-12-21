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
        snapshot = (await self._seed_batch_review(count=1))["pages"][0]
        async with self.sessions() as session:
            args = dict(book_id=BOOK_ID, page_id=PAGE_ID, revision_id=R1_ID, workflow_id=UUID(snapshot["workflow_id"]))
            service = AdminOcrBatchService(session)
            self.assertTrue(await service.verify_reviewed_page(**args))
            revision = await session.get(PageRevision, R1_ID)
            workflow = await session.get(AdminAiWorkflow, args["workflow_id"])
            self.assertNotEqual(workflow.InputText, revision.VerifiedText)
            original = (revision.VerifiedText, revision.VerifiedBy, revision.VerifiedAt, revision.ContentHash)
            revision.ProcessingMeta = {k: v for k, v in revision.ProcessingMeta.items() if k != "page_review"}
            await session.commit()
            self.assertFalse(await CatalogRepository(session).is_eligible(BOOK_ID))
            self.assertTrue(await service.verify_reviewed_page(**args))
            self.assertTrue(await CatalogRepository(session).is_eligible(BOOK_ID))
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

    async def test_api_supports_two_edit_cycles_and_history_remains_immutable(self):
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
