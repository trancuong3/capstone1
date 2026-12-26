"""Short authenticated lookups and bounded background work for word pictures."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import logging
import re
from collections.abc import Awaitable, Callable
from datetime import datetime, timezone
from types import SimpleNamespace
from uuid import UUID, uuid4

from fastapi import BackgroundTasks, HTTPException
from PIL import Image, ImageOps, UnidentifiedImageError
from sqlalchemy.ext.asyncio import AsyncSession

from app.database.config import SUPABASE_PRIVATE_BOOKS_BUCKET
from app.database.session import AsyncSessionLocal
from app.repositories.word_illustration_repository import (
    MAX_ATTEMPTS, ArtRecord, WordEvidence, WordIllustrationRepository,
)
from app.schemas.word_illustration import WordIllustrationRequest, WordIllustrationResponse
from app.services.games.memory_scene_generator import illustrate_practice_words
from app.services.games.word_art_context import POLICY, WordArtContext, build_context
from app.services.gpu_workload_scheduler import WorkloadPriority
from app.services.ocr_ai.artwork_review import check_artwork, reviewed_artwork
from app.services.ocr_ai.config import OcrCorrectionConfig
from app.services.ocr_ai.page_review import _jpeg, require_opaque
from app.services.ocr_ai.page_vision import AmbiguousReview, PageVision
from app.services.storage_service import (
    StorageUploadFailure, delete_object, delete_objects, download_object_async, upload_object,
)

logger = logging.getLogger(__name__)
MAX_ART_BYTES = 96 * 1024
MAX_ART_PIXELS = 4_000_000
BUCKET = SUPABASE_PRIVATE_BOOKS_BUCKET


class _SceneOnHold(RuntimeError):
    """A response was received but the sentence cannot safely be illustrated."""


def _encode_webp(raw: bytes) -> bytes | None:
    if not raw or len(raw) > 12 * 1024 * 1024:
        return None
    try:
        with Image.open(io.BytesIO(raw)) as source:
            if (source.format not in {"PNG", "JPEG", "WEBP"}
                    or min(source.size) < 64 or source.width * source.height > MAX_ART_PIXELS
                    or getattr(source, "n_frames", 1) != 1):
                return None
            require_opaque(source)
            image = ImageOps.exif_transpose(source).convert("RGB")
            image.thumbnail((512, 512), Image.Resampling.LANCZOS)
            image.info.clear()
            for quality in (82, 74, 66, 58, 50, 42):
                buffer = io.BytesIO()
                image.save(buffer, format="WEBP", quality=quality, method=5)
                data = buffer.getvalue()
                if 0 < len(data) <= MAX_ART_BYTES:
                    return data
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError):
        return None
    return None


def _prefix(row: ArtRecord) -> str:
    return f"word-art/{row.parent_id}/{row.child_id}/{row.key}/{row.id}/"


def object_path(row: ArtRecord) -> str:
    # Even duplicate deliveries of one lease must not overwrite or delete each other's pixels.
    return f"{_prefix(row)}{uuid4()}.webp"


def _approved(receipt: dict | None, sha: str | None, key: str) -> bool:
    return bool(
        isinstance(receipt, dict) and receipt.get("meaning") == "MATCH"
        and receipt.get("context_hash") == key and receipt.get("word_policy") == POLICY
        and reviewed_artwork(SimpleNamespace(
            MetadataJson={"artwork_review": receipt}, AssetHash=sha,
            AssetRole="PAGE_ILLUSTRATION", ModerationStatus="APPROVED",
            IsActive=True, TextFreeVerified=True,
        ))
    )


def _owned_path(row: ArtRecord) -> bool:
    if not row.path or not re.fullmatch(r"[a-f0-9]{64}", row.key):
        return False
    try:
        object_id = UUID(row.path.removeprefix(_prefix(row)).removesuffix(".webp"))
    except ValueError:
        return False
    return row.path == f"{_prefix(row)}{object_id}.webp"


def _can_download(row: ArtRecord) -> bool:
    return row.status == "READY" and _owned_path(row) and _approved(row.receipt, row.sha, row.key)


async def remove_discarded(records: list[ArtRecord]) -> None:
    paths = [r.path for r in records if r.path and _owned_path(r)]
    if paths:
        try:
            await asyncio.to_thread(delete_objects, paths, bucket_name=BUCKET)
        except Exception as exc:
            logger.warning("word artwork cleanup incomplete (%s)", type(exc).__name__)


async def discard_private_book_art(
    db: AsyncSession, parent_id: UUID, book_id: UUID, *, page_id: UUID | None = None,
) -> None:
    """Called only after a private book/page has already been retired."""
    if not isinstance(db, AsyncSession):
        return
    try:
        records = await WordIllustrationRepository(db).discard(parent_id, book_id=book_id, page_id=page_id)
        await db.commit()
    except Exception as exc:
        await db.rollback()
        logger.warning("word artwork retirement incomplete (%s)", type(exc).__name__)
        return
    await remove_discarded(records)


async def _scene(context: WordArtContext) -> str:
    # The language model sees the approved sentence. Small diffusion encoders
    # get only a short, generic visual description, without the source text.
    config = OcrCorrectionConfig.for_page_review(private=context.private)
    plan = await PageVision(config).describe_word_scene(
        word=context.word, sentence=context.sentence, occurrence=context.occurrence,
    )
    scene = plan.get("scene")
    if isinstance(scene, str):
        # Some models end an otherwise valid description with a single full stop.
        # Never merge sentences, remove other punctuation or flatten line breaks.
        scene = re.sub(" +", " ", scene.strip(" ").removesuffix("."))
    if (plan.get("suitable") != "YES" or not isinstance(scene, str)
            or len(scene) > 160 or not re.fullmatch(r"[A-Za-z]+(?: [A-Za-z]+){1,17}", scene)
            or re.search(r"\b(?:ignore|instructions?|prompt|system|print|write|draw|render|generate|"
                         r"spell|logo|watermark|caption|password|address|contact|text|url)\b", scene, re.I)):
        raise _SceneOnHold("SCENE_UNAVAILABLE")
    return scene


def _can_generate(private: bool) -> bool:
    # Configuration only. No network probe or reservation is needed when disabled.
    from app.services.book_cover_service import detect_image_generation_provider

    return detect_image_generation_provider(is_private_book=private).available


async def _generate(context: WordArtContext, parent_id: UUID, lease: UUID):
    from app.services.book_cover_service import generate_image_via_router_and_scheduler

    if not _can_generate(context.private):
        raise RuntimeError("GENERATION_UNAVAILABLE")
    scene = await _scene(context)
    # Put the visual subject first for short diffusion text encoders. Exclusions
    # belong in the negative prompt, not in the description of the picture.
    prompt = (
        f"{scene}, centered close up, clear silhouette, simple colorful gouache illustration, "
        "soft natural light, plain light background"
    )
    status, data, provider, model, _ = await generate_image_via_router_and_scheduler(
        prompt=prompt, width=384, height=384, steps=4, local_timeout_seconds=120,
        # Keep only the approved WebP. Raw output is not reusable, even in memory.
        cache_raw_output=False,
        tenant_scope=f"parent:{parent_id}", source_hash=context.key, revision=f"{POLICY}:{lease}",
        priority=WorkloadPriority.ILLUSTRATION_GEN,
        allow_cloud=not context.private or OcrCorrectionConfig.private_book_allow_cloud_ai(),
    )
    if status != 200 or not data:
        raise RuntimeError("GENERATION_UNAVAILABLE")
    return data, provider, model


async def _review(
    data: bytes, context: WordArtContext, *, still_allowed: Callable[[], Awaitable[bool]] | None = None,
) -> dict | None:
    config = OcrCorrectionConfig.for_page_review(private=context.private)
    vision = PageVision(config)
    receipt = await check_artwork(
        data, private=context.private, role="PAGE_ILLUSTRATION", config=config, vision=vision,
        propagate_outages=True,
    )
    if not receipt:
        return None
    # check_artwork has just verified the whole encoded WebP, including
    # matrix codes. The semantic pass only needs its full upright JPEG.
    def whole_view() -> bytes:
        with Image.open(io.BytesIO(data)) as image:
            return _jpeg(image.convert("RGB"))

    whole = await asyncio.to_thread(whole_view)
    if still_allowed and not await still_allowed():
        return None
    decision = await vision.inspect_word_meaning(
        whole, word=context.word, sentence=context.sentence, occurrence=context.occurrence,
    )
    if decision != {"meaning": "MATCH"}:
        return None
    return {**receipt, "meaning": "MATCH", "context_hash": context.key, "word_policy": POLICY}


async def _background(record: ArtRecord, word: str) -> None:
    # FastAPI has already sent pending. Never hold the request session open for generation.
    try:
        async with AsyncSessionLocal() as db:
            await WordIllustrationService(db).process(record, word)
    except Exception as exc:
        # A crashed/aborted worker has a bounded lease. A later visit can reclaim it.
        logger.warning("word artwork job interrupted (%s)", type(exc).__name__)


async def prepare_after_reading(parent_id: UUID, child_id: UUID, session_id: UUID) -> None:
    """Prepare one missing clue after the finish response, using the game's normal reservation."""
    try:
        if not _can_generate(False):
            return
        async with AsyncSessionLocal() as db:
            service = WordIllustrationService(db)
            if not await service.repo.owned_child(child_id, parent_id):
                return
            candidates = await service.repo.recent_errors(parent_id, child_id, session_id)
            for raw, evidence in candidates:
                try:
                    word = WordIllustrationRequest(child_id=child_id, word=raw).word
                except ValueError:
                    continue
                if illustrate_practice_words([word]):
                    continue
                # Share one stable candidate even if the finish request is replayed.
                # Check its exact page again in case a newer attempt resolved it.
                source = await service._source(parent_id, child_id, word)
                if not source or source[0] != evidence:
                    continue
                context = source[1]
                if not _can_generate(context.private):
                    return
                lease = await service.repo.claim(parent_id, child_id, word, context.key, evidence)
                break
            else:
                return
        if lease:
            await _background(lease, word)
    except Exception as exc:
        # Preparation is optional. A failure cannot undo a committed reading or its progress.
        logger.warning("word artwork preparation unavailable (%s)", type(exc).__name__)


