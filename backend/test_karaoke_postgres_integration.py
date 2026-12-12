"""Real migration/ORM/locks tests in an explicitly disposable loopback database.

Run with KARAOKE_TEST_DATABASE_URL pointing to the dedicated Phase 2 container.
Supabase Storage network calls are test doubles; RLS policies run in PostgreSQL.
No application DATABASE_URL is used to select this integration database.
"""
import asyncio
from contextlib import asynccontextmanager
import hashlib
import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch
from uuid import uuid4

import asyncpg
from fastapi import FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from sqlalchemy.engine import make_url
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.api.deps import get_current_parent_id, get_db
from app.api.routes.karaoke import router as karaoke_router
from app.api.routes.karaoke_simple_import import router as simple_import_router
from app.models.karaoke import KaraokeImportReceipt, KaraokeSong, KaraokeSongVersion
from app.models.profile import ChildProfile, Profile
from app.repositories.karaoke_repository import KaraokeRepository
from app.schemas.karaoke import DraftWrite, RevisionRequest, SongCreate, VisibilityRequest
from app.services.karaoke_service import KaraokeService
from test_karaoke import lyrics, mp3_fixture

TEST_URL = os.getenv("KARAOKE_TEST_DATABASE_URL")
MIGRATION = Path(__file__).resolve().parents[1] / "supabase/migrations/20261114130000_add_karaoke.sql"
_prepared = False


def _karaoke_test_url():
    url = make_url(TEST_URL)
    if (url.host != "127.0.0.1" or url.port != 55447 or url.username != "karaoke_test"
            or url.database != "karaoke_phase2_test"):
        raise RuntimeError("Refusing any database except the dedicated karaoke loopback test database")
    return url


async def connect():
    url = _karaoke_test_url()
    return await asyncpg.connect(host=url.host, port=url.port, user=url.username,
                                 password=url.password, database=url.database, timeout=10)


async def prepare_database():
    global _prepared
    if _prepared:
        return
    connection = await connect()
    try:
        sql = MIGRATION.read_text(encoding="utf-8")
        fingerprint = hashlib.sha256(sql.encode()).hexdigest()
        if await connection.fetchval("SELECT to_regclass('public.karaoke_phase2_test_marker')"):
            previous = await connection.fetchval("SELECT fingerprint FROM public.karaoke_phase2_test_marker")
            if previous != fingerprint:
                raise RuntimeError("Migration changed; create a new disposable test container")
        else:
            # Refuse an existing application's schema even if its URL was misnamed.
            occupied = await connection.fetchval("SELECT count(*) FROM information_schema.tables WHERE table_schema='public'")
            if occupied:
                raise RuntimeError("Refusing a non-empty database without our disposable-test marker")
            await connection.execute("""
                -- Database roles are cluster-wide: the separate OCR migration
                -- fixture may already have created them on this same disposable
                -- PostgreSQL service. Never drop or replace existing roles.
                DO $role_setup$ BEGIN
                    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
                        CREATE ROLE anon NOLOGIN;
                    END IF;
                    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
                        CREATE ROLE authenticated NOLOGIN;
                    END IF;
                    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
                        CREATE ROLE service_role NOLOGIN;
                    END IF;
                END $role_setup$;
                CREATE TABLE public.profiles (
                    id uuid PRIMARY KEY, role text NOT NULL, displayname text,
                    contact_phone text, avatar_path text, active smallint NOT NULL DEFAULT 1,
                    createdat timestamptz NOT NULL DEFAULT now()
                );
                CREATE TABLE public.childprofiles (
                    id uuid PRIMARY KEY, parentid uuid NOT NULL REFERENCES profiles(id),
                    alias text NOT NULL, grade smallint NOT NULL, settings jsonb NOT NULL DEFAULT '{}',
                    avatar_path text, createdat timestamptz NOT NULL DEFAULT now()
                );
                CREATE SCHEMA storage;
                CREATE TABLE storage.buckets (
                    id text PRIMARY KEY, name text, public boolean, file_size_limit bigint,
                    allowed_mime_types text[]
                );
                CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text);
                ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
                GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
                GRANT ALL ON storage.objects TO anon, authenticated, service_role;
                CREATE POLICY fixture_legacy_broad_access ON storage.objects
                    FOR ALL TO authenticated USING (true) WITH CHECK (true);
            """)
            await connection.execute(sql)
            await connection.execute("CREATE TABLE public.karaoke_phase2_test_marker (fingerprint text NOT NULL)")
            await connection.execute("INSERT INTO public.karaoke_phase2_test_marker VALUES ($1)", fingerprint)
        # The same disposable harness now upgrades the additive processing schema.
        # It still refuses every database without the baseline test marker above.
        processing = MIGRATION.parent / "20261117060000_add_karaoke_processing.sql"
        if processing.exists():
            processing_sql = processing.read_text(encoding="utf-8")
            processing_hash = hashlib.sha256(processing_sql.encode()).hexdigest()
            if await connection.fetchval("SELECT to_regclass('public.karaoke_processing_test_marker')"):
                stored = await connection.fetchval("SELECT fingerprint FROM public.karaoke_processing_test_marker")
                if stored != processing_hash:
                    raise RuntimeError("Processing migration changed; use a fresh disposable database")
            else:
                await connection.execute(processing_sql)
                await connection.execute("CREATE TABLE public.karaoke_processing_test_marker (fingerprint text NOT NULL)")
                await connection.execute("INSERT INTO public.karaoke_processing_test_marker VALUES ($1)", processing_hash)
        # Nạp cả hai migration đã từng cấp quyền đọc musical profile. Fixture chỉ dùng DB test có marker.
        if not await connection.fetchval("SELECT to_regprocedure('auth.uid()')"):
            await connection.execute("""
                CREATE SCHEMA IF NOT EXISTS auth;
                CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
                $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
                GRANT USAGE ON SCHEMA auth TO authenticated;
            """)
        if not await connection.fetchval("SELECT to_regclass('public.karaoke_musical_profiles')"):
            await connection.execute((MIGRATION.parent / "20261126130000_entertainment_v4_ecosystem.sql").read_text(encoding="utf-8"))
        if not await connection.fetchval("""SELECT EXISTS (SELECT FROM information_schema.columns
                WHERE table_schema='public' AND table_name='karaoke_song_versions' AND column_name='melody_profile')"""):
            await connection.execute((MIGRATION.parent / "20261128020000_karaoke_melody_profile.sql").read_text(encoding="utf-8"))
        receipt_schema = MIGRATION.parent / "20261203010000_karaoke_import_receipts.sql"
        await connection.execute(receipt_schema.read_text(encoding="utf-8"))
        # Chỉ nâng cấp database loopback đã có marker của fixture.
        if not await connection.fetchval("""SELECT EXISTS (SELECT FROM information_schema.columns
                WHERE table_schema='public' AND table_name='karaoke_song_versions' AND column_name='audio_layout')"""):
            await connection.execute((MIGRATION.parent / "20261204020000_karaoke_manual_audio_layout.sql").read_text(encoding="utf-8"))
        # Tái lập grants của hai migration hardening: hồ sơ tài khoản có SELECT, hồ sơ bé chỉ phía server.
        await connection.execute("GRANT SELECT ON public.profiles TO authenticated")
        await connection.execute("REVOKE ALL ON public.childprofiles FROM PUBLIC, authenticated, anon")
        await connection.execute((MIGRATION.parent / "20261204030000_karaoke_profile_integrity.sql").read_text(encoding="utf-8"))
        _prepared = True
    finally:
        await connection.close()


