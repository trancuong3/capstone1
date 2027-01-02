"""Text, highlights and word audio must all come from the reviewed page."""
from __future__ import annotations

import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

os.environ.setdefault("APP_ENVIRONMENT", "test")
os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from fastapi import HTTPException
from sqlalchemy.dialects import postgresql

from app.repositories.reading_content_repository import ReadingContentRepository, VerifiedTextPreview
from app.services.offline_reading_pack_service import OfflineReadingPackService
from app.services.offline_reading_service import OfflineReadingService
from app.services.reading_content_service import ReadingContentService
from app.services.tts_audio_cache_service import TtsAudioCacheService
from tests.page_review_fixtures import receipt_for


def _rows(rows):
    result = MagicMock()
    result.all.return_value = rows
    result.scalars.return_value.all.return_value = rows
    return result


class ReviewedReadingWordsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.parent, self.child, self.book = uuid4(), uuid4(), uuid4()
        self.rev = SimpleNamespace(Id=uuid4(), VerifiedText="Bé ngủ.", ProcessingMeta={})
        self.page = SimpleNamespace(
            Id=uuid4(), BookId=self.book, CurrentVerifiedRevisionId=self.rev.Id,
            PageNumber=1, Width=600, Height=800, ImagePath=None,
        )
        self.rows = [
            SimpleNamespace(
                Id=uuid4(), PageRevisionId=self.rev.Id, WordIndex=i, LineIndex=0,
                Text=raw, NormalizedText="chữ khác", BoundingBox=[0.1, 0.2, 0.1, 0.1],
            )
            for i, raw in enumerate(("Bé", "ngủ."))
        ]
        self.repo = SimpleNamespace(revision_words=AsyncMock(return_value=self.rows))
        self.service = ReadingContentService(self.repo)

    async def test_screen_and_report_reject_inconsistent_highlights(self):
        for wrong in ["ngu.", "Ngủ.", "ngủ", "ngủ!", "ngủ. Thêm", "ngủ.\u200b"]:
            self.rows[1].Text = wrong
            with self.subTest(wrong=wrong), self.assertRaises(HTTPException) as error:
                await self.service._build_page_dto(self.page, self.rev, include_media=False)
            self.assertEqual(error.exception.status_code, 409)

    async def test_bad_geometry_never_silently_removes_a_word(self):
        self.rows[1].BoundingBox = None
        with self.assertRaises(HTTPException) as error:
            await self.service._build_page_dto(self.page, self.rev)
        self.assertEqual(error.exception.status_code, 409)

    async def test_reading_order_and_repeated_words_are_checked(self):
        self.rev.VerifiedText = "Bé Bé"
        self.rows[1].Text = "Bé"
        self.rows[1].WordIndex = 0
        with self.assertRaises(HTTPException):
            await self.service._build_page_dto(self.page, self.rev, include_media=False)
        self.rows[1].WordIndex = 1
        self.rev.VerifiedText = "— Bé\nBé"
        dto = await self.service._build_page_dto(self.page, self.rev, include_media=False)
        self.assertEqual([word.text for word in dto.words], ["Bé", "Bé"])

    async def test_quiet_reading_rejects_missing_word_and_accepts_combining_diacritics(self):
        preview = VerifiedTextPreview(
            self.book, "Truyện", None, None, 1, 2, "CATALOG", self.page.Id,
            1, 600, 800, self.rev.Id, self.rev.VerifiedText, [], [],
            [[str(self.rows[0].Id), 0, "Be\u0301", None, 0]],
        )
        with self.assertRaises(HTTPException) as error:
            OfflineReadingService._text_pack(preview)
        self.assertEqual(error.exception.status_code, 409)
        preview.words.append([str(self.rows[1].Id), 1, "ngủ.", None, 0])
        self.assertEqual(len(OfflineReadingService._text_pack(preview).pages[0].words), 2)

    async def test_offline_pack_rejects_an_incomplete_second_page(self):
        second = SimpleNamespace(**{**vars(self.page), "Id": uuid4(), "PageNumber": 2})
        new_revision = SimpleNamespace(**{**vars(self.rev), "Id": uuid4()})
        second.CurrentVerifiedRevisionId = new_revision.Id
        db = SimpleNamespace(
            scalar=AsyncMock(side_effect=["parent", SimpleNamespace(
                Title="Quyển sách", Author=None, MinGrade=1, MaxGrade=2, VisibilityScope="CATALOG",
            )]),
            execute=AsyncMock(side_effect=[
                _rows([(self.page, self.rev), (second, new_revision)]),
                _rows(self.rows),
            ]),
            rollback=AsyncMock(),
        )
        with self.assertRaises(HTTPException) as error:
            await OfflineReadingService(db).build_offline_pack(self.parent, self.book)
        self.assertEqual(error.exception.status_code, 409)

    async def test_quiet_download_binds_owner_and_review_without_signing_unused_media(self):
        book = SimpleNamespace(Title="Thơ", Author=None, MinGrade=1, MaxGrade=2, VisibilityScope="CATALOG")
        self.page.ImagePath = "book/page.jpg"
        receipt = receipt_for(self.rev.VerifiedText, "f" * 64, "Thơ")
        metadata = {
            "source_image_path": self.page.ImagePath, "source_image_sha256": "f" * 64,
            "source_image_width": 600, "source_image_height": 800, "page_review": receipt,
        }
        for update in ({}, {"page_review": {}}, {"source_image_path": "stale.png"},
                       {"source_image_sha256": "a" * 64},
                       {"page_review": receipt_for("Bé ngu.", "f" * 64, "Thơ")},
                       {"page_review": receipt_for("Bé ngủ.", "f" * 64, "Sách khác")}):
            self.rev.ProcessingMeta = {**metadata, **update}
            db = SimpleNamespace(
                scalar=AsyncMock(side_effect=["parent", book]),
                execute=AsyncMock(side_effect=[_rows([(self.page, self.rev)]), _rows(self.rows)]),
                rollback=AsyncMock(),
            )
            with self.subTest(change=list(update)), patch(
                "app.services.storage_service.create_cached_signed_image_urls",
            ) as sign:
                operation = OfflineReadingService(db).build_offline_pack(
                    self.parent, self.book, include_media=False,
                )
                if update:
                    with self.assertRaises(HTTPException) as error:
                        await operation
                    self.assertEqual(error.exception.status_code, 409)
                else:
                    pack = await operation
                    self.assertEqual(pack.pack_version, 3)
                    self.assertEqual(pack.parent_account_id, self.parent)
                    self.assertEqual(pack.context_sha256, receipt["context_sha256"])
                    self.assertEqual(pack.reviewed_text_sha256, {self.rev.Id: receipt["text_sha256"]})
                    self.assertEqual(pack.reviewed_image_sha256, {self.rev.Id: receipt["image_sha256"]})
                    self.assertEqual(pack.pages[0].text, self.rev.VerifiedText)
                    self.assertIsNone(pack.pages[0].image_url)
                    self.assertIsNone(pack.pages[0].tts_audio_url)
                sign.assert_not_called()

    async def test_offline_manifest_requires_matching_words_and_derives_phonics_from_them(self):
        db = SimpleNamespace(
            execute=AsyncMock(return_value=_rows([(self.page, self.rev)])),
            scalars=AsyncMock(return_value=_rows(self.rows)), rollback=AsyncMock(),
        )
        service = OfflineReadingPackService(db)
        service._require_owned_child = AsyncMock(return_value=(self.child, 1, {}))
        service._require_pack_readable_book = AsyncMock(
            return_value=(self.book, "Thơ", None, 1, 2, "CATALOG", None),
        )
        service._query_cached_tts_by_page = AsyncMock(return_value={})
        with (
            patch("app.services.offline_reading_pack_service._resolve_cover_map", return_value={}),
            patch("app.services.storage_service.create_cached_signed_image_urls", return_value={}),
        ):
            args = dict(actor_id=self.parent, child_id=self.child, book_id=self.book)
            self.rows[1].Text = "ngư."
            with self.assertRaises(HTTPException) as error:
                await service.build_pack_manifest(**args)
            self.assertEqual(error.exception.status_code, 409)
            service._query_cached_tts_by_page.assert_not_awaited()
            self.rows[1].Text = "ngủ."
            sha = "f" * 64
            self.page.ImagePath = "books/page.png"
            evidence = {
                "source_image_path": self.page.ImagePath, "source_image_sha256": sha,
                "page_review": receipt_for(self.rev.VerifiedText, sha, "Thơ"),
            }
            for meta in [
                {}, {**evidence, "source_image_sha256": "e" * 64},
                {**evidence, "source_image_path": "books/different.png"},
                {**evidence, "page_review": receipt_for("Bé ngu.", sha, "Thơ")},
                {**evidence, "page_review": receipt_for(self.rev.VerifiedText, sha, "Tựa khác")},
            ]:
                self.rev.ProcessingMeta = meta
                with self.assertRaises(HTTPException) as error:
                    await service.build_pack_manifest(**args)
                self.assertEqual(error.exception.status_code, 409)
                service._query_cached_tts_by_page.assert_not_awaited()
            self.rev.ProcessingMeta = evidence
            # If the page is reordered while media links are being resolved,
            # even the same revision, text and pixels cannot authorize the old order.
            db.execute.side_effect = [
                _rows([(self.page, self.rev)]),
                _rows([(self.page.Id, self.page.PageNumber + 1, self.rev.Id, self.rev.VerifiedText, sha, "SAFE")]),
                _rows([(self.page, self.rev)]),
                _rows([(self.page.Id, self.page.PageNumber, self.rev.Id, self.rev.VerifiedText, sha, "NOT_CHECKED")]),
                _rows([(self.page, self.rev)]),
                _rows([(self.page.Id, self.page.PageNumber, self.rev.Id, self.rev.VerifiedText, sha, "SAFE")]),
            ]
            with self.assertRaises(HTTPException) as changed:
                await service.build_pack_manifest(**args)
            self.assertEqual(changed.exception.status_code, 409)
            # A changed review scope at the same source must not retain a
            # full-image v3 grant collected before the text-only review.
            with self.assertRaises(HTTPException) as changed_scope:
                await service.build_pack_manifest(**args)
            self.assertEqual(changed_scope.exception.status_code, 409)
            pack = await service.build_pack_manifest(**args)
        self.assertEqual(pack.pages[0].image_sha256, sha)
        self.assertEqual(pack.context_sha256, evidence["page_review"]["context_sha256"])
        self.assertEqual([w.normalized_text for w in pack.pages[0].words], ["bé", "ngủ"])
        self.assertNotIn("chữ khác", pack.pages[0].phonics_keyterms)

    async def test_tts_vocabulary_cannot_be_extended_by_stale_word_rows(self):
        service = TtsAudioCacheService(None)
        service.repo = SimpleNamespace(get_verified_catalog_texts=AsyncMock(return_value=[
            ("Bé ngủ.", [("wordfromelsewhere", "Bé"), ("ngư", "ngư.")]),
        ]))
        for candidate, allowed in [("wordfromelsewhere", False), ("ngư", False), ("ngủ", True)]:
            with self.subTest(candidate=candidate):
                self.assertEqual(await service._is_catalog_text_allowlisted(
                    book_id=self.book, page_id=self.page.Id, page_revision_id=self.rev.Id,
                    normalized_text=candidate,
                ), allowed)

    async def test_report_query_rechecks_current_book_and_revision(self):
        result = MagicMock()
        result.first.return_value = None
        db = SimpleNamespace(execute=AsyncMock(return_value=result))
        await ReadingContentRepository(db).report_page(
            SimpleNamespace(Id=uuid4(), BookId=self.book), self.page.Id, self.rev.Id, actor_id=self.parent,
        )
        query = db.execute.await_args.args[0].compile(dialect=postgresql.dialect())
        self.assertIn("pagerevisions.id = bookpages.currentverifiedrevisionid", str(query))
        self.assertIn("page_review", query.params.values())
        self.assertIn(self.parent, query.params.values())
