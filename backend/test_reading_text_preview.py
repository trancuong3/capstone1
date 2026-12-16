"""The quiet reader can request one verified page without creating a session."""
from __future__ import annotations

import os
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

os.environ["APP_ENVIRONMENT"] = "test"
os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from fastapi import HTTPException, Response
from sqlalchemy.dialects import postgresql

from app.api.routes.reading import get_book_offline_reading_pack, open_quiet_book
from app.repositories.reading_content_repository import VerifiedTextPreview
from app.services.offline_reading_service import OfflineReadingService


def result(row):
    output = MagicMock()
    output.one_or_none.return_value = row
    return output


class TextPreviewTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.parent, self.book_id, self.page_id, self.revision_id = (
            uuid4() for _ in range(4)
        )
        self.row = VerifiedTextPreview(
            book_id=self.book_id, title="Vườn nhà", name=None, author=None, min_grade=1,
            max_grade=3, scope="PARENT_PRIVATE", page_id=self.page_id, page_number=123,
            width=800, height=1000, revision_id=self.revision_id, text="Bé ngủ.",
            paragraphs=[1, True, -1, 1, "oops"], indents=None,
            words=[[str(uuid4()), 0, "Bé", None, 0],
                   [str(uuid4()), 1, "ngủ.", [0.2, 0.2, 0.18, 0.06], 0]],
        )
        self.db = MagicMock()
        self.db.scalar = AsyncMock()
        self.db.execute = AsyncMock(return_value=result(self.row))
        self.db.rollback = AsyncMock()
        self.response = Response()

    async def preview(self):
        return await get_book_offline_reading_pack(
            book_id=self.book_id,
            request=SimpleNamespace(base_url="https://viread.example/"),
            response=self.response,
            actor_id=self.parent, db=self.db, text_only=True,
            page_id=self.page_id, page_revision_id=self.revision_id,
        )

    async def open_cover(self):
        return await open_quiet_book(
            book_id=self.book_id, response=self.response, actor_id=self.parent, db=self.db,
        )

    async def test_cover_reads_just_the_first_page_and_an_ordered_index_in_one_query(self):
        following = [str(uuid4()), 124, str(uuid4())]
        refs = [[str(self.page_id), 123, str(self.revision_id)], following]
        self.db.execute.return_value = result(self.row._replace(page_refs=refs))
        with (
            patch("app.services.offline_reading_service.private_page_image_url") as image,
            patch("app.services.offline_reading_service.resolve_verified_catalog_tts_url") as audio,
        ):
            start = await self.open_cover()
        self.assertIn("no-store", self.response.headers["cache-control"])
        self.assertEqual(self.response.headers["vary"], "Authorization")
        self.assertEqual([p.page_number for p in start.page_refs], [123, 124])
        self.assertEqual(str(start.page_refs[1].current_verified_revision_id), following[2])
        page, = start.pack.pages
        self.assertEqual(page.page_id, self.page_id)
        self.assertEqual(page.page_revision_id, self.revision_id)
        for call in [image, audio, self.db.scalar, self.db.add, self.db.commit]:
            call.assert_not_called()
        self.db.execute.assert_awaited_once()
        self.db.rollback.assert_awaited_once()
        query = str(self.db.execute.await_args.args[0].compile(dialect=postgresql.dialect()))
        self.assertIn("OVER (ORDER BY bookpages.pagenumber", query)
        self.assertIn("LIMIT", query)
        self.assertNotIn("pagerevisions.originalocrtext", query)

    async def test_cover_refuses_gaps_duplicate_pages_unready_batches_and_wrong_first_revision(self):
        first = [str(self.page_id), 123, str(self.revision_id)]
        for refs in (None, [], [[first[0], 123, str(uuid4())]],
                     [first, [str(uuid4()), 125, str(uuid4())]],
                     [first, [first[0], 124, str(uuid4())]],
                     [first, [str(uuid4()), 124, None]]):
            self.db.execute.return_value = result(self.row._replace(page_refs=refs))
            with self.subTest(refs=refs), self.assertRaises(HTTPException) as error:
                await self.open_cover()
            self.assertEqual(error.exception.status_code, 409)

    async def test_exact_private_page_does_not_sign_media_or_record_activity(self):
        with (
            patch("app.services.offline_reading_service.private_page_image_url") as image,
            patch("app.services.offline_reading_service.resolve_verified_catalog_tts_url") as audio,
            patch("app.services.offline_reading_service.build_duet_segments_for_page") as duet,
        ):
            pack = await self.preview()
        self.assertIn("no-store", self.response.headers["cache-control"])
        self.assertEqual(self.response.headers["vary"], "Authorization")
        self.assertEqual(pack.book.visibility_scope, "PARENT_PRIVATE")
        self.assertEqual(pack.book.page_count, 1)
        page, = pack.pages
        self.assertEqual(page.page_number, 123)
        self.assertEqual(page.page_revision_id, self.revision_id)
        self.assertEqual([word.text for word in page.words], ["Bé", "ngủ."])
        self.assertEqual(page.paragraph_start_line_indices, [1])
        self.assertFalse(page.image_overlay_safe)
        self.assertIsNone(page.tts_audio_url)
        self.assertIsNone(page.image_url)
        self.assertIsNone(page.illustration_url)
        for operation in [image, audio, duet, self.db.add, self.db.commit, self.db.begin_nested]:
            operation.assert_not_called()
        self.db.rollback.assert_awaited_once()
        self.db.scalar.assert_not_called()
        self.db.execute.assert_awaited_once()
        self.assertEqual(page.words[0].bbox, (0, 0, 0, 0))
        self.assertEqual(page.words[1].bbox, (0.2, 0.2, 0.18, 0.06))
        query = self.db.execute.await_args_list[0].args[0].compile(dialect=postgresql.dialect())
        for value in [self.parent, self.book_id, self.page_id, self.revision_id, "ACTIVE", 1,
                      "parent", "VERIFIED", "paragraph_start_line_indices", "indented_line_indices"]:
            self.assertIn(value, query.params.values())
        self.assertIn("pagerevisionwords.pagerevisionid = pagerevisions.id", str(query))
        self.assertIn("ORDER BY pagerevisionwords.wordindex", str(query))
        self.assertIn("preview_parent.active", str(query))
        self.assertNotIn("pagerevisionwords.normalizedtext", str(query))
        self.assertNotIn("pagerevisions.processingmeta,", str(query))
        self.assertIn("pagerevisions.id = bookpages.currentverifiedrevisionid", str(query))
        self.assertNotIn("pagerevisions.originalocrtext", str(query))
        self.assertNotIn("pagerevisions.drafttext", str(query))

    async def test_stale_page_does_not_fall_back_to_an_unrelated_page(self):
        self.db.execute.return_value = result(self.row._replace(revision_id=None))
        with self.assertRaises(HTTPException) as error:
            await self.preview()
        self.assertEqual(error.exception.status_code, 409)
        self.db.execute.assert_awaited_once()

    async def test_incomplete_preview_never_widens_to_a_pack(self):
        for options in [
            dict(text_only=True),
            dict(text_only=True, page_id=self.page_id),
            dict(page_revision_id=self.revision_id),
            dict(page_id=self.page_id, page_revision_id=self.revision_id),
        ]:
            with self.subTest(options=options), self.assertRaises(HTTPException) as error:
                await OfflineReadingService(self.db).build_offline_pack(
                    self.parent, self.book_id, **options,
                )
            self.assertEqual(error.exception.status_code, 422)
        self.db.execute.assert_not_called()

    async def test_parent_and_book_access_checks_still_run(self):
        for row, code in [(None, 403), (self.row._replace(book_id=None), 404)]:
            self.db.execute.return_value = result(row)
            with self.subTest(code=code), self.assertRaises(HTTPException) as error:
                await self.preview()
            self.assertEqual(error.exception.status_code, code)
        self.assertEqual(self.db.execute.await_count, 2)
        self.assertEqual(self.db.rollback.await_count, 2)

    async def test_absent_words_and_unverified_text_are_not_replaced_with_ocr_or_another_page(self):
        for invalid in ({"words": None}, {"words": []}, {"text": "  "},
                        {"page_id": uuid4()}, {"revision_id": uuid4()}):
            self.db.execute.return_value = result(self.row._replace(**invalid))
            with self.subTest(invalid=invalid), self.assertRaises(HTTPException) as error:
                await self.preview()
            self.assertEqual(error.exception.status_code, 409)
        self.assertEqual(self.db.execute.await_count, 5)
        self.assertEqual(self.db.rollback.await_count, 5)
