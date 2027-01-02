"""Offline Reading Pack builder & Supavisor-safe idempotent deferred session sync (#3)."""
from __future__ import annotations

import asyncio
from collections import defaultdict
from datetime import datetime, timezone
import inspect
import logging
import math
import unicodedata
from typing import Any
from uuid import UUID, uuid5

from fastapi import HTTPException, status
from sqlalchemy import and_, desc, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import (
    Book,
    BookPage,
    ChildProfile,
    PageRevision,
    PageRevisionWord,
    Profile,
    ReadingEvent,
    ReadingSession,
    ReadingSessionPage,
)
from app.models.reading_comparison_report import ReadingComparisonReport
from app.policies.book_access import (
    is_book_private,
    is_private_book,
    is_private_page_readable,
    reviewed_page_image_url,
)
from app.repositories.book_repository import CatalogRepository
from app.repositories.reading_comparison_repository import ReadingComparisonRepository
from app.repositories.reading_content_repository import ReadingContentRepository, VerifiedTextPreview
from app.schemas.reading import (
    OfflineReadingPackBookRead,
    OfflineReadingPackResponse,
    OfflineReadingSyncRequest,
    OfflineReadingSyncResponse,
    QuietPageReferenceRead,
    QuietReadingStartResponse,
    ReadingPageDTO,
    ReadingPageWordDTO,
    ReadingPageWordTimingDTO,
)
from app.services.catalog_tts_cache import (
    get_catalog_tts_default_voice_id,
    resolve_verified_catalog_tts_url,
)
from app.services.duet_reading import build_duet_segments_for_page
from app.services.ocr_ai.page_review import book_context
from app.services.ocr_ai.review_mode import IMAGE_NOT_CHECKED
from app.services.reviewed_reading_words import require_reviewed_source, require_reviewed_words
from app.services.reading_content_service import ReadingContentService
from app.services.text_alignment import align_text, summarize_alignment
from app.services.word_box_geometry import has_verified_geometry

logger = logging.getLogger(__name__)

OFFLINE_SYNC_NAMESPACE = UUID("b4e70942-8a3f-4c9d-9e51-2f6d0a18c403")
MAX_OFFLINE_PACK_PAGES = 120


def _line_indices(meta: dict, key: str) -> list[int]:
    values = meta.get(key)
    if not isinstance(values, (list, tuple)):
        return []
    return sorted({v for v in values if type(v) is int and v >= 0})


def derive_offline_sync_session_id(
    actor_id: UUID, child_id: UUID, client_sync_id: str
) -> UUID:
    """Deterministic session PK for zero-migration Supavisor-safe idempotency."""
    canonical = f"{actor_id}:{child_id}:{client_sync_id.strip()}"
    return uuid5(OFFLINE_SYNC_NAMESPACE, canonical)


