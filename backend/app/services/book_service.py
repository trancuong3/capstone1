"""Business services for book catalog and admin page-read endpoints."""
from __future__ import annotations

import asyncio
import hashlib
import inspect
import re
from uuid import UUID

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from app.database.config import SUPABASE_PRIVATE_BOOKS_BUCKET, SUPABASE_STORAGE_BUCKET
from app.models import Book
from app.services.ocr_ai.artwork_review import reviewed_artwork
from app.policies.book_access import (
    MODERATION_SUSPENDED,
    is_book_private,
    is_private_storage_path_owned_by,
    reviewed_page_image_url,
)
from app.repositories.book_assets_repository import is_bundled_default_cover
from app.repositories.book_repository import (
    AdminCatalogRepository,
    BookRepository,
    CatalogRepository,
)
from app.schemas import BookCreate
from app.schemas.book import (
    AdminBookMetadataResponse,
    AdminCatalogBookDetailResponse,
    AdminCatalogBookResponse,
    AdminPageImageRead,
    AdminPageListRead,
    AdminPageProcessingRead,
    AdminRevisionDetailRead,
    AdminRevisionSummaryRead,
    CatalogBookResponse,
    CatalogPagePreviewResponse,
)
from app.services import storage_service as _storage_service_module
from app.services.storage_service import (
    create_cached_signed_image_urls,
    create_cached_signed_image_urls_async,
    create_signed_image_url,
)

_ORIGINAL_CREATE_SIGNED_IMAGE_URL = create_signed_image_url
_ORIGINAL_CREATE_CACHED_SIGNED_IMAGE_URLS = create_cached_signed_image_urls

_COVER_PRIORITY = {
    "USER_UPLOAD": 4,
    "ENHANCED_CROP": 3,
    "ORIGINAL_CROP": 3,
    "AI_GENERATED": 2,
    "METADATA_RENDER": 1,
}


def _normalize_cover_source_type(raw_source: object) -> str:
    src = str(raw_source or "")
    if src in ("USER_UPLOAD", "ORIGINAL_CROP", "ENHANCED_CROP"):
        return "USER_UPLOAD"
    return src


async def _safe_rollback(db_session: object) -> None:
    rollback = getattr(db_session, "rollback", None)
    if callable(rollback):
        res = rollback()
        if inspect.isawaitable(res):
            await res


async def _resolve_cover_map(
    db_session: object,
    book_ids: list[UUID],
    *,
    require_begin_nested: bool = True,
) -> dict[UUID, tuple[str, str]]:
    """Select approved cover IDs without disclosing the underlying storage locations."""
    if not book_ids or db_session is None:
        return {}
    if require_begin_nested and not callable(getattr(db_session, "begin_nested", None)):
        return {}
    if not callable(getattr(db_session, "scalars", None)):
        return {}
    try:
        from sqlalchemy import desc, select
        from app.models.smart_book_studio import BookPresentationAsset

        query = (
            select(BookPresentationAsset)
            .where(
                BookPresentationAsset.BookId.in_(book_ids),
                BookPresentationAsset.AssetRole == "COVER",
                BookPresentationAsset.IsActive.is_(True),
                BookPresentationAsset.ModerationStatus == "APPROVED",
            )
            .order_by(
                desc(BookPresentationAsset.AssetVersion),
                desc(BookPresentationAsset.UpdatedAt),
            )
        )
        begin_nested = getattr(db_session, "begin_nested", None)
        if callable(begin_nested):
            async with begin_nested():
                rows = (await db_session.scalars(query)).all()
        else:
            rows = (await db_session.scalars(query)).all()

        # Snapshot chosen scalar attributes before releasing DB read transaction.
        chosen: dict[UUID, tuple[int, UUID, str]] = {}
        for asset in rows:
            if is_bundled_default_cover(asset) or not reviewed_artwork(asset):
                continue
            raw_source = str(getattr(asset, "SourceType", "") or "")
            rank = _COVER_PRIORITY.get(raw_source, 0)
            prev = chosen.get(asset.BookId)
            if prev is None or rank > prev[0]:
                chosen[asset.BookId] = (rank, asset.Id, _normalize_cover_source_type(raw_source))

        if not chosen:
            return {}

        await _safe_rollback(db_session)

        # The authenticated studio endpoint checks the active artwork and
        # compares the stored bytes with the approved hash on every download.
        cover_map = {
            bid: (f"/studio/assets/{asset_id}/media", source_type)
            for bid, (_, asset_id, source_type) in chosen.items()
        }
        return cover_map
    except Exception:
        return {}


