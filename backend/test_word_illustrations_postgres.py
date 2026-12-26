"""Optional, loopback-only proof of migration, isolation, leases and the storage round trip."""
from __future__ import annotations

import asyncio
import hashlib
import io
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, patch
from uuid import uuid4

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

import asyncpg
from fastapi import BackgroundTasks, HTTPException
from PIL import Image
from sqlalchemy import select, text, update
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.database.session import Base
from app.models import (
    Book, BookPage, ChildProfile, PageRevision, PageRevisionWord, Profile, ReadingComparisonReport,
    ReadingEvent, ReadingSession, ReadingSessionPage, WordIllustration,
)
from app.policies.book_access import AdminAiWorkflow, ParentBookPageSubmission
from app.repositories.book_repository import AuditLog
from app.repositories.word_illustration_repository import WordIllustrationRepository
from app.services.games import word_illustration_service as art
from app.services.ocr_ai.artwork_review import ART_POLICY, ARTWORK_READER
from app.services.ocr_ai.page_review import MATRIX_CHECK, POLICY, PRINT_READER, book_context, content_hash

URL = os.getenv("WORD_ART_TEST_DATABASE_URL")
MIGRATION = Path(__file__).resolve().parents[1] / "supabase/migrations/20261221121434_word_illustrations.sql"


