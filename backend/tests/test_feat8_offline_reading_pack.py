"""Feature #8 tests: Offline Reading Pack Manifest & Idempotent Session Outbox Sync.

Covers:
1. SQL migration `20261128151000_feat8_offline_sync_events.sql` RLS & unique ledger constraints.
2. Manifest access (`GET /offline/children/{child_id}/books/{book_id}/pack-manifest`) for both
   active `CATALOG` books and owner `PARENT_PRIVATE` books, including `Cache-Control: private, no-store`,
   phonics keyterms, word bboxes, and bounded `TtsAudioCacheService` metadata/clips.
3. Cross-parent & inactive/non-parent access blocks (403/404) on manifest, TTS audio, and sync-outbox.
4. Idempotent replay of identical `client_event_id` batch + in-request duplicates (0 duplicate
   sessions, reading events, or fluency scores).
5. Stale `page_revision_id` graceful reconciliation (`stale_revision_reconciled: true`), preserving
   child effort and mapping words onto the current verified revision instead of dropping progress.

Compatible with both `pytest` and `python -m unittest`.
"""
from __future__ import annotations

import hashlib
from contextlib import asynccontextmanager
from datetime import datetime, timezone
import os
from pathlib import Path
import sys
import unittest
from typing import Any
from unittest.mock import patch
from uuid import UUID, uuid4

_BACKEND_DIR = Path(__file__).resolve().parents[1]
_REPO_ROOT = _BACKEND_DIR.parent
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

os.environ["APP_ENVIRONMENT"] = "test"
os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")
os.environ.setdefault("SUPABASE_STORAGE_BUCKET", "viread-test-catalog")
os.environ.setdefault("SUPABASE_PRIVATE_BOOKS_BUCKET", "viread-test-private")
os.environ.setdefault("VIREAD_LOCAL_VOICE_WORKER_AUTOSTART", "false")

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, select
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.deps import get_current_parent_id, get_db
from app.api.router import api_router
from app.database.session import Base
from app.models import (
    AdminAiWorkflow,
    AuditLog,
    Book,
    BookPage,
    ChildProfile,
    ComprehensionQuestion,
    FluencyAssessment,
    OfflineSyncEvent,
    PageRevision,
    PageRevisionWord,
    ParentBookPageSubmission,
    Profile,
    ProgressReport,
    ReadingComparisonReport,
    ReadingEvent,
    ReadingSession,
    TtsAudioCacheEntry,
)
from app.models.smart_book_studio import BookPresentationAsset
from app.services.ocr_ai.page_review import book_context
from tests.page_review_fixtures import admin_report, receipt_for, register_review_sqlite_functions
from app.services.tts_audio_cache_service import (
    CachedTtsHit,
    canonical_tts_sha256,
    canonical_tts_text,
)


@compiles(JSONB, "sqlite")
def _compile_jsonb_sqlite(_type: Any, _compiler: Any, **_kw: Any) -> str:
    return "JSON"


_REQUIRED_TABLES = (
    AdminAiWorkflow.__table__,
    AuditLog.__table__,
    Profile.__table__,
    ChildProfile.__table__,
    ComprehensionQuestion.__table__,
    Book.__table__,
    BookPage.__table__,
    PageRevision.__table__,
    PageRevisionWord.__table__,
    ParentBookPageSubmission.__table__,
    BookPresentationAsset.__table__,
    TtsAudioCacheEntry.__table__,
    ReadingSession.__table__,
    ProgressReport.__table__,
    ReadingComparisonReport.__table__,
    ReadingEvent.__table__,
    FluencyAssessment.__table__,
    OfflineSyncEvent.__table__,
)


class _AsyncSqliteSessionAdapter:
    """Thin AsyncSession adapter over a real SQLite in-memory SQLAlchemy Session."""

    def __init__(self, sync_session: Session) -> None:
        self._sync = sync_session
        self.bind = sync_session.bind

    def get_bind(self) -> Any:
        return self._sync.get_bind()

    def add(self, instance: Any) -> None:
        self._sync.add(instance)

    async def execute(self, statement: Any, *args: Any, **kwargs: Any) -> Any:
        return self._sync.execute(statement, *args, **kwargs)

    async def scalar(self, statement: Any, *args: Any, **kwargs: Any) -> Any:
        return self._sync.scalar(statement, *args, **kwargs)

    async def scalars(self, statement: Any, *args: Any, **kwargs: Any) -> Any:
        return self._sync.scalars(statement, *args, **kwargs)

    async def refresh(self, instance: Any) -> None:
        self._sync.refresh(instance)

    async def flush(self) -> None:
        self._sync.flush()

    async def commit(self) -> None:
        self._sync.commit()

    async def rollback(self) -> None:
        self._sync.rollback()

    @asynccontextmanager
    async def begin_nested(self):
        nested = self._sync.begin_nested()
        try:
            yield nested
            nested.commit()
        except Exception:
            nested.rollback()
            raise


def _build_sqlite_engine():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )

    @event.listens_for(engine, "connect")
    def _register_pg_functions(dbapi_conn: Any, _record: Any) -> None:
        dbapi_conn.create_function("gen_random_uuid", 0, lambda: str(uuid4()))
        register_review_sqlite_functions(dbapi_conn)

    # Strip Postgres-only `::jsonb` / `interval` server_defaults before DDL on SQLite
    saved_defaults: list[tuple[Any, Any]] = []
    try:
        for table in _REQUIRED_TABLES:
            for col in table.columns:
                if col.server_default is not None:
                    arg_text = str(getattr(col.server_default, "arg", ""))
                    if "::" in arg_text or "interval" in arg_text or "gen_random_uuid" in arg_text:
                        saved_defaults.append((col, col.server_default))
                        col.server_default = None
        Base.metadata.create_all(engine, tables=list(_REQUIRED_TABLES))
    finally:
        for col, default in saved_defaults:
            col.server_default = default

    return engine


