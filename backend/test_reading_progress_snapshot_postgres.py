"""Exercise real finish, recovery, and ownership on a disposable local database."""

import asyncio
import os
import unittest
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit
from uuid import UUID, uuid4

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from sqlalchemy import func, select, text

from app.models import BookPage, OfflineSyncEvent, PageRevision, PageRevisionWord, ProgressReport, ReadingComparisonReport, ReadingSession
from app.models.reading import ReadingSessionPage
from app.repositories.local_ocr_scan_repository import LocalOcrScanRepository
from app.repositories.reading_content_repository import ReadingContentRepository
from parent_private_book_pg_fixture import (
    CHILD_A, CHILD_B, PARENT_A, LEGACY_CATALOG_BOOK_ADMIN_CREATED as BOOK,
    LEGACY_CATALOG_PAGE_ID as PAGE, LEGACY_CATALOG_REV_ID as REVISION, DisposablePrivateBookDatabase,
)


class ReadingProgressDatabaseTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.fixture = DisposablePrivateBookDatabase()
        if urlsplit(self.fixture.admin_url).hostname not in {"localhost", "127.0.0.1", "::1"}:
            self.skipTest("Disposable progress test requires local PostgreSQL")
        self.fixture.setup()
        self.addAsyncCleanup(self.fixture.teardown)
        self.app = self.fixture.build_app()
        self.path = f"/system/progress/{CHILD_A}"

    async def test_review_delivery_checks_live_family_book_and_current_revision_together(self):
        async with self.fixture.sessions() as db:
            repo = LocalOcrScanRepository(db)
            source = await db.get(PageRevision, REVISION)
            image = source.ProcessingMeta["source_image_sha256"]
            async def blocked(**changes):
                scope = dict(actor_id=PARENT_A, child_id=CHILD_A, book_id=BOOK)
                return await repo.image_is_held(image, image, **{**scope, **changes})
            self.assertFalse(await blocked())
            self.assertFalse(await blocked(book_id=None))
            self.assertFalse(await blocked(page_id=PAGE, revision_id=REVISION))
            self.assertTrue(await blocked(page_id=PAGE, revision_id=uuid4()))
            self.assertTrue(await blocked(page_id=uuid4(), revision_id=REVISION))
            self.assertTrue(await blocked(page_id=PAGE))
            self.assertTrue(await blocked(revision_id=REVISION))
            self.assertTrue(await blocked(actor_id=uuid4(), child_id=None))
            self.assertTrue(await blocked(child_id=CHILD_B))
            self.assertTrue(await blocked(book_id=uuid4()))
            source.VerificationStatus = "DRAFT"
            await db.flush()
            self.assertTrue(await blocked())
            self.assertTrue(await blocked(page_id=PAGE, revision_id=REVISION))

    async def test_scanner_only_resumes_the_edition_this_child_actually_opened(self):
        async with self.fixture.sessions() as db:
            repo = LocalOcrScanRepository(db)
            previous = PageRevision(
                Id=uuid4(), PageId=PAGE, RevisionNo="previous", VerificationStatus="VERIFIED",
                VerifiedText="Bài đọc cũ.", ContentHash="0" * 64,
            )
            db.add(previous)
            await db.flush()
            session = ReadingSession(
                Id=uuid4(), ChildId=CHILD_A, BookId=BOOK, State="IN_PROGRESS", Mode="realtime",
                SelectedPageId=PAGE, SelectedPageRevisionId=previous.Id, CurrentPageId=PAGE,
            )
            db.add(session)
            await db.flush()
            self.assertIsNone(await repo.last_reviewed_page(PARENT_A, CHILD_A))
            session.SelectedPageRevisionId = REVISION
            await db.flush()
            expected = (BOOK, PAGE, REVISION, 1, "CATALOG")
            self.assertEqual(await repo.last_reviewed_page(PARENT_A, CHILD_A), expected)
            snapshot = ReadingSessionPage(
                SessionId=session.Id, PageId=PAGE, PageRevisionId=previous.Id,
                PageNumber=1, PageOrder=0, Status="IN_PROGRESS",
            )
            db.add(snapshot)
            await db.flush()
            self.assertIsNone(await repo.last_reviewed_page(PARENT_A, CHILD_A))
            snapshot.PageRevisionId = REVISION
            await db.flush()
            self.assertEqual(await repo.last_reviewed_page(PARENT_A, CHILD_A), expected)
            self.assertIsNone(await repo.last_reviewed_page(PARENT_A, CHILD_B))

    async def test_reader_omits_ocr_evidence_but_preserves_layout_and_source_snapshot(self):
        async with self.fixture.client(self.app, "token-parent-a") as parent:
            created = await parent.post("/reading/sessions", json={
                "ChildId": str(CHILD_A), "BookId": str(BOOK), "SelectedPageId": str(PAGE),
            })
            self.assertEqual(created.status_code, 200, created.text)
        session_id = UUID(created.json()["Id"])
        layout = {
            "paragraph_start_line_indices": [0],
            "indented_line_indices": [2],
            "word_box_geometry": {"version": 1},
            "catalog_tts": {"voice_id": "test", "word_timings": [{"start": 0}]},
        }
        evidence = {
            "word_evidence_v2": ["x" * 100_000],
            "line_evidence": ["y" * 20_000],
            "word_review_statuses": ["reviewed"],
            "word_score_sources": ["test"],
        }
        async with self.fixture.sessions() as db:
            revision = await db.get(PageRevision, REVISION)
            layout = {**revision.ProcessingMeta, **layout}
            revision.ProcessingMeta = {**layout, **evidence}
            await db.commit()
        async with self.fixture.sessions() as db:
            repo = ReadingContentRepository(db)
            [(snapshot, page, revision)] = await repo.session_pages_with_content(session_id)
            self.assertEqual((snapshot.PageId, page.Id, revision.Id), (PAGE, PAGE, REVISION))
            self.assertEqual(revision.ProcessingMeta, layout)
            self.assertTrue(revision.VerifiedText)
        async with self.fixture.sessions() as db:
            repo = ReadingContentRepository(db)
            [(_, revision, eligible)] = await repo.active_book_pages_with_revisions(BOOK)
            self.assertTrue(eligible)
            self.assertTrue(revision.VerifiedText)
            self.assertNotIn("ProcessingMeta", vars(revision))
        async with self.fixture.sessions() as db:
            repo = ReadingContentRepository(db)
            revisions = await repo.revision_snapshots([(PAGE, REVISION)], book_id=BOOK, actor_id=PARENT_A)
            self.assertNotIn("ProcessingMeta", vars(revisions[PAGE, REVISION]))
        async with self.fixture.sessions() as db:
            original = await db.get(PageRevision, REVISION)
            self.assertEqual(original.ProcessingMeta, {**layout, **evidence})

    async def test_concurrent_recovery_uses_real_owned_sessions_only(self):
        start = datetime(2026, 9, 30, 19, tzinfo=timezone.utc)
        async with self.fixture.sessions() as db:
            for child, state, duration in [
                (CHILD_A, "COMPLETED", 5), (CHILD_A, "FINISHED", 10),
                (CHILD_A, "ABORTED", 15), (CHILD_A, "IN_PROGRESS", None),
                (CHILD_B, "COMPLETED", 24),
            ]:
                db.add(ReadingSession(ChildId=child, BookId=BOOK, State=state, Mode="realtime",
                    StartedAt=start, EndedAt=start + timedelta(minutes=duration) if duration else None))
            await db.commit()
        async with (
            self.fixture.client(self.app, "token-parent-a") as parent,
            self.fixture.client(self.app, "token-parent-b") as other,
        ):
            self.assertEqual((await other.post(f"{self.path}/sync")).status_code, 404)
            self.assertEqual((await parent.get(self.path)).status_code, 404)
            self.assertTrue((await parent.get(f"{self.path}/periods")).json()["needs_sync"])
            responses = await asyncio.gather(*(parent.post(f"{self.path}/sync") for _ in range(3)))
            self.assertEqual([r.status_code for r in responses], [200] * 3)
            self.assertEqual(len({r.json()["id"] for r in responses}), 1)
            current = (await parent.get(self.path)).json()
            self.assertEqual(current["completed_sessions"], 2)
            self.assertEqual(current["reading_duration_ms"], 900000)
            self.assertEqual(current["period_end"], "2026-10-01")
            self.assertEqual(current["assessment_coverage"]["total_sessions"], 2)
            self.assertFalse((await parent.get(f"{self.path}/periods")).json()["needs_sync"])
        async with self.fixture.sessions() as db:
            self.assertEqual(await db.scalar(select(func.count()).select_from(ProgressReport)), 1)

    async def test_finish_updates_a_single_daily_period_and_preserves_word_evidence(self):
        # Both fixtures must begin on the same Vietnam calendar day, even if CI
        # runs this test across 17:00 UTC (midnight in Vietnam).
        fixed_start = datetime.now(timezone.utc) - timedelta(minutes=1)
        expected_period_end = fixed_start.astimezone(timezone(timedelta(hours=7))).date().isoformat()
        async with self.fixture.client(self.app, "token-parent-a") as parent:
            first_id = None
            for count in (1, 2):
                created = await parent.post("/reading/sessions", json={
                    "ChildId": str(CHILD_A), "BookId": str(BOOK), "SelectedPageId": str(PAGE),
                })
                self.assertEqual(created.status_code, 200, created.text)
                session_id = UUID(created.json()["Id"])
                async with self.fixture.sessions() as db:
                    session = await db.get(ReadingSession, session_id)
                    self.assertIsNotNone(session)
                    session.StartedAt = fixed_start
                    await db.commit()
                base = f"/reading/sessions/{session_id}"
                page = (await parent.get(f"{base}/page")).json()
                payload = {
                    "transcript": "Chú mèo", "page_id": str(PAGE), "page_revision_id": page["page_revision_id"],
                    "finalize": True, "initial_assessment": [
                        {"word_id": word["word_id"], "status": "CORRECT"} for word in page["words"]
                    ],
                }
                saved = await parent.post(f"{base}/compare", json=payload)
                self.assertEqual(saved.status_code, 200, saved.text)
                for _ in range(2):
                    finished = await parent.post(f"{base}/finish")
                    self.assertEqual(finished.status_code, 200, finished.text)
                current = await parent.get(self.path)
                self.assertEqual(current.status_code, 200, current.text)
                report = current.json()
                if first_id is None:
                    first_id = report["id"]
                self.assertEqual(report["id"], first_id)
                self.assertEqual(report["period_end"], expected_period_end)
                self.assertEqual(report["completed_sessions"], count)
                self.assertEqual(report["assessment"]["first_pass_correct"], count * len(page["words"]))
                reopened = await parent.get(f"{base}/reports")
                self.assertEqual(reopened.json()["reports"][0]["report_id"], saved.json()["report_id"])

    async def test_sessions_across_vietnam_midnight_use_distinct_periods(self):
        before = datetime(2026, 10, 1, 16, 59, tzinfo=timezone.utc)
        after = datetime(2026, 10, 1, 17, 1, tzinfo=timezone.utc)

        async def add_completed(start):
            async with self.fixture.sessions() as db:
                db.add(ReadingSession(
                    ChildId=CHILD_A, BookId=BOOK, State="FINISHED", Mode="realtime",
                    StartedAt=start, EndedAt=start + timedelta(seconds=30),
                ))
                await db.commit()

        async with self.fixture.client(self.app, "token-parent-a") as parent:
            await add_completed(before)
            first_response = await parent.post(f"{self.path}/sync")
            self.assertEqual(first_response.status_code, 200, first_response.text)
            first = first_response.json()
            self.assertEqual(first["period_end"], "2026-10-01")
            self.assertEqual(first["completed_sessions"], 1)

            await add_completed(after)
            second_response = await parent.post(f"{self.path}/sync")
            self.assertEqual(second_response.status_code, 200, second_response.text)
            second = second_response.json()
            self.assertEqual(second["period_end"], "2026-10-02")
            self.assertEqual(second["completed_sessions"], 2)
            self.assertNotEqual(first["id"], second["id"])
        async with self.fixture.sessions() as db:
            self.assertEqual(await db.scalar(select(func.count()).select_from(ProgressReport)), 2)

    async def test_late_offline_session_repairs_the_same_period_after_a_missed_sync(self):
        # The device finished yesterday but uploaded the session after today's snapshot.
        now = datetime.now(timezone.utc)

        async def insert_session(start, mode):
            async with self.fixture.sessions() as db:
                db.add(ReadingSession(
                    ChildId=CHILD_A, BookId=BOOK, State="FINISHED", Mode=mode,
                    StartedAt=start, EndedAt=start + timedelta(minutes=3),
                ))
                await db.commit()

        await insert_session(now - timedelta(minutes=5), "realtime")
        async with self.fixture.client(self.app, "token-parent-a") as parent:
            previous = (await parent.post(f"{self.path}/sync")).json()
            self.assertEqual(previous["completed_sessions"], 1)
            await insert_session(now - timedelta(days=40), "offline_pack")
            self.assertFalse((await parent.get(f"{self.path}/periods")).json()["needs_sync"])
            await insert_session(now - timedelta(days=1), "offline_pack")
            self.assertTrue((await parent.get(f"{self.path}/periods")).json()["needs_sync"])
            updated = (await parent.post(f"{self.path}/sync")).json()
            self.assertEqual(updated["id"], previous["id"])
            self.assertEqual(updated["completed_sessions"], 2)
            self.assertEqual(updated["reading_duration_ms"], 360000)
            self.assertFalse((await parent.get(f"{self.path}/periods")).json()["needs_sync"])

    async def test_incomplete_automatic_summary_is_repaired_from_saved_sessions(self):
        now = datetime.now(timezone.utc)
        async with self.fixture.sessions() as db:
            db.add(ReadingSession(
                ChildId=CHILD_A, BookId=BOOK, State="FINISHED", Mode="realtime",
                StartedAt=now - timedelta(minutes=4), EndedAt=now - timedelta(minutes=1),
            ))
            await db.commit()
        async with self.fixture.client(self.app, "token-parent-a") as parent:
            original = (await parent.post(f"{self.path}/sync")).json()
            for key in ("completed_sessions", "reading_duration_ms"):
                with self.subTest(missing=key):
                    async with self.fixture.sessions() as db:
                        row = await db.get(ProgressReport, UUID(original["id"]))
                        row.Summary = {k: v for k, v in row.Summary.items() if k != key}
                        await db.commit()
                    self.assertTrue((await parent.get(f"{self.path}/periods")).json()["needs_sync"])
                    repaired = (await parent.post(f"{self.path}/sync")).json()
                    self.assertEqual(repaired["id"], original["id"])
                    self.assertEqual(repaired["completed_sessions"], 1)
                    self.assertEqual(repaired["reading_duration_ms"], 180000)
                    self.assertFalse((await parent.get(f"{self.path}/periods")).json()["needs_sync"])

    async def test_online_reading_finished_offline_reuses_the_original_session(self):
        async with self.fixture.engine.begin() as conn:
            await conn.run_sync(OfflineSyncEvent.__table__.create, checkfirst=True)
        async with self.fixture.client(self.app, "token-parent-a") as parent:
            created = await parent.post("/reading/sessions", json={
                "ChildId": str(CHILD_A), "BookId": str(BOOK), "SelectedPageId": str(PAGE),
            })
            self.assertEqual(created.status_code, 200, created.text)
            session_id = created.json()["Id"]
            base = f"/reading/sessions/{session_id}"
            page = (await parent.get(f"{base}/page")).json()
            scope = {
                "client_session_id": session_id, "book_id": str(BOOK), "page_id": str(PAGE),
                "page_revision_id": page["page_revision_id"],
            }
            endpoint = f"/offline/children/{CHILD_A}/sync-outbox"
            final = {
                **scope, "client_event_id": str(uuid4()), "event_kind": "PAGE_READ",
                "transcript": "Chú mèo", "metadata": {"initial_assessment": [
                    {"word_id": word["word_id"], "status": "CORRECT"} for word in page["words"]
                ]},
            }
            finish = {**scope, "client_event_id": str(uuid4()), "event_kind": "SESSION_FINISH"}
            wrong_revision = {**final, "page_revision_id": str(uuid4())}
            rejected = await parent.post(endpoint, json={"events": [wrong_revision]})
            self.assertEqual(rejected.status_code, 409, rejected.text)
            self.assertEqual((await parent.get(f"{base}/reports")).json()["total"], 0)
            for event in (final, finish, finish):
                response = await parent.post(endpoint, json={"events": [event]})
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json()["session_ids"], [session_id])
            # A finish can also be retried after an HTTP response was lost,
            # even when the device generated a new event ID for the retry.
            replayed = await parent.post(endpoint, json={"events": [
                {**finish, "client_event_id": str(uuid4())},
            ]})
            self.assertEqual(replayed.status_code, 200, replayed.text)
            self.assertEqual(replayed.json()["deduplicated_count"], 1)
            self.assertEqual(replayed.json()["session_ids"], [session_id])
            collision = await parent.post(endpoint, json={"events": [
                {**finish, "client_session_id": str(uuid4())},
            ]})
            self.assertEqual(collision.status_code, 409, collision.text)
            self.assertEqual((await parent.get(f"{base}/reports")).json()["total"], 1)
            # This database has the legacy question columns only. The reading
            # history still displays a saved question without a tutor answer key.
            async with self.fixture.sessions() as db:
                await db.execute(text(
                    "INSERT INTO comprehensionquestions (sessionid, pagerevisionid, type, prompt) "
                    "VALUES (:session, :revision, 'FACTUAL', 'Bé thấy con gì?')"
                ), {"session": session_id, "revision": REVISION})
                await db.commit()
            detail = (await parent.get(f"/reading/history/{session_id}")).json()
            self.assertEqual(detail["state"], "FINISHED")
            self.assertEqual(detail["comprehension"][0]["question"]["prompt"], "Bé thấy con gì?")
            self.assertEqual((await parent.get(self.path)).json()["completed_sessions"], 1)
        async with self.fixture.sessions() as db:
            self.assertEqual(await db.scalar(select(func.count()).select_from(ReadingSession).where(
                ReadingSession.ChildId == CHILD_A,
            )), 1)

    async def test_legacy_offline_start_rehydration_does_not_rewind_canonical_session(self):
        async with self.fixture.engine.begin() as conn:
            await conn.run_sync(OfflineSyncEvent.__table__.create, checkfirst=True)
        page2, rev2 = uuid4(), uuid4()
        word_ids = [uuid4(), uuid4()]
        async with self.fixture.sessions() as db:
            page = BookPage(
                Id=page2, BookId=BOOK, PageNumber=2, ImagePath="catalog/fixture-p2.png",
                Width=600, Height=800, LifecycleStatus="ACTIVE",
            )
            db.add(page)
            await db.flush()
            db.add(PageRevision(
                Id=rev2, PageId=page2, RevisionNo="1", VerificationStatus="VERIFIED",
                VerifiedText="Bé đọc", ContentHash="2" * 64,
            ))
            await db.flush()
            page.CurrentVerifiedRevisionId = rev2
            db.add_all([
                PageRevisionWord(
                    Id=word_id, PageRevisionId=rev2, WordIndex=index, LineIndex=0,
                    Text=word, NormalizedText=word.lower(), BoundingBox=[0.1 + 0.3 * index, 0.1, 0.2, 0.05],
                )
                for index, (word_id, word) in enumerate(zip(word_ids, ["Bé", "đọc"]))
            ])
            await db.commit()
        client_id = uuid4()
        scope = {"client_session_id": str(client_id), "book_id": str(BOOK)}
        original_start = {
            **scope, "client_event_id": str(uuid4()), "event_kind": "SESSION_START",
            "page_id": str(PAGE), "page_revision_id": str(REVISION),
        }
        second_page = {
            **scope, "client_event_id": str(uuid4()), "event_kind": "PAGE_READ",
            "page_id": str(page2), "page_revision_id": str(rev2), "transcript": "Bé đọc",
            "initial_assessment": [{"word_id": str(word), "status": "CORRECT"} for word in word_ids],
        }
        stable_start = {**original_start, "client_event_id": str(uuid4())}
        finish = {
            **scope, "client_event_id": str(uuid4()), "event_kind": "SESSION_FINISH",
            "page_id": str(page2), "page_revision_id": str(rev2),
        }
        endpoint = f"/offline/children/{CHILD_A}/sync-outbox"
        async with self.fixture.client(self.app, "token-parent-a") as parent:
            start = await parent.post(endpoint, json={"events": [original_start]})
            self.assertEqual(start.status_code, 200, start.text)
            session_id = UUID(start.json()["session_ids"][0])
            read = await parent.post(endpoint, json={"events": [second_page]})
            self.assertEqual(read.status_code, 200, read.text)
            self.assertEqual(read.json()["session_ids"], [str(session_id)])
            async with self.fixture.sessions() as db:
                current = await db.get(ReadingSession, session_id)
                self.assertEqual(current.CurrentPageId, page2)
            # A legacy device has an acknowledged random-ID start, but the
            # updated client rehydrates that same session with a stable ID.
            for index in range(2):
                replay = await parent.post(endpoint, json={"events": [stable_start]})
                self.assertEqual(replay.status_code, 200, replay.text)
                self.assertEqual(replay.json()["session_ids"], [str(session_id)])
                self.assertEqual(replay.json()["deduplicated_count"], index)
            async with self.fixture.sessions() as db:
                current = await db.get(ReadingSession, session_id)
                self.assertEqual(current.CurrentPageId, page2)
                reports = (await db.scalars(select(ReadingComparisonReport).where(
                    ReadingComparisonReport.SessionId == session_id,
                ))).all()
                self.assertEqual(len(reports), 1)
                self.assertEqual((reports[0].PageId, reports[0].PageRevisionId), (page2, rev2))
            # Real navigation still moves both backward and forward; only a
            # repeated START must be unable to reset the resume cursor.
            for target_page, target_revision in ((PAGE, REVISION), (page2, rev2)):
                navigation = {
                    **scope, "client_event_id": str(uuid4()), "event_kind": "PAGE_READ",
                    "page_id": str(target_page), "page_revision_id": str(target_revision),
                }
                response = await parent.post(endpoint, json={"events": [navigation]})
                self.assertEqual(response.status_code, 200, response.text)
                async with self.fixture.sessions() as db:
                    self.assertEqual((await db.get(ReadingSession, session_id)).CurrentPageId, target_page)
            for event in (finish, finish):
                response = await parent.post(endpoint, json={"events": [event]})
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json()["session_ids"], [str(session_id)])
        async with self.fixture.sessions() as db:
            saved = await db.get(ReadingSession, session_id)
            reports = (await db.scalars(select(ReadingComparisonReport).where(
                ReadingComparisonReport.SessionId == session_id,
            ))).all()
            self.assertEqual(len(reports), 1)
            self.assertEqual((reports[0].PageId, reports[0].PageRevisionId), (page2, rev2))
            self.assertEqual(reports[0].Transcript, "Bé đọc")
            self.assertEqual(saved.CurrentPageId, page2)
            self.assertEqual(saved.State, "COMPLETED")
            self.assertEqual(await db.scalar(select(func.count()).select_from(ReadingSession).where(
                ReadingSession.ChildId == CHILD_A
            )), 1)

    async def test_device_outbox_preserves_only_final_word_evidence_across_batches(self):
        async with self.fixture.engine.begin() as conn:
            await conn.run_sync(OfflineSyncEvent.__table__.create, checkfirst=True)
        async with self.fixture.sessions() as db:
            words = (await db.scalars(
                select(PageRevisionWord)
                .where(PageRevisionWord.PageRevisionId == REVISION)
                .order_by(PageRevisionWord.WordIndex)
            )).all()
        self.assertEqual([word.Text for word in words], ["Chú", "mèo", "nhỏ", "đi", "học."])
        first_pass = [
            {"word_id": str(words[0].Id), "status": "CORRECT", "repeated": True},
            {"word_id": str(words[1].Id), "status": "MISPRONUNCIATION"},
            *({"word_id": str(word.Id), "status": "CORRECT"} for word in words[2:]),
        ]
        base = {
            "client_session_id": str(uuid4()), "book_id": str(BOOK), "page_id": str(PAGE),
            "page_revision_id": str(REVISION), "event_kind": "PAGE_READ",
        }
        progress = {**base, "client_event_id": str(uuid4()), "transcript": "Chú"}
        final = {**base, "client_event_id": str(uuid4()), "transcript": "Chú méo nhỏ đi học.",
                 "initial_assessment": first_pass}
        finish = {**base, "client_event_id": str(uuid4()), "event_kind": "SESSION_FINISH"}
        endpoint = f"/offline/children/{CHILD_A}/sync-outbox"
        async with self.fixture.client(self.app, "token-parent-a") as parent:
            before = await parent.post(endpoint, json={"events": [progress]})
            self.assertEqual(before.status_code, 200, before.text)
            session_id = before.json()["session_ids"][0]
            reports_url = f"/reading/sessions/{session_id}/reports"
            self.assertEqual((await parent.get(reports_url)).json()["total"], 0)
            for _ in range(2):
                result = await parent.post(endpoint, json={"events": [final, finish]})
                self.assertEqual(result.status_code, 200, result.text)
                self.assertEqual(result.json()["session_ids"], [session_id])
            reopened = (await parent.get(reports_url)).json()
            self.assertEqual(reopened["total"], 1)
            saved = reopened["reports"][0]
            self.assertEqual(saved["transcript"], "Chú méo nhỏ đi học.")
            self.assertEqual(saved["page_revision_id"], str(REVISION))
            self.assertEqual(saved["summary"]["initial_assessment"][1]["text"], "mèo")
            self.assertTrue(saved["summary"]["initial_assessment"][0]["repeated"])
            self.assertEqual(reopened["assessment"]["first_pass_incorrect"], 1)
            current = (await parent.get(self.path)).json()
            self.assertEqual(current["completed_sessions"], 1)
            self.assertEqual(current["assessment"]["first_pass_correct"], len(words) - 1)
            self.assertFalse((await parent.get(f"{self.path}/periods")).json()["needs_sync"])
            # A new event ID for the same page must not replace the first pass either.
            again = await parent.post(endpoint, json={"events": [
                {**final, "client_event_id": str(uuid4()), "transcript": "Chú mèo"},
            ]})
            self.assertEqual(again.status_code, 200, again.text)
            self.assertEqual((await parent.get(reports_url)).json(), reopened)