class TestStorage:
    def __init__(self, session):
        self.session, self.objects = session, {}

    def verify(self, path, song_id, expected_size=None):
        assert not self.session.in_transaction(), "Media operations must release DB transaction"
        if path not in self.objects:
            raise HTTPException(503, "Isolated missing media")
        if expected_size is not None:
            assert len(self.objects[path]) == expected_size

    def upload(self, path, song_id, data, content_type):
        assert not self.session.in_transaction()
        self.objects[path] = data

    def sign(self, path, song_id):
        self.verify(path, song_id)
        return f"https://example.supabase.co/storage/v1/object/sign/viread-karaoke/{path}?token=test"

    def remove(self, path, song_id):
        assert not self.session.in_transaction()
        self.objects.pop(path, None)


@unittest.skipUnless(TEST_URL, "Set KARAOKE_TEST_DATABASE_URL to the dedicated disposable loopback database")
class KaraokePostgresTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        _karaoke_test_url()
        await prepare_database()
        self.engine = create_async_engine(TEST_URL, poolclass=NullPool)
        self.addAsyncCleanup(self.engine.dispose)
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
        self.db = self.sessions()
        self.addAsyncCleanup(self.db.close)
        self.admin, self.parent, self.child = uuid4(), uuid4(), uuid4()
        self.title = "Integration " + uuid4().hex
        self.db.add_all([Profile(Id=self.admin, Role="admin", Active=1),
                         Profile(Id=self.parent, Role="parent", Active=1)])
        await self.db.flush()
        self.db.add(ChildProfile(Id=self.child, ParentId=self.parent, Alias="Test only", Grade=2))
        await self.db.commit()
        self.repository = KaraokeRepository(self.db)
        self.storage = TestStorage(self.db)
        self.service = KaraokeService(self.repository, self.storage)
        self.detail = await self.service.create(self.admin, SongCreate(title=self.title))
        self.song_id = self.detail.song_id

    @asynccontextmanager
    async def api_client(self, db, actor_id, storage):
        async def test_db():
            yield db

        app = FastAPI()
        app.include_router(karaoke_router, prefix="/karaoke")
        app.include_router(simple_import_router, prefix="/karaoke")
        app.dependency_overrides[get_current_parent_id] = lambda: actor_id
        app.dependency_overrides[get_db] = test_db
        with (
            patch("app.services.karaoke_service.KaraokeStorage", return_value=storage),
            patch("app.services.karaoke_simple_import_service.KaraokeStorage", return_value=storage),
        ):
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://testserver",
            ) as client:
                yield client

    async def ready(self, detail=None, *, author=""):
        from fastapi import UploadFile
        from io import BytesIO
        from app.schemas.karaoke import DraftRequest
        detail = detail or self.detail
        uploaded = await self.service.upload(self.admin, self.song_id, DraftRequest(
            expected_revision=detail.revision, draft_version_id=detail.draft.id,
        ), UploadFile(file=BytesIO(mp3_fixture()), filename="synthetic.mp3"))
        return await self.service.save(self.admin, self.song_id, DraftWrite(
            expected_revision=uploaded.revision, draft_version_id=uploaded.draft.id,
            title=self.title, author=author, source_note="Synthetic parser fixture", usage_note="Tests only",
            min_grade=1, max_grade=3, lyrics=lyrics(),
        ))

    async def publish(self, ready):
        from app.schemas.karaoke import PublishRequest
        return await self.service.publish(self.admin, self.song_id, PublishRequest(
            expected_revision=ready.revision, draft_version_id=ready.draft.id, confirmed_listened=True,
        ))

    async def test_manual_source_roles_persist_and_only_reviewed_pair_is_signed(self):
        from io import BytesIO
        from fastapi import UploadFile
        from app.schemas.karaoke import DraftRequest, PublishRequest
        def req(detail):
            return DraftRequest(expected_revision=detail.revision, draft_version_id=detail.draft.id)
        def audio(frames):
            return UploadFile(file=BytesIO(mp3_fixture(frames=frames)), filename="track.mp3")
        beat = await self.service.upload(self.admin, self.song_id, req(self.detail), audio(240),
                                         audio_role="INSTRUMENTAL")
        saved = await self.service.save(self.admin, self.song_id, DraftWrite(**req(beat).model_dump(),
            title=self.title, source_note="Fixture", usage_note="Test", lyrics=lyrics()))
        pair = await self.service.upload(self.admin, self.song_id, req(saved), audio(220),
                                         audio_role="VOCAL_GUIDE")
        self.assertEqual(pair.draft.lyrics, saved.draft.lyrics)
        self.assertEqual(pair.draft.audio_layout, "PAIR")
        publish = PublishRequest(**req(pair).model_dump(), confirmed_listened=True)
        with self.assertRaises(HTTPException) as unreviewed:
            await self.service.publish(self.admin, self.song_id, publish)
        self.assertEqual(unreviewed.exception.status_code, 422)
        checked = publish.model_copy(update={"confirmed_shared_timing": True})
        await self.service.publish(self.admin, self.song_id, checked)
        both = await self.service.playback(self.parent, self.song_id, self.child)
        self.assertEqual(both.audio_role, "INSTRUMENTAL")
        self.assertIsNotNone(both.guide_url)
        self.assertNotEqual(both.guide_url, both.audio_url)
        self.assertNotEqual(both.guide_duration_ms, both.duration_ms)
        self.assertEqual(both.lyrics.lines[0].id, saved.draft.lyrics.lines[0].id)

    async def test_profile_and_practice_rls_on_complete_historical_schema(self):
        published = await self.publish(await self.ready())
        version = published.published.id
        connection = await connect()
        try:
            async with connection.transaction():
                # Chỉ chèn dữ liệu giả của ca test để kiểm đúng quyền SELECT của từng role.
                await connection.execute("""INSERT INTO public.karaoke_musical_profiles
                    (song_version_id, audio_type, source_method) VALUES ($1, 'UNKNOWN', 'LYRICS_TIMING')""", version)
                await connection.execute("""INSERT INTO public.karaoke_practice_sessions
                    (child_id, parent_id, song_id, song_version_id, practice_mode, scoring_mode)
                    VALUES ($1, $2, $3, $4, 'FULL_SONG', 'RHYTHM_AND_LYRICS')""",
                    self.child, self.parent, self.song_id, version)

            async def visible(actor):
                async with connection.transaction():
                    await connection.execute("SET LOCAL ROLE authenticated")
                    await connection.fetchval("SELECT set_config('request.jwt.claim.sub', $1, true)", str(actor))
                    profiles = await connection.fetchval(
                        "SELECT count(*) FROM public.karaoke_musical_profiles WHERE song_version_id=$1", version)
                    sessions = await connection.fetchval(
                        "SELECT count(*) FROM public.karaoke_practice_sessions WHERE song_id=$1", self.song_id)
                    return profiles, sessions

            self.assertFalse(await connection.fetchval(
                "SELECT has_table_privilege('authenticated', 'public.childprofiles', 'SELECT')"))
            self.assertEqual(await visible(self.parent), (1, 1))
            await connection.execute("UPDATE public.childprofiles SET parentid=$1 WHERE id=$2", self.admin, self.child)
            self.assertEqual(await visible(self.parent), (1, 0))
            await connection.execute("UPDATE public.childprofiles SET parentid=$1 WHERE id=$2", self.parent, self.child)
            self.assertEqual(await visible(self.admin), (1, 0))
            self.assertEqual(await visible(uuid4()), (0, 0))
            await connection.execute("UPDATE public.profiles SET active=0 WHERE id=$1", self.parent)
            self.assertEqual(await visible(self.parent), (0, 0))
            from app.repositories.karaoke_practice_repository import KaraokePracticeRepository
            async with self.sessions() as session:
                practice = KaraokePracticeRepository(session)
                self.assertIsNone(await practice.get_child_for_parent(self.parent, self.child, lock=True))
            await connection.execute("UPDATE public.karaoke_songs SET status='HIDDEN' WHERE id=$1", self.song_id)
            self.assertEqual(await visible(self.admin), (0, 0))
        finally:
            await connection.close()

    async def test_concurrent_practice_retry_records_one_attempt_and_one_evidence(self):
        from app.repositories.karaoke_practice_repository import KaraokePracticeRepository
        from app.schemas.karaoke_practice import KaraokePracticeSessionCreate
        from app.services.karaoke_practice_service import KaraokePracticeService

        published = await self.publish(await self.ready())
        payload = KaraokePracticeSessionCreate(
            child_id=self.child,
            song_id=self.song_id,
            song_version_id=published.published.id,
            attempt_id=uuid4(),
            scoring_mode="RHYTHM_AND_LYRICS",
            rhythm_score=79,
            overall_score=79,
            stars=2,
            report_payload={"active_vocal_coverage": 0.75, "speaker_bleed_suspected": False},
        )
        reads = asyncio.Barrier(2)

        class ConcurrentRepository(KaraokePracticeRepository):
            async def find_practice_attempt(self, *args):
                attempt = await super().find_practice_attempt(*args)
                if attempt is None:
                    await reads.wait()
                return attempt

        async def save_attempt():
            async with self.sessions() as session:
                service = KaraokePracticeService(ConcurrentRepository(session))
                return await service.create_practice_session(self.parent, payload)

        first, second = await asyncio.wait_for(asyncio.gather(save_attempt(), save_attempt()), 15)
        self.assertEqual(first, second)
        self.assertTrue(first.persisted)
        connection = await connect()
        try:
            self.assertEqual(await connection.fetchval(
                "SELECT count(*) FROM public.karaoke_practice_sessions WHERE song_id=$1", self.song_id,
            ), 1)
            self.assertEqual(await connection.fetchval(
                """SELECT count(*) FROM public.learning_skill_evidence
                WHERE child_id=$1 AND source_module='KARAOKE' AND source_record_id=$2""",
                self.child, str(first.id),
            ), 1)
        finally:
            await connection.close()

    async def test_changing_lyrics_clears_only_draft_analysis(self):
        published = await self.publish(await self.ready())
        draft = await self.service.draft(self.admin, self.song_id, RevisionRequest(expected_revision=published.revision))
        versions = [draft.draft.id, published.published.id]
        c = await connect()
        try:
            for version_id in versions:
                await c.execute("""UPDATE public.karaoke_song_versions SET melody_profile='{}' WHERE id=$1""", version_id)
                await c.execute("""INSERT INTO public.karaoke_musical_profiles (song_version_id)
                                VALUES ($1) ON CONFLICT DO NOTHING""", version_id)
            # Lưu lại lời ở nháp, giữ nguyên phiên bản đang phục vụ cho bé.
            saved = await self.service.save(self.admin, self.song_id, DraftWrite(
                expected_revision=draft.revision, draft_version_id=draft.draft.id, title=self.title,
                source_note="Fixture", usage_note="Test", lyrics=lyrics()))
            for version_id, retained in zip(versions, (False, True)):
                self.assertEqual(await c.fetchval(
                    "SELECT melody_profile IS NOT NULL FROM public.karaoke_song_versions WHERE id=$1", version_id), retained)
                self.assertEqual(await c.fetchval(
                    "SELECT EXISTS(SELECT FROM public.karaoke_musical_profiles WHERE song_version_id=$1)", version_id), retained)
            from app.services.karaoke_simple_import_service import KaraokeSimpleImportService
            importer = KaraokeSimpleImportService(self.service.repository, self.service.storage)
            for revision, stored in ((draft.revision, False), (saved.revision, True)):
                await importer._save_musical_profile_best_effort(
                    song_id=self.song_id, expected_revision=revision, version_id=draft.draft.id,
                    audio_type="UNKNOWN", bpm=None, lyrics_source="ADMIN_TEXT", duration_ms=saved.draft.duration_ms,
                    has_cover=False, flagged_count=0, requires_lyrics_input=False,
                    lyrics_dict=saved.draft.lyrics.model_dump(mode="json"),
                )
                self.assertEqual(await c.fetchval(
                    "SELECT EXISTS(SELECT FROM public.karaoke_musical_profiles WHERE song_version_id=$1)",
                    draft.draft.id), stored)
        finally:
            await c.close()

    async def test_admin_edit_discards_stale_analysis_before_profile_integrity_migration(self):
        published = await self.publish(await self.ready())
        draft = await self.service.draft(self.admin, self.song_id, RevisionRequest(expected_revision=published.revision))
        melody = json.dumps({"duration_ms": draft.draft.duration_ms, "min_midi": 60, "max_midi": 60, "median_midi": 60})
        payload = DraftWrite(
            expected_revision=draft.revision, draft_version_id=draft.draft.id,
            title=self.title + " Updated", source_note=draft.draft.source_note, usage_note=draft.draft.usage_note,
            min_grade=draft.draft.min_grade, max_grade=draft.draft.max_grade, lyrics=draft.draft.lyrics,
        ).model_dump(mode="json")
        url = f"/karaoke/admin/songs/{self.song_id}/draft"
        async with self.engine.connect() as connection:
            transaction = await connection.begin()
            try:
                # Mô phỏng schema production trước khi cài trigger, chỉ trong giao dịch thử.
                await connection.exec_driver_sql(
                    "ALTER TABLE public.karaoke_song_versions DISABLE TRIGGER karaoke_clear_stale_profile"
                )
                for version_id in (draft.draft.id, published.published.id):
                    await connection.exec_driver_sql(
                        "UPDATE public.karaoke_song_versions SET melody_profile=$1::jsonb WHERE id=$2",
                        (melody, version_id),
                    )
                    await connection.exec_driver_sql(
                        "INSERT INTO public.karaoke_musical_profiles (song_version_id, profile_json) "
                        "VALUES ($1, jsonb_build_object('melody_profile', $2::jsonb))", (version_id, melody),
                    )
                async with self.sessions(bind=connection, join_transaction_mode="create_savepoint") as db:
                    storage = TestStorage(db)
                    storage.objects.update(self.storage.objects)
                    async with self.api_client(db, self.admin, storage) as client:
                        metadata_only = await client.put(url, json=payload)
                        self.assertEqual(metadata_only.status_code, 200, metadata_only.text)
                        before = await client.get(f"{url}/preview")
                        self.assertEqual(before.status_code, 200, before.text)
                        self.assertEqual(before.json()["melody_profile"]["median_midi"], 60)

                        payload.update(expected_revision=metadata_only.json()["revision"], lyrics=lyrics(end=1500))
                        edited = await client.put(url, json=payload)
                        self.assertEqual(edited.status_code, 200, edited.text)
                        after = await client.get(f"{url}/preview")
                        self.assertEqual(after.status_code, 200, after.text)
                        self.assertIsNone(after.json()["melody_profile"])

                    async with self.api_client(db, self.parent, storage) as client:
                        playback = await client.get(f"/karaoke/songs/{self.song_id}/playback", params={"child_id": self.child})
                        self.assertEqual(playback.status_code, 200, playback.text)
                        self.assertEqual(playback.json()["melody_profile"]["median_midi"], 60)
            finally:
                await transaction.rollback()

    async def test_migration_schema_private_bucket_and_rls_against_legacy_policy(self):
        connection = await connect()
        try:
            for role in ("anon", "authenticated"):
                self.assertFalse(await connection.fetchval(
                    "SELECT has_table_privilege($1, 'public.karaoke_import_receipts', 'SELECT,INSERT,UPDATE,DELETE')", role))
            for model in (KaraokeSong, KaraokeSongVersion, KaraokeImportReceipt):
                columns = await connection.fetch("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1", model.__tablename__)
                expected = {c.name for c in model.__table__.columns}
                if model is KaraokeSongVersion:
                    # Cột giai điệu tùy chọn được practice repository đọc/ghi bằng SQL riêng.
                    expected.add("melody_profile")
                self.assertEqual({r["column_name"] for r in columns}, expected)
                enabled = await connection.fetchval("SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass", "public." + model.__tablename__)
                self.assertTrue(enabled)
                self.assertFalse(await connection.fetchval("SELECT has_table_privilege('authenticated', $1, 'SELECT')", "public." + model.__tablename__))
            bucket = await connection.fetchrow("SELECT * FROM storage.buckets WHERE id='viread-karaoke'")
            self.assertFalse(bucket["public"])
            self.assertEqual(bucket["file_size_limit"], 20 * 1024 * 1024)
            object_id, other_id = uuid4(), uuid4()
            await connection.execute("INSERT INTO storage.objects(id,bucket_id) VALUES ($1,'viread-karaoke'),($2,'unrelated-test-bucket')", object_id, other_id)
            async with connection.transaction():
                await connection.execute("SET LOCAL ROLE authenticated")
                self.assertIsNone(await connection.fetchval("SELECT id FROM storage.objects WHERE id=$1", object_id))
                self.assertEqual(await connection.fetchval("SELECT id FROM storage.objects WHERE id=$1", other_id), other_id)
            async with connection.transaction():
                await connection.execute("SET LOCAL ROLE service_role")
                self.assertEqual(await connection.fetchval("SELECT id FROM storage.objects WHERE id=$1", object_id), object_id)
            for role in ("anon", "authenticated"):
                with self.assertRaises(asyncpg.InsufficientPrivilegeError):
                    async with connection.transaction():
                        await connection.execute(f"SET LOCAL ROLE {role}")
                        await connection.fetch("SELECT * FROM public.karaoke_songs")
        finally:
            await connection.close()

    async def test_real_publication_replacement_and_catalog(self):
        from app.schemas.karaoke import DraftRequest
        ready = await self.ready()
        self.assertTrue((await self.service.validation(self.admin, self.song_id)).valid)
        published = await self.publish(ready)
        admin_list = await self.service.admin_list(self.admin, search=self.title)
        self.assertEqual(admin_list.total, 1)
        self.assertNotIn("lyrics", admin_list.items[0].model_dump())
        first = await self.service.playback(self.parent, self.song_id, self.child)
        catalog = await self.service.catalog(self.parent, self.child, search=self.title)
        self.assertEqual(catalog.total, 1)
        self.assertEqual(catalog.items[0].version_id, first.version_id)
        draft = await self.service.draft(self.admin, self.song_id, RevisionRequest(expected_revision=published.revision))
        self.assertEqual(draft.draft.version_no, 2)
        self.assertEqual((await self.service.playback(self.parent, self.song_id, self.child)).version_id, first.version_id)
        replacement = await self.ready(draft)
        second = await self.publish(replacement)
        self.assertNotEqual(second.published.id, first.version_id)
        with self.assertRaises(HTTPException) as caught:
            await self.service.playback(self.parent, self.song_id, self.child, first.version_id)
        self.assertEqual(caught.exception.status_code, 409)
        async with self.repository.read():
            old = await self.db.scalar(select(KaraokeSongVersion).where(KaraokeSongVersion.id == first.version_id))
            self.assertEqual(old.state, "SUPERSEDED")
            self.assertIn(old.audio_path, self.storage.objects)
        await self.service.visibility(self.admin, self.song_id, VisibilityRequest(expected_revision=second.revision, visible=False))
        self.assertEqual((await self.service.catalog(self.parent, self.child, search=self.title)).total, 0)

    async def test_search_uses_author_from_the_visible_version_and_literal_wildcards(self):
        suffix = uuid4().hex
        original = f"Minh_50%{suffix}"
        revised = f"Lan_{suffix}"
        published = await self.publish(await self.ready(author=original))
        draft = await self.service.draft(self.admin, self.song_id, RevisionRequest(expected_revision=published.revision))
        await self.ready(draft, author=revised)

        for query, admin_total, child_total in (
            (revised.lower(), 1, 0),
            (original.lower(), 0, 1),
            (f"%{suffix}", 0, 1),
            (f"_{suffix}", 1, 0),
        ):
            with self.subTest(query=query):
                admin = await self.service.admin_list(self.admin, search=query)
                child = await self.service.catalog(self.parent, self.child, search=query)
                self.assertEqual((admin.total, len(admin.items)), (admin_total, admin_total))
                self.assertEqual((child.total, len(child.items)), (child_total, child_total))

    async def test_parent_library_and_playback_before_audio_layout_migration(self):
        published = await self.publish(await self.ready())

        async with self.engine.connect() as connection:
            # Bảng tạm chỉ thuộc kết nối này, mô phỏng schema production trước migration.
            await connection.exec_driver_sql(
                "CREATE TEMP TABLE karaoke_song_versions AS "
                "SELECT * FROM public.karaoke_song_versions WHERE song_id = $1",
                (self.song_id,),
            )
            await connection.exec_driver_sql(
                "ALTER TABLE pg_temp.karaoke_song_versions DROP COLUMN audio_layout",
            )
            await connection.commit()

            async with self.sessions(bind=connection) as db:
                storage = TestStorage(db)
                storage.objects.update(self.storage.objects)

                async with self.api_client(db, self.parent, storage) as client:
                    params = {"child_id": str(self.child), "search": self.title}
                    catalog = await client.get("/karaoke/songs", params=params)
                    playback = await client.get(
                        f"/karaoke/songs/{self.song_id}/playback",
                        params={
                            "child_id": str(self.child),
                            "expected_version_id": str(published.published.id),
                        },
                    )

        self.assertEqual(catalog.status_code, 200, catalog.text)
        self.assertEqual(catalog.json()["total"], 1)
        self.assertEqual(catalog.json()["items"][0]["version_id"], str(published.published.id))
        self.assertEqual(playback.status_code, 200, playback.text)
        self.assertEqual(playback.json()["version_id"], str(published.published.id))
        self.assertIsNone(playback.json()["audio_role"])
        self.assertIsNone(playback.json()["guide_url"])
        self.assertIn("viread-karaoke", playback.json()["audio_url"])

    async def test_admin_can_list_open_and_preview_draft_on_legacy_audio_schema(self):
        draft = await self.ready()
        async with self.engine.connect() as connection:
            await connection.exec_driver_sql(
                "CREATE TEMP TABLE karaoke_song_versions AS "
                "SELECT * FROM public.karaoke_song_versions WHERE song_id = $1",
                (self.song_id,),
            )
            await connection.exec_driver_sql(
                "ALTER TABLE pg_temp.karaoke_song_versions DROP COLUMN audio_layout",
            )
            await connection.commit()
            async with self.sessions(bind=connection) as db:
                storage = TestStorage(db)
                storage.objects.update(self.storage.objects)
                async with self.api_client(db, self.admin, storage) as client:
                    admin_list = await client.get("/karaoke/admin/songs", params={"search": self.title})
                    item = await client.get(f"/karaoke/admin/songs/{self.song_id}")
                    preview = await client.get(f"/karaoke/admin/songs/{self.song_id}/draft/preview")

        self.assertEqual(admin_list.status_code, 200, admin_list.text)
        self.assertEqual(admin_list.json()["items"][0]["song_id"], str(self.song_id))
        self.assertEqual(item.status_code, 200, item.text)
        self.assertEqual(item.json()["draft"]["id"], str(draft.draft.id))
        self.assertIsNone(item.json()["draft"]["audio_layout"])
        self.assertEqual(preview.status_code, 200, preview.text)
        self.assertIn("viread-karaoke", preview.json()["audio_url"])

    async def test_simple_import_checks_dependencies_before_touching_media(self):
        url = "/karaoke/admin/songs/simple-import"
        fields = {
            "creation_request_id": str(uuid4()),
            "title": self.title + " Quick import",
            "auto_transcribe": "false",
            "enable_background_processing": "false",
            "audio_type": "INSTRUMENTAL_ONLY",
            "lyrics_text": "Fixture lyrics",
        }
        files = {"audio": ("fixture.mp3", mp3_fixture(), "audio/mpeg")}

        async with self.engine.connect() as connection:
            # Giữ thay đổi schema thử trong transaction riêng và luôn rollback.
            transaction = await connection.begin()
            try:
                await connection.exec_driver_sql(
                    "ALTER TABLE public.karaoke_import_receipts RENAME TO karaoke_import_receipts_fixture",
                )
                async with self.sessions(bind=connection, join_transaction_mode="create_savepoint") as db:
                    storage = TestStorage(db)
                    async with self.api_client(db, self.admin, storage) as client:
                        with patch.object(storage, "upload", wraps=storage.upload) as upload:
                            no_receipts = await client.post(url, data=fields, files=files)
                            await connection.exec_driver_sql(
                                "ALTER TABLE public.karaoke_song_versions RENAME COLUMN "
                                "audio_layout TO audio_layout_fixture",
                            )
                            no_schema = await client.post(url, data=fields, files=files)
                        self.assertEqual(upload.call_count, 0)
            finally:
                await transaction.rollback()

        for response, versions in (
            (no_receipts, ["20261203010000"]),
            (no_schema, ["20261203010000", "20261204020000"]),
        ):
            self.assertEqual(response.status_code, 424, response.text)
            detail = response.json()["detail"]
            self.assertEqual(detail["code"], "KARAOKE_IMPORT_SCHEMA_REQUIRED")
            self.assertEqual(detail["required_migrations"], versions)

        # Schema đủ từ migration thật thì cùng intent được tạo và phát lại đúng một bài.
        async with self.api_client(self.db, self.admin, self.storage) as client:
            imported = await client.post(url, data=fields, files=files)
            retry = await client.post(url, data=fields, files=files)
        self.assertEqual(imported.status_code, 201, imported.text)
        self.assertEqual(retry.status_code, 201, retry.text)
        self.assertEqual(imported.json()["song_id"], retry.json()["song_id"])
        self.assertEqual(len(self.storage.objects), 1)

    async def test_two_connections_only_one_stale_revision_writer_succeeds(self):
        async def write(title):
            async with self.sessions() as db:
                service = KaraokeService(KaraokeRepository(db), self.storage)
                return await service.save(self.admin, self.song_id, DraftWrite(
                    expected_revision=1, draft_version_id=self.detail.draft.id, title=title,
                ))
        outcomes = await asyncio.gather(write("Writer A"), write("Writer B"), return_exceptions=True)
        self.assertEqual(sum(not isinstance(result, BaseException) for result in outcomes), 1)
        failure = next(result for result in outcomes if isinstance(result, BaseException))
        self.assertIsInstance(failure, HTTPException)
        self.assertEqual(failure.status_code, 409)
        result = await self.service.detail(self.admin, self.song_id)
        self.assertEqual(result.revision, 2)
        self.assertIn(result.draft.title, {"Writer A", "Writer B"})

    async def test_publish_database_failure_rolls_back_every_business_change(self):
        ready = await self.ready()
        original = self.repository.bump
        async def fail_after_flush(*args):
            await original(*args)
            raise SQLAlchemyError("isolated post-update failure")
        with patch.object(self.repository, "bump", side_effect=fail_after_flush):
            with self.assertRaises(SQLAlchemyError):
                await self.publish(ready)
        restored = await self.service.detail(self.admin, self.song_id)
        self.assertEqual(restored.status, "DRAFT")
        self.assertEqual(restored.revision, ready.revision)
        self.assertIsNone(restored.published)
        self.assertEqual(restored.draft.state, "DRAFT")
        self.assertIsNone(restored.draft.published_at)

    async def test_database_rejects_duplicate_draft_and_cross_song_published_pointer(self):
        other = await self.service.create(self.admin, SongCreate(title="Other fixture"))
        connection = await connect()
        try:
            with self.assertRaises(asyncpg.UniqueViolationError):
                await connection.execute("INSERT INTO public.karaoke_song_versions(song_id,version_no) VALUES ($1,2)", self.song_id)
            with self.assertRaises(asyncpg.ForeignKeyViolationError):
                async with connection.transaction():
                    await connection.execute("UPDATE public.karaoke_songs SET status='PUBLISHED',published_version_id=$1 WHERE id=$2", other.draft.id, self.song_id)
        finally:
            await connection.close()

    async def test_parent_ownership_grade_active_and_literal_search(self):
        await self.publish(await self.ready())
        with self.assertRaises(HTTPException) as caught:
            await self.service.catalog(self.parent, uuid4())
        self.assertEqual(caught.exception.status_code, 404)
        self.assertEqual((await self.service.catalog(self.parent, self.child, search="%" + self.title)).total, 0)
        async with self.repository.write():
            child = await self.db.get(ChildProfile, self.child)
            child.Grade = 5
        self.assertEqual((await self.service.catalog(self.parent, self.child, search=self.title)).total, 0)
        async with self.repository.write():
            actor = await self.db.get(Profile, self.parent)
            actor.Active = 0
        with self.assertRaises(HTTPException) as caught:
            await self.service.catalog(self.parent, self.child)
        self.assertEqual(caught.exception.status_code, 403)

    async def test_v2_jsonb_roundtrip_and_draft_publish_isolation(self):
        from test_karaoke_syllables import lyrics_v2
        from app.schemas.karaoke import DraftRequest
        ready = await self.ready()
        data = lyrics_v2()
        saved = await self.service.save(self.admin, self.song_id, DraftWrite(
            expected_revision=ready.revision, draft_version_id=ready.draft.id,
            title=self.title, source_note="Synthetic", usage_note="Tests only", lyrics=data))
        # New session forces a real JSONB read, not an identity-map value.
        async with self.sessions() as db:
            other = KaraokeService(KaraokeRepository(db), self.storage)
            reread = await other.detail(self.admin, self.song_id)
            self.assertEqual(reread.draft.lyrics.model_dump(mode="json"), data)
        published = await self.publish(saved)
        draft = await self.service.draft(self.admin, self.song_id, RevisionRequest(expected_revision=published.revision))
        incomplete = {"format_version": 2, "lines": [{**data["lines"][0], "syllables": []}]}
        changed = await self.service.save(self.admin, self.song_id, DraftWrite(
            expected_revision=draft.revision, draft_version_id=draft.draft.id,
            title=self.title, source_note="Synthetic", usage_note="Tests only", lyrics=incomplete))
        playback = await self.service.playback(self.parent, self.song_id, self.child)
        self.assertEqual(playback.model_dump(mode="json")["lyrics"], data)
        with self.assertRaises(HTTPException) as caught:
            await self.publish(changed)
        self.assertEqual(caught.exception.status_code, 422)
        with self.assertRaises(HTTPException) as caught:
            await self.service.save(self.admin, self.song_id, DraftWrite(
                expected_revision=draft.revision, draft_version_id=draft.draft.id, lyrics=data))
        self.assertEqual(caught.exception.status_code, 409)

    async def test_actual_mp3_and_126_sung_units_survive_publication(self):
        """Real bundled bytes + JSONB/service; Storage remains an isolated double."""
        from io import BytesIO
        from fastapi import UploadFile
        from app.schemas.karaoke import DraftRequest
        bundle = Path(__file__).resolve().parents[1] / "docs/karaoke-demo"
        audio = (bundle / "ngoi-sao-nho.mp3").read_bytes()
        data = json.loads((bundle / "ngoi-sao-nho-v2.json").read_text(encoding="utf-8"))
        metadata = json.loads((bundle / "song-v2.json").read_text(encoding="utf-8"))
        uploaded = await self.service.upload(self.admin, self.song_id, DraftRequest(
            expected_revision=self.detail.revision, draft_version_id=self.detail.draft.id,
        ), UploadFile(file=BytesIO(audio), filename="ngoi-sao-nho.mp3"))
        self.assertLessEqual(abs(uploaded.draft.duration_ms - 103367), 1)
        saved = await self.service.save(self.admin, self.song_id, DraftWrite(
            expected_revision=uploaded.revision, draft_version_id=uploaded.draft.id,
            **metadata, lyrics=data))
        self.assertTrue((await self.service.validation(self.admin, self.song_id)).valid)
        published = await self.publish(saved)
        async with self.sessions() as db:
            reread = KaraokeService(KaraokeRepository(db), TestStorage(db))
            # Both sessions refer to the same simulated object store.
            reread.storage.objects = self.storage.objects
            detail = await reread.detail(self.admin, self.song_id)
            self.assertEqual(detail.published.id, published.published.id)
            self.assertEqual(detail.published.lyrics.model_dump(mode="json"), data)
            playback = await reread.playback(self.parent, self.song_id, self.child)
            dto = playback.model_dump(mode="json")
            self.assertEqual(dto["lyrics"], data)
            self.assertEqual(sum(len(line["syllables"]) for line in dto["lyrics"]["lines"]), 126)
            self.assertNotIn("source_note", dto)
            self.assertNotIn("audio_sha256", dto)
            version = await db.get(KaraokeSongVersion, published.published.id)
            self.assertEqual(version.audio_sha256, hashlib.sha256(audio).hexdigest())
            self.assertEqual(version.timed_audio_sha256, version.audio_sha256)


if __name__ == "__main__":
    unittest.main()
