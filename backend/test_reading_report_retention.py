"""Read, finish and revisit a real report after an Admin catalog change."""
import os
import unittest
from uuid import uuid4

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from sqlalchemy import text

from app.models.ocr_inference_job import OcrInferenceJob
from parent_private_book_pg_fixture import (
    CHILD_A,
    LEGACY_CATALOG_BOOK_ADMIN_CREATED as BOOK,
    LEGACY_CATALOG_PAGE_ID as PAGE,
    LEGACY_CATALOG_REV_ID as REVISION,
    DisposablePrivateBookDatabase,
)


class ReadingReportRetentionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.fixture = DisposablePrivateBookDatabase()
        self.fixture.setup()
        self.addAsyncCleanup(self.fixture.teardown)
        # The catalog fixture predates OCR job cancellation and question snapshots.
        async with self.fixture.engine.begin() as conn:
            await conn.run_sync(OcrInferenceJob.__table__.create, checkfirst=True)
            await conn.execute(text("""
                ALTER TABLE comprehensionquestions
                    ADD COLUMN IF NOT EXISTS pageid uuid,
                    ADD COLUMN IF NOT EXISTS expectedanswer text,
                    ADD COLUMN IF NOT EXISTS acceptedanswers jsonb
            """))
        self.app = self.fixture.build_app()

    async def test_retiring_a_book_preserves_the_completed_report(self):
        await self.check_retention(delete=False)

    async def test_soft_deleting_an_active_book_preserves_the_completed_report(self):
        await self.check_retention(delete=True)

    async def check_retention(self, *, delete: bool):
        async with (
            self.fixture.client(self.app, "token-parent-a") as parent,
            self.fixture.client(self.app, "token-parent-b") as other_parent,
            self.fixture.client(self.app, "token-admin-1") as admin,
        ):
            start = await parent.post("/reading/sessions", json={
                "ChildId": str(CHILD_A), "BookId": str(BOOK), "SelectedPageId": str(PAGE),
            })
            self.assertEqual(start.status_code, 200, start.text)
            session_id = start.json()["Id"]
            base = f"/reading/sessions/{session_id}"
            history = f"/reading/history/{session_id}"
            snapshot = f"{history}/pages/{PAGE}?revision_id={REVISION}"
            # Owning a reading session alone does not grant a historical page.
            self.assertEqual((await parent.get(snapshot)).status_code, 404)
            page = await parent.get(f"{base}/page")
            self.assertEqual(page.status_code, 200, page.text)
            words = page.json()["words"]
            self.assertEqual([word["text"] for word in words], ["Chú", "mèo"])
            payload = {
                "transcript": "Chú méo", "page_id": str(PAGE),
                "page_revision_id": str(REVISION), "finalize": True,
                "initial_assessment": [
                    {"word_id": words[0]["word_id"], "status": "CORRECT", "repeated": True},
                    {"word_id": words[1]["word_id"], "status": "MISPRONUNCIATION"},
                ],
            }
            saved = await parent.post(f"{base}/compare", json=payload)
            self.assertEqual(saved.status_code, 200, saved.text)
            complete = await parent.post(f"{base}/pages/{PAGE}/complete")
            self.assertEqual(complete.status_code, 200, complete.text)
            finish = await parent.post(f"{base}/finish")
            self.assertEqual(finish.status_code, 200, finish.text)
            before = await parent.get(f"{base}/reports")
            self.assertEqual(before.status_code, 200, before.text)
            self.assertEqual(before.json()["reports"][0]["report_id"], saved.json()["report_id"])
            self.assertEqual(before.json()["assessment"]["first_pass_incorrect"], 1)
            summary = await parent.get(f"{base}/completion-summary")
            self.assertEqual(summary.status_code, 200, summary.text)
            original = await parent.get(snapshot)
            self.assertEqual(original.status_code, 200, original.text)

            catalog = f"/books/admin/catalog/{BOOK}"
            change = (
                await admin.delete(catalog) if delete
                else await admin.patch(f"{catalog}/status", json={"status": "RETIRED"})
            )
            self.assertEqual(change.status_code, 200, change.text)
            listing = await parent.get("/reading/history", params={"child_id": str(CHILD_A)})
            self.assertEqual(listing.status_code, 200, listing.text)
            item = next(row for row in listing.json()["sessions"] if row["id"] == session_id)
            self.assertEqual(item["state"], "FINISHED")
            self.assertEqual(item["book"]["id"], str(BOOK))
            self.assertEqual((await parent.get(history)).status_code, 200)
            self.assertEqual((await parent.get(f"{history}/book")).status_code, 200)
            after = await parent.get(f"{base}/reports")
            self.assertEqual(after.status_code, 200, after.text)
            self.assertEqual(after.json(), before.json())
            self.assertEqual((await parent.get(f"{base}/completion-summary")).json(), summary.json())
            archived = await parent.get(snapshot)
            self.assertEqual(archived.status_code, 200, archived.text)
            self.assertEqual(archived.json(), original.json())
            self.assertEqual(archived.json()["words"], words)
            self.assertEqual(archived.json()["page_number"], 1)
            self.assertIsNone(archived.json().get("image_url"))
            self.assertIsNone(archived.json().get("tts_audio_url"))
            self.assertIn("no-store", archived.headers["cache-control"])

            for path in (f"{base}/reports", f"{base}/completion-summary", snapshot):
                self.assertEqual((await other_parent.get(path)).status_code, 404)
                self.assertEqual((await admin.get(path)).status_code, 403)
            self.assertEqual((await parent.get(f"{history}/pages/{PAGE}?revision_id={uuid4()}")).status_code, 404)
            self.assertEqual((await parent.get(f"{base}/page")).status_code, 404)
            self.assertEqual((await parent.get(
                f"/reading/pages/{PAGE}?session_id={session_id}&revision_id={REVISION}"
            )).status_code, 404)
            self.assertEqual((await parent.post(f"{base}/compare", json=payload)).status_code, 404)

            # A later edit to the catalog must not change the assessed revision or page number.
            async with self.fixture.engine.begin() as conn:
                await conn.execute(
                    text("UPDATE bookpages SET pagenumber = 9, currentverifiedrevisionid = NULL WHERE id = :page"),
                    {"page": PAGE},
                )
            moved_page = await parent.get(snapshot)
            self.assertEqual(moved_page.status_code, 200, moved_page.text)
            self.assertEqual(moved_page.json(), original.json())

            # Older single-page sessions may only have the comparison row.
            async with self.fixture.engine.begin() as conn:
                await conn.execute(
                    text("DELETE FROM readingsessionpages WHERE sessionid = :session"),
                    {"session": session_id},
                )
            legacy = await parent.get(snapshot)
            self.assertEqual(legacy.status_code, 200, legacy.text)
            self.assertEqual(legacy.json()["words"], words)
            self.assertEqual(legacy.json()["page_revision_id"], str(REVISION))