class Feat8OfflineReadingPackTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        # Exercise the authenticated private media proxy without contacting Storage.
        self.enterContext(patch("app.policies.book_access.is_local_storage_enabled", return_value=True))
        self.engine = _build_sqlite_engine()
        self.SessionFactory = sessionmaker(bind=self.engine, expire_on_commit=False)
        self.sync_db = self.SessionFactory()
        self.async_db = _AsyncSqliteSessionAdapter(self.sync_db)

        now = datetime.now(timezone.utc)
        self.parent_a = uuid4()
        self.parent_b = uuid4()
        self.staff_user = uuid4()
        self.child_a = uuid4()
        self.child_b = uuid4()

        self.sync_db.add_all(
            [
                Profile(
                    Id=self.parent_a,
                    Role="parent",
                    DisplayName="Mẹ Bé An",
                    Active=1,
                    CreatedAt=now,
                ),
                Profile(
                    Id=self.parent_b,
                    Role="parent",
                    DisplayName="Bố Bé Bình",
                    Active=1,
                    CreatedAt=now,
                ),
                Profile(
                    Id=self.staff_user,
                    Role="admin",
                    DisplayName="Admin",
                    Active=1,
                    CreatedAt=now,
                ),
                ChildProfile(
                    Id=self.child_a,
                    ParentId=self.parent_a,
                    Alias="Bé An",
                    Grade=2,
                    Settings={
                        "voice_preferences": {
                            "voice_id": "local_north_truc_ly",
                            "gender": "female",
                            "region": "north",
                            "speed": 1.0,
                        }
                    },
                    CreatedAt=now,
                ),
                ChildProfile(
                    Id=self.child_b,
                    ParentId=self.parent_b,
                    Alias="Bé Bình",
                    Grade=1,
                    Settings={},
                    CreatedAt=now,
                ),
            ]
        )

        # 1. Active verified CATALOG book
        self.catalog_book_id = uuid4()
        self.catalog_page_id = uuid4()
        self.catalog_rev_v1 = uuid4()
        self.catalog_word_1 = uuid4()
        self.catalog_word_2 = uuid4()
        self.catalog_text = "Con thuyền nhỏ"
        catalog_path = "catalog/books/thuyen-p1.webp"
        catalog_review = receipt_for(
            self.catalog_text, "a" * 64, book_context("Truyện Con Thuyền Nhỏ", "Nguyễn Văn A")
        )
        workflow_id, digest = uuid4(), catalog_review["text_sha256"]
        self.sync_db.add(AdminAiWorkflow(
            Id=workflow_id, PageId=self.catalog_page_id, BookId=self.catalog_book_id,
            PageRevisionId=self.catalog_rev_v1, ActorId=self.staff_user, IdempotencyKey=uuid4(),
            OriginalText=self.catalog_text, InputText=self.catalog_text, InputWords=[],
            ImagePath=catalog_path, SourceImageSha256=catalog_review["image_sha256"],
            OriginalOcrHash=digest, AdminInputHash=digest, CandidateText=self.catalog_text,
            CandidateHash=digest, CandidateHistory=[], SafetyInputHash=digest, SafetyHistory=[],
            Suitability="SUITABLE", SafetyStatus="AUTO_CONFIRMED", SafetyConfirmedAt=now,
            Findings=[], CorrectionSuggestions=[], UncertainWordIndices=[], ProviderEvents=[],
            ProofreadMetadata={}, SafetyMetadata=admin_report(catalog_review), ReviewEvents=[],
            Status="READY_FOR_ADMIN_REVIEW", Stage="READY_FOR_ADMIN_REVIEW",
            CompletedChunks=1, TotalChunks=1, OcrApprovedAt=now, OcrApprovedBy=self.staff_user,
            FinalApprovedTextHash=digest, CreatedAt=now, UpdatedAt=now,
        ))

        self.sync_db.add(
            Book(
                Id=self.catalog_book_id,
                Title="Truyện Con Thuyền Nhỏ",
                Author="Nguyễn Văn A",
                MinGrade=1,
                MaxGrade=3,
                LifecycleStatus="ACTIVE",
                VisibilityScope="CATALOG",
                ModerationStatus="ACTIVE",
                IsDeleted=False,
                CreatedAt=now,
            )
        )
        self.sync_db.add(
            BookPage(
                Id=self.catalog_page_id,
                BookId=self.catalog_book_id,
                PageNumber=1,
                ImagePath=catalog_path,
                Width=800,
                Height=1000,
                ContentType="CONTENT",
                ProcessingMeta={},
                CurrentVerifiedRevisionId=self.catalog_rev_v1,
                LifecycleStatus="ACTIVE",
                CreatedAt=now,
            )
        )
        self.sync_db.add(
            PageRevision(
                Id=self.catalog_rev_v1,
                PageId=self.catalog_page_id,
                RevisionNo="1",
                VerificationStatus="VERIFIED",
                VerifiedText=self.catalog_text,
                ContentHash=digest,
                ProcessingMeta={
                    "source_image_path": catalog_path,
                    "source_image_sha256": catalog_review["image_sha256"],
                    "page_review": catalog_review,
                    "admin_ai_workflow": {
                        # SQLite stores UUIDs as 32 hex characters without separators.
                        "workflow_id": workflow_id.hex, "candidate_hash": digest, "safety_input_hash": digest,
                    },
                },
                CreatedAt=now,
            )
        )
        self.sync_db.add_all(
            [
                PageRevisionWord(
                    Id=self.catalog_word_1,
                    PageRevisionId=self.catalog_rev_v1,
                    WordIndex=0,
                    LineIndex=0,
                    Text="Con",
                    NormalizedText="con",
                    BoundingBox=[0.1, 0.2, 0.15, 0.06],
                ),
                PageRevisionWord(
                    Id=self.catalog_word_2,
                    PageRevisionId=self.catalog_rev_v1,
                    WordIndex=1,
                    LineIndex=0,
                    Text="thuyền",
                    NormalizedText="thuyền",
                    BoundingBox=[0.28, 0.2, 0.22, 0.06],
                ),
                PageRevisionWord(
                    Id=uuid4(),
                    PageRevisionId=self.catalog_rev_v1,
                    WordIndex=2,
                    LineIndex=0,
                    Text="nhỏ",
                    NormalizedText="nhỏ",
                    BoundingBox=[0.52, 0.2, 0.14, 0.06],
                ),
            ]
        )

        # Pre-cached CATALOG TTS entry
        cat_norm = canonical_tts_text(self.catalog_text)
        self.sync_db.add(
            TtsAudioCacheEntry(
                Id=uuid4(),
                Scope="CATALOG",
                OwnerParentId=None,
                BookId=self.catalog_book_id,
                PageId=self.catalog_page_id,
                PageRevisionId=self.catalog_rev_v1,
                ContentSha256=canonical_tts_sha256(cat_norm),
                NormalizedText=cat_norm,
                VoiceId="local_north_truc_ly",
                ModelVersion="vieneu-v3",
                Speed=1.0,
                AudioFormat="audio/mpeg",
                StorageBucket="viread-tts-cache",
                StoragePath="catalog/thuyen/clip.mp3",
                ByteSize=24_576,
                DurationSeconds=2.1,
                WordTimingsJson=[
                    {"index": 0, "start": 0.0, "end": 0.55},
                    {"index": 1, "start": 0.56, "end": 1.35},
                    {"index": 2, "start": 1.36, "end": 2.05},
                ],
                Status="ACTIVE",
                LastAccessedAt=now,
                HitCount=3,
                CreatedAt=now,
                UpdatedAt=now,
            )
        )

        # 2. PARENT_PRIVATE book owned by parent_a
        self.private_book_id = uuid4()
        self.private_page_id = uuid4()
        self.private_rev_v1 = uuid4()
        self.private_word_1 = uuid4()
        self.private_text = "Bông sen hồng"
        private_path = f"private-books/{self.parent_a}/{self.private_book_id}/p1.webp"
        private_review = receipt_for(
            self.private_text, "b" * 64, book_context("Sách Gia Đình Của An", "Mẹ An")
        )

        self.sync_db.add(
            Book(
                Id=self.private_book_id,
                Title="Sách Gia Đình Của An",
                Author="Mẹ An",
                MinGrade=1,
                MaxGrade=2,
                LifecycleStatus="ACTIVE",
                VisibilityScope="PARENT_PRIVATE",
                OwnerParentId=self.parent_a,
                ModerationStatus="ACTIVE",
                IsDeleted=False,
                CreatedAt=now,
            )
        )
        self.sync_db.add(
            BookPage(
                Id=self.private_page_id,
                BookId=self.private_book_id,
                PageNumber=1,
                ImagePath=private_path,
                Width=900,
                Height=1200,
                ContentType="CONTENT",
                ProcessingMeta={},
                CurrentVerifiedRevisionId=self.private_rev_v1,
                LifecycleStatus="ACTIVE",
                CreatedAt=now,
            )
        )
        self.sync_db.add(
            PageRevision(
                Id=self.private_rev_v1,
                PageId=self.private_page_id,
                RevisionNo="1",
                VerificationStatus="VERIFIED",
                VerifiedText=self.private_text,
                ContentHash=private_review["text_sha256"],
                ProcessingMeta={
                    "source_image_path": private_path, "source_image_sha256": private_review["image_sha256"],
                    "page_review": private_review,
                },
                CreatedAt=now,
            )
        )
        self.sync_db.add_all(
            [
                PageRevisionWord(
                    Id=self.private_word_1,
                    PageRevisionId=self.private_rev_v1,
                    WordIndex=0,
                    LineIndex=0,
                    Text="Bông",
                    NormalizedText="bông",
                    BoundingBox=[0.12, 0.18, 0.16, 0.06],
                ),
                PageRevisionWord(
                    Id=uuid4(),
                    PageRevisionId=self.private_rev_v1,
                    WordIndex=1,
                    LineIndex=0,
                    Text="sen",
                    NormalizedText="sen",
                    BoundingBox=[0.30, 0.18, 0.12, 0.06],
                ),
                PageRevisionWord(
                    Id=uuid4(),
                    PageRevisionId=self.private_rev_v1,
                    WordIndex=2,
                    LineIndex=0,
                    Text="hồng",
                    NormalizedText="hồng",
                    BoundingBox=[0.44, 0.18, 0.16, 0.06],
                ),
            ]
        )

        priv_norm = canonical_tts_text(self.private_text)
        self.sync_db.add(
            TtsAudioCacheEntry(
                Id=uuid4(),
                Scope="PRIVATE",
                OwnerParentId=self.parent_a,
                BookId=self.private_book_id,
                PageId=self.private_page_id,
                PageRevisionId=self.private_rev_v1,
                ContentSha256=canonical_tts_sha256(priv_norm),
                NormalizedText=priv_norm,
                VoiceId="local_north_truc_ly",
                ModelVersion="vieneu-v3",
                Speed=1.0,
                AudioFormat="audio/mpeg",
                StorageBucket="viread-test-private",
                StoragePath=f"private-books/{self.parent_a}/{self.private_book_id}/tts-cache/clip.mp3",
                ByteSize=18_432,
                DurationSeconds=1.6,
                WordTimingsJson=None,
                Status="ACTIVE",
                LastAccessedAt=now,
                HitCount=1,
                CreatedAt=now,
                UpdatedAt=now,
            )
        )
        self.sync_db.commit()

        self.current_actor: UUID = self.parent_a
        self.app = FastAPI()
        self.app.include_router(api_router)
        self.app.dependency_overrides[get_current_parent_id] = lambda: self.current_actor

        async def _override_get_db():
            yield self.async_db

        self.app.dependency_overrides[get_db] = _override_get_db
        self.client = TestClient(self.app)

    def tearDown(self) -> None:
        self.sync_db.close()
        self.engine.dispose()

    def test_sql_migration_defines_rls_and_unique_ledger(self) -> None:
        migration_path = (
            _REPO_ROOT
            / "supabase"
            / "migrations"
            / "20261128151000_feat8_offline_sync_events.sql"
        )
        self.assertTrue(migration_path.is_file(), "Feat 8 SQL migration must exist")
        sql = migration_path.read_text(encoding="utf-8").lower()
        self.assertIn("create table if not exists public.offline_sync_events", sql)
        self.assertIn("unique (parent_id, client_event_id)", sql)
        self.assertIn("alter table public.offline_sync_events enable row level security", sql)
        self.assertIn("parent_id = (select auth.uid())", sql)
        self.assertIn("revoke all privileges on table public.offline_sync_events from anon", sql)

    def test_live_review_must_still_match_its_receipt_before_offline_or_audio_access(self) -> None:
        row = self.sync_db.scalar(select(AdminAiWorkflow).where(AdminAiWorkflow.BookId == self.catalog_book_id))
        complete = row.SafetyMetadata
        root = f"/offline/children/{self.child_a}/books/{self.catalog_book_id}"
        self.assertEqual(self.client.get(f"{root}/pack-manifest").status_code, 200)
        for change in (
            {"page_review_status": "REVIEW_REQUIRED"}, {"image_safety_status": "UNASSESSED_NO_VISION_MODEL"},
            {"page_review_status": None}, {"image_safety_status": None}, {"all_chunks_completed": False},
            {"chunks_completed": 0}, {"chunks_total": 2}, {"chunks_completed": "1"}, {"content_hash": "f" * 64},
        ):
            with self.subTest(change=change), patch(
                "app.services.offline_reading_pack_service.TtsAudioCacheService.lookup_cached_audio"
            ) as lookup:
                row.SafetyMetadata = {**complete, **change}
                self.sync_db.commit()
                for path in ("pack-manifest", f"pages/{self.catalog_page_id}/tts-audio?page_revision_id={self.catalog_rev_v1}"):
                    self.assertIn(self.client.get(f"{root}/{path}").status_code, (404, 409))
                lookup.assert_not_awaited()

    def test_pack_manifest_catalog_and_parent_private_with_bounded_tts(self) -> None:
        with (
            patch(
                "app.services.storage_service.create_cached_signed_image_urls",
                return_value=["https://cdn.example.test/signed/thuyen-p1.webp"],
            ),
        ):
            res_cat = self.client.get(
                f"/offline/children/{self.child_a}/books/{self.catalog_book_id}/pack-manifest"
            )
            self.assertEqual(res_cat.status_code, 200, res_cat.text)
            self.assertEqual(res_cat.headers.get("cache-control"), "private, no-store")
            body_cat = res_cat.json()
            self.assertEqual(body_cat["manifest_version"], 3)
            self.assertEqual(body_cat["book_id"], str(self.catalog_book_id))
            self.assertEqual(body_cat["parent_account_id"], str(self.parent_a))
            self.assertEqual(body_cat["child_profile_id"], str(self.child_a))
            self.assertEqual(body_cat["visibility_scope"], "CATALOG")
            self.assertEqual(body_cat["grade"], 2)
            self.assertEqual(len(body_cat["pages"]), 1)
            page_cat = body_cat["pages"][0]
            self.assertEqual(page_cat["page_id"], str(self.catalog_page_id))
            self.assertEqual(page_cat["page_revision_id"], str(self.catalog_rev_v1))
            self.assertEqual(page_cat["image_sha256"], "a" * 64)
            self.assertEqual(page_cat["text_sha256"], hashlib.sha256(self.catalog_text.encode()).hexdigest())
            self.assertEqual(page_cat["verified_text"], self.catalog_text)
            self.assertEqual(len(page_cat["words"]), 3)
            self.assertIn("thuyền", page_cat["phonics_keyterms"])
            self.assertTrue(page_cat["image_url"].endswith(
                f"/books/catalog/{self.catalog_book_id}/pages/{self.catalog_page_id}/image?revision_id={self.catalog_rev_v1}"
            ))
            self.assertTrue(page_cat["tts_audio"]["cached"])
            self.assertEqual(page_cat["tts_audio"]["cache_scope"], "CATALOG")
            self.assertEqual(page_cat["tts_audio"]["byte_size"], 24_576)
            self.assertEqual(len(page_cat["tts_audio"]["word_timings"]), 3)

            # Bounded TTS size enforcement: shrink max_tts_bytes below clip size (65536 vs 90000)
            self.sync_db.query(TtsAudioCacheEntry).filter(
                TtsAudioCacheEntry.BookId == self.catalog_book_id
            ).update({"ByteSize": 90_000})
            self.sync_db.commit()
            res_bounded = self.client.get(
                f"/offline/children/{self.child_a}/books/{self.catalog_book_id}/pack-manifest?max_tts_bytes=65536"
            )
            self.assertEqual(res_bounded.status_code, 200)
            self.assertFalse(res_bounded.json()["pages"][0]["tts_audio"]["cached"])

        # PARENT_PRIVATE book manifest for owning parent_a (with inline TTS clip)
        fake_mp3 = b"ID3\x04\x00\x00\x00\x00\x00\x00private-audio-bytes"
        fake_hit = CachedTtsHit(
            content=fake_mp3,
            content_type="audio/mpeg",
            resolved_voice_id="local_north_truc_ly",
            model_version="vieneu-v3",
            duration_seconds=1.6,
            word_timings_json=None,
            scope="PRIVATE",
            normalized_text=canonical_tts_text(self.private_text),
            storage_bucket="viread-test-private",
            storage_path=f"private-books/{self.parent_a}/{self.private_book_id}/tts-cache/clip.mp3",
        )
        with patch(
            "app.services.tts_audio_cache_service.TtsAudioCacheService.lookup_cached_audio",
            return_value=fake_hit,
        ):
            res_priv = self.client.get(
                f"/offline/children/{self.child_a}/books/{self.private_book_id}/pack-manifest?include_inline_tts=true"
            )
            self.assertEqual(res_priv.status_code, 200, res_priv.text)
            self.assertEqual(res_priv.headers.get("cache-control"), "private, no-store")
            body_priv = res_priv.json()
            self.assertEqual(body_priv["manifest_version"], 3)
            self.assertEqual(body_priv["visibility_scope"], "PARENT_PRIVATE")
            priv_page = body_priv["pages"][0]
            self.assertEqual(priv_page["image_sha256"], "b" * 64)
            self.assertEqual(priv_page["text_sha256"], hashlib.sha256(self.private_text.encode()).hexdigest())
            self.assertIn(f"/books/catalog/{self.private_book_id}/pages/", priv_page["image_url"])
            self.assertNotIn("/storage/v1/object/public/", priv_page["image_url"])
            self.assertTrue(priv_page["tts_audio"]["cached"])
            self.assertEqual(priv_page["tts_audio"]["cache_scope"], "PRIVATE")
            self.assertNotIn(
                "/storage/v1/object/public/",
                priv_page["tts_audio"]["audio_url"] or "",
            )
            self.assertIsNotNone(priv_page["tts_audio"]["inline_audio_base64"])
            self.assertEqual(priv_page["tts_audio"]["audio_sha256"], hashlib.sha256(fake_mp3).hexdigest())
            self.assertIn(f"page_revision_id={self.private_rev_v1}", priv_page["tts_audio"]["audio_url"])

            # Owner can fetch private TTS audio endpoint with private, no-store
            res_audio = self.client.get(priv_page["tts_audio"]["audio_url"])
            self.assertEqual(res_audio.status_code, 200)
            self.assertEqual(res_audio.headers.get("cache-control"), "private, no-store")
            self.assertEqual(res_audio.content, fake_mp3)
            self.assertEqual(res_audio.headers["X-ViRead-Audio-SHA256"], hashlib.sha256(fake_mp3).hexdigest())
            self.assertEqual(res_audio.headers["X-ViRead-Page-Revision"], str(self.private_rev_v1))

    def test_offline_audio_metadata_requires_exact_text_and_page_binding(self) -> None:
        root = f"/offline/children/{self.child_a}/books/{self.catalog_book_id}"
        entry = self.sync_db.query(TtsAudioCacheEntry).filter_by(BookId=self.catalog_book_id).one()
        with patch("app.services.storage_service.create_cached_signed_image_urls",
                   return_value=["https://cdn.example.test/page.webp"]), patch.dict(
                       os.environ, {"VIREAD_CATALOG_TTS_PUBLIC_ENABLED": "true"}):
            for field, value in (
                ("ContentSha256", canonical_tts_sha256(self.catalog_text.lower())),
                ("NormalizedText", self.catalog_text + "!"),
                ("PageRevisionId", uuid4()), ("PageId", uuid4()), ("BookId", uuid4()),
            ):
                original = getattr(entry, field)
                with self.subTest(field=field):
                    try:
                        setattr(entry, field, value)
                        self.sync_db.commit()
                        response = self.client.get(f"{root}/pack-manifest")
                        self.assertEqual(response.status_code, 200, response.text)
                        audio = response.json()["pages"][0]["tts_audio"]
                        self.assertFalse(audio["cached"])
                        self.assertIsNone(audio["audio_url"])
                        self.assertIsNone(audio["word_timings"])
                    finally:
                        setattr(entry, field, original)
                        self.sync_db.commit()

    def test_page_audio_revalidates_lookup_and_permission_after_storage(self) -> None:
        root = f"/offline/children/{self.child_a}/books/{self.private_book_id}"
        url = f"{root}/pages/{self.private_page_id}/tts-audio?page_revision_id={self.private_rev_v1}"
        for issue in ("wrong_text", "wrong_scope", "no_text", "revoked"):
            async def lookup(**kwargs):
                if issue == "revoked":
                    book = self.sync_db.get(Book, self.private_book_id)
                    book.ModerationStatus = "SUSPENDED"
                    self.sync_db.commit()
                return CachedTtsHit(
                    content=b"ID3-example", content_type="audio/mpeg",
                    resolved_voice_id=kwargs["voice_id"], model_version="vieneu-v3",
                    duration_seconds=1.6, word_timings_json=None,
                    scope="CATALOG" if issue == "wrong_scope" else "PRIVATE",
                    storage_bucket="test", storage_path="clip.mp3",
                    normalized_text=None if issue == "no_text" else (
                        self.private_text + "!" if issue == "wrong_text" else self.private_text
                    ),
                )

            with self.subTest(issue=issue), patch(
                "app.services.offline_reading_pack_service.TtsAudioCacheService.lookup_cached_audio",
                side_effect=lookup,
            ) as cache:
                response = self.client.get(url)
                self.assertIn(response.status_code, (404, 409))
                self.assertTrue(cache.await_args.kwargs["exact_page"])
                if issue != "revoked":
                    manifest = self.client.get(f"{root}/pack-manifest?include_inline_tts=true")
                    self.assertEqual(manifest.status_code, 200, manifest.text)
                    audio = manifest.json()["pages"][0]["tts_audio"]
                    self.assertIsNone(audio["inline_audio_base64"])
                    self.assertIsNone(audio.get("audio_sha256"))

    def test_manifest_never_presents_a_truncated_book_as_complete(self) -> None:
        now = datetime.now(timezone.utc)
        page_id, revision_id = uuid4(), uuid4()
        image = f"private-books/{self.parent_a}/{self.private_book_id}/p2.webp"
        review = receipt_for("Hồ.", "c" * 64, book_context("Sách Gia Đình Của An", "Mẹ An"))
        self.sync_db.add_all([
            BookPage(
                Id=page_id, BookId=self.private_book_id, PageNumber=2, ImagePath=image,
                Width=900, Height=1200, ContentType="CONTENT", ProcessingMeta={},
                CurrentVerifiedRevisionId=revision_id, LifecycleStatus="ACTIVE", CreatedAt=now,
            ),
            PageRevision(
                Id=revision_id, PageId=page_id, RevisionNo="1", VerificationStatus="VERIFIED",
                VerifiedText="Hồ.", ContentHash=review["text_sha256"], CreatedAt=now,
                ProcessingMeta={"source_image_path": image, "source_image_sha256": "c" * 64,
                                "page_review": review},
            ),
            PageRevisionWord(
                Id=uuid4(), PageRevisionId=revision_id, WordIndex=0, LineIndex=0, Text="Hồ.",
                NormalizedText="hồ", BoundingBox=[0.1, 0.2, 0.15, 0.06],
            ),
        ])
        self.sync_db.commit()
        url = f"/offline/children/{self.child_a}/books/{self.private_book_id}/pack-manifest"
        response = self.client.get(url)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(len(response.json()["pages"]), 2)
        with patch("app.services.offline_reading_pack_service.MAX_OFFLINE_PACK_PAGES", 1):
            response = self.client.get(url)
            self.assertEqual(response.status_code, 422, response.text)
            self.assertNotIn(self.private_text, response.text)

    def test_manifest_rechecks_page_order_after_cover_lookup(self) -> None:
        def reorder(*args, **kwargs):
            self.sync_db.get(BookPage, self.catalog_page_id).PageNumber = 2
            self.sync_db.commit()
            return {}

        with patch("app.services.offline_reading_pack_service._resolve_cover_map",
                   side_effect=reorder):
            response = self.client.get(
                f"/offline/children/{self.child_a}/books/{self.catalog_book_id}/pack-manifest"
            )
            self.assertEqual(response.status_code, 409)
            self.assertNotIn(self.catalog_text, response.text)

    def test_manifest_rechecks_after_cover_lookup_even_without_audio(self) -> None:
        def revoke_during_cover_lookup(*args, **kwargs):
            revision = self.sync_db.get(PageRevision, self.catalog_rev_v1)
            revision.ProcessingMeta = {}
            self.sync_db.commit()
            return {}

        with patch("app.services.offline_reading_pack_service._resolve_cover_map",
                   side_effect=revoke_during_cover_lookup):
            response = self.client.get(
                f"/offline/children/{self.child_a}/books/{self.catalog_book_id}/pack-manifest"
            )
            self.assertIn(response.status_code, (404, 409))
            self.assertNotIn(self.catalog_text, response.text)

    def test_pack_audio_never_resolves_an_unpinned_or_replaced_revision(self) -> None:
        for book_id, page_id in (
            (self.catalog_book_id, self.catalog_page_id),
            (self.private_book_id, self.private_page_id),
        ):
            url = f"/offline/children/{self.child_a}/books/{book_id}/pages/{page_id}/tts-audio"
            with patch("app.services.offline_reading_pack_service.TtsAudioCacheService.lookup_cached_audio",
                       return_value=None) as lookup:
                for query in ({}, {"page_revision_id": str(uuid4())}):
                    with self.subTest(book=book_id, query=query):
                        response = self.client.get(url, params=query)
                        self.assertIn(response.status_code, (404, 409))
                        lookup.assert_not_awaited()

    def test_public_audio_metadata_must_match_the_reviewed_text_and_file(self) -> None:
        from app.services.catalog_tts_cache import compute_catalog_tts_text_hash, resolve_verified_catalog_tts_url

        sha = compute_catalog_tts_text_hash(self.catalog_text)
        good = {"text_sha256": sha, "object_path": f"voice/1.0/{sha}.mp3"}
        with patch.dict(os.environ, {"SUPABASE_URL": "https://demo.supabase.test",
                                     "VIREAD_CATALOG_TTS_PUBLIC_ENABLED": "true"}):
            def resolve(meta):
                return resolve_verified_catalog_tts_url(
                    is_public_catalog=True, is_verified=True, text=self.catalog_text,
                    processing_meta={"catalog_tts": meta},
                )
            self.assertIn(sha, resolve(good))
            for bad in (
                {"object_path": good["object_path"]}, {**good, "text_sha256": "0" * 64},
                {**good, "object_path": f"voice/1.0/{'b' * 64}.mp3"},
            ):
                with self.subTest(meta=bad):
                    self.assertIsNone(resolve(bad))

    def test_old_text_only_approval_cannot_issue_a_pack_or_reopen_cached_audio(self) -> None:
        from app.services.ocr_ai.review_mode import FINAL_TEXT_POLICY

        for book_id, page_id, revision_id in (
            (self.catalog_book_id, self.catalog_page_id, self.catalog_rev_v1),
            (self.private_book_id, self.private_page_id, self.private_rev_v1),
        ):
            root = f"/offline/children/{self.child_a}/books/{book_id}"
            rev = self.sync_db.get(PageRevision, revision_id)
            receipt = {**rev.ProcessingMeta["page_review"], "policy": FINAL_TEXT_POLICY, "image_safety": "NOT_CHECKED"}
            rev.ProcessingMeta = {**rev.ProcessingMeta, "page_review": receipt}
            workflow = self.sync_db.scalar(select(AdminAiWorkflow).where(AdminAiWorkflow.BookId == book_id))
            if workflow:
                workflow.SafetyMetadata = {
                    **workflow.SafetyMetadata, "page_review": receipt,
                    "page_review_status": "APPROVED", "image_safety_status": "NOT_CHECKED",
                }
            self.sync_db.commit()
            with self.subTest(book=book_id), patch(
                "app.services.offline_reading_pack_service.TtsAudioCacheService.lookup_cached_audio",
            ) as lookup:
                for path in ("pack-manifest", f"pages/{page_id}/tts-audio?page_revision_id={revision_id}"):
                    self.assertIn(self.client.get(f"{root}/{path}").status_code, (404, 409))
                self.assertIn(
                    self.client.get(f"/reading/books/{book_id}/offline-pack?include_media=false").status_code,
                    (404, 409),
                )
                lookup.assert_not_awaited()

    def test_explicit_text_only_grant_has_distinct_pack_version_and_cannot_pass_strict_mode(self) -> None:
        from app.services.ocr_ai.review_mode import FINAL_TEXT_POLICY

        for book_id, revision_id in (
            (self.catalog_book_id, self.catalog_rev_v1),
            (self.private_book_id, self.private_rev_v1),
        ):
            with self.subTest(book=book_id):
                paths = (
                    (f"/offline/children/{self.child_a}/books/{book_id}/pack-manifest", "manifest_version"),
                    (f"/reading/books/{book_id}/offline-pack?include_media=false", "pack_version"),
                )
                rev = self.sync_db.get(PageRevision, revision_id)
                full_meta = dict(rev.ProcessingMeta)
                full = full_meta["page_review"]
                workflow = self.sync_db.scalar(select(AdminAiWorkflow).where(AdminAiWorkflow.BookId == book_id))
                full_wf = dict(workflow.SafetyMetadata) if workflow else None
                with patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"}):
                    for path, version in paths:
                        response = self.client.get(path)
                        self.assertEqual(response.status_code, 200, response.text)
                        self.assertEqual(response.json()[version], 3)
                        self.assertIsNone(response.json().get("review_scope"))
                receipt = {k: full[k] for k in ("status", "image_sha256", "text_sha256", "context_sha256",
                                               "spelling", "text_safety", "text_chunks")}
                receipt.update(policy=FINAL_TEXT_POLICY, image_safety="NOT_CHECKED", text_model="fixture")
                rev.ProcessingMeta = {**full_meta, "page_review": receipt}
                if workflow:
                    workflow.SafetyMetadata = {**full_wf, "page_review": receipt, "image_safety_status": "NOT_CHECKED"}
                self.sync_db.commit()
                with patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "false"}):
                    for path, version in paths:
                        response = self.client.get(path)
                        self.assertEqual(response.status_code, 200, response.text)
                        self.assertEqual(response.json()[version], 4)
                        self.assertEqual(response.json()["review_scope"], "TEXT_ONLY")
                    # A changed title/text/source may not inherit the positive text grant.
                    rev = self.sync_db.get(PageRevision, revision_id)
                    old = rev.VerifiedText
                    rev.VerifiedText = "Different fixture text"
                    self.sync_db.commit()
                    for path, _ in paths:
                        self.assertIn(self.client.get(path).status_code, (404, 409))
                    rev.VerifiedText = old
                    self.sync_db.commit()
                with patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"}):
                    for path, _ in paths:
                        self.assertIn(self.client.get(path).status_code, (404, 409))
                rev.ProcessingMeta = full_meta
                if workflow:
                    workflow.SafetyMetadata = full_wf
                self.sync_db.commit()
                with patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "true"}):
                    for path, version in paths:
                        response = self.client.get(path)
                        self.assertEqual(response.status_code, 200, response.text)
                        self.assertEqual(response.json()[version], 3)

    def test_stale_reviews_block_the_manifest_and_previously_cached_audio(self) -> None:
        for book_id, page_id, revision_id in (
            (self.catalog_book_id, self.catalog_page_id, self.catalog_rev_v1),
            (self.private_book_id, self.private_page_id, self.private_rev_v1),
        ):
            root = f"/offline/children/{self.child_a}/books/{book_id}"
            revision = self.sync_db.get(PageRevision, revision_id)
            page = self.sync_db.get(BookPage, page_id)
            book = self.sync_db.get(Book, book_id)
            for target, field, new_value in (
                (revision, "VerifiedText", "Nội dung khác."),
                (revision, "ProcessingMeta", {}),
                (page, "ImagePath", "replacement/unreviewed.png"),
                (book, "Title", "Tên mới chưa được kiểm tra"),
            ):
                with self.subTest(scope=book.VisibilityScope, change=field), patch(
                    "app.services.offline_reading_pack_service.TtsAudioCacheService.lookup_cached_audio",
                ) as lookup:
                    original = getattr(target, field)
                    setattr(target, field, new_value)
                    self.sync_db.commit()
                    try:
                        for path in ("pack-manifest", f"pages/{page_id}/tts-audio?page_revision_id={revision_id}"):
                            response = self.client.get(f"{root}/{path}")
                            self.assertIn(response.status_code, (404, 409))
                        lookup.assert_not_awaited()
                    finally:
                        setattr(target, field, original)
                        self.sync_db.commit()

    def test_only_complete_proofs_from_readers_with_original_margin_checks_allow_offline_reading(self) -> None:
        from app.services.ocr_ai.printed_text import PRINT_READER

        old = "vie-lstm-nodict-paper-tone-angle-8"
        for book_id, revision_id in (
            (self.private_book_id, self.private_rev_v1),
            (self.catalog_book_id, self.catalog_rev_v1),
        ):
            revision = self.sync_db.get(PageRevision, revision_id)
            original = revision.ProcessingMeta
            workflow = self.sync_db.scalar(select(AdminAiWorkflow).where(AdminAiWorkflow.BookId == book_id))
            original_safety = workflow.SafetyMetadata if workflow else None
            path = f"/offline/children/{self.child_a}/books/{book_id}/pack-manifest"
            try:
                for version, allowed in (
                    (old, True), (PRINT_READER, True), ("vie-lstm-nodict-paper-tone-7", False),
                    (old + " ", False), ([old], False), (None, False), ({}, False),
                ):
                    with self.subTest(book=book_id, version=version):
                        receipt = {**original["page_review"], "print_reader": version}
                        revision.ProcessingMeta = {**original, "page_review": receipt}
                        if workflow:
                            if version == old:
                                # A v8 revision alone cannot override a different live decision.
                                self.sync_db.commit()
                                self.assertIn(self.client.get(path).status_code, (404, 409))
                            workflow.SafetyMetadata = admin_report(receipt)
                        self.sync_db.commit()
                        self.assertIn(self.client.get(path).status_code, (200,) if allowed else (404, 409))
            finally:
                revision.ProcessingMeta = original
                if workflow:
                    workflow.SafetyMetadata = original_safety
                self.sync_db.commit()

    def test_native_story_receipt_only_works_for_matching_private_story_layers(self) -> None:
        from app.services.ocr_ai.page_review import ILLUSTRATED_POLICY
        from app.services.ocr_ai.printed_text import ARTWORK_READER

        for book_id, page_id, revision_id in (
            (self.private_book_id, self.private_page_id, self.private_rev_v1),
            (self.catalog_book_id, self.catalog_page_id, self.catalog_rev_v1),
        ):
            revision = self.sync_db.get(PageRevision, revision_id)
            page = self.sync_db.get(BookPage, page_id)
            receipt = {**revision.ProcessingMeta["page_review"], "policy": ILLUSTRATED_POLICY,
                       "source": "micro_story", "illustration_text": "NONE", "complete_story_checked": True, "artwork_print_reader": ARTWORK_READER,
                       "story_sha256": "d" * 64}
            receipt.pop("transcription_matches")
            revision.ProcessingMeta = {**revision.ProcessingMeta, "micro_story": True, "page_review": receipt}
            path = f"/offline/children/{self.child_a}/books/{book_id}/pack-manifest"
            self.sync_db.commit()
            self.assertIn(self.client.get(path).status_code, (404, 409))
            page.ProcessingMeta = {"micro_story": True}
            self.sync_db.commit()
            result = self.client.get(path)
            if book_id == self.private_book_id:
                self.assertEqual(result.status_code, 200, result.text)
            else:
                self.assertIn(result.status_code, (404, 409))

    async def test_seeded_quiz_and_hint_require_current_approved_page_and_unchanged_choices(self) -> None:
        from app.repositories.tutor_question_repository import TutorQuestionRepository
        from app.services.ocr_ai.page_review import ILLUSTRATED_POLICY
        from app.services.ocr_ai.printed_text import ARTWORK_READER
        from app.services.ocr_ai.story_review import DraftComprehensionQuestion
        from fastapi import HTTPException

        repo = TutorQuestionRepository(self.async_db)
        page = self.sync_db.get(BookPage, self.private_page_id)
        revision = self.sync_db.get(PageRevision, self.private_rev_v1)
        draft = DraftComprehensionQuestion(page.PageNumber, "Hoa màu gì?", ("Hồng", "Xanh"), "Hồng")
        receipt = {**revision.ProcessingMeta["page_review"], "policy": ILLUSTRATED_POLICY,
                   "source": "micro_story", "illustration_text": "NONE", "complete_story_checked": True, "artwork_print_reader": ARTWORK_READER,
                   "story_sha256": "d" * 64, "question_sha256": [draft.digest()]}
        receipt.pop("transcription_matches")
        revision.ProcessingMeta = {**revision.ProcessingMeta, "micro_story": True, "page_review": receipt}
        page.ProcessingMeta = {"micro_story": True}
        session_id = uuid4()
        now = datetime.now(timezone.utc)
        session = ReadingSession(Id=session_id, BookId=self.private_book_id, ChildId=self.child_a,
                                 Mode="MICRO_STORY_SEED", State="COMPLETED", StartedAt=now)
        q = ComprehensionQuestion(
            Id=uuid4(), SessionId=session_id, PageId=page.Id, PageRevisionId=revision.Id, Type="FACTUAL",
            Prompt=draft.prompt, ExpectedAnswer=draft.correct_answer, AcceptedAnswers=["hồng"],
            SourceSpan={"choices": list(draft.choices)}, Difficulty="EASY", CreatedAt=now,
        )
        self.sync_db.add_all([session, q])
        self.sync_db.commit()
        self.assertEqual(await repo.questions(session_id), [q])
        self.assertIs(await repo.question_for_update(session_id, q.Id), q)
        self.assertEqual(await repo.revision_word_texts(revision.Id), self.private_text.split())
        for target, field, value in (
            (q, "SourceSpan", {"choices": ["Hồng", "Tím"]}),
            (q, "ExpectedAnswer", "Xanh"), (q, "AcceptedAnswers", ["xanh"]),
            (q, "Prompt", "Hoa mau gì?"), (page, "PageNumber", page.PageNumber + 1),
            (session, "BookId", self.catalog_book_id), (page, "CurrentVerifiedRevisionId", None),
        ):
            with self.subTest(field=field):
                old = getattr(target, field)
                try:
                    setattr(target, field, value)
                    self.sync_db.flush()
                    self.assertEqual(await repo.questions(session_id), [])
                    self.assertIsNone(await repo.question(session_id, q.Id))
                    self.assertIsNone(await repo.question_for_update(session_id, q.Id))
                finally:
                    setattr(target, field, old)
                    self.sync_db.flush()
        self.sync_db.get(PageRevisionWord, self.private_word_1).Text = "Bỗng"
        self.sync_db.flush()
        with self.assertRaises(HTTPException) as held:
            await repo.revision_word_texts(revision.Id)
        self.assertEqual(held.exception.status_code, 409)
        page.CurrentVerifiedRevisionId = None
        self.sync_db.flush()
        self.assertIsNone(await repo.verified_source_revision(self.private_book_id, page.Id, revision.Id))
        self.assertIsNone(await repo.revision(revision.Id))
        self.assertEqual(await repo.revision_word_texts(revision.Id), [])

    def test_mismatched_words_cannot_enter_downloaded_pack(self) -> None:
        word = self.sync_db.get(PageRevisionWord, self.private_word_1)
        word.Text = "Bỗng"
        self.sync_db.commit()
        response = self.client.get(
            f"/offline/children/{self.child_a}/books/{self.private_book_id}/pack-manifest"
        )
        self.assertEqual(response.status_code, 409)
        self.assertNotIn("Bỗng", response.text)

    def test_cross_parent_and_non_parent_access_blocked_403_404(self) -> None:
        # 1. Parent B tries to read manifest for Parent A's child -> 404
        self.current_actor = self.parent_b
        res_other_child = self.client.get(
            f"/offline/children/{self.child_a}/books/{self.catalog_book_id}/pack-manifest"
        )
        self.assertIn(res_other_child.status_code, (403, 404))

        # 2. Parent B (using own child_b) tries to read Parent A's PARENT_PRIVATE book -> 404
        res_other_priv_book = self.client.get(
            f"/offline/children/{self.child_b}/books/{self.private_book_id}/pack-manifest"
        )
        self.assertIn(res_other_priv_book.status_code, (403, 404))

        # 3. Non-parent role -> 403
        self.current_actor = self.staff_user
        res_non_parent = self.client.get(
            f"/offline/children/{self.child_a}/books/{self.catalog_book_id}/pack-manifest"
        )
        self.assertEqual(res_non_parent.status_code, 403)

        # 4. Parent B tries to sync outbox for Parent A's child -> 404
        self.current_actor = self.parent_b
        res_sync_other_child = self.client.post(
            f"/offline/children/{self.child_a}/sync-outbox",
            json={
                "events": [
                    {
                        "client_event_id": str(uuid4()),
                        "client_session_id": str(uuid4()),
                        "book_id": str(self.catalog_book_id),
                        "page_id": str(self.catalog_page_id),
                        "page_revision_id": str(self.catalog_rev_v1),
                        "event_kind": "WORD_ATTEMPT",
                    }
                ]
            },
        )
        self.assertIn(res_sync_other_child.status_code, (403, 404))

        # 5. Parent B (using own child_b) tries to sync outbox referencing Parent A's private book -> 404
        res_sync_other_priv = self.client.post(
            f"/offline/children/{self.child_b}/sync-outbox",
            json={
                "events": [
                    {
                        "client_event_id": str(uuid4()),
                        "client_session_id": str(uuid4()),
                        "book_id": str(self.private_book_id),
                        "page_id": str(self.private_page_id),
                        "page_revision_id": str(self.private_rev_v1),
                        "event_kind": "WORD_ATTEMPT",
                    }
                ]
            },
        )
        self.assertIn(res_sync_other_priv.status_code, (403, 404))

    def test_long_page_word_evidence_is_bounded_separately_from_event_metadata(self) -> None:
        from app.schemas.offline_reading_pack import OfflineSyncEventItem
        from pydantic import ValidationError

        words = [{"word_id": str(uuid4()), "status": "CORRECT"} for _ in range(260)]
        page = {
            "client_session_id": uuid4(), "client_event_id": uuid4(), "book_id": uuid4(),
            "page_id": uuid4(), "page_revision_id": uuid4(), "event_kind": "PAGE_READ",
            "transcript": "Bé đọc",
        }
        for data in ({"metadata": {"initial_assessment": words}}, {"initial_assessment": words}):
            event = OfflineSyncEventItem.model_validate({**page, **data})
            self.assertEqual(len(event.initial_assessment), 260)
            self.assertNotIn("initial_assessment", event.metadata)
        with self.assertRaises(ValidationError):
            OfflineSyncEventItem.model_validate({**page, "metadata": {"extra": "a" * 17000}})
        with self.assertRaises(ValidationError):
            OfflineSyncEventItem.model_validate({**page, "initial_assessment": words * 10})

    def test_sync_outbox_idempotent_replay_creates_zero_duplicates(self) -> None:
        self.current_actor = self.parent_a
        client_session_id = uuid4()
        ev_word = uuid4()
        ev_page = uuid4()
        ev_finish = uuid4()

        batch_payload = {
            "events": [
                {
                    "client_event_id": str(ev_word),
                    "client_session_id": str(client_session_id),
                    "book_id": str(self.catalog_book_id),
                    "page_id": str(self.catalog_page_id),
                    "page_revision_id": str(self.catalog_rev_v1),
                    "event_kind": "WORD_ATTEMPT",
                    "word_id": str(self.catalog_word_2),
                    "word_text": "thuyền",
                    "transcript": "thuyền",
                    "is_correct": True,
                    "start_ms": 120,
                    "end_ms": 680,
                    "confidence": 0.94,
                    "metadata": {"retry_attempt": 1},
                },
                # Intentional duplicate inside the very same HTTP batch
                {
                    "client_event_id": str(ev_word),
                    "client_session_id": str(client_session_id),
                    "book_id": str(self.catalog_book_id),
                    "page_id": str(self.catalog_page_id),
                    "page_revision_id": str(self.catalog_rev_v1),
                    "event_kind": "WORD_ATTEMPT",
                    "word_id": str(self.catalog_word_2),
                    "word_text": "thuyền",
                    "transcript": "thuyền",
                    "is_correct": True,
                    "start_ms": 120,
                    "end_ms": 680,
                },
                {
                    "client_event_id": str(ev_page),
                    "client_session_id": str(client_session_id),
                    "book_id": str(self.catalog_book_id),
                    "page_id": str(self.catalog_page_id),
                    "page_revision_id": str(self.catalog_rev_v1),
                    "event_kind": "PAGE_READ",
                    "transcript": "con thuyền nhỏ",
                    "is_correct": True,
                    "score": 92.5,
                    "duration_ms": 4200,
                },
                {
                    "client_event_id": str(ev_finish),
                    "client_session_id": str(client_session_id),
                    "book_id": str(self.catalog_book_id),
                    "page_id": str(self.catalog_page_id),
                    "page_revision_id": str(self.catalog_rev_v1),
                    "event_kind": "SESSION_FINISH",
                    "duration_ms": 5000,
                },
            ]
        }

        first_res = self.client.post(
            f"/offline/children/{self.child_a}/sync-outbox",
            headers={"Idempotency-Key": "batch-offline-001"},
            json=batch_payload,
        )
        self.assertEqual(first_res.status_code, 200, first_res.text)
        self.assertEqual(first_res.headers.get("cache-control"), "private, no-store")
        first_body = first_res.json()
        self.assertEqual(first_body["batch_idempotency_key"], "batch-offline-001")
        self.assertEqual(first_body["total_received"], 4)
        self.assertEqual(first_body["applied_count"], 3)
        self.assertEqual(first_body["deduplicated_count"], 1)
        self.assertEqual(first_body["reconciled_stale_count"], 0)
        self.assertEqual(len(first_body["session_ids"]), 1)
        server_session_id = UUID(first_body["session_ids"][0])

        sessions_after_first = self.sync_db.scalars(
            select(ReadingSession).where(ReadingSession.ChildId == self.child_a)
        ).all()
        events_after_first = self.sync_db.scalars(
            select(ReadingEvent).where(ReadingEvent.SessionId == server_session_id)
        ).all()
        fluency_after_first = self.sync_db.scalars(
            select(FluencyAssessment).where(
                FluencyAssessment.SessionId == server_session_id
            )
        ).all()
        self.assertEqual(len(sessions_after_first), 1)
        self.assertEqual(sessions_after_first[0].State, "COMPLETED")
        self.assertEqual(len(events_after_first), 2)
        self.assertEqual(len(fluency_after_first), 1)
        self.assertAlmostEqual(fluency_after_first[0].Score or 0.0, 92.5)

        saved_progress = self.sync_db.scalars(select(ProgressReport)).one()
        self.assertEqual(saved_progress.ChildId, self.child_a)
        self.assertEqual(saved_progress.Summary["completed_sessions"], 1)

        # Replay identical batch over flaky network -> 0 new DB writes!
        replay_res = self.client.post(
            f"/offline/children/{self.child_a}/sync-outbox",
            headers={"Idempotency-Key": "batch-offline-001"},
            json=batch_payload,
        )
        self.assertEqual(replay_res.status_code, 200, replay_res.text)
        replay_body = replay_res.json()
        self.assertEqual(self.sync_db.scalars(select(ProgressReport)).one().Id, saved_progress.Id)
        self.assertEqual(replay_body["applied_count"], 0)
        self.assertEqual(replay_body["deduplicated_count"], 4)
        self.assertEqual(replay_body["session_ids"], [str(server_session_id)])
        self.assertTrue(all(r["deduplicated"] and not r["applied"] for r in replay_body["results"]))

        self.assertEqual(
            len(
                self.sync_db.scalars(
                    select(ReadingSession).where(ReadingSession.ChildId == self.child_a)
                ).all()
            ),
            1,
        )
        self.assertEqual(
            len(
                self.sync_db.scalars(
                    select(ReadingEvent).where(ReadingEvent.SessionId == server_session_id)
                ).all()
            ),
            2,
        )
        self.assertEqual(
            len(
                self.sync_db.scalars(
                    select(FluencyAssessment).where(
                        FluencyAssessment.SessionId == server_session_id
                    )
                ).all()
            ),
            1,
        )

    def test_sync_outbox_reconciles_stale_page_revision_without_dropping_progress(self) -> None:
        self.current_actor = self.parent_a
        now = datetime.now(timezone.utc)

        # Simulate Admin publishing a new verified revision v2 while child read v1 offline
        rev_v2 = uuid4()
        word_v2_thuyen = uuid4()
        self.sync_db.add(
            PageRevision(
                Id=rev_v2,
                PageId=self.catalog_page_id,
                RevisionNo="2",
                VerificationStatus="VERIFIED",
                VerifiedText="Con thuyền nhỏ xinh",
                ContentHash="hash-cat-v2",
                ProcessingMeta={},
                CreatedAt=now,
            )
        )
        self.sync_db.add(
            PageRevisionWord(
                Id=word_v2_thuyen,
                PageRevisionId=rev_v2,
                WordIndex=1,
                LineIndex=0,
                Text="thuyền",
                NormalizedText="thuyền",
                BoundingBox=[0.28, 0.2, 0.22, 0.06],
            )
        )
        page_row = self.sync_db.get(BookPage, self.catalog_page_id)
        assert page_row is not None
        page_row.CurrentVerifiedRevisionId = rev_v2
        self.sync_db.commit()

        stale_event_id = uuid4()
        retired_rev_event_id = uuid4()
        unknown_retired_rev_id = uuid4()
        offline_session_id = uuid4()

        res = self.client.post(
            f"/offline/children/{self.child_a}/sync-outbox",
            json={
                "events": [
                    {
                        "client_event_id": str(stale_event_id),
                        "client_session_id": str(offline_session_id),
                        "book_id": str(self.catalog_book_id),
                        "page_id": str(self.catalog_page_id),
                        "page_revision_id": str(self.catalog_rev_v1),  # Stale v1!
                        "event_kind": "WORD_ATTEMPT",
                        "word_id": str(self.catalog_word_2),  # v1 word_id
                        "word_text": "thuyền",
                        "transcript": "thuyền",
                        "is_correct": True,
                    },
                    {
                        "client_event_id": str(retired_rev_event_id),
                        "client_session_id": str(offline_session_id),
                        "book_id": str(self.catalog_book_id),
                        "page_id": str(self.catalog_page_id),
                        "page_revision_id": str(unknown_retired_rev_id),  # Purged revision!
                        "event_kind": "SESSION_FINISH",
                        "score": 88.0,
                        "duration_ms": 3800,
                    },
                ]
            },
        )
        self.assertEqual(res.status_code, 200, res.text)
        body = res.json()
        self.assertEqual(body["applied_count"], 2)
        self.assertEqual(body["reconciled_stale_count"], 2)

        first_res_item = body["results"][0]
        self.assertTrue(first_res_item["stale_revision_reconciled"])
        self.assertEqual(first_res_item["original_page_revision_id"], str(self.catalog_rev_v1))
        self.assertEqual(first_res_item["effective_page_revision_id"], str(rev_v2))

        saved_event = self.sync_db.get(
            ReadingEvent, UUID(first_res_item["reading_event_id"])
        )
        self.assertIsNotNone(saved_event)
        assert saved_event is not None
        self.assertEqual(saved_event.PageRevisionId, rev_v2)
        self.assertEqual(saved_event.WordId, word_v2_thuyen)
        self.assertTrue(saved_event.Metadata.get("stale_revision_reconciled"))
        self.assertEqual(
            saved_event.Metadata.get("original_page_revision_id"),
            str(self.catalog_rev_v1),
        )


if __name__ == "__main__":
    unittest.main()