class BookService:
    """Business logic for legacy book endpoints."""

    def __init__(self, db: AsyncSession):
        self.repository = BookRepository(db)

    async def list_books(self) -> list[Book]:
        return await self.repository.list_books()

    async def create_book(self, actor_id: UUID, payload: BookCreate) -> Book:
        if await self.repository.role(actor_id) != "admin":
            raise HTTPException(status_code=403, detail="Admin access required")
        # The authenticated actor is authoritative; never trust CreatedBy from input.
        values = payload.model_dump(exclude={"CreatedBy"})
        values["CreatedBy"] = actor_id
        return await self.repository.create(Book(**values))

    async def list_pages(self, book_id: UUID, *, is_authenticated: bool = True):
        catalog_repo = CatalogRepository(self.repository.db)
        book = await catalog_repo.get(book_id)
        if book is None or is_book_private(book):
            raise HTTPException(status_code=404, detail="Resource not found")
        if not await catalog_repo.is_eligible(book_id):
            if not is_authenticated:
                raise HTTPException(status_code=404, detail="Resource not found")
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "BOOK_BLOCKED_BY_CHILD_SAFETY",
                    "message": "Sách chưa hoàn tất OCR và Child Safety cho toàn bộ trang hiện tại.",
                },
            )
        return await self.repository.list_pages(book_id)


