"""Task-feed projection tests use real SQLAlchemy raiseload, not an ORM fake."""
from __future__ import annotations

import json
import os
import unittest
from types import SimpleNamespace
from uuid import uuid4

os.environ["APP_ENVIRONMENT"] = "test"
os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import Session
from app.repositories.global_tasks_repository import GlobalTasksRepository
from app.services.global_tasks_service import GlobalTasksService
from tests.page_review_fixtures import admin_report, receipt_for


class AdminTaskFeedProjectionTests(unittest.IsolatedAsyncioTestCase):
    async def test_older_waiting_review_row_is_mappable_without_lazy_io_or_text_leak(self):
        # Use real ORM load_only/raiseload against an isolated read projection.
        # The production model is PostgreSQL-specific; the SQLite test table
        # intentionally has only its feed columns, not raw text or OCR payloads.
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        actor_id, other_actor, book_id, page_id, revision_id = (uuid4() for _ in range(5))
        queued_id, waiting_id, other_id = (uuid4() for _ in range(3))
        candidate_hash = "a" * 64
        metadata = json.dumps({"page_review_status": "REVIEW_REQUIRED", "page_review_reason": "CHECK_FRAMING", "content_hash": candidate_hash})
        with engine.begin() as conn:
            def has_original_warning(payload, path):
                # SQLite supplies the projection plumbing. PostgreSQL applies
                # the JSON path to the full history inside the database.
                self.assertIn('PROOFREADING_CHANGED_CONTENT_HASH', path)
                self.assertIn('findings', path)
                return any(entry.get("reason") == "PROOFREADING_CHANGED_CONTENT_HASH"
                           and entry.get("findings") for entry in json.loads(payload or "[]"))

            conn.connection.driver_connection.create_function("jsonb_path_exists", 2, has_original_warning)
            conn.execute(text("""
                CREATE TABLE adminaiworkflows (
                  id TEXT PRIMARY KEY, actorid TEXT, status TEXT, stage TEXT,
                  totalchunks INTEGER, completedchunks INTEGER,
                  createdat TEXT, updatedat TEXT, bookid TEXT, pageid TEXT,
                  pagerevisionid TEXT, attempts INTEGER, errorcode TEXT, ocrapprovedat TEXT,
                  safetymetadata JSON, candidatehash TEXT,
                  ocrapprovedby TEXT, finalapprovedtexthash TEXT, safetyconfirmedat TEXT,
                  safetyconfirmedby TEXT, safetyinputhash TEXT, safetystatus TEXT,
                  suitability TEXT, findings JSON, uncertainwordindices JSON, safetyhistory JSON,
                  sourceimagesha256 TEXT, imagesafetystatus TEXT, imagesafetyimagesha256 TEXT,
                  candidateversion INTEGER
                )
            """))
            for task_id, owner, status, updated in (
                (waiting_id, actor_id, "READY_FOR_ADMIN_REVIEW", "2026-12-25 09:00:00"),
                (queued_id, actor_id, "QUEUED", "2026-12-25 09:01:00"),
                (other_id, other_actor, "READY_FOR_ADMIN_REVIEW", "2026-12-25 09:02:00"),
            ):
                conn.execute(text("""
                    INSERT INTO adminaiworkflows
                    (id, actorid, status, stage, totalchunks, completedchunks, createdat, updatedat,
                     bookid, pageid, pagerevisionid, attempts, errorcode, ocrapprovedat,
                     safetymetadata, candidatehash) VALUES
                    (:id, :actor, :status, 'PROOFREADING', 1, 0, :updated, :updated,
                     :book, :page, :revision, 0, NULL, NULL, :metadata, :candidate_hash)
                """), dict(id=task_id.hex, actor=owner.hex, status=status, updated=updated,
                           book=book_id.hex, page=page_id.hex, revision=revision_id.hex,
                           metadata=metadata, candidate_hash=candidate_hash))

        with Session(engine) as session:
            async def scalars(query):
                return session.scalars(query)

            db = SimpleNamespace(scalars=scalars)
            repository = GlobalTasksRepository(db)
            service = GlobalTasksService(db)

            latest = await repository._read_admin_workflows(actor_id=actor_id, limit=1)()
            self.assertEqual([row.Id for row in latest], [queued_id])
            self.assertEqual(service._map_admin_workflow(latest[0], book_titles={book_id: "QA"}, page_numbers={page_id: 1}).status, "QUEUED")
            # The page uses the full feed, including older review rows. These
            # must not need an implicit async lazy DB fetch after projection.
            rows = await repository._read_admin_workflows(actor_id=actor_id, limit=40)()
            self.assertEqual([row.Id for row in rows], [queued_id, waiting_id])
            items = [service._map_admin_workflow(row, book_titles={book_id: "QA"}, page_numbers={page_id: 1}) for row in rows]
            self.assertEqual([item.status for item in items], ["QUEUED", "WAITING_FOR_REVIEW"])
            self.assertIsNotNone(items[1].error_message_vi)
            self.assertEqual(items[1].book_page_id, page_id)
            self.assertEqual(items[1].actor_id, actor_id)
            self.assertTrue({"InputText", "CandidateText", "ImagePath", "ProviderEvents", "InputWords", "SafetyHistory"}.issubset(inspect(rows[1]).unloaded))
            self.assertNotIn(candidate_hash, items[1].model_dump_json())

        # Promotion keeps READY_FOR_ADMIN_REVIEW. Read a fresh projection so
        # the identity map cannot supply omitted fields during this check.
        review = receipt_for("Bé đi học.", "c" * 64, "Tập đọc")
        with engine.begin() as conn:
            conn.execute(text("""
                UPDATE adminaiworkflows SET stage=status, completedchunks=totalchunks,
                  ocrapprovedat=updatedat, ocrapprovedby=actorid, safetyconfirmedat=updatedat,
                  candidateversion=1, candidatehash=:digest, finalapprovedtexthash=:digest,
                  safetyinputhash=:digest, safetystatus='AUTO_CONFIRMED', suitability='SUITABLE',
                  findings='[]', uncertainwordindices='[]', safetyhistory='[]',
                  sourceimagesha256=:sha, imagesafetystatus='UNASSESSED_NO_VISION_MODEL',
                  safetymetadata=:metadata WHERE id=:id
            """), dict(id=waiting_id.hex, digest=review["text_sha256"], sha=review["image_sha256"],
                       metadata=json.dumps(admin_report(review))))
        with Session(engine) as session:
            rows = await repository._read_admin_workflows(actor_id=actor_id, limit=40)()
            item = service._map_admin_workflow(rows[1], book_titles={book_id: "QA"}, page_numbers={page_id: 1})
            self.assertEqual((item.status, item.stage), ("SUCCEEDED", "COMPLETED"))
            self.assertIsNotNone(item.completed_at)
            self.assertTrue({"InputText", "CandidateText", "ImagePath", "ProviderEvents", "InputWords", "SafetyHistory"}
                            .issubset(inspect(rows[1]).unloaded))
            self.assertNotIn(review["text_sha256"], item.model_dump_json())

        with engine.begin() as conn:
            conn.execute(text("UPDATE adminaiworkflows SET safetyhistory=:history WHERE id=:id"), {
                "id": waiting_id.hex,
                "history": json.dumps([{"reason": "PROOFREADING_CHANGED_CONTENT_HASH",
                                        "findings": [{"message": "hidden safety detail"}]}]),
            })
        with Session(engine) as session:
            rows = await repository._read_admin_workflows(actor_id=actor_id, limit=40)()
            item = service._map_admin_workflow(rows[1], book_titles={book_id: "QA"}, page_numbers={page_id: 1})
            self.assertEqual(item.status, "WAITING_FOR_REVIEW")
            self.assertIn("SafetyHistory", inspect(rows[1]).unloaded)
            self.assertNotIn("hidden safety detail", item.model_dump_json())