class OfflineReadingService:
    def __init__(self, db: AsyncSession) -> None:
        self.db = db
        self.content_repo = ReadingContentRepository(db)
        self.content_service = ReadingContentService(self.content_repo)

    async def _release_db(self) -> None:
        rollback = getattr(self.db, "rollback", None)
        if callable(rollback):
            res = rollback()
            if inspect.isawaitable(res):
                await res

    async def _require_parent_role(self, actor_id: UUID) -> None:
        role = await self.db.scalar(
            select(Profile.Role).where(Profile.Id == actor_id, Profile.Active == 1)
        )
        if role != "parent":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Parent access required",
            )

    async def _checked_text_preview(
        self, actor_id: UUID, book_id: UUID, *, requested: tuple[UUID, UUID] | None,
        expected_image_sha256: str | None = None,
    ) -> VerifiedTextPreview:
        preview = await self.content_repo.verified_text_preview(
            actor_id, book_id, requested=requested,
            expected_image_sha256=expected_image_sha256,
        )
        # All returned values are detached scalars. Release the connection even
        # for denied, retired or superseded requests before serializing words.
        await self._release_db()
        if preview is None:
            raise HTTPException(status_code=403, detail="Parent access required")
        if preview.book_id != book_id:
            raise HTTPException(status_code=404, detail="Resource not found")
        if (
            preview.page_id is None or preview.revision_id is None
            or (requested is not None and (preview.page_id, preview.revision_id) != requested)
        ):
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "CONTENT_NOT_READY",
                    "message": "Trang sách này chưa sẵn sàng để đọc.",
                },
            )
        return preview

    async def reviewed_camera_page(
        self, actor_id: UUID, book_id: UUID, page_id: UUID, revision_id: UUID,
        *, image_sha256: str,
    ) -> ReadingPageDTO:
        """Resolve a visual match to the exact authorized library text, never camera OCR."""
        if not image_sha256 or not revision_id:
            raise HTTPException(status_code=404, detail="Resource not found")
        preview = await self._checked_text_preview(
            actor_id, book_id, requested=(page_id, revision_id), expected_image_sha256=image_sha256,
        )
        return self._reviewed_page(preview)

    @staticmethod
    def _reviewed_page(preview: VerifiedTextPreview) -> ReadingPageDTO:
        words = [
            ReadingPageWordDTO(
                word_id=word_id, word_index=index, text=word_text,
                # Missing geometry cannot erase a word or fabricate a highlight.
                bbox=ReadingContentService._valid_bbox(box) or (0.0, 0.0, 0.0, 0.0),
                line_index=max(0, int(line or 0)),
            )
            for word_id, index, word_text, box, line in (preview.words or [])
            if str(word_text or "").strip()
        ]
        text = (preview.text or "").strip()
        require_reviewed_words(text, ((word.word_index, word.text) for word in words))
        meta = {
            "paragraph_start_line_indices": preview.paragraphs,
            "indented_line_indices": preview.indents,
        }
        return ReadingPageDTO(
            page_id=preview.page_id, page_revision_id=preview.revision_id,
            page_number=preview.page_number,
            width=max(1, int(preview.width or 1000)),
            height=max(1, int(preview.height or 1400)),
            text=text, words=words,
            paragraph_start_line_indices=_line_indices(meta, "paragraph_start_line_indices"),
            indented_line_indices=_line_indices(meta, "indented_line_indices"),
        )

    @classmethod
    def _text_pack(cls, preview: VerifiedTextPreview) -> OfflineReadingPackResponse:
        page = cls._reviewed_page(preview)
        grade = max(1, min(5, int(preview.min_grade or 1)))
        unchecked = preview.image_safety == IMAGE_NOT_CHECKED
        return OfflineReadingPackResponse(
            pack_version=4 if unchecked else 3,
            review_scope="TEXT_ONLY" if unchecked else None,
            generated_at=datetime.now(timezone.utc),
            book=OfflineReadingPackBookRead(
                book_id=preview.book_id, title=str(preview.title or preview.name or "Sách ViRead").strip(),
                author=preview.author, min_grade=grade,
                max_grade=max(grade, min(5, int(preview.max_grade or grade))),
                visibility_scope=preview.scope, page_count=1,
            ),
            pages=[page],
        )

    async def open_quiet_book(self, actor_id: UUID, book_id: UUID) -> QuietReadingStartResponse:
        preview = await self._checked_text_preview(actor_id, book_id, requested=None)
        refs: list[QuietPageReferenceRead] = []
        seen: set[str] = set()
        for page_id, number, revision_id in preview.page_refs or []:
            if (
                not page_id or not revision_id or page_id in seen
                or type(number) is not int or number < 1
                or (refs and number != refs[-1].page_number + 1)
            ):
                raise HTTPException(status_code=409, detail="Verified page range unavailable.")
            seen.add(page_id)
            refs.append(QuietPageReferenceRead(
                page_id=page_id, page_number=number, current_verified_revision_id=revision_id,
            ))
        if (
            not refs or refs[0].page_id != preview.page_id
            or refs[0].page_number != preview.page_number
            or refs[0].current_verified_revision_id != preview.revision_id
        ):
            raise HTTPException(status_code=409, detail="Verified page range unavailable.")
        return QuietReadingStartResponse(pack=self._text_pack(preview), page_refs=refs)

    async def build_offline_pack(
        self,
        actor_id: UUID,
        book_id: UUID,
        *,
        base_url: str | None = None,
        text_only: bool = False,
        page_id: UUID | None = None,
        page_revision_id: UUID | None = None,
        include_media: bool = True,
    ) -> OfflineReadingPackResponse:
        # Never silently widen a stale or incomplete page request to the whole book.
        if text_only != (page_id is not None) or text_only != (page_revision_id is not None):
            raise HTTPException(status_code=422, detail="A text preview requires a page and its revision.")
        if text_only and page_id is not None and page_revision_id is not None:
            preview = await self._checked_text_preview(
                actor_id, book_id, requested=(page_id, page_revision_id),
            )
            return self._text_pack(preview)
        await self._require_parent_role(actor_id)

        book_row = await self.db.scalar(
            select(Book).where(
                Book.Id == book_id,
                CatalogRepository.readable_book(actor_id),
            )
        )
        if book_row is None:
            raise HTTPException(status_code=404, detail="Resource not found")

        book_is_priv = is_book_private(book_row)
        book_title = str(book_row.Title or book_row.Name or "Sách ViRead").strip()
        book_author = book_row.Author
        min_grade = max(1, min(5, int(book_row.MinGrade or 1)))
        max_grade = max(min_grade, min(5, int(book_row.MaxGrade or min_grade)))
        visibility_scope = (
            "PARENT_PRIVATE" if book_is_priv else "CATALOG"
        )

        page_query = (
            select(BookPage, PageRevision)
            .join(Book, Book.Id == BookPage.BookId)
            .join(PageRevision, PageRevision.Id == BookPage.CurrentVerifiedRevisionId)
            .where(
                BookPage.BookId == book_id,
                BookPage.LifecycleStatus == "ACTIVE",
                CatalogRepository.eligible_page(),
                CatalogRepository.readable_book(actor_id),
                or_(
                    ~is_private_book(),
                    is_private_page_readable(),
                ),
            )
            .order_by(BookPage.PageNumber)
        )
        pages_res = await self.db.execute(
            page_query.limit(MAX_OFFLINE_PACK_PAGES + 1).execution_options(populate_existing=True)
        )
        page_pairs = pages_res.all()
        if len(page_pairs) > MAX_OFFLINE_PACK_PAGES:
            raise HTTPException(status_code=409, detail={"code": "OFFLINE_PACK_TOO_LARGE"})
        if not page_pairs:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "CONTENT_NOT_READY",
                    "message": "Sách chưa có trang đã xác minh để tải gói đọc ngoại tuyến.",
                },
            )

        page_ids = [p.Id for p, _ in page_pairs]
        revision_ids = [rev.Id for _, rev in page_pairs]

        words_res = await self.db.execute(
            select(PageRevisionWord)
            .where(PageRevisionWord.PageRevisionId.in_(revision_ids))
            .order_by(PageRevisionWord.PageRevisionId, PageRevisionWord.WordIndex)
        )
        words_by_rev: dict[UUID, list[ReadingPageWordDTO]] = defaultdict(list)
        for row in words_res.scalars().all():
            box = ReadingContentService._valid_bbox(row.BoundingBox)
            if box is None or not str(row.Text or "").strip():
                continue
            words_by_rev[row.PageRevisionId].append(
                ReadingPageWordDTO(
                    word_id=row.Id,
                    word_index=int(row.WordIndex),
                    text=row.Text,
                    bbox=box,
                    line_index=max(0, int(getattr(row, "LineIndex", 0) or 0)),
                )
            )

        context = book_context(book_title, book_author)
        reviewed: dict[UUID, str] = {}
        reviewed_images: dict[UUID, str] = {}
        text_pages: list[ReadingPageDTO] = []
        contains_unchecked_image = False
        for page, rev in page_pairs:
            text = unicodedata.normalize("NFC", str(rev.VerifiedText or "")).strip()
            words = words_by_rev.get(rev.Id, [])
            require_reviewed_words(text, ((word.word_index, word.text) for word in words))
            receipt = require_reviewed_source(page, rev, text=text, context=context, private=book_is_priv)
            contains_unchecked_image |= receipt["image_safety"] == IMAGE_NOT_CHECKED
            reviewed[rev.Id] = receipt["text_sha256"]
            # Quiet reading downloads no picture. Its edition must still
            # retire an older picture held by a sibling's audio reader.
            reviewed_images[rev.Id] = receipt["image_sha256"]
            if not include_media:
                text_pages.append(ReadingPageDTO(
                    page_id=page.Id, page_revision_id=rev.Id, page_number=page.PageNumber,
                    width=max(1, int(page.Width or 1000)), height=max(1, int(page.Height or 1400)),
                    text=text, words=words,
                    paragraph_start_line_indices=_line_indices(rev.ProcessingMeta, "paragraph_start_line_indices"),
                    indented_line_indices=_line_indices(rev.ProcessingMeta, "indented_line_indices"),
                ))
        context_sha = page_pairs[0][1].ProcessingMeta["page_review"]["context_sha256"]

        def pack_response(pages: list[ReadingPageDTO]) -> OfflineReadingPackResponse:
            return OfflineReadingPackResponse(
                pack_version=4 if contains_unchecked_image else 3,
                review_scope="TEXT_ONLY" if contains_unchecked_image else None,
                parent_account_id=actor_id, context_sha256=context_sha, reviewed_text_sha256=reviewed,
                reviewed_image_sha256=reviewed_images,
                generated_at=datetime.now(timezone.utc),
                book=OfflineReadingPackBookRead(
                    book_id=book_id,
                    title=book_title,
                    author=book_author,
                    min_grade=min_grade,
                    max_grade=max_grade,
                    visibility_scope=visibility_scope,
                    page_count=len(pages),
                ),
                pages=pages,
            )

        if not include_media:
            await self._release_db()
            return pack_response(text_pages)

        illustrations_by_page: dict[UUID, UUID] = {}
        try:
            from app.models.smart_book_studio import BookPresentationAsset
            from app.services.ocr_ai.artwork_review import reviewed_artwork

            if callable(getattr(self.db, "begin_nested", None)):
                async with self.db.begin_nested():
                    ill_rows = (
                        await self.db.execute(
                            select(BookPresentationAsset)
                            .where(
                                BookPresentationAsset.BookPageId.in_(page_ids),
                                BookPresentationAsset.AssetRole == "PAGE_ILLUSTRATION",
                                BookPresentationAsset.IsActive.is_(True),
                                BookPresentationAsset.ModerationStatus == "APPROVED",
                                BookPresentationAsset.TextFreeVerified.is_(True),
                            )
                            .order_by(
                                BookPresentationAsset.BookPageId,
                                desc(BookPresentationAsset.AssetVersion),
                                desc(BookPresentationAsset.UpdatedAt),
                            )
                        )
                    ).scalars().all()
                    current_revisions = {page.Id: rev.Id for page, rev in page_pairs}
                    for asset in ill_rows:
                        if not reviewed_artwork(asset) or asset.SourceRevisionId != current_revisions.get(asset.BookPageId):
                            continue
                        if asset.BookPageId not in illustrations_by_page:
                            illustrations_by_page[asset.BookPageId] = asset.Id
        except Exception:
            illustrations_by_page = {}

        extractions_by_page: dict[UUID, tuple[str | None, list[dict] | None]] = {}
        try:
            from app.models.smart_book_studio import PageOcrExtraction

            if callable(getattr(self.db, "begin_nested", None)):
                async with self.db.begin_nested():
                    ext_rows = (
                        await self.db.execute(
                            select(PageOcrExtraction)
                            .where(PageOcrExtraction.BookPageId.in_(page_ids))
                            .order_by(
                                PageOcrExtraction.BookPageId,
                                desc(PageOcrExtraction.UpdatedAt),
                                desc(PageOcrExtraction.Id),
                            )
                        )
                    ).scalars().all()
                    for ext in ext_rows:
                        if ext.BookPageId not in extractions_by_page:
                            raw_pk = getattr(ext, "PageKind", None)
                            raw_blocks = getattr(ext, "BlocksJson", None)
                            extractions_by_page[ext.BookPageId] = (
                                raw_pk.strip()
                                if isinstance(raw_pk, str) and raw_pk.strip()
                                else None,
                                raw_blocks if isinstance(raw_blocks, list) else None,
                            )
        except Exception:
            extractions_by_page = {}

        snapshots: list[dict[str, Any]] = []
        for page_orm, rev_orm in page_pairs:
            text_content = (rev_orm.VerifiedText or "").strip()
            rev_words = words_by_rev.get(rev_orm.Id, [])

            processing_meta = (
                dict(rev_orm.ProcessingMeta)
                if isinstance(rev_orm.ProcessingMeta, dict)
                else {}
            )
            page_width = max(1, int(page_orm.Width or 1000))
            page_height = max(1, int(page_orm.Height or 1400))

            source_path = processing_meta.get("source_image_path")
            source_w = processing_meta.get("source_image_width")
            source_h = processing_meta.get("source_image_height")
            has_source_snapshot = any(
                k in processing_meta
                for k in ("source_image_path", "source_image_width", "source_image_height")
            )
            image_path: str | None = None
            if (
                isinstance(source_path, str)
                and source_path.strip()
                and type(source_w) is int
                and type(source_h) is int
                and source_w > 0
                and source_h > 0
            ):
                image_path = source_path.strip()
                page_width = source_w
                page_height = source_h
            elif (
                not has_source_snapshot
                and page_orm.CurrentVerifiedRevisionId == rev_orm.Id
                and isinstance(page_orm.ImagePath, str)
                and page_orm.ImagePath.strip()
            ):
                image_path = page_orm.ImagePath.strip()

            ill_id = illustrations_by_page.get(page_orm.Id)
            ext_kind, ext_blocks = extractions_by_page.get(
                page_orm.Id, (None, None)
            )

            tts_audio_url = resolve_verified_catalog_tts_url(
                is_public_catalog=not book_is_priv,
                is_verified=True,
                text=text_content,
                processing_meta=processing_meta,
            )
            tts_word_timings: list[ReadingPageWordTimingDTO] | None = None
            tts_voice_id: str | None = None
            tts_cached_speed: float | None = None
            if tts_audio_url and not book_is_priv:
                catalog_tts_meta = processing_meta.get("catalog_tts")
                raw_timings = None
                expected_speed = 1.0
                if isinstance(catalog_tts_meta, dict):
                    mv = catalog_tts_meta.get("voice_id")
                    if isinstance(mv, str) and mv.strip():
                        tts_voice_id = mv.strip()
                    ms = catalog_tts_meta.get("speed")
                    if isinstance(ms, (int, float)) and math.isfinite(float(ms)) and float(ms) > 0:
                        tts_cached_speed = round(float(ms), 2)
                        expected_speed = tts_cached_speed
                    if isinstance(catalog_tts_meta.get("word_timings"), list):
                        raw_timings = catalog_tts_meta.get("word_timings")

                if isinstance(raw_timings, list) and len(raw_timings) == len(rev_words):
                    parsed_timings: list[ReadingPageWordTimingDTO] = []
                    valid_timings = True
                    for idx, item in enumerate(raw_timings):
                        if not isinstance(item, dict) or "id" in item:
                            valid_timings = False
                            break
                        try:
                            s_val = float(item.get("start", -1.0))
                            e_val = float(item.get("end", -1.0))
                        except (TypeError, ValueError):
                            valid_timings = False
                            break
                        if not (math.isfinite(s_val) and math.isfinite(e_val)) or s_val < 0 or e_val < s_val:
                            valid_timings = False
                            break
                        parsed_timings.append(
                            ReadingPageWordTimingDTO(
                                index=idx,
                                start=round(s_val, 3),
                                end=round(e_val, 3),
                            )
                        )
                    if valid_timings and parsed_timings:
                        tts_word_timings = parsed_timings
                        tts_voice_id = tts_voice_id or get_catalog_tts_default_voice_id()
                        tts_cached_speed = tts_cached_speed or expected_speed

            snapshots.append(
                {
                    "page_id": page_orm.Id,
                    "page_revision_id": rev_orm.Id,
                    "page_number": int(page_orm.PageNumber),
                    "width": page_width,
                    "height": page_height,
                    "image_path": image_path,
                    "ill_id": ill_id,
                    "illustration_text_free": ill_id is not None,
                    "page_kind": ext_kind,
                    "blocks_json": ext_blocks,
                    "processing_meta": processing_meta,
                    "text": text_content,
                    "words": rev_words,
                    "tts_audio_url": tts_audio_url,
                    "tts_word_timings": tts_word_timings,
                    "tts_voice_id": tts_voice_id,
                    "tts_cached_speed": tts_cached_speed,
                }
            )

        await self._release_db()

        if not snapshots:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "CONTENT_NOT_READY",
                    "message": "Sách chưa có dữ liệu từ vựng đã xác minh để đọc ngoại tuyến.",
                },
            )

        pages_dto: list[ReadingPageDTO] = []
        for snap in snapshots:
            image_url = (
                reviewed_page_image_url(book_id, snap["page_id"], snap["page_revision_id"], base_url=base_url)
                if snap["image_path"] else None
            )
            ill_id = snap["ill_id"]
            illustration_url = (
                f"/studio/assets/{ill_id}/media" if ill_id is not None else None
            )
            pmeta = snap["processing_meta"]

            para_lines = _line_indices(pmeta, "paragraph_start_line_indices")
            indented_lines = _line_indices(pmeta, "indented_line_indices")
            words = snap["words"]
            duet_segments = build_duet_segments_for_page(
                words,
                page_kind=snap["page_kind"],
                blocks_json=snap["blocks_json"],
                paragraph_start_line_indices=para_lines,
            )

            pages_dto.append(
                ReadingPageDTO(
                    page_id=snap["page_id"],
                    page_revision_id=snap["page_revision_id"],
                    page_number=snap["page_number"],
                    confidence=None,
                    width=snap["width"],
                    height=snap["height"],
                    image_url=image_url,
                    tts_audio_url=snap["tts_audio_url"],
                    tts_word_timings=snap["tts_word_timings"],
                    tts_voice_id=snap["tts_voice_id"],
                    tts_cached_speed=snap["tts_cached_speed"],
                    image_overlay_safe=has_verified_geometry(
                        pmeta.get("word_box_geometry"),
                        [w.model_dump() for w in words],
                        snap["width"],
                        snap["height"],
                    ),
                    illustration_url=illustration_url,
                    illustration_text_free=snap["illustration_text_free"],
                    page_kind=snap["page_kind"],
                    duet_segments=duet_segments,
                    text=snap["text"],
                    words=words,
                    paragraph_start_line_indices=para_lines,
                    indented_line_indices=indented_lines,
                )
            )

        return pack_response(pages_dto)

    # Khi nhận lại một phiên đã lưu, kiểm tra bé và sách rồi trả số trang, báo cáo và sự
    # kiện thực tế của lần lưu trước.
    async def _build_replay_response(
        self, existing: ReadingSession, payload: OfflineReadingSyncRequest
    ) -> OfflineReadingSyncResponse:
        if existing.ChildId != payload.child_id or existing.BookId != payload.book_id:
            raise HTTPException(
                status_code=409,
                detail="client_sync_id already bound to a different child or book.",
            )
        pages_count = int(
            (
                await self.db.scalar(
                    select(func.count(ReadingSessionPage.Id)).where(
                        ReadingSessionPage.SessionId == existing.Id
                    )
                )
            )
            or 0
        )
        reports_count = int(
            (
                await self.db.scalar(
                    select(func.count(ReadingComparisonReport.Id)).where(
                        ReadingComparisonReport.SessionId == existing.Id
                    )
                )
            )
            or 0
        )
        events_count = int(
            (
                await self.db.scalar(
                    select(func.count(ReadingEvent.Id)).where(
                        ReadingEvent.SessionId == existing.Id
                    )
                )
            )
            or 0
        )
        skipped_raw = (
            existing.ClientMeta.get("skipped_page_ids", [])
            if isinstance(existing.ClientMeta, dict)
            else []
        )
        skipped_ids: list[UUID] = []
        if isinstance(skipped_raw, list):
            for raw_id in skipped_raw:
                try:
                    skipped_ids.append(UUID(str(raw_id)))
                except (TypeError, ValueError):
                    continue
        return OfflineReadingSyncResponse(
            session_id=existing.Id,
            idempotent_replay=True,
            synced_pages_count=pages_count,
            synced_reports_count=reports_count,
            synced_events_count=events_count,
            skipped_page_ids=skipped_ids,
        )

    async def sync_offline_session(
        self, actor_id: UUID, payload: OfflineReadingSyncRequest
    ) -> OfflineReadingSyncResponse:
        await self._require_parent_role(actor_id)

        owned_child = await self.db.scalar(
            select(ChildProfile.Id).where(
                ChildProfile.Id == payload.child_id,
                ChildProfile.ParentId == actor_id,
            )
        )
        if owned_child is None:
            raise HTTPException(status_code=404, detail="Child profile not found")

        deterministic_session_id = derive_offline_sync_session_id(
            actor_id, payload.child_id, payload.client_sync_id
        )

        # Mã phiên được tính từ phụ huynh, hồ sơ bé và mã đồng bộ. Gửi lại nguyên phiên sau
        # khi mất kết nối vẫn tìm được kết quả cũ.
        existing = await self.db.scalar(
            select(ReadingSession).where(ReadingSession.Id == deterministic_session_id)
        )
        if existing is not None:
            return await self._build_replay_response(existing, payload)

        accessible_book = await self.db.scalar(
            select(Book.Id).where(
                Book.Id == payload.book_id,
                Book.IsDeleted.is_(False),
                or_(
                    Book.VisibilityScope == "CATALOG",
                    and_(
                        Book.VisibilityScope == "PARENT_PRIVATE",
                        Book.OwnerParentId == actor_id,
                    ),
                ),
            )
        )
        if accessible_book is None:
            raise HTTPException(status_code=404, detail="Resource not found")

        deduped_pages = []
        seen_page_ids: set[UUID] = set()
        for item in payload.pages:
            # Trong một gói, giữ lần xuất hiện đầu của mỗi mã trang để lần đánh dấu lặp không
            # làm tăng phạm vi đã đọc.
            if item.page_id in seen_page_ids:
                continue
            seen_page_ids.add(item.page_id)
            deduped_pages.append(item)

        supplied_page_ids = [item.page_id for item in deduped_pages]
        db_page_rows = (
            await self.db.execute(
                select(
                    BookPage.Id,
                    BookPage.PageNumber,
                    PageRevision.Id,
                    PageRevision.VerifiedText,
                )
                .join(PageRevision, PageRevision.PageId == BookPage.Id)
                .where(
                    BookPage.BookId == payload.book_id,
                    BookPage.Id.in_(supplied_page_ids),
                )
            )
        ).all()
        valid_revisions: dict[tuple[UUID, UUID], tuple[int, str]] = {
            (p_id, r_id): (int(p_num), str(v_text or ""))
            for p_id, p_num, r_id, v_text in db_page_rows
        }

        valid_page_inputs = []
        skipped_page_ids: list[UUID] = []
        # Tách các trang có phiên bản đã hết hiệu lực và trả danh sách bị bỏ qua. Nếu không
        # còn trang hợp lệ thì dừng trước khi tạo phiên.
        for item in deduped_pages:
            key = (item.page_id, item.page_revision_id)
            if key not in valid_revisions:
                skipped_page_ids.append(item.page_id)
                continue
            valid_page_inputs.append(item)

        # Bỏ qua được một số trang sai phiên bản. Nếu không còn trang nào dùng được thì dừng
        # trước khi tạo phiên rỗng.
        if not valid_page_inputs:
            raise HTTPException(
                status_code=409,
                detail="Không còn trang sách hợp lệ để đồng bộ phiên đọc ngoại tuyến.",
            )

        valid_rev_ids = list({item.page_revision_id for item in valid_page_inputs})
        word_rows = (
            await self.db.execute(
                select(
                    PageRevisionWord.PageRevisionId,
                    PageRevisionWord.Id,
                    PageRevisionWord.Text,
                )
                .where(PageRevisionWord.PageRevisionId.in_(valid_rev_ids))
                .order_by(PageRevisionWord.PageRevisionId, PageRevisionWord.WordIndex)
            )
        ).all()
        words_by_rev_id: dict[UUID, list[tuple[UUID, str]]] = defaultdict(list)
        valid_word_ids_by_rev: dict[UUID, set[UUID]] = defaultdict(set)
        for rev_id, w_id, w_text in word_rows:
            words_by_rev_id[rev_id].append((w_id, str(w_text or "")))
            valid_word_ids_by_rev[rev_id].add(w_id)

        # Release DB read transaction before CPU text alignment
        await self._release_db()

        prepared_reports: list[dict[str, Any]] = []
        for item in valid_page_inputs:
            raw_transcript = unicodedata.normalize(
                "NFC", str(item.transcript or "")
            ).strip()
            # Trang luyện bằng thao tác chạm vẫn có thể có tiến độ. Chỉ lập báo cáo so khớp khi
            # có cả lời đọc và văn bản gốc.
            if not raw_transcript:
                continue
            _, verified_text = valid_revisions[(item.page_id, item.page_revision_id)]
            ref_text = unicodedata.normalize(
                "NFC",
                verified_text.strip()
                or " ".join(t for _, t in words_by_rev_id.get(item.page_revision_id, [])),
            ).strip()
            if not ref_text:
                continue
            aligned = await asyncio.to_thread(align_text, ref_text, raw_transcript)
            summary = await asyncio.to_thread(
                summarize_alignment,
                aligned["alignment"],
                words=None,
                threshold=1.0,
            )
            prepared_reports.append(
                {
                    "id": uuid5(
                        deterministic_session_id,
                        f"report:{item.page_id}:{item.page_revision_id}",
                    ),
                    "page_id": item.page_id,
                    "page_revision_id": item.page_revision_id,
                    "transcript": raw_transcript,
                    "distance": int(aligned["distance"]),
                    "alignment": aligned["alignment"],
                    "summary": summary,
                }
            )

        now_utc = datetime.now(timezone.utc)
        started_at = (
            payload.started_at
            if payload.started_at.tzinfo is not None
            else payload.started_at.replace(tzinfo=timezone.utc)
        )
        ended_at_raw = payload.ended_at or now_utc
        ended_at = (
            ended_at_raw
            if ended_at_raw.tzinfo is not None
            else ended_at_raw.replace(tzinfo=timezone.utc)
        )
        if ended_at < started_at:
            ended_at = started_at

        first_item = valid_page_inputs[0]
        last_item = valid_page_inputs[-1]

        # Giữ thời điểm đọc gốc và danh sách trang bị bỏ qua trong phiên ngoại tuyến đã hoàn
        # tất để phụ huynh có thể xem lại.
        session_row = ReadingSession(
            Id=deterministic_session_id,
            ChildId=payload.child_id,
            BookId=payload.book_id,
            SelectedPageId=first_item.page_id,
            SelectedPageRevisionId=first_item.page_revision_id,
            StartPageId=first_item.page_id,
            EndPageId=last_item.page_id,
            CurrentPageId=last_item.page_id,
            State="COMPLETED",
            Mode="offline_pack",
            ClientMeta={
                "offline_sync": True,
                "client_sync_id": payload.client_sync_id,
                "skipped_page_ids": [str(pid) for pid in skipped_page_ids],
            },
            StartedAt=started_at,
            EndedAt=ended_at,
        )

        valid_keys = {(i.page_id, i.page_revision_id) for i in valid_page_inputs}
        session_page_rows: list[ReadingSessionPage] = []
        for order_idx, item in enumerate(valid_page_inputs):
            page_num, _ = valid_revisions[(item.page_id, item.page_revision_id)]
            p_start = item.started_at or started_at
            if p_start.tzinfo is None:
                p_start = p_start.replace(tzinfo=timezone.utc)
            p_end = (item.completed_at or ended_at) if item.completed else None
            if p_end is not None and p_end.tzinfo is None:
                p_end = p_end.replace(tzinfo=timezone.utc)
            session_page_rows.append(
                ReadingSessionPage(
                    Id=uuid5(deterministic_session_id, f"sp:{order_idx}:{item.page_id}"),
                    SessionId=deterministic_session_id,
                    PageId=item.page_id,
                    PageRevisionId=item.page_revision_id,
                    PageNumber=max(1, page_num),
                    PageOrder=order_idx,
                    Status="COMPLETED" if item.completed else "IN_PROGRESS",
                    StartedAt=p_start,
                    CompletedAt=p_end,
                )
            )

        event_rows: list[ReadingEvent] = []
        for ev_idx, ev in enumerate(payload.events):
            if (ev.page_id, ev.page_revision_id) not in valid_keys:
                continue
            word_id = (
                ev.word_id
                if ev.word_id is not None
                and ev.word_id in valid_word_ids_by_rev.get(ev.page_revision_id, set())
                else None
            )
            event_rows.append(
                ReadingEvent(
                    Id=uuid5(deterministic_session_id, f"ev:{ev_idx}"),
                    SessionId=deterministic_session_id,
                    PageId=ev.page_id,
                    PageRevisionId=ev.page_revision_id,
                    WordId=word_id,
                    Type=ev.type,
                    StartMs=ev.start_ms,
                    EndMs=ev.end_ms,
                    Confidence=ev.confidence,
                    Status=ev.status,
                    Metadata=dict(ev.metadata or {}),
                )
            )

        report_rows = [
            ReadingComparisonReport(
                Id=rep["id"],
                SessionId=deterministic_session_id,
                PageId=rep["page_id"],
                PageRevisionId=rep["page_revision_id"],
                Transcript=rep["transcript"],
                Distance=rep["distance"],
                Alignment=rep["alignment"],
                Summary=rep["summary"],
            )
            for rep in prepared_reports
        ]

        try:
            self.db.add(session_row)
            await self.db.flush()
            for sp_row in session_page_rows:
                self.db.add(sp_row)
            for rep_row in report_rows:
                self.db.add(rep_row)
            for ev_row in event_rows:
                self.db.add(ev_row)
            await self.db.flush()

            if prepared_reports and callable(getattr(self.db, "begin_nested", None)):
                try:
                    from app.services.reading_skill_evidence import (
                        emit_reading_comparison_skill_evidence,
                    )

                    comp_repo = ReadingComparisonRepository(self.db)
                    for rep in prepared_reports:
                        async with self.db.begin_nested():
                            await emit_reading_comparison_skill_evidence(
                                comp_repo,
                                child_id=payload.child_id,
                                parent_id=actor_id,
                                report_id=rep["id"],
                                alignment=rep["alignment"],
                                summary=rep["summary"],
                            )
                except Exception as exc:
                    logger.debug("offline_sync_skill_evidence_skipped: %s", type(exc).__name__)

            await self.db.commit()
        except IntegrityError:
            await self._release_db()
            # Hai yêu cầu có thể cùng thấy phiên chưa tồn tại. Sau lỗi trùng khóa, chỉ trả
            # thành công nếu tìm lại được phiên đã ghi.
            raced = await self.db.scalar(
                select(ReadingSession).where(
                    ReadingSession.Id == deterministic_session_id
                )
            )
            if raced is not None:
                return await self._build_replay_response(raced, payload)
            raise

        return OfflineReadingSyncResponse(
            session_id=deterministic_session_id,
            idempotent_replay=False,
            synced_pages_count=len(session_page_rows),
            synced_reports_count=len(report_rows),
            synced_events_count=len(event_rows),
            skipped_page_ids=skipped_page_ids,
        )
