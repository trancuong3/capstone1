"""Reader images stay revocable, including in the middle of a Storage request."""
from __future__ import annotations

import hashlib
import io
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi import HTTPException
from PIL import Image

from app.api.routes import book as routes
from app.database.config import SUPABASE_PRIVATE_BOOKS_BUCKET, SUPABASE_STORAGE_BUCKET
from app.services import storage_service
from app.services.book_service import CatalogService
from app.services.book_cover_service import BookCoverService
from tests.page_review_fixtures import checked_artwork


class ReviewedImageTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.actor, self.book, self.page, self.revision = (uuid4() for _ in range(4))
        self.args = (self.actor, self.book, self.page, self.revision)
        self.repo = SimpleNamespace(
            db=SimpleNamespace(rollback=AsyncMock()), reviewed_image_source=AsyncMock(),
        )
        self.service = CatalogService(repository=self.repo)
        buf = io.BytesIO()
        Image.new("RGB", (120, 160), "#fffaf2").save(buf, "PNG")
        self.image = buf.getvalue()
        self.hash = hashlib.sha256(self.image).hexdigest()
        self.source = ("books/page.png", self.hash, "CATALOG", None)
        self.blob = self.enterContext(patch.object(
            storage_service, "download_object_async", new_callable=AsyncMock, return_value=self.image,
        ))

    async def test_preview_points_to_the_readable_revision_without_minting_a_storage_capability(self):
        self.repo.previews = AsyncMock(return_value=[SimpleNamespace(
            Id=self.page, CurrentVerifiedRevisionId=self.revision, PageNumber=1,
            LifecycleStatus="ACTIVE", ImagePath="books/file.png",
        )])
        self.service._require_readable_book = AsyncMock(return_value=SimpleNamespace(
            VisibilityScope="CATALOG", OwnerParentId=None,
        ))
        with patch("app.services.book_service.create_cached_signed_image_urls_async",
                   new_callable=AsyncMock, return_value=["https://storage.test/page.png"], create=True) as sign:
            rows = await self.service.previews(self.book, actor_id=self.actor, base_url="https://api.test/")
        self.assertEqual(len(rows), 1)
        self.assertTrue(rows[0].preview_url.endswith(
            f"/books/catalog/{self.book}/pages/{self.page}/image?revision_id={self.revision}"
        ))
        sign.assert_not_awaited()
        self.blob.assert_not_awaited()

    async def test_scope_and_hash_are_rechecked_after_download_outside_the_read_transaction(self):
        for path, scope, owner, bucket in (
            ("books/page.png", "CATALOG", None, SUPABASE_STORAGE_BUCKET),
            (f"private-books/{self.actor}/{self.book}/p.jpg", "PARENT_PRIVATE", self.actor,
             SUPABASE_PRIVATE_BOOKS_BUCKET),
        ):
            with self.subTest(scope=scope):
                self.repo.db.rollback.reset_mock()
                self.repo.reviewed_image_source.reset_mock()
                self.repo.reviewed_image_source.return_value = (path, self.hash, scope, owner)
                self.blob.reset_mock()

                async def storage(*args, **kwargs):
                    self.repo.db.rollback.assert_awaited_once()
                    return self.image

                self.blob.side_effect = storage
                data, mime = await self.service.reviewed_page_image(*self.args)
                self.assertEqual((data, mime), (self.image, "image/png"))
                self.blob.assert_awaited_once_with(path, bucket_name=bucket)
                self.assertEqual(self.repo.reviewed_image_source.await_count, 2)
                self.repo.reviewed_image_source.assert_awaited_with(*self.args)

    async def test_missing_approval_foreign_paths_and_incomplete_digest_never_touch_storage(self):
        for row in (
            None,
            ("books/p.png", "", "CATALOG", None),
            ("https://other.test/i.jpg", self.hash, "CATALOG", None),
            ("books/a/../p.png", self.hash, "CATALOG", None),
            ("books/p.png", self.hash, "OTHER", None),
            (f"private-books/{uuid4()}/{self.book}/p.png", self.hash, "PARENT_PRIVATE", self.actor),
            (f"private-books/{self.actor}/{uuid4()}/p.png", self.hash, "PARENT_PRIVATE", self.actor),
            (f"private-books/{self.actor}/{self.book}/p.png", self.hash, "PARENT_PRIVATE", uuid4()),
        ):
            self.repo.reviewed_image_source.return_value = row
            with self.subTest(row=row), self.assertRaises(HTTPException) as caught:
                await self.service.reviewed_page_image(*self.args)
            self.assertEqual(caught.exception.status_code, 404)
        self.blob.assert_not_awaited()

    async def test_changed_file_and_withdrawal_while_downloading_do_not_return_pixels(self):
        for body, next_row in (
            (self.image + b"changed", self.source),
            (self.image, None),
            (self.image, ("books/other.png", self.hash, "CATALOG", None)),
            (self.image, ("books/page.png", "a" * 64, "CATALOG", None)),
        ):
            self.blob.return_value = body
            self.repo.reviewed_image_source.side_effect = [self.source, next_row]
            with self.subTest(changed=next_row), self.assertRaises(HTTPException) as caught:
                await self.service.reviewed_page_image(*self.args)
            self.assertEqual(caught.exception.status_code, 404)

    async def test_image_route_requires_a_revision_and_cannot_be_shared_by_browser_caches(self):
        with patch.object(CatalogService, "reviewed_page_image", new_callable=AsyncMock,
                          return_value=(self.image, "image/png")) as get:
            res = await routes.get_reviewed_page_image(
                self.book, self.page, self.revision, actor_id=self.actor, db=self.repo.db,
            )
        get.assert_awaited_once_with(*self.args)
        self.assertEqual(res.body, self.image)
        self.assertEqual(res.headers["content-type"], "image/png")
        self.assertEqual(res.headers["cache-control"], "private, no-store")
        self.assertEqual(res.headers["vary"], "Authorization")
        self.assertEqual(res.headers["x-content-type-options"], "nosniff")
        self.assertEqual(res.headers["x-viread-page-revision"], str(self.revision))
        self.assertEqual(res.headers["x-viread-image-sha256"], self.hash)


class ReviewedArtworkAccessTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.actor, self.book, self.asset = (uuid4() for _ in range(3))
        self.body = b"tested-art"
        self.db = SimpleNamespace(rollback=AsyncMock(), scalar=AsyncMock(return_value=self.book))
        self.service = BookCoverService(self.db)
        self.book_row = SimpleNamespace(
            Id=self.book, IsDeleted=False, LifecycleStatus="ACTIVE", ModerationStatus="ACTIVE",
            VisibilityScope="PARENT_PRIVATE", OwnerParentId=self.actor,
        )
        self.art = SimpleNamespace(
            Id=self.asset, BookId=self.book, AssetRole="COVER", IsActive=True,
            ModerationStatus="APPROVED", StoragePath=f"studio/covers/private/{self.book}/p.webp",
            MimeType="image/webp", **checked_artwork(self.body, complete=False),
        )
        self.service.repo = SimpleNamespace(
            get_actor_role=AsyncMock(return_value="parent"),
            get_book=AsyncMock(return_value=self.book_row),
            get_asset_by_id=AsyncMock(return_value=(self.art, False)),
        )
        self.blob = self.enterContext(patch(
            "app.services.book_cover_service.download_object_async",
            new_callable=AsyncMock, return_value=self.body,
        ))

    async def test_reader_cannot_show_a_valid_asset_in_a_different_book_page_or_role(self):
        page, revision = uuid4(), uuid4()
        for book_id, page_id, revision_id in (
            (uuid4(), None, None),
            (self.book, page, revision),
            (self.book, None, revision),
            (self.book, page, None),
        ):
            with self.assertRaises(HTTPException) as denied:
                await self.service.get_reviewed_artwork(self.actor, book_id, self.asset, page_id, revision_id)
            self.assertEqual(denied.exception.status_code, 404)
        self.art.AssetRole = "PAGE_ILLUSTRATION"
        self.art.TextFreeVerified = True
        self.art.BookPageId, self.art.SourceRevisionId = page, revision
        self.art.MetadataJson = checked_artwork(self.body, role="PAGE_ILLUSTRATION")["MetadataJson"]
        self.service.repo.get_page = AsyncMock(return_value=SimpleNamespace(
            LifecycleStatus="ACTIVE", CurrentVerifiedRevisionId=revision,
        ))
        for page_id, revision_id in ((None, None), (uuid4(), revision), (page, uuid4())):
            with self.assertRaises(HTTPException) as denied:
                await self.service.get_reviewed_artwork(self.actor, self.book, self.asset, page_id, revision_id)
            self.assertEqual(denied.exception.status_code, 404)
        self.blob.assert_not_awaited()

    async def test_reader_gets_only_canonical_image_bytes_and_never_an_admin_draft(self):
        encoded = io.BytesIO()
        Image.new("RGB", (32, 32), "orange").save(encoded, "WEBP")
        body = encoded.getvalue()
        checked = checked_artwork(body, complete=False)
        self.art.AssetHash = checked["AssetHash"]
        self.art.MetadataJson = checked["MetadataJson"]
        self.blob.return_value = body
        res = await self.service.get_reviewed_artwork(self.actor, self.book, self.asset, None, None)
        self.assertEqual(res, (body, "image/webp"))
        self.art.MimeType = "image/jpeg"
        with self.assertRaises(HTTPException):
            await self.service.get_reviewed_artwork(self.actor, self.book, self.asset, None, None)
        self.service.repo.get_actor_role.return_value = "admin"
        self.art.MimeType = "image/webp"
        self.art.ModerationStatus = "PENDING"
        self.blob.reset_mock()
        with self.assertRaises(HTTPException):
            await self.service.get_reviewed_artwork(self.actor, self.book, self.asset, None, None)
        self.blob.assert_not_awaited()

    async def test_artwork_response_is_private_bound_and_verifiable(self):
        page, revision = uuid4(), uuid4()
        with patch.object(BookCoverService, "get_reviewed_artwork", new_callable=AsyncMock,
                          return_value=(self.body,"image/webp")) as get:
            res = await routes.get_reviewed_artwork(
                self.book, self.asset, page, revision, actor_id=self.actor, db=self.db,
            )
        get.assert_awaited_once_with(self.actor, self.book, self.asset, page, revision)
        self.assertEqual(res.headers["x-viread-page-revision"],str(revision))
        self.assertEqual(res.headers["x-viread-image-sha256"],hashlib.sha256(self.body).hexdigest())
        self.assertEqual(res.headers["cache-control"],"private, no-store")
        self.assertEqual(res.headers["x-content-type-options"],"nosniff")
        self.assertEqual(res.headers["vary"],"Authorization")

    async def test_private_cover_requires_the_entire_book_even_with_a_matching_etag(self):
        self.db.scalar.return_value = None
        with self.assertRaises(HTTPException) as denied:
            await self.service.get_authorized_asset_media_response(
                self.actor, self.asset, if_none_match=f'"{self.art.AssetHash}"',
            )
        self.assertEqual(denied.exception.status_code, 403)
        self.blob.assert_not_awaited()

    async def test_permission_lost_while_fetching_a_cover_withholds_it_in_both_scopes(self):
        for private in (True, False):
            self.book_row.VisibilityScope = "PARENT_PRIVATE" if private else "CATALOG"
            self.book_row.OwnerParentId = self.actor if private else None
            self.db.scalar.side_effect = [self.book, None]
            self.blob.reset_mock()
            with self.subTest(private=private):
                with self.assertRaises(HTTPException) as denied:
                    await self.service.get_authorized_asset_media(self.actor, self.asset)
                self.assertEqual(denied.exception.status_code, 403)
                self.blob.assert_awaited_once()

    async def test_a_replaced_asset_or_inactive_account_cannot_complete_a_download(self):
        async def replace(*args, **kwargs):
            self.art.StoragePath = f"studio/covers/private/{self.book}/changed.webp"
            return self.body

        self.blob.side_effect = replace
        with self.assertRaises(HTTPException) as denied:
            await self.service.get_authorized_asset_media(self.actor, self.asset)
        self.assertEqual(denied.exception.status_code, 404)
        self.blob.side_effect = None
        self.service.repo.get_actor_role.side_effect = ["parent", None]
        with self.assertRaises(HTTPException) as denied:
            await self.service.get_authorized_asset_media(self.actor, self.asset)
        self.assertEqual(denied.exception.status_code, 403)

    async def test_a_reviewed_illustration_for_an_old_page_revision_is_unavailable(self):
        self.art.AssetRole = "PAGE_ILLUSTRATION"
        self.art.TextFreeVerified = True
        self.art.BookPageId, self.art.SourceRevisionId = uuid4(), uuid4()
        self.art.MetadataJson = checked_artwork(self.body, role="PAGE_ILLUSTRATION")["MetadataJson"]
        current = SimpleNamespace(LifecycleStatus="ACTIVE", CurrentVerifiedRevisionId=self.art.SourceRevisionId)
        replaced = SimpleNamespace(LifecycleStatus="ACTIVE", CurrentVerifiedRevisionId=uuid4())
        self.service.repo.get_page = AsyncMock(side_effect=[current, replaced, replaced])
        with self.assertRaises(HTTPException) as denied:
            await self.service.get_authorized_asset_media(self.actor, self.asset)
        self.assertEqual(denied.exception.status_code, 404)
        self.blob.assert_awaited_once()
        with self.assertRaises(HTTPException) as denied:
            await self.service.get_authorized_asset_media(self.actor, self.asset)
        self.assertEqual(denied.exception.status_code, 404)
        self.blob.assert_awaited_once()
        self.service.repo.get_page.assert_awaited_with(self.book, self.art.BookPageId)