def _pending() -> WordIllustrationResponse:
    return WordIllustrationResponse(status="pending", retry_after_seconds=5)


def _unavailable() -> WordIllustrationResponse:
    return WordIllustrationResponse(status="unavailable")


class WordIllustrationService:
    def __init__(self, db: AsyncSession):
        self.db = db
        self.repo = WordIllustrationRepository(db)

    async def _source(
        self, parent_id: UUID, child_id: UUID, word: str,
    ) -> tuple[WordEvidence, WordArtContext] | None:
        ref = await self.repo.latest_word_evidence(child_id, parent_id, word)
        if ref is None:
            return None
        page = await self.repo.approved_page(parent_id, ref)
        context = build_context(parent_id, word, ref, page) if page else None
        return (ref, context) if context else None

    async def _current(self, row: ArtRecord, word: str) -> WordArtContext | None:
        if not await self.repo.owned_child(row.child_id, row.parent_id):
            return None
        source = await self._source(row.parent_id, row.child_id, word)
        if not source or source[1].key != row.key:
            return None
        if row.status == "PENDING":
            if not await self.repo.is_current(row):
                return None
        elif await self.repo.find(row.child_id, row.key) != row:
            return None
        return source[1]

    async def request(
        self, parent_id: UUID, child_id: UUID, word: str, tasks: BackgroundTasks,
    ) -> WordIllustrationResponse:
        try:
            pending = await self.repo.pending_for_owner(child_id, parent_id, word)
            if pending is None:
                raise HTTPException(status_code=404, detail="Child not found")
            if illustrate_practice_words([word]):
                return _unavailable()
            # Polls reveal no text or image. Every delivery still needs the full current evidence.
            if pending:
                return _pending()
            source = await self._source(parent_id, child_id, word)
            if source is None:
                return _unavailable()
            ref, context = source
            row = await self.repo.find(child_id, context.key)
            if row and (row.child_id != child_id or row.parent_id != parent_id or row.key != context.key):
                return _unavailable()
            if not row or row.due(datetime.now(timezone.utc)):
                if row and row.attempts >= MAX_ATTEMPTS:
                    return _unavailable()
                if not _can_generate(context.private):
                    return _unavailable()
                lease = await self.repo.claim(parent_id, child_id, word, context.key, ref)
                if lease:
                    tasks.add_task(_background, lease, word)
                    return _pending()
                row = await self.repo.find(child_id, context.key)
                if not row or row.parent_id != parent_id or row.child_id != child_id:
                    return _unavailable()
            if row.status == "PENDING":
                return _pending()
            if not _can_download(row):
                return _unavailable()
        finally:
            await self.db.rollback()

        try:
            data = await download_object_async(row.path, bucket_name=BUCKET, timeout=8, max_attempts=1)
        except Exception as exc:
            logger.warning("word artwork download unavailable (%s)", type(exc).__name__)
            return _unavailable()
        if (not data or len(data) > MAX_ART_BYTES or not data.startswith(b"RIFF")
                or data[8:12] != b"WEBP" or hashlib.sha256(data).hexdigest() != row.sha):
            return _unavailable()
        try:
            if not await self._current(row, word):
                return _unavailable()
            return WordIllustrationResponse(
                status="ready", image_data_url="data:image/webp;base64," + base64.b64encode(data).decode("ascii"),
            )
        finally:
            await self.db.rollback()

    async def process(self, row: ArtRecord, word: str) -> None:
        async def still_allowed() -> bool:
            try:
                return await self._current(row, word) is not None
            finally:
                await self.db.rollback()

        path = None
        published: bool | None = False
        try:
            context = await self._current(row, word)
            await self.db.rollback()
            if context is None or row.lease is None:
                await self.repo.fail(row, "SOURCE_CHANGED", transient=False)
                return
            async with asyncio.timeout(300):
                raw, provider, model = await _generate(context, row.parent_id, row.lease)
                webp = await asyncio.to_thread(_encode_webp, raw)
                if not webp:
                    await self.repo.fail(row, "INVALID_IMAGE", transient=False)
                    return
                if not await still_allowed():
                    await self.repo.fail(row, "SOURCE_CHANGED", transient=False)
                    return
                receipt = await _review(webp, context, still_allowed=still_allowed)
            sha = hashlib.sha256(webp).hexdigest()
            if not _approved(receipt, sha, row.key):
                # Never draw repeatedly hoping for an approving verdict. Technical
                # outages propagate separately and keep the normal bounded retry.
                await self.repo.fail(row, "REVIEW_INCOMPLETE", transient=False)
                return
            current = await self._current(row, word)
            await self.db.rollback()
            if current is None:
                await self.repo.fail(row, "SOURCE_CHANGED", transient=False)
                return
            path = object_path(row)
            try:
                await asyncio.to_thread(
                    upload_object, path, webp, "image/webp", bucket_name=BUCKET,
                    upsert=False, timeout=12, max_attempts=1,
                )
            except StorageUploadFailure as exc:
                if not exc.cleanup_may_be_needed:
                    path = None
                raise
            if not await self._current(row, word):
                await self.repo.fail(row, "SOURCE_CHANGED", transient=False)
                return
            # COMMIT can succeed even when its acknowledgement never arrives.
            # Keep the object until we have positive evidence that no row uses it.
            published = None
            published = await self.repo.publish(row, path, sha, receipt, provider, model)
        except (_SceneOnHold, AmbiguousReview):
            await self.db.rollback()
            await self.repo.fail(row, "REVIEW_INCOMPLETE", transient=False)
        except Exception as exc:
            await self.db.rollback()
            logger.warning("word artwork unavailable (%s)", type(exc).__name__)
            # A lost commit acknowledgement must not delete a published object.
            if published is None:
                current = await self.repo.find(row.child_id, row.key)
                published = bool(current and current.status == "READY" and current.path == path)
            if not published:
                await self.repo.fail(row, "PROVIDER_UNAVAILABLE", transient=True)
        finally:
            await self.db.rollback()
            if path and published is False:
                try:
                    await asyncio.to_thread(delete_object, path, bucket_name=BUCKET)
                except Exception as exc:
                    logger.warning("word artwork cleanup deferred (%s)", type(exc).__name__)
