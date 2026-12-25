"""Family Personal Storyweaver — Co-Created Decodable Vietnamese Mini-Books.

Creates a real, immediately readable 3–4 page `PARENT_PRIVATE` book for a
parent's family shelf (`/my-books`), weaving due difficult words and child
grade-specific writing instructions while keeping all AI, child-safety, and image
storage calls strictly outside PostgreSQL transactions.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import re
import time
import unicodedata
from datetime import datetime, time as day_time, timedelta, timezone
from io import BytesIO
from typing import Any, Callable
from uuid import UUID, uuid4

import httpx
from fastapi import HTTPException, status
from PIL import Image, ImageDraw
from sqlalchemy.ext.asyncio import AsyncSession

from app.database.config import SUPABASE_ADMIN_KEY, SUPABASE_PRIVATE_BOOKS_BUCKET
from app.models import Book, BookPage, PageRevision, PageRevisionWord
from app.repositories.adaptive_learning_repository import AdaptiveLearningRepository
from app.repositories.child_progress_repository import ChildProgressRepository
from app.repositories.parent_private_book_repository import ParentPrivateBookRepository
from app.schemas.parent_private_book import (
    ParentStoryweaverDraft,
    ParentStoryweaverPreviewResponse,
    ParentStoryweaverRequest,
    ParentStoryweaverResponse,
)
from app.services.adaptive_learning_service import compute_spaced_difficult_words
from app.services.book_quality_analyzer import analyse_verified_text
from app.services.book_style_bible import analyze_book_style_deterministic
from app.services.child_progress.metrics import VIETNAM_TZ, compute_window, top_difficult_words
from app.services.cloud_ai_defaults import read_secret_env
from app.services.ocr_ai.config import OcrCorrectionConfig
from app.services.ocr_ai.page_review import book_context
from app.services.ocr_ai.story_review import review_story_pages
from app.services.reviewed_reading_words import require_reviewed_words
from app.services.storyweaver_content import StoryBrief, practice_words_used, unsafe_story_text
from app.services.storyweaver_generation import generate_story, storyweaver_config
from app.services.ocr_inference_job_service import (
    align_edited_text_to_words,
    compute_candidate_hash,
    normalize_word,
)
from app.services.parent_private_book_service import (
    MODERATION_ACTIVE,
    VISIBILITY_PARENT_PRIVATE,
    ParentPrivateBookService,
    _coerce_word_bounding_box,
)
from app.services.storage_service import delete_object, upload_object

logger = logging.getLogger(__name__)
HTTP_422 = getattr(status, "HTTP_422_UNPROCESSABLE_CONTENT", 422)

_PAGE_WIDTH = 960
_PAGE_HEIGHT = 1280
_AUTHOR = "Gia đình & Trạm Sáng Tạo ViRead"


def _render_storyweaver_page_webp(page_number: int, total_pages: int) -> bytes:
    """Render a lightweight warm cream storybook page card (~6-10 KB WebP)."""
    img = Image.new("RGB", (_PAGE_WIDTH, _PAGE_HEIGHT), (253, 250, 243))
    draw = ImageDraw.Draw(img)
    # Double ornamental teal & amber border
    draw.rectangle((36, 36, _PAGE_WIDTH - 36, _PAGE_HEIGHT - 36), outline=(15, 118, 110), width=4)
    draw.rectangle((52, 52, _PAGE_WIDTH - 52, _PAGE_HEIGHT - 52), outline=(217, 119, 6), width=2)
    # Soft header banner bar
    draw.rectangle((80, 84, _PAGE_WIDTH - 80, 148), fill=(236, 253, 245))
    # Subtle ruled reading guide lines
    for y in range(260, _PAGE_HEIGHT - 160, 110):
        draw.line((100, y, _PAGE_WIDTH - 100, y), fill=(231, 226, 214), width=2)
    # Progress dots at bottom
    dot_spacing = 28
    start_x = (_PAGE_WIDTH - (total_pages - 1) * dot_spacing) // 2
    for idx in range(total_pages):
        cx = start_x + idx * dot_spacing
        cy = _PAGE_HEIGHT - 92
        fill = (15, 118, 110) if (idx + 1) == page_number else (209, 213, 219)
        draw.ellipse((cx - 8, cy - 8, cx + 8, cy + 8), fill=fill)

    buf = BytesIO()
    img.save(buf, format="WEBP", quality=80)
    return buf.getvalue()


class FamilyStoryweaverService:
    """Orchestrates child-safe grade-matched mini-book creation for `/my-books`."""

    def __init__(
        self,
        db: AsyncSession,
        *,
        upload_fn: Callable[..., Any] = upload_object,
        delete_fn: Callable[..., Any] = delete_object,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.db = db
        self._upload_fn = upload_fn
        self._delete_fn = delete_fn
        self._transport = transport

    async def _collect_due_words(self, child_id: UUID) -> list[str]:
        adaptive_repo = AdaptiveLearningRepository(self.db)
        word_attempts = await adaptive_repo.list_difficult_word_attempts(
            child_id, window_days=90
        )
        spaced = compute_spaced_difficult_words(word_attempts, limit=4)
        chosen: list[str] = []
        seen: set[str] = set()
        for item in spaced:
            norm = unicodedata.normalize("NFC", item.display_text.strip())
            key = norm.lower()
            if norm and key not in seen:
                seen.add(key)
                chosen.append(norm)
            if len(chosen) >= 3:
                break

        if len(chosen) < 2:
            today = datetime.now(VIETNAM_TZ).date()
            since_dt = datetime.combine(
                today - timedelta(days=59), day_time.min, tzinfo=VIETNAM_TZ
            )
            progress_repo = ChildProgressRepository(self.db)
            sessions = await progress_repo.sessions(child_id, since_dt)
            reports = await progress_repo.reports(child_id, since_dt)
            retries = await progress_repo.word_retries(child_id, since_dt)
            answers = await progress_repo.answers(child_id, since_dt)
            window = compute_window(
                start=today - timedelta(days=59),
                end=today,
                sessions=sessions,
                reports=reports,
                retries=retries,
                answers=answers,
            )
            for stat in top_difficult_words(window, limit=4):
                w = unicodedata.normalize("NFC", str(stat.get("word") or "").strip())
                key = w.lower()
                if w and key not in seen:
                    seen.add(key)
                    chosen.append(w)
                if len(chosen) >= 3:
                    break

        return chosen[:3]

    async def _prepare_story(
        self, actor_id: UUID, payload: ParentStoryweaverRequest, *, generating: bool
    ) -> tuple[int, tuple[str, ...], OcrCorrectionConfig | None]:
        """Authorize every preview/save and release read locks before any AI call."""
        try:
            if await ParentPrivateBookRepository(self.db).role(actor_id) != "parent":
                raise HTTPException(status_code=403, detail="Chỉ phụ huynh mới được tạo truyện.")
            inputs = (payload.theme, payload.title, *payload.custom_words)
            if any(unsafe_story_text(text) or analyse_verified_text(text) for text in inputs if text):
                raise HTTPException(status_code=HTTP_422, detail="UNSAFE_STORY_PROMPT")

            grade = payload.target_grade or 1
            config = storyweaver_config() if generating else None
            words = {word.casefold(): word for word in payload.custom_words}
            if payload.child_id is not None:
                child = await ChildProgressRepository(self.db).owned_child(payload.child_id, actor_id)
                if child is None:
                    raise HTTPException(status_code=404, detail="Resource not found")
                grade = payload.target_grade or max(1, min(5, int(child.Grade or 1)))
                # Only a local model may use words derived from reading history.
                # Cloud prompts are restricted to fields typed/selected by the parent.
                if config and config.local_enabled and not config.cloud_enabled and len(words) < 6:
                    try:
                        due_words = await self._collect_due_words(payload.child_id)
                    except Exception:
                        logger.info("Storyweaver practice suggestions unavailable")
                        due_words = []
                    for candidate in due_words:
                        word = " ".join(unicodedata.normalize("NFC", candidate).split())
                        if (len(word) <= 40 and re.fullmatch(r"[^\W\d_]+(?:[ -][^\W\d_]+){0,4}", word)
                                and not unsafe_story_text(word)):
                            words.setdefault(word.casefold(), word)
                        if len(words) >= 6:
                            break
            return grade, tuple(words.values()), config
        finally:
            await self.db.rollback()

    @staticmethod
    def _signature(
        actor_id: UUID, payload: ParentStoryweaverRequest, grade: int, fields: dict[str, Any],
    ) -> str:
        key = read_secret_env("VIREAD_STORYWEAVER_SIGNING_SECRET") or SUPABASE_ADMIN_KEY
        if not key:
            raise HTTPException(status_code=503, detail="STORYWEAVER_UNAVAILABLE")
        body = json.dumps({
            "actor": str(actor_id), "grade": grade,
            "request": payload.model_dump(mode="json", exclude={"draft"}), "draft": fields,
        }, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
        return hmac.new(key.encode(), b"viread-storyweaver-preview-v1\0" + body, hashlib.sha256).hexdigest()

    def _verify_draft(
        self, actor_id: UUID, payload: ParentStoryweaverRequest, grade: int, draft: ParentStoryweaverDraft,
    ) -> None:
        expected = self._signature(
            actor_id, payload, grade, draft.model_dump(mode="json", exclude={"signature"})
        )
        if not hmac.compare_digest(draft.signature, expected) or draft.expires_at <= int(time.time()):
            raise HTTPException(status_code=409, detail="STORYWEAVER_DRAFT_INVALID")

    async def _write_story(
        self, payload: ParentStoryweaverRequest, grade: int, words: tuple[str, ...], config: OcrCorrectionConfig,
    ) -> tuple[str, list[str]]:
        brief = StoryBrief(
            theme=payload.theme, title=payload.title or None, grade=grade,
            page_count=payload.page_count, style_mode=payload.style_mode, words=words,
        )
        return await generate_story(
            brief, config=config, previous_pages=payload.draft.pages if payload.draft else None,
            transport=self._transport,
        )

    async def preview_storyweaver_book(
        self, actor_id: UUID, payload: ParentStoryweaverRequest,
    ) -> ParentStoryweaverPreviewResponse:
        grade, words, config = await self._prepare_story(actor_id, payload, generating=True)
        assert config is not None
        if payload.draft:
            self._verify_draft(actor_id, payload, grade, payload.draft)
        title, pages = await self._write_story(payload, grade, words, config)
        fields = {
            "draft_id": str(uuid4()), "title": title, "pages": pages,
            "target_words_used": practice_words_used(words, pages),
            "expires_at": int(time.time()) + 1800,
        }
        draft = ParentStoryweaverDraft(
            **fields, signature=self._signature(actor_id, payload, grade, fields)
        )
        return ParentStoryweaverPreviewResponse(draft=draft)

    async def create_storyweaver_book(
        self,
        actor_id: UUID,
        payload: ParentStoryweaverRequest,
        *,
        base_url: str | None = None,
    ) -> ParentStoryweaverResponse:
        started = time.perf_counter()
        draft = payload.draft
        resolved_grade, words, config = await self._prepare_story(actor_id, payload, generating=draft is None)
        if draft is not None:
            self._verify_draft(actor_id, payload, resolved_grade, draft)
            final_title, story_pages = draft.title, draft.pages
            used_words = draft.target_words_used
            book_id = draft.draft_id
            # A retry after a lost response must not create another copy on the shelf.
            existing = await ParentPrivateBookRepository(self.db).get_owned_private_book(book_id, actor_id)
            await self.db.rollback()
            if existing is not None:
                return await self._book_response(actor_id, book_id, base_url, used_words)
        else:
            # Preserve the original one-request API for clients without a preview step.
            assert config is not None
            final_title, story_pages = await self._write_story(payload, resolved_grade, words, config)
            used_words = practice_words_used(words, story_pages)
            book_id = uuid4()
        page_specs: list[tuple[UUID, int, str, str, str]] = []
        uploaded_paths: list[str] = []

        # The signed text preview cannot authorize a book until its actual
        # generated images and every page of the final story have been checked.
        render_started = time.perf_counter()
        images = await asyncio.gather(*(
            asyncio.to_thread(_render_storyweaver_page_webp, idx, len(story_pages))
            for idx in range(1, len(story_pages) + 1)
        ))
        render_ms = int((time.perf_counter() - render_started) * 1000)
        review_started = time.perf_counter()
        reviews = await review_story_pages(
            source="storyweaver", context=book_context(final_title, _AUTHOR),
            pages=list(zip(story_pages, images, strict=True)),
            config=storyweaver_config(writing=False), transport=self._transport,
        )

        review_ms = int((time.perf_counter() - review_started) * 1000)

        async def _upload_page(
            idx: int, page_text: str, img_bytes: bytes,
        ) -> tuple[UUID, int, str, str, str]:
            page_id = uuid4()
            permanent_path = f"private-books/{actor_id}/{book_id}/pages/{page_id}/rev-1.webp"
            img_sha = hashlib.sha256(img_bytes).hexdigest()
            await asyncio.to_thread(
                self._upload_fn,
                permanent_path,
                img_bytes,
                "image/webp",
                bucket_name=SUPABASE_PRIVATE_BOOKS_BUCKET,
                upsert=False,
            )
            uploaded_paths.append(permanent_path)
            return (page_id, idx, page_text, permanent_path, img_sha)

        upload_started = time.perf_counter()
        try:
            upload_results = await asyncio.gather(
                *(
                    _upload_page(idx, page_text, images[idx - 1])
                    for idx, page_text in enumerate(story_pages, start=1)
                ),
                return_exceptions=True,
            )
            for res in upload_results:
                if isinstance(res, BaseException):
                    raise res
                page_specs.append(res)

            # ------------------------------------------------------------------
            # Phase 3: Atomic PostgreSQL commit (Book + BookPage + PageRevision + Words)
            # ------------------------------------------------------------------
            upload_ms = int((time.perf_counter() - upload_started) * 1000)
            commit_started = time.perf_counter()
            repo = ParentPrivateBookRepository(self.db)
            if not await repo.story_images_clear([spec[-1] for spec in page_specs]):
                raise HTTPException(status_code=HTTP_422, detail="STORYWEAVER_REVIEW_REQUIRED")
            now = datetime.now(timezone.utc)
            book = Book(
                Id=book_id,
                Name=final_title[:250],
                Title=final_title,
                Author=_AUTHOR,
                MinGrade=resolved_grade,
                MaxGrade=resolved_grade,
                ExpectedPageCount=len(page_specs),
                LifecycleStatus="ACTIVE",
                CreatedBy=actor_id,
                VisibilityScope=VISIBILITY_PARENT_PRIVATE,
                OwnerParentId=actor_id,
                ModerationStatus=MODERATION_ACTIVE,
                SourceDeclaration=f"[SELF_AUTHORED] Trạm Sáng Tạo Sách Mỏng Gia Đình ({payload.style_mode})",
                CreatedAt=now,
            )
            await repo.create_private_book(book)

            committed_revisions: list[tuple[UUID, UUID, int, str, list[dict[str, Any]], str]] = []
            for page_id, page_num, page_text, permanent_path, img_sha in page_specs:
                raw_words = align_edited_text_to_words(page_text, [])
                require_reviewed_words(page_text, ((i, word["text"]) for i, word in enumerate(raw_words)))
                cand_hash = compute_candidate_hash(
                    page_text, source_sha256=img_sha, is_image_only=False
                )
                page_row = BookPage(
                    Id=page_id,
                    BookId=book_id,
                    PageNumber=page_num,
                    ImagePath=permanent_path,
                    Width=_PAGE_WIDTH,
                    Height=_PAGE_HEIGHT,
                    ProcessingMeta={
                        "parent_private_book": True,
                        "storyweaver": True,
                        "style_mode": payload.style_mode,
                        "approval_mode": "STORYWEAVER_VERIFIED",
                        "snapshot_hash": cand_hash,
                    },
                    LifecycleStatus="ACTIVE",
                    CreatedAt=now,
                )
                revision_id = uuid4()
                revision_row = PageRevision(
                    Id=revision_id,
                    RevisionNo="1",
                    VerificationStatus="VERIFIED",
                    OriginalOcrText=page_text,
                    VerifiedText=page_text,
                    DraftText=page_text,
                    ContentHash=cand_hash,
                    ProcessingMeta={
                        "source_image_path": permanent_path,
                        "source_image_sha256": img_sha,
                        "page_review": reviews[page_num - 1],
                        "source_image_width": _PAGE_WIDTH,
                        "source_image_height": _PAGE_HEIGHT,
                        "storyweaver": True,
                        "style_mode": payload.style_mode,
                        "approval_mode": "STORYWEAVER_VERIFIED",
                    },
                    VerifiedBy=actor_id,
                    VerifiedAt=now,
                    CreatedAt=now,
                )
                word_rows = [
                    PageRevisionWord(
                        Id=uuid4(),
                        WordIndex=int(w_idx),
                        LineIndex=max(0, int(item.get("line_index", 0) or 0)),
                        Text=str(item["text"]),
                        NormalizedText=str(
                            item.get("normalized_text")
                            or normalize_word(str(item["text"]))
                            or str(item["text"]).lower()
                        ),
                        BoundingBox=_coerce_word_bounding_box(item, w_idx, len(raw_words)),
                        OCRConfidence=1.0,
                    )
                    for w_idx, item in enumerate(raw_words)
                ]
                await repo.create_committed_page(
                    page=page_row,
                    revision=revision_row,
                    words=word_rows,
                )
                committed_revisions.append(
                    (page_id, revision_id, page_num, page_text, raw_words, img_sha)
                )

            await repo.add_audit_log(
                actor_id=actor_id,
                action="parent_private_book.storyweaver_created",
                resource_type="book",
                resource_id=book_id,
                metadata={
                    "visibility_scope": VISIBILITY_PARENT_PRIVATE,
                    "style_mode": payload.style_mode,
                    "page_count": len(page_specs),
                    "generation_source": "AI",
                    "target_grade": resolved_grade,
                },
            )
            await repo.commit()
        except Exception:
            await self.db.rollback()
            for uploaded in uploaded_paths:
                try:
                    await asyncio.to_thread(
                        self._delete_fn,
                        uploaded,
                        bucket_name=SUPABASE_PRIVATE_BOOKS_BUCKET,
                    )
                except Exception:
                    pass
            raise

        commit_ms = int((time.perf_counter() - commit_started) * 1000)
        metadata_started = time.perf_counter()
        # Best-effort Studio V2 enrichment (BookStyleBible + PageOcrExtraction for Duet/Tutor)
        await self._persist_optional_v2_metadata(
            actor_id=actor_id,
            book_id=book_id,
            title=final_title,
            grade=resolved_grade,
            style_mode=payload.style_mode,
            committed_revisions=committed_revisions,
        )

        metadata_ms = int((time.perf_counter() - metadata_started) * 1000)
        response_started = time.perf_counter()
        response = await self._book_response(actor_id, book_id, base_url, used_words)
        finished = time.perf_counter()
        total_ms = int((finished - started) * 1000)
        if total_ms >= 1000:
            logger.info(
                "storyweaver_save_timing render_ms=%d review_ms=%d upload_ms=%d "
                "commit_ms=%d metadata_ms=%d response_ms=%d total_ms=%d",
                render_ms, review_ms, upload_ms, commit_ms, metadata_ms,
                int((finished - response_started) * 1000), total_ms,
            )
        return response

    async def _book_response(
        self, actor_id: UUID, book_id: UUID, base_url: str | None,
        used_words: list[str],
    ) -> ParentStoryweaverResponse:
        detail = await ParentPrivateBookService(self.db).get_book(actor_id, book_id, base_url=base_url)
        return ParentStoryweaverResponse(
            book_detail=detail, target_words_used=used_words, generation_source="AI",
        )

    async def _persist_optional_v2_metadata(
        self,
        *,
        actor_id: UUID,
        book_id: UUID,
        title: str,
        grade: int,
        style_mode: str,
        committed_revisions: list[tuple[UUID, UUID, int, str, list[dict[str, Any]], str]],
    ) -> None:
        if not callable(getattr(self.db, "begin_nested", None)):
            return
        try:
            from app.models.smart_book_studio import BookStyleBible, PageOcrExtraction

            page_kind = (
                "POEM"
                if style_mode == "POEM"
                else "COMIC"
                if style_mode == "DUET_DIALOGUE"
                else "TEXT_ONLY"
            )
            sample_texts = [p[3] for p in committed_revisions]
            combined_sample_text = "\n".join(sample_texts)
            combined_sha = hashlib.sha256(combined_sample_text.encode("utf-8")).hexdigest()
            bible = analyze_book_style_deterministic(
                title=title,
                author="Gia đình & Trạm Sáng Tạo ViRead",
                min_grade=grade,
                max_grade=grade,
                sample_texts=sample_texts,
            )
            now = datetime.now(timezone.utc)
            async with self.db.begin_nested():
                self.db.add(
                    BookStyleBible(
                        BookId=book_id,
                        OwnerId=actor_id,
                        ContextHash=compute_candidate_hash(
                            combined_sample_text,
                            source_sha256=combined_sha,
                            is_image_only=False,
                        )[:64],
                        BibleJson=bible.model_dump(mode="json"),
                        ProviderName="deterministic",
                        ModelId="storyweaver-v1",
                        UpdatedAt=now,
                    )
                )
                for page_id, revision_id, _, page_text, raw_words, img_sha in committed_revisions:
                    lines_by_idx: dict[int, list[int]] = {}
                    for w_idx, item in enumerate(raw_words):
                        li = max(0, int(item.get("line_index", 0) or 0))
                        lines_by_idx.setdefault(li, []).append(w_idx)
                    blocks: list[dict[str, Any]] = []
                    source_lines = page_text.splitlines()
                    for order_idx, (li, w_idxs) in enumerate(sorted(lines_by_idx.items())):
                        # Word alignment drops standalone punctuation, including the
                        # em dash that distinguishes dialogue lines from narration.
                        line_txt = source_lines[li] if li < len(source_lines) else " ".join(
                            str(raw_words[i]["text"]) for i in w_idxs
                        )
                        btype = (
                            "POEM_BODY"
                            if style_mode == "POEM"
                            else "DIALOGUE"
                            if line_txt.startswith("—") or line_txt.startswith("-")
                            else "STORY_BODY"
                        )
                        blocks.append(
                            {
                                "block_id": f"b-{order_idx}",
                                "raw_text": line_txt,
                                "display_text": line_txt,
                                "bbox": [0.08, 0.12 + order_idx * 0.15, 0.84, 0.1],
                                "reading_order": order_idx,
                                "column_index": 0,
                                "line_indices": [li],
                                "word_ids": [],
                                "source_word_indices": w_idxs,
                                "block_type": btype,
                                "decision": "KEEP",
                                "in_canonical": True,
                            }
                        )
                    self.db.add(
                        PageOcrExtraction(
                            Id=uuid4(),
                            BookId=book_id,
                            BookPageId=page_id,
                            PageRevisionId=revision_id,
                            OwnerId=actor_id,
                            SourceHash=compute_candidate_hash(
                                page_text,
                                source_sha256=img_sha,
                                is_image_only=False,
                            )[:64],
                            AlgorithmVersion="storyweaver-v1",
                            FilterMode="active",
                            PageKind=page_kind,
                            GeometryTransformJson={},
                            BlocksJson=blocks,
                            CanonicalText=page_text,
                            StatsJson={"kept_blocks": len(blocks)},
                            RequiresReview=False,
                            CreatedAt=now,
                            UpdatedAt=now,
                        )
                    )
            await self.db.commit()
        except Exception as exc:
            await self.db.rollback()
            logger.debug("Optional Studio V2 metadata skipped for Storyweaver book %s: %s", book_id, exc)