@unittest.skipUnless(URL, "Set WORD_ART_TEST_DATABASE_URL to an isolated local PostgreSQL with Supabase roles")
class WordArtPostgresTests(unittest.IsolatedAsyncioTestCase):
    passage = "Em đi qua cầu. Cầu thủ sút bóng!"
    error_index = 4

    async def asyncSetUp(self):
        target = make_url(URL)
        if target.host not in ("localhost", "127.0.0.1", "::1") or target.database != "viread_wordart_qa":
            raise RuntimeError("Expected the disposable loopback database viread_wordart_qa")
        self.schema = "art_" + uuid4().hex
        self.conn = await asyncpg.connect(
            user=target.username, password=target.password, host=target.host,
            port=target.port, database=target.database, statement_cache_size=0,
        )
        self.addAsyncCleanup(self.conn.close)
        await self.conn.execute(f"create schema {self.schema}")
        self.addAsyncCleanup(self.conn.execute, f"drop schema {self.schema} cascade")
        self.engine = create_async_engine(
            URL, poolclass=NullPool, connect_args={
                "statement_cache_size": 0, "server_settings": {"search_path": self.schema},
            },
        )
        self.addAsyncCleanup(self.engine.dispose)
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        tables = [
            model.__table__ for model in (
                Profile, ChildProfile, Book, BookPage, PageRevision, PageRevisionWord,
                ReadingSession, ReadingSessionPage, ReadingComparisonReport, ReadingEvent,
                AdminAiWorkflow, ParentBookPageSubmission, AuditLog,
            )
        ]
        async with self.engine.begin() as connection:
            await connection.run_sync(lambda c: Base.metadata.create_all(c, tables=tables))
        await self.conn.execute(MIGRATION.read_text(encoding="utf-8").replace("public.", self.schema + "."))
        self.parent, self.child, self.book, self.page, self.revision, self.session = (uuid4() for _ in range(6))
        self.word_ids = []
        enabled = patch.object(art, "_can_generate", return_value=True)
        enabled.start()
        self.addCleanup(enabled.stop)
        passage, title = self.passage, "Buổi chiều"
        self.path = "approved/page.webp"
        self.sha = "a" * 64
        review = dict(
            policy=POLICY, image_sha256=self.sha, text_sha256=content_hash(passage),
            context_sha256=content_hash(book_context(title)), views=1, text_chunks=1,
            vision_model="fixture", transcription_matches=True, print_reader=PRINT_READER,
            matrix_check=MATRIX_CHECK, status="APPROVED", spelling="CORRECT",
            image_safety="SAFE", text_safety="SUITABLE",
        )
        async with self.sessions() as db:
            db.add(Profile(Id=self.parent, Role="parent", Active=1))
            await db.flush()
            db.add(ChildProfile(Id=self.child, ParentId=self.parent, Alias="Mầm QA", Grade=2))
            db.add(Book(Id=self.book, Title=title, MinGrade=1, MaxGrade=5, LifecycleStatus="ACTIVE",
                        VisibilityScope="PARENT_PRIVATE", OwnerParentId=self.parent, ModerationStatus="ACTIVE"))
            await db.flush()
            page = BookPage(Id=self.page, BookId=self.book, PageNumber=1, ImagePath=self.path,
                            Width=512, Height=512, LifecycleStatus="ACTIVE")
            db.add(page)
            await db.flush()
            db.add(PageRevision(
                Id=self.revision, PageId=self.page, RevisionNo="1", VerificationStatus="VERIFIED",
                VerifiedText=passage, ContentHash=content_hash(passage),
                ProcessingMeta={"source_image_path": self.path, "source_image_sha256": self.sha, "page_review": review},
            ))
            await db.flush()
            page.CurrentVerifiedRevisionId = self.revision
            words = []
            for i, token in enumerate(passage.split()):
                word_id = uuid4()
                self.word_ids.append(word_id)
                db.add(PageRevisionWord(Id=word_id, PageRevisionId=self.revision, WordIndex=i, LineIndex=0,
                                        Text=token, NormalizedText=token.strip(".!").lower(), BoundingBox=[]))
                words.append(dict(word_id=str(word_id), word_index=i, text=token,
                                  status="MISPRONUNCIATION" if i == self.error_index else "CORRECT"))
            db.add(ReadingSession(Id=self.session, ChildId=self.child, BookId=self.book, State="ENDED", Mode="READ"))
            await db.flush()
            db.add(ReadingSessionPage(SessionId=self.session, PageId=self.page, PageRevisionId=self.revision,
                                      PageNumber=1, PageOrder=0, Status="COMPLETED"))
            db.add(ReadingComparisonReport(
                SessionId=self.session, PageId=self.page, PageRevisionId=self.revision,
                Transcript="", Distance=1, Alignment=[],
                Summary={"assessment_version": 1, "initial_assessment": words},
            ))
            await db.commit()

    async def request(self, word="cầu"):
        tasks = BackgroundTasks()
        async with self.sessions() as db:
            response = await art.WordIllustrationService(db).request(self.parent, self.child, word, tasks)
            self.assertFalse(db.in_transaction())
        return response, tasks

    async def test_finish_uses_one_owned_unresolved_book_word_and_shares_the_game_reservation(self):
        from datetime import datetime, timedelta, timezone

        with (
            patch.object(art, "AsyncSessionLocal", self.sessions),
            patch.object(art, "_background", new_callable=AsyncMock) as start,
        ):
            async def finish(parent=self.parent, session=self.session):
                await art.prepare_after_reading(parent, self.child, session)

            await finish()  # The session has not been completed.
            now = datetime.now(timezone.utc)
            async with self.sessions() as db:
                await db.execute(update(ReadingSession).values(
                    State="COMPLETED", StartedAt=now - timedelta(days=2), EndedAt=now - timedelta(days=1),
                ))
                await db.commit()
                await finish()
                await db.execute(update(ReadingSession).values(EndedAt=now))
                await db.commit()
            await finish(parent=uuid4())
            await finish(session=uuid4())
            start.assert_not_awaited()
            await finish()
            await finish()
            start.assert_awaited_once()
            job, word = start.await_args.args
            self.assertEqual((job.parent_id, job.child_id, word), (self.parent, self.child, "cầu"))
            response, tasks = await self.request(word)
            self.assertEqual(response.status, "pending")
            self.assertFalse(tasks.tasks)

    async def test_finish_never_prepares_uncertain_words_or_local_pictures(self):
        from datetime import datetime, timezone

        async with self.sessions() as db:
            await db.execute(update(ReadingSession).values(State="FINISHED", EndedAt=datetime.now(timezone.utc)))
            report = await db.scalar(select(ReadingComparisonReport))
            words = [dict(w) for w in report.Summary["initial_assessment"]]
            words[self.error_index]["status"] = "UNCERTAIN"
            report.Summary = {**report.Summary, "initial_assessment": words}
            await db.commit()
        with (
            patch.object(art, "AsyncSessionLocal", self.sessions),
            patch.object(art.WordIllustrationRepository, "claim", new_callable=AsyncMock) as claim,
        ):
            await art.prepare_after_reading(self.parent, self.child, self.session)
            self.assertEqual((await self.request("cá"))[0].status, "unavailable")
            claim.assert_not_awaited()

    async def test_http_requires_a_parent_and_accepts_only_a_normalized_selector(self):
        import httpx
        from fastapi import FastAPI
        from app.api.deps import get_current_parent_id, get_db
        from app.api.routes.word_illustration import router

        async def database():
            async with self.sessions() as db:
                yield db

        app = FastAPI()
        route = "/games/word-illustrations"
        app.include_router(router, prefix=route)
        app.dependency_overrides[get_db] = database
        selector = {"word": "  CẦU  ", "child_id": str(self.child)}
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            self.assertEqual((await client.post(route, json=selector)).status_code, 401)
            app.dependency_overrides[get_current_parent_id] = lambda: self.parent
            rejected = await client.post(route, json={**selector, "sentence": "Bé tự viết."})
            self.assertEqual(rejected.status_code, 422)
            foreign = await client.post(route, json={**selector, "child_id": str(uuid4())})
            self.assertEqual(foreign.status_code, 404)
            with patch.object(art, "_background", new_callable=AsyncMock) as dispatch:
                pending = await client.post(route, json=selector)
                self.assertEqual(pending.status_code, 200)
                self.assertEqual(pending.headers["cache-control"], "private, no-store")
                self.assertEqual(pending.json(), {"status": "pending", "retry_after_seconds": 5, "image_data_url": None})
                self.assertEqual(dispatch.await_args.args[1], "cầu")
                self.assertEqual((await client.post(route, json=selector)).json(), pending.json())
                dispatch.assert_awaited_once()
            async with self.sessions() as db:
                await db.execute(update(Profile).where(Profile.Id == self.parent).values(Role="admin"))
                await db.commit()
            self.assertEqual((await client.post(route, json=selector)).status_code, 403)

    async def test_latest_ambiguous_reading_does_not_fall_back_to_an_older_sense(self):
        async with self.sessions() as db:
            previous = await db.scalar(select(ReadingComparisonReport))
            words = [dict(w) for w in previous.Summary["initial_assessment"]]
            words[3]["status"] = "OMISSION"
            newer = uuid4()
            db.add(ReadingSession(Id=newer, ChildId=self.child, BookId=self.book, State="ENDED", Mode="READ"))
            await db.flush()
            db.add(ReadingSessionPage(SessionId=newer, PageId=self.page, PageRevisionId=self.revision,
                                      PageNumber=1, PageOrder=0, Status="COMPLETED"))
            db.add(ReadingComparisonReport(
                SessionId=newer, PageId=self.page, PageRevisionId=self.revision,
                Transcript="", Distance=2, Alignment=[],
                Summary={"assessment_version": 1, "initial_assessment": words},
            ))
            await db.commit()
        response, tasks = await self.request()
        self.assertEqual((response.status, len(tasks.tasks)), ("unavailable", 0))

    async def test_reopening_after_a_review_hold_never_claims_a_second_attempt(self):
        _, tasks = await self.request()
        pixels = io.BytesIO()
        Image.new("RGB", (96, 96), "white").save(pixels, "PNG")
        with (
            patch.object(art, "AsyncSessionLocal", self.sessions),
            patch.object(art, "_generate", new_callable=AsyncMock,
                         return_value=(pixels.getvalue(), "local", "fixture")) as generate,
            patch.object(art, "_review", new_callable=AsyncMock, return_value=None),
            patch.object(art, "upload_object") as upload,
        ):
            await tasks()
            async with self.sessions() as db:
                state = (await db.execute(text(
                    "select status, retry_at, attempts, object_path from wordillustrations"
                ))).one()
                self.assertEqual(tuple(state), ("UNAVAILABLE", None, 1, None))
            response, reopened = await self.request()
            self.assertEqual((response.status, len(reopened.tasks)), ("unavailable", 0))
            generate.assert_awaited_once()
            upload.assert_not_called()

    async def test_concurrent_request_and_stale_worker_are_fenced(self):
        pairs = await asyncio.gather(*(self.request() for _ in range(5)))
        self.assertEqual([r.status for r, _ in pairs], ["pending"] * 5)
        jobs = [job for _, tasks in pairs for job in tasks.tasks]
        self.assertEqual(len(jobs), 1)
        first = jobs[0].args[0]
        async with self.sessions() as db:
            repo = WordIllustrationRepository(db)
            self.assertTrue(await repo.is_current(first))
            self.assertIs(await repo.pending_for_owner(self.child, self.parent, "cầu"), True)
            self.assertIs(await repo.pending_for_owner(self.child, self.parent, "sút"), False)
            self.assertIsNone(await repo.pending_for_owner(self.child, uuid4(), "cầu"))
            await db.execute(text("update wordillustrations set retry_at=now()-interval '1 minute'"))
            await db.commit()
            self.assertIs(await repo.pending_for_owner(self.child, self.parent, "cầu"), False)
            await db.rollback()
            _, retry = await self.request()
            second = retry.tasks[0].args[0]
            self.assertNotEqual(first.lease, second.lease)
            self.assertFalse(await repo.is_current(first))
            await repo.fail(first, "STALE", transient=False)
            self.assertTrue(await repo.is_current(second))
            await repo.fail(second, "TEMPORARY", transient=True)
            self.assertEqual((await self.request())[0].status, "unavailable")
            await db.execute(text("update wordillustrations set retry_at=now()-interval '1 minute'"))
            await db.commit()
            _, last = await self.request()
            await repo.fail(last.tasks[0].args[0], "TEMPORARY", transient=True)
            await db.execute(text("update wordillustrations set retry_at=now()-interval '1 minute'"))
            await db.commit()
            result, tasks = await self.request()
            self.assertEqual((result.status, len(tasks.tasks)), ("unavailable", 0))

    async def test_schema_rls_roles_and_missing_ready_proof(self):
        relation = self.schema + ".wordillustrations"
        self.assertTrue(await self.conn.fetchval("select relrowsecurity from pg_class where oid=$1::regclass", relation))
        for role in ("anon", "authenticated"):
            for action in ("select", "insert", "update", "delete"):
                self.assertFalse(await self.conn.fetchval(
                    "select has_table_privilege($1::text, $2::text, $3::text)", role, relation, action,
                ))
        self.assertTrue(await self.conn.fetchval(
            "select has_table_privilege('service_role', $1::text, 'update')", relation,
        ))
        await self.request()
        with self.assertRaises(asyncpg.CheckViolationError):
            await self.conn.execute(
                f"update {relation} set status='READY', lease_token=null, retry_at=null, image_sha256=null"
            )

    async def test_scoped_cleanup_skips_foreign_family_and_expired_worker_cannot_publish(self):
        response, tasks = await self.request()
        self.assertEqual(response.status, "pending")
        row = tasks.tasks[0].args[0]
        async with self.sessions() as db:
            repo = WordIllustrationRepository(db)
            with self.assertRaises(ValueError):
                await repo.discard(self.parent)
            await repo.discard(uuid4(), child_id=self.child)
            self.assertTrue(await repo.is_current(row))
            await repo.discard(self.parent, book_id=self.book, page_id=uuid4())
            self.assertTrue(await repo.is_current(row))
            await repo.discard(self.parent, book_id=self.book, page_id=self.page)
            await db.commit()
            self.assertFalse(await repo.is_current(row))
            self.assertIsNone(await repo.find(self.child, row.key))

    async def test_deleting_a_profile_removes_only_valid_paths_after_commit(self):
        from app.api.routes.profile import ChildProfileRepository
        _, tasks = await self.request()
        row = tasks.tasks[0].args[0]
        digest = "a" * 64
        path = art.object_path(row)
        receipt = {"context_hash": row.key, "image_sha256": digest, "meaning": "MATCH"}
        async with self.sessions() as db:
            repo = WordIllustrationRepository(db)
            self.assertTrue(await repo.publish(row, path, digest, receipt, "test", "test"))
            records = await repo.discard(self.parent, child_id=self.child)
            self.assertEqual([record.path for record in records], [path])
            await db.rollback()
            self.assertIsNotNone(await repo.find(self.child, row.key))
            child = await db.get(ChildProfile, self.child)
            # Reading history is normally cleared by production FK rules.
            await db.execute(text("delete from readingcomparisonreports"))
            await db.execute(text("delete from readingsessionpages"))
            await db.execute(text("delete from readingsessions"))
            with patch.object(art, "delete_objects") as remove:
                await ChildProfileRepository(db).delete(child)
                self.assertFalse(db.in_transaction())
                remove.assert_called_once_with([path], bucket_name=art.BUCKET)
            self.assertIsNone(await repo.find(self.child, row.key))

    async def test_parent_deletion_collects_only_that_familys_objects(self):
        _, tasks = await self.request()
        row = tasks.tasks[0].args[0]
        digest, path = "e" * 64, art.object_path(row)
        receipt = {"context_hash": row.key, "image_sha256": digest, "meaning": "MATCH"}
        async with self.sessions() as db:
            repo = WordIllustrationRepository(db)
            self.assertTrue(await repo.publish(row, path, digest, receipt, None, None))
            self.assertEqual(await repo.discard_for_parent(uuid4()), [])
            self.assertIsNotNone(await repo.find(self.child, row.key))
            records = await repo.discard_for_parent(self.parent)
            self.assertEqual([record.path for record in records], [path])
            self.assertIsNone(await repo.find(self.child, row.key))
            await db.rollback()
            self.assertIsNotNone(await repo.find(self.child, row.key))

    async def test_current_approved_page_is_required_including_after_successful_retry(self):
        async with self.sessions() as db:
            repo = WordIllustrationRepository(db)
            ref = await repo.latest_word_evidence(self.child, self.parent, "cầu")
            self.assertEqual(ref.index, 4)
            self.assertIsNotNone(await repo.approved_page(self.parent, ref))
            self.assertIsNone(await repo.approved_page(uuid4(), ref))
            await db.execute(update(Book).values(Title="Changed"))
            self.assertIsNone(await repo.approved_page(self.parent, ref))
            await db.rollback()
            await db.execute(update(Book).values(VisibilityScope="CATALOG", OwnerParentId=None))
            self.assertIsNone(await repo.approved_page(self.parent, ref))  # Missing the admin book workflow.
            await db.rollback()
            await db.execute(update(Profile).values(Active=0))
            self.assertFalse(await repo.owned_child(self.child, self.parent))
            await db.rollback()
            db.add(ReadingEvent(SessionId=self.session, PageId=self.page, PageRevisionId=self.revision,
                                WordId=self.word_ids[4], Type="WORD_RETRY", Status="CONFIRMED", StartMs=0))
            await db.commit()
            self.assertIsNone(await repo.latest_word_evidence(self.child, self.parent, "cầu"))

    async def test_real_background_session_private_storage_roundtrip_and_revocation(self):
        stream = io.BytesIO()
        Image.new("RGB", (128, 128), "orange").save(stream, format="PNG")

        async def approved(data, context, *, still_allowed):
            self.assertTrue(await still_allowed())
            self.assertEqual(context.sentence, "Cầu thủ sút bóng!")
            return dict(
                policy=ART_POLICY, role="PAGE_ILLUSTRATION", image_sha256=hashlib.sha256(data).hexdigest(),
                image_safety="SAFE", vision_model="test", views=1, matrix_check=MATRIX_CHECK,
                text="NONE", artwork_print_reader=ARTWORK_READER,
                meaning="MATCH", context_hash=context.key, word_policy=art.POLICY,
            )

        with (
            tempfile.TemporaryDirectory() as directory,
            patch("app.services.storage_service._local_storage_path",
                  side_effect=lambda name, bucket: Path(directory) / bucket / name),
            patch.object(art, "AsyncSessionLocal", self.sessions),
            patch.object(art, "_generate", AsyncMock(return_value=(stream.getvalue(), "test", "model"))) as gen,
            patch.object(art, "_review", side_effect=approved),
        ):
            response, tasks = await self.request()
            self.assertEqual(response.status, "pending")
            await tasks()
            for _ in range(2):
                response, more = await self.request()
                self.assertEqual(response.status, "ready")
                self.assertTrue(response.image_data_url.startswith("data:image/webp;base64,"))
                self.assertFalse(more.tasks)
            gen.assert_awaited_once()
            async with self.sessions() as db:
                row = await db.scalar(select(WordIllustration))
                self.assertTrue((Path(directory) / art.BUCKET / row.ObjectPath).is_file())
                await db.execute(update(Book).values(ModerationStatus="SUSPENDED"))
                await db.commit()
                self.assertEqual((await self.request())[0].status, "unavailable")
                await db.execute(update(Profile).values(Active=0))
                await db.commit()
                with self.assertRaises(HTTPException) as denied:
                    await self.request()
                self.assertEqual(denied.exception.status_code, 404)