# Xác định sách và trang mà phụ huynh được phép mở, rồi ghép ảnh bìa vào dữ liệu công khai.
class CatalogService:
    def __init__(self, db: AsyncSession | None = None, *, repository: CatalogRepository | None = None):
        if repository is not None:
            self.repository = repository
        elif db is not None:
            self.repository = CatalogRepository(db)
        else:
            raise TypeError("CatalogService requires a database session or repository")

    async def require_parent(self, actor_id: UUID):
        if await self.repository.role(actor_id) != "parent":
            raise HTTPException(status_code=403, detail="Access denied")

    async def _cover_map_for_books(
        self,
        book_ids: list[UUID],
    ) -> dict[UUID, tuple[str, str]]:
        """Best-effort batch cover lookup (USER_UPLOAD > ORIGINAL/ENHANCED_CROP > AI_GENERATED > METADATA_RENDER)."""
        return await _resolve_cover_map(
            getattr(self.repository, "db", None),
            book_ids,
            require_begin_nested=True,
        )

    async def list(
        self,
        search: str | None,
        author: str | None,
        grade: int | None,
        *,
        actor_id: UUID | None = None,
        include_private: bool = False,
    ):
        # Chỉ mở rộng kết quả sang sách riêng khi có cả lựa chọn của client và danh tính phụ huynh
        # đã xác thực.
        if include_private and actor_id is not None:
            books = await self.repository.list(
                search,
                author,
                grade,
                actor_id=actor_id,
                include_private=True,
            )
        else:
            books = await self.repository.list(search, author, grade)
        dtos = [CatalogBookResponse.model_validate(book) for book in books]
        covers = await self._cover_map_for_books([dto.id for dto in dtos])
        output = []
        for dto in dtos:
            cover_info = covers.get(dto.id)
            if cover_info is not None:
                dto = dto.model_copy(
                    update={"cover_url": cover_info[0], "cover_source_type": cover_info[1]}
                )
            output.append(dto)
        return output

    # Dùng chung điều kiện mở chi tiết và xem trước. Sách riêng cần đúng chủ sở hữu, còn sách thư
    # viện cần đủ điều kiện phát hành.
    async def _require_readable_book(
        self, book_id: UUID, *, actor_id: UUID | None = None
    ) -> Book:
        book = await self.repository.get(book_id)
        if book is None:
            raise HTTPException(status_code=404, detail="Resource not found")
        if is_book_private(book):
            if actor_id is None or getattr(book, "OwnerParentId", None) != actor_id:
                raise HTTPException(status_code=404, detail="Resource not found")
            if getattr(book, "ModerationStatus", "ACTIVE") == MODERATION_SUSPENDED:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "CONTENT_INACTIVE",
                        "message": "Sách riêng này đang bị Admin đình chỉ và tạm ngừng đọc.",
                    },
                )
            if book.LifecycleStatus != "ACTIVE":
                raise HTTPException(status_code=409, detail={"code": "CONTENT_INACTIVE"})
            if not await self.repository.is_readable(book_id, actor_id):
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "CONTENT_INACTIVE",
                        "message": "Sách riêng chưa có đủ trang đã kiểm tra để bé đọc.",
                    },
                )
            return book
        if book.LifecycleStatus != "ACTIVE":
            raise HTTPException(status_code=409, detail={"code": "CONTENT_INACTIVE"})
        if not await self.repository.is_eligible(book_id):
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "BOOK_BLOCKED_BY_CHILD_SAFETY",
                    "message": "Sách chưa hoàn tất OCR và Child Safety cho toàn bộ trang hiện tại.",
                },
            )
        return book

    async def get(self, book_id: UUID, *, actor_id: UUID | None = None):
        book = await self._require_readable_book(book_id, actor_id=actor_id)
        dto = CatalogBookResponse.model_validate(book)
        covers = await self._cover_map_for_books([dto.id])
        cover_info = covers.get(dto.id)
        if cover_info is not None:
            dto = dto.model_copy(
                update={"cover_url": cover_info[0], "cover_source_type": cover_info[1]}
            )
        return dto

    async def reviewed_page_image(
        self, actor_id: UUID, book_id: UUID, page_id: UUID, revision_id: UUID,
    ) -> tuple[bytes, str]:
        """A prior link never authorizes a replaced or withdrawn original."""
        from app.services.book_cover_service import detect_magic_image_format

        async def source():
            row = await self.repository.reviewed_image_source(actor_id, book_id, page_id, revision_id)
            await self.repository.db.rollback()
            if not row:
                raise HTTPException(status_code=404, detail="Resource not found")
            return row

        snapshot = await source()
        path, digest, scope, owner = snapshot
        try:
            _storage_service_module._validate_object_path(path)
        except HTTPException:
            raise HTTPException(status_code=404, detail="Resource not found") from None
        if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise HTTPException(status_code=404, detail="Resource not found")
        if scope == "PARENT_PRIVATE" and owner == actor_id and is_private_storage_path_owned_by(
            path, actor_id, book_id=book_id,
        ):
            bucket = SUPABASE_PRIVATE_BOOKS_BUCKET
        elif scope == "CATALOG" and owner is None and not path.startswith("private-books/"):
            bucket = SUPABASE_STORAGE_BUCKET
        else:
            raise HTTPException(status_code=404, detail="Resource not found")
        data = await _storage_service_module.download_object_async(path, bucket_name=bucket)
        mime = {"JPEG": "image/jpeg", "PNG": "image/png", "WEBP": "image/webp"}.get(
            detect_magic_image_format(data)
        )
        if (
            not mime or len(data) > 20 * 1024 * 1024
            or hashlib.sha256(data).hexdigest() != digest or await source() != snapshot
        ):
            raise HTTPException(status_code=404, detail="Resource not found")
        return data, mime

    async def previews(
        self,
        book_id: UUID,
        *,
        actor_id: UUID | None = None,
        base_url: str | None = None,
    ):
        book = await self._require_readable_book(book_id, actor_id=actor_id)
        private = is_book_private(book)
        pages = (
            await self.repository.previews(book_id, private=True)
            if private else await self.repository.previews(book_id)
        )
        snapshots = []
        for page in pages:
            _storage_service_module._validate_object_path(page.ImagePath)
            snapshots.append((page.Id, page.PageNumber, page.LifecycleStatus, page.CurrentVerifiedRevisionId))
        await self.repository.db.rollback()
        return [
            CatalogPagePreviewResponse(
                page_id=page_id,
                page_number=number,
                lifecycle_status=lifecycle,
                current_verified_revision_id=revision_id,
                preview_url=reviewed_page_image_url(book_id, page_id, revision_id, base_url=base_url),
            )
            for page_id, number, lifecycle, revision_id in snapshots
        ]


