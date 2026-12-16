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

from app.api.routes.reading import get_book_offline_reading_pack
from app.services.offline_reading_service import OfflineReadingService


def result(rows):
    output = MagicMock()
    output.all.return_value = rows
    output.scalars.return_value = output
    return output


class TextPreviewTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.parent, self.book_id, self.page_id, self.revision_id = (
            uuid4() for _ in range(4)
        )
        self.book = SimpleNamespace(
            Id=self.book_id, Title="Vườn nhà", Author=None, MinGrade=1, MaxGrade=3,
            VisibilityScope="PARENT_PRIVATE", OwnerParentId=self.parent,
        )
        page = SimpleNamespace(Id=self.page_id, PageNumber=123, Width=800, Height=1000)
        revision = SimpleNamespace(
            Id=self.revision_id, VerifiedText="Bé ngủ.",
            ProcessingMeta={"paragraph_start_line_indices": [1, True, -1, 1, "oops"]},
        )
        words = [
            SimpleNamespace(
                Id=uuid4(), PageRevisionId=self.revision_id, WordIndex=i, Text=text,
                BoundingBox=None if i == 0 else [0.2, 0.2, 0.18, 0.06], LineIndex=0,
            )
            for i, text in enumerate(["Bé", "ngủ."])
        ]
        self.db = MagicMock()
        self.db.scalar = AsyncMock(side_effect=["parent", self.book])
        self.db.execute = AsyncMock(side_effect=[result([(page, revision)]), result(words)])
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
        self.assertEqual(self.db.execute.await_count, 2)
        query = self.db.execute.await_args_list[0].args[0].compile(dialect=postgresql.dialect())
        for value in [self.parent, self.book_id, self.page_id, self.revision_id, "ACTIVE", 1]:
            self.assertIn(value, query.params.values())
        self.assertIn("pagerevisions.id = bookpages.currentverifiedrevisionid", str(query))
        self.assertNotIn("pagerevisions.originalocrtext", str(query))
        self.assertNotIn("pagerevisions.drafttext", str(query))

    async def test_stale_page_does_not_fall_back_to_an_unrelated_page(self):
        self.db.execute.side_effect = [result([])]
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
        for responses, code in [(["child"], 403), (["parent", None], 404)]:
            self.db.scalar.side_effect = responses
            with self.subTest(code=code), self.assertRaises(HTTPException) as error:
                await self.preview()
            self.assertEqual(error.exception.status_code, code)
        self.db.execute.assert_not_called()