# Tổng hợp thông tin sách, tiến trình duyệt trang và bản sửa cho màn quản trị thư viện.
class AdminCatalogService:
    def __init__(self, db: AsyncSession | None = None, *, repository: AdminCatalogRepository | None = None):
        if repository is not None:
            self.repository = repository
        elif db is not None:
            self.repository = AdminCatalogRepository(db)
        else:
            raise TypeError("AdminCatalogService requires a database session or repository")

    async def require_admin(self, actor_id: UUID):
        if await self.repository.role(actor_id) != "admin":
            raise HTTPException(status_code=403, detail="Access denied")

    @staticmethod
    def revision_number(revision):
        return AdminCatalogService.revision_number_value(revision.RevisionNo)

    @staticmethod
    def revision_number_value(revision_no):
        value = str(revision_no)
        if not value.isascii() or not value.isdecimal() or len(value) > 16 or int(value) <= 0 or int(value) > 9007199254740991:
            raise HTTPException(status_code=501, detail="Revision number contract is not available yet")
        return int(value)

    async def book(self, book_id: UUID):
        row = await self.repository.get(book_id)
        if row is None or is_book_private(row):
            raise HTTPException(status_code=404, detail="Resource not found")
        try:
            return AdminBookMetadataResponse.model_validate(row)
        except ValidationError:
            raise HTTPException(status_code=501, detail="Book contract is not available yet") from None

    async def book_detail(self, book_id: UUID) -> AdminCatalogBookDetailResponse:
        book = await self.book(book_id)
        max_page_number = await self.repository.max_page_number(book_id)
        return AdminCatalogBookDetailResponse(
            **book.model_dump(),
            next_page_number=(max_page_number or 0) + 1,
        )

    async def page(self, page_id: UUID):
        page = await self.repository.page(page_id)
        # A retired page remains stored for history but is no longer part of the
        # active Admin OCR workflow, including when an old detail URL is opened.
        if page is None or page.LifecycleStatus != "ACTIVE":
            raise HTTPException(status_code=404, detail="Resource not found")
        return page

    async def _cover_map_for_books(
        self,
        book_ids: list[UUID],
    ) -> dict[UUID, tuple[str, str]]:
        """Best-effort batched cover lookup (USER_UPLOAD > ORIGINAL/ENHANCED_CROP > AI_GENERATED > METADATA_RENDER)."""
        return await _resolve_cover_map(
            getattr(self.repository, "db", None),
            book_ids,
            require_begin_nested=False,
        )

    # Đọc số liệu duyệt theo từng sách để bộ lọc và thẻ trạng thái phản ánh các trang đang xử lý.
    async def list(self, search: str | None, lifecycle_status: str | None, verification_status: str | None):
        if isinstance(self.repository, AdminCatalogRepository):
            rows = await self.repository.catalog_rows(
                search, lifecycle_status, verification_status
            )
            snapshots: list[tuple[AdminBookMetadataResponse, int, int, int, int, bool]] = []
            for row in rows:
                (
                    book,
                    page_count,
                    processing_count,
                    needs_review_count,
                    verified_count,
                    unknown_status_count,
                    parent_catalog_eligible,
                ) = row
                if unknown_status_count:
                    raise HTTPException(status_code=501, detail="Page status contract is not available yet")
                if verification_status is not None and not {
                    "PROCESSING": processing_count,
                    "NEEDS_REVIEW": needs_review_count,
                    "VERIFIED": verified_count,
                }.get(verification_status, 0):
                    continue
                try:
                    book_dto = AdminBookMetadataResponse.model_validate(book)
                except ValidationError:
                    raise HTTPException(status_code=501, detail="Catalog contract is not available yet") from None
                snapshots.append(
                    (
                        book_dto,
                        page_count,
                        processing_count,
                        needs_review_count,
                        verified_count,
                        parent_catalog_eligible,
                    )
                )

            covers = await self._cover_map_for_books([item[0].id for item in snapshots])
            output = []
            for (
                book_dto,
                page_count,
                processing_count,
                needs_review_count,
                verified_count,
                parent_catalog_eligible,
            ) in snapshots:
                cover_info = covers.get(book_dto.id)
                if cover_info is not None:
                    book_dto = book_dto.model_copy(
                        update={"cover_url": cover_info[0], "cover_source_type": cover_info[1]}
                    )
                try:
                    output.append(
                        AdminCatalogBookResponse(
                            book=book_dto,
                            page_count=page_count,
                            processing_count=processing_count,
                            needs_review_count=needs_review_count,
                            verified_count=verified_count,
                            parent_catalog_eligible=parent_catalog_eligible,
                        )
                    )
                except ValidationError:
                    raise HTTPException(status_code=501, detail="Catalog contract is not available yet") from None
            return output

        matched: list[tuple[AdminBookMetadataResponse, int, int, int, int, bool]] = []
        for book in await self.repository.books(search, lifecycle_status):
            pages = await self.repository.pages(book.Id)
            statuses = []
            for page in pages:
                revisions = await self.repository.revisions(page.Id)
                if revisions:
                    if revisions[0].VerificationStatus not in ("PROCESSING", "NEEDS_REVIEW", "VERIFIED"):
                        raise HTTPException(status_code=501, detail="Page status contract is not available yet")
                    statuses.append(revisions[0].VerificationStatus)
            if verification_status is not None and verification_status not in statuses:
                continue
            try:
                book_dto = AdminBookMetadataResponse.model_validate(book)
            except ValidationError:
                raise HTTPException(status_code=501, detail="Catalog contract is not available yet") from None
            eligible = await self.repository.is_eligible(book_dto.id)
            matched.append(
                (
                    book_dto,
                    len(pages),
                    statuses.count("PROCESSING"),
                    statuses.count("NEEDS_REVIEW"),
                    statuses.count("VERIFIED"),
                    eligible,
                )
            )

        covers = await self._cover_map_for_books([item[0].id for item in matched])
        output = []
        for (
            book_dto,
            page_count,
            processing_count,
            needs_review_count,
            verified_count,
            parent_catalog_eligible,
        ) in matched:
            cover_info = covers.get(book_dto.id)
            if cover_info is not None:
                book_dto = book_dto.model_copy(
                    update={"cover_url": cover_info[0], "cover_source_type": cover_info[1]}
                )
            try:
                output.append(
                    AdminCatalogBookResponse(
                        book=book_dto,
                        page_count=page_count,
                        processing_count=processing_count,
                        needs_review_count=needs_review_count,
                        verified_count=verified_count,
                        parent_catalog_eligible=parent_catalog_eligible,
                    )
                )
            except ValidationError:
                raise HTTPException(status_code=501, detail="Catalog contract is not available yet") from None
        return output

    async def processing(self, page):
        revisions = await self.repository.revisions(page.Id)
        if not revisions:
            raise HTTPException(status_code=501, detail="Page has no revision yet")
        # Only numeric version numbers can be mapped to the current UI contract.
        revision = revisions[0]
        revision_metadata = dict(getattr(revision, "ProcessingMeta", None) or {})
        ai_audit = revision_metadata.get("ai_proofread_audit")
        ai_review_required = (
            isinstance(ai_audit, dict)
            and ai_audit.get("mode") == "AI_AUTO_VERIFIED"
        )
        try:
            return AdminPageProcessingRead(
                page_id=page.Id, page_revision_id=revision.Id, revision_no=self.revision_number(revision),
                verification_status=revision.VerificationStatus, lifecycle_status=page.LifecycleStatus,
                ocr_preview_metadata=(
                    {
                        "ai_review_required": True,
                        "ai_review_mode": "AI_AUTO_VERIFIED",
                    }
                    if ai_review_required
                    else {}
                ), verified_at=revision.VerifiedAt,
                current_verified_revision_id=page.CurrentVerifiedRevisionId,
            )
        except ValidationError:
            raise HTTPException(status_code=501, detail="Page contract is not available yet") from None

    async def processing_by_page_id(self, page_id: UUID):
        page = await self.page(page_id)
        return await self.processing(page)

    async def page_text_preview(self, page) -> str | None:
        revisions = await self.repository.revisions(page.Id)
        if not revisions:
            return None
        revision = revisions[0]
        text_value = getattr(revision, "DraftText", None) or getattr(revision, "VerifiedText", None)
        if not isinstance(text_value, str) or not text_value.strip():
            return None
        compact = " ".join(text_value.split())
        return compact[:120] + ("…" if len(compact) > 120 else "")

    # Trả tóm tắt các trang để quản trị viên xác định trang đang chạy OCR, cần duyệt hoặc đã xác
    # minh.
    async def pages(self, book_id: UUID):
        await self.book(book_id)
        try:
            if isinstance(self.repository, AdminCatalogRepository):
                output = []
                rows = await self.repository.page_list_rows(book_id)
                for (
                    page,
                    revision_id,
                    revision_no,
                    verification_status,
                    draft_text,
                    verified_text,
                    verified_at,
                    processing_meta,
                ) in rows:
                    if revision_id is None or revision_no is None or verification_status is None:
                        raise HTTPException(status_code=501, detail="Page has no revision yet")
                    text_value = verified_text if verification_status == "VERIFIED" else draft_text
                    text_preview = None
                    if isinstance(text_value, str) and text_value.strip():
                        compact = " ".join(text_value.split())
                        text_preview = compact[:120] + ("…" if len(compact) > 120 else "")
                    revision_metadata = (
                        dict(processing_meta)
                        if isinstance(processing_meta, dict)
                        else {}
                    )
                    ai_audit = revision_metadata.get("ai_proofread_audit")
                    ai_review_required = (
                        isinstance(ai_audit, dict)
                        and ai_audit.get("mode") == "AI_AUTO_VERIFIED"
                    )
                    review_preview = (
                        {"ai_review_required": True, "ai_review_mode": "AI_AUTO_VERIFIED"}
                        if ai_review_required else {}
                    )
                    if revision_metadata.get("ai_review_warning") is True:
                        review_preview["ai_review_warning"] = True
                    elif revision_metadata.get("ai_review_hold") == "RECHECK":
                        review_preview["ai_review_recheck"] = True
                    elif revision_metadata.get("ai_review_hold"):
                        # Retain the boolean for clients that only understand a
                        # generic conflict. A reason never authorizes a page.
                        review_preview["ai_review_conflict"] = True
                        hold = revision_metadata["ai_review_hold"]
                        if hold in (
                            "CHECK_SPELLING", "READERS_DISAGREE", "PRINT_DIFFERS",
                            "CHECK_DETAIL_TEXT", "CHECK_FRAMING", "CONTENT_CONFLICT", "CHECK_TEXT",
                        ):
                            review_preview["ai_review_reason"] = hold
                    elif (
                        verification_status == "VERIFIED"
                        and page.CurrentVerifiedRevisionId == revision_id
                        and verified_text and verified_text.strip()
                        and isinstance(revision_metadata.get("ai_review_missing"), bool)
                    ):
                        review_preview["ai_review_missing"] = revision_metadata["ai_review_missing"]
                    output.append(
                        AdminPageListRead(
                            book_id=page.BookId,
                            page_number=page.PageNumber,
                            processing=AdminPageProcessingRead(
                                page_id=page.Id,
                                page_revision_id=revision_id,
                                revision_no=self.revision_number_value(revision_no),
                                verification_status=verification_status,
                                lifecycle_status=page.LifecycleStatus,
                                ocr_preview_metadata=review_preview,
                                verified_at=verified_at,
                                current_verified_revision_id=page.CurrentVerifiedRevisionId,
                            ),
                            text_preview=text_preview,
                        )
                    )
                return output

            output = []
            for page in await self.repository.pages(book_id):
                output.append(
                    AdminPageListRead(
                        book_id=page.BookId,
                        page_number=page.PageNumber,
                        processing=await self.processing(page),
                        text_preview=await self.page_text_preview(page),
                    )
                )
            return output
        except ValidationError:
            raise HTTPException(status_code=501, detail="Page list contract is not available yet") from None

    async def image(self, page_id: UUID, revision_id: UUID | None = None):
        page = await self.page(page_id)
        # Admin reviews the image that produced the latest revision, even when pending.
        # Parent/Child reading keeps BookPage.ImagePath until that revision is verified.
        revisions = await self.repository.revisions(page.Id)
        selected = next((row for row in revisions if row.Id == revision_id), None) if revision_id else (revisions[0] if revisions else None)
        if revision_id is not None and selected is None:
            raise HTTPException(status_code=404, detail="Page revision not found")
        metadata = (
            dict(getattr(selected, "ProcessingMeta", None) or {})
            if selected is not None
            else {}
        )
        candidate_path = metadata.get("source_image_path")
        if revision_id is not None:
            has_source = isinstance(candidate_path, str) and bool(candidate_path)
            if has_source and not (
                type(metadata.get("source_image_width")) is int and metadata["source_image_width"] > 0
                and type(metadata.get("source_image_height")) is int and metadata["source_image_height"] > 0
            ):
                raise HTTPException(status_code=409, detail="Revision source dimensions are not available")
            if not has_source and selected.Id != page.CurrentVerifiedRevisionId and (not revisions or selected.Id != revisions[0].Id):
                raise HTTPException(status_code=409, detail="Historical revision source image is not available")
        image_path = candidate_path if isinstance(candidate_path, str) and candidate_path else page.ImagePath
        candidate_width = metadata.get("source_image_width")
        candidate_height = metadata.get("source_image_height")
        width = candidate_width if type(candidate_width) is int and candidate_width > 0 else page.Width
        height = candidate_height if type(candidate_height) is int and candidate_height > 0 else page.Height
        page_id = page.Id
        page_number = page.PageNumber
        selected_revision_id = selected.Id if selected is not None else None
        await self.repository.db.rollback()
        if create_signed_image_url is not _ORIGINAL_CREATE_SIGNED_IMAGE_URL:
            preview_url = await asyncio.to_thread(create_signed_image_url, image_path)
        elif create_cached_signed_image_urls is not _ORIGINAL_CREATE_CACHED_SIGNED_IMAGE_URLS:
            preview_url = (await asyncio.to_thread(create_cached_signed_image_urls, [image_path]))[0]
        else:
            preview_url = (await create_cached_signed_image_urls_async([image_path]))[0]
        try:
            return AdminPageImageRead(
                page_id=page_id,
                page_revision_id=selected_revision_id,
                page_number=page_number,
                preview_url=preview_url,
                width=width,
                height=height,
            )
        except ValidationError:
            raise HTTPException(status_code=501, detail="Image metadata does not match the admin contract") from None

    async def revisions(self, page_id: UUID):
        page = await self.page(page_id)
        rows = await self.repository.revisions(page_id)
        if not rows:
            raise HTTPException(status_code=404, detail="Page has no revision yet")
        try:
            return [AdminRevisionSummaryRead(
                page_revision_id=revision.Id,
                revision_no=self.revision_number(revision),
                verification_status=revision.VerificationStatus,
                created_at=revision.CreatedAt,
                is_current_verified=page.CurrentVerifiedRevisionId == revision.Id,
            ) for revision in rows]
        except ValidationError:
            raise HTTPException(status_code=501, detail="Revision contract is not available yet") from None

    async def revision(self, page_id: UUID, revision_id: UUID) -> AdminRevisionDetailRead:
        """Delegate revision serialization to the canonical OCR evidence service.

        Keep this catalog-facing method for route compatibility, but never
        maintain a second evidence allowlist here: new hybrid evidence contracts
        must survive revision-detail reads unchanged.
        """
        from app.services.admin_ocr_service import AdminOcrService

        page = await self.page(page_id)
        revision = await self.repository.revision(page_id, revision_id)
        if revision is None:
            raise HTTPException(status_code=404, detail="Resource not found")
        word_rows = await self.repository.words(revision_id)
        return await AdminOcrService(self.repository.db).revision_detail(
            page, revision, word_rows=word_rows
        )
