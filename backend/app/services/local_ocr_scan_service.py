"""Parent-authorized local Vietnamese OCR page scanning service.

Runs exclusively on the local Windows/host OCR pipeline (`extract_text_and_boxes`)
with zero cloud OCR calls. Enforces image validation, EXIF auto-orientation,
per-owner idempotency, bounded timeout, and strict Child Safety catalog matching.
Never logs uploaded images or recognized Vietnamese text.
"""
from __future__ import annotations

import asyncio
import hashlib
import inspect
import logging
import math
import os
import sys
import threading
import time
import unicodedata
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from io import BytesIO
from typing import Any
from uuid import UUID, uuid4

from fastapi import HTTPException, UploadFile
from PIL import Image, ImageOps, UnidentifiedImageError
from starlette.concurrency import run_in_threadpool

from app.jobs.scan_page_review import (
    can_retry_parent_edit, decision_for, review_pending, save_decision, scan_snapshot, scan_text,
    schedule_scan_review,
)
from app.services.ocr_ai.page_review import (
    POLICY, PageDecision, book_context, current_review, review_page,
)
from app.services.document_rasterizer_service import limit_page_memory
from app.services.ocr_adjudication import accent_alternative
from app.services.ocr_executor import get_ocr_executor
from app.services.reviewed_reading_words import words_match_review
from app.services.source_image import require_static_upload

from app.database.config import SUPABASE_PRIVATE_BOOKS_BUCKET
from app.diagnostic_logging import log_diagnostic
from app.models import OcrInferenceJob
from app.repositories.local_ocr_scan_repository import LocalOcrScanRepository
from app.schemas.reading import (
    LocalOcrPageScanJobListRead,
    LocalOcrPageScanJobRead,
    LocalOcrPageScanRead,
    LocalOcrProvenanceRead,
    LocalOcrWordRead,
    ParentScanDraft,
    ReadingPageRead,
    ReadingPageWordRead,
)
from app.services import storage_service
from app.services.ocr_inference_job_service import (
    JOB_KIND_LOCAL_SCAN,
    PRIORITY_LOCAL_SCAN,
    OcrInferenceJobService,
    is_remote_ocr_mode,
    normalize_word,
    remote_sync_wait_timeout_seconds,
    scan_matches_upload,
)


class OcrEngineUnavailable(RuntimeError):
    """Lightweight placeholder matching app.services.ocr_engine.OcrEngineUnavailable."""


class OcrNoTextDetected(RuntimeError):
    """Lightweight placeholder matching app.services.ocr_engine.OcrNoTextDetected."""


def _is_ocr_exception(exc: BaseException, class_name: str) -> bool:
    return any(cls.__name__ == class_name for cls in type(exc).__mro__)


def extract_text_and_boxes(image_bytes: bytes):
    """Lazy proxy preserving unit-test patch targets without importing ocr_engine at startup."""
    from app.services import ocr_engine as _ocr_engine

    try:
        return _ocr_engine.extract_text_and_boxes(image_bytes)
    except _ocr_engine.OcrNoTextDetected as exc:
        raise OcrNoTextDetected(str(exc)) from exc
    except _ocr_engine.OcrEngineUnavailable as exc:
        raise OcrEngineUnavailable(str(exc)) from exc


async def _run_local_ocr_in_executor(clean_bytes: bytes) -> dict[str, Any]:
    """Run local OCR extraction inside the bounded single-worker OCR executor as a coroutine."""
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(
        get_ocr_executor(), extract_text_and_boxes, clean_bytes
    )

logger = logging.getLogger(__name__)

MAX_SCAN_IMAGE_BYTES = 12 * 1024 * 1024
MAX_SCAN_IMAGE_DIMENSION = 6000
ALLOWED_SCAN_FORMATS = {"JPEG", "PNG", "WEBP"}
DEFAULT_SCAN_TIMEOUT_SECONDS = 120.0
IDEMPOTENCY_TTL_SECONDS = 900.0
IDEMPOTENCY_MAX_ENTRIES = 128


@dataclass(frozen=True)
class _CachedScanEntry:
    image_sha256: str
    book_id: UUID | None
    child_id: UUID | None
    created_at: float
    response: LocalOcrPageScanRead
    receipt: dict[str, Any] | None


_idempotency_lock = threading.Lock()
_idempotency_cache: dict[tuple[UUID, UUID], _CachedScanEntry] = {}


def clear_local_ocr_scan_cache() -> None:
    """Test helper to reset bounded in-memory idempotency cache."""
    with _idempotency_lock:
        _idempotency_cache.clear()


def _prune_cache(now: float) -> None:
    expired = [
        key
        for key, entry in _idempotency_cache.items()
        if (now - entry.created_at) > IDEMPOTENCY_TTL_SECONDS
    ]
    for key in expired:
        _idempotency_cache.pop(key, None)
    while len(_idempotency_cache) > IDEMPOTENCY_MAX_ENTRIES:
        oldest_key = min(
            _idempotency_cache.items(), key=lambda item: item[1].created_at
        )[0]
        _idempotency_cache.pop(oldest_key, None)


def _safe_finite_float(value: object, default: float) -> float:
    if value is None or isinstance(value, bool):
        return default
    try:
        parsed = float(value)
    except (TypeError, ValueError, OverflowError):
        return default
    return parsed if math.isfinite(parsed) else default


def _safe_nonneg_int(value: object, default: int) -> int:
    if value is None or isinstance(value, bool):
        return default
    if isinstance(value, float):
        if not math.isfinite(value):
            return default
        return max(0, int(value))
    try:
        return max(0, int(value))
    except (TypeError, ValueError, OverflowError):
        return default


def _resolve_scan_timeout_seconds() -> float:
    raw = os.getenv("LOCAL_OCR_SCAN_TIMEOUT_SECONDS", str(DEFAULT_SCAN_TIMEOUT_SECONDS))
    parsed = _safe_finite_float(raw, DEFAULT_SCAN_TIMEOUT_SECONDS)
    return max(1.0, min(600.0, parsed))


def _clamp_bbox_coords(
    raw_x: float, raw_y: float, raw_w: float, raw_h: float
) -> tuple[float, float, float, float]:
    x = max(0.0, min(0.9999, raw_x))
    y = max(0.0, min(0.9999, raw_y))
    w = max(0.0001, min(1.0 - x, raw_w))
    h = max(0.0001, min(1.0 - y, raw_h))
    if x + w > 1.0:
        w = max(0.0001, math.floor((1.0 - x) * 1_000_000) / 1_000_000)
    if y + h > 1.0:
        h = max(0.0001, math.floor((1.0 - y) * 1_000_000) / 1_000_000)
    return (x, y, w, h)


def _normalize_bbox(raw_bbox: object) -> tuple[float, float, float, float]:
    if isinstance(raw_bbox, (list, tuple)) and len(raw_bbox) == 4:
        return _clamp_bbox_coords(
            _safe_finite_float(raw_bbox[0], 0.0),
            _safe_finite_float(raw_bbox[1], 0.0),
            _safe_finite_float(raw_bbox[2], 0.1),
            _safe_finite_float(raw_bbox[3], 0.05),
        )
    if isinstance(raw_bbox, dict):
        return _clamp_bbox_coords(
            _safe_finite_float(raw_bbox.get("x"), 0.0),
            _safe_finite_float(raw_bbox.get("y"), 0.0),
            _safe_finite_float(raw_bbox.get("w", raw_bbox.get("width")), 0.1),
            _safe_finite_float(raw_bbox.get("h", raw_bbox.get("height")), 0.05),
        )
    return (0.0, 0.0, 0.1, 0.05)


@limit_page_memory
def _decode_and_normalize_image_bytes(raw: bytes) -> tuple[bytes, str]:
    try:
        with Image.open(BytesIO(raw)) as probe:
            fmt = (probe.format or "").upper()
            if fmt not in ALLOWED_SCAN_FORMATS:
                raise HTTPException(
                    status_code=415,
                    detail="Unsupported upload format; use JPEG, PNG, or WebP",
                )
            width, height = probe.size
            if width <= 0 or height <= 0:
                raise HTTPException(status_code=422, detail="Image dimensions are invalid")
            if width > MAX_SCAN_IMAGE_DIMENSION or height > MAX_SCAN_IMAGE_DIMENSION:
                raise HTTPException(
                    status_code=422,
                    detail="Image dimensions must not exceed 6000 by 6000 pixels",
                )
            # JPEG normalization must never hide an unexamined frame or
            # silently replace the visible content of a transparent image.
            if width * height > 25_000_000:
                raise HTTPException(status_code=422, detail="Hãy gửi một ảnh tĩnh của một trang sách.")
            require_static_upload(probe)
            # Transpose before clearing metadata. For an upright RGB photo
            # this avoids two full-size copies without changing the JPEG
            # settings, punctuation, colour or orientation seen by review.
            ImageOps.exif_transpose(probe, in_place=True)
            rgb = probe if probe.mode == "RGB" else probe.convert("RGB")
            if rgb is not probe:
                probe.close()
            with rgb, BytesIO() as buf:
                rgb.info.clear()
                rgb.save(buf, format="JPEG", quality=85, optimize=True, comment=b"")
                clean_bytes = buf.getvalue()
    except HTTPException:
        raise
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError) as exc:
        raise HTTPException(status_code=422, detail="Image decoding failed") from exc

    # Hash the exact encoded bytes stored/transmitted so remote OCR workers verify cleanly.
    image_sha256 = hashlib.sha256(clean_bytes).hexdigest()
    return clean_bytes, image_sha256


def _probe_image_dimensions_and_format(clean_bytes: bytes) -> tuple[int, int, str]:
    try:
        with Image.open(BytesIO(clean_bytes)) as img:
            width, height = img.size
            fmt = (img.format or "PNG").upper()
            if width <= 0 or height <= 0:
                raise HTTPException(status_code=422, detail="Image dimensions are invalid")
            return int(width), int(height), fmt
    except HTTPException:
        raise
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError) as exc:
        raise HTTPException(status_code=422, detail="Image decoding failed") from exc


def _detect_runtime_device(metadata: dict[str, Any]) -> str:
    """Report actual execution device observed on runtime, never guessed from config."""
    explicit_dev = str(metadata.get("runtime_device") or "").lower()
    if explicit_dev.startswith("cuda"):
        return "cuda"
    if explicit_dev.startswith("cpu"):
        return "cpu"
    statuses = metadata.get("engine_statuses")
    ocr_engine_mod = sys.modules.get("app.services.ocr_engine")
    if isinstance(statuses, dict) and statuses.get("vietocr") == "success" and ocr_engine_mod is not None:
        predictor = getattr(ocr_engine_mod, "_vietocr_engine", None)
        if predictor is not None:
            dev = getattr(predictor, "device", None)
            if dev is not None:
                dev_str = str(dev).lower()
                if dev_str.startswith("cuda"):
                    return "cuda"
                if dev_str.startswith("cpu"):
                    return "cpu"
            cfg = getattr(predictor, "config", None)
            if isinstance(cfg, dict):
                cfg_dev = str(cfg.get("device", "")).lower()
                if cfg_dev.startswith("cuda"):
                    return "cuda"
                if cfg_dev.startswith("cpu"):
                    return "cpu"
        torch_mod = getattr(ocr_engine_mod, "torch", None)
        if torch_mod is not None:
            try:
                return "cuda" if torch_mod.cuda.is_available() else "cpu"
            except Exception:
                return "unknown"
    if metadata.get("engine") == "tesseract":
        return "cpu"
    return "cpu" if isinstance(statuses, dict) and statuses.get("paddleocr") == "success" else "unknown"


class LocalOcrScanService:
    def __init__(self, repository: LocalOcrScanRepository):
        self.repository = repository

    async def _release_db_read_txn(self) -> None:
        """Release read-only auth/lookup transactions before slow I/O without discarding pending ORM changes."""
        db = getattr(self.repository, "db", None)
        if db is None or (
            getattr(db, "new", None)
            or getattr(db, "dirty", None)
            or getattr(db, "deleted", None)
        ):
            return
        rollback = getattr(db, "rollback", None)
        if callable(rollback):
            try:
                res = rollback()
                if inspect.isawaitable(res):
                    await res
            except Exception:
                pass

    async def _validate_and_normalize_image(self, file: UploadFile) -> tuple[bytes, str]:
        clean, sha, _submitted = await self._validated_upload(file)
        return clean, sha

    async def _validated_upload(self, file: UploadFile) -> tuple[bytes, str, str]:
        chunks: list[bytes] = []
        total = 0
        chunk_size = 1024 * 1024
        try:
            while True:
                chunk = await file.read(chunk_size)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_SCAN_IMAGE_BYTES:
                    raise HTTPException(
                        status_code=413,
                        detail="Image exceeds the 12 MB limit",
                    )
                chunks.append(chunk)
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(
                status_code=422,
                detail="Image decoding failed",
            ) from exc
        finally:
            try:
                await file.close()
            except Exception:
                pass

        raw = b"".join(chunks)
        if not raw:
            raise HTTPException(status_code=422, detail="A file is required")

        clean, sha = await asyncio.to_thread(_decode_and_normalize_image_bytes, raw)
        return clean, sha, hashlib.sha256(raw).hexdigest()

    async def last_reviewed_page(self, actor_id: UUID, child_id: UUID):
        from app.schemas.reading import LastReviewedPageRead

        if await self.repository.profile_role(actor_id) != "parent":
            raise HTTPException(status_code=403, detail="Parent access required")
        position = await self.repository.last_reviewed_page(actor_id, child_id)
        if position is None:
            return None
        book_id, page_id, revision_id, page_number, scope = position
        return LastReviewedPageRead(
            child_id=child_id, book_id=book_id, page_id=page_id,
            page_revision_id=revision_id, page_number=page_number, visibility_scope=scope,
        )

    async def _reviewed_image(self, actor_id: UUID, sha: str, book_id: UUID | None):
        match = await self.repository.reviewed_image(actor_id, sha, book_id=book_id)
        if not match:
            return None
        book, page, revision = match
        meta = revision.ProcessingMeta or {}
        if not current_review(
            meta.get("page_review"), image_sha256=sha, text=revision.VerifiedText or "",
            context=book_context(book.Title, book.Author),
        ) or meta.get("source_image_path") != page.ImagePath:
            return None
        rows = await self.repository.revision_words(revision.Id)
        if not rows or not words_match_review(revision.VerifiedText, ((w.WordIndex, w.Text) for w in rows)):
            return None
        return book, page, revision, rows

    async def _run_remote_ocr_scan(
        self,
        *,
        actor_id: UUID,
        scan_job_id: UUID,
        clean_bytes: bytes,
        image_sha256: str,
        book_id: UUID | None,
        idempotency_key: UUID | None,
        timeout_seconds: float,
        submitted_sha: str | None = None,
        child_id: UUID | None = None,
    ) -> dict[str, Any]:
        job_service = OcrInferenceJobService(self.repository.db)
        if not await job_service.has_online_worker():
            raise HTTPException(
                status_code=503,
                detail="Dịch vụ nhận diện chữ tạm thời chưa sẵn sàng, vui lòng thử lại sau.",
            )
        await self._release_db_read_txn()

        width, height, fmt = await asyncio.to_thread(
            _probe_image_dimensions_and_format, clean_bytes
        )
        ext = "jpg" if fmt == "JPEG" else ("webp" if fmt == "WEBP" else "png")
        mime_type = "image/jpeg" if ext == "jpg" else f"image/{ext}"
        storage_path = f"local-scans/{actor_id}/{scan_job_id}.{ext}"

        await asyncio.to_thread(
            storage_service.upload_object,
            storage_path,
            clean_bytes,
            mime_type,
            bucket_name=SUPABASE_PRIVATE_BOOKS_BUCKET,
        )
        job_id: UUID | None = None
        try:
            job = await job_service.enqueue_job(
                job_kind=JOB_KIND_LOCAL_SCAN,
                owner_user_id=actor_id,
                book_id=book_id,
                local_scan_request_id=str(scan_job_id),
                image_bucket=SUPABASE_PRIVATE_BOOKS_BUCKET,
                image_path=storage_path,
                image_sha256=image_sha256,
                image_width=int(width),
                image_height=int(height),
                image_mime_type=mime_type,
                priority=PRIORITY_LOCAL_SCAN,
                idempotency_key=f"local_scan:{idempotency_key}" if idempotency_key else None,
                processing_meta={
                    "submitted_sha256": submitted_sha or image_sha256,
                    "child_id": str(child_id) if child_id else None,
                },
            )
            job_id = job.Id
            await self.repository.db.commit()

            try:
                completed = await job_service.wait_for_job_completion(
                    job.Id,
                    timeout_seconds=min(
                        float(timeout_seconds), remote_sync_wait_timeout_seconds()
                    ),
                )
            except HTTPException:
                await OcrInferenceJobService(self.repository.db).cancel_job(
                    job.Id, reason="SYNC_SCAN_TIMEOUT"
                )
                raise

            if completed.Status == "DEAD_LETTER":
                if (completed.ErrorCode or "").upper() == "NO_TEXT_DETECTED":
                    raise OcrNoTextDetected("No text detected")
                raise OcrEngineUnavailable(completed.ErrorCode or "Remote OCR worker failed")
            if completed.Status != "SUCCEEDED":
                raise OcrEngineUnavailable(completed.CancelledReason or "Remote OCR scan cancelled")

            payload = dict(completed.ResultPayload or {})
            if payload.get("no_text_detected"):
                raise OcrNoTextDetected("No usable text detected")
            return {
                "text": str(payload.get("full_text") or ""),
                "words": list(payload.get("words") or []),
                "metadata": {
                    **dict(payload.get("ocr_meta") or {}),
                    "runtime_device": str(
                        (payload.get("ocr_meta") or {}).get("runtime_device") or "cpu"
                    ),
                },
            }
        finally:
            try:
                await asyncio.to_thread(
                    storage_service.delete_object,
                    storage_path,
                    bucket_name=SUPABASE_PRIVATE_BOOKS_BUCKET,
                )
            except Exception:
                pass
            if job_id is not None:
                try:
                    await self.repository.db.rollback()
                except Exception:
                    pass

    async def _authorize_scan(
        self, actor_id: UUID, *, child_id: UUID | None, book_id: UUID | None,
    ) -> None:
        """Reject out-of-scope book hints before reading the upload or fetching a job."""
        if await self.repository.profile_role(actor_id) != "parent":
            raise HTTPException(status_code=403, detail="Parent access required")
        if child_id is not None and not await self.repository.child_belongs_to_parent(child_id, actor_id):
            raise HTTPException(status_code=404, detail="Child profile not found")
        if book_id is not None and not await self.repository.can_scan_book(actor_id, book_id):
            raise HTTPException(status_code=404, detail="Resource not found")
        await self._release_db_read_txn()

    async def scan_page(
        self,
        actor_id: UUID,
        file: UploadFile,
        *,
        request_id: str,
        book_id: UUID | None = None,
        child_id: UUID | None = None,
        idempotency_key: UUID | None = None,
    ) -> LocalOcrPageScanRead:
        await self._authorize_scan(actor_id, child_id=child_id, book_id=book_id)
        clean_bytes, image_sha256, submitted_sha = await self._validated_upload(file)

        cached_response = None
        if idempotency_key is not None:
            now = time.monotonic()
            with _idempotency_lock:
                _prune_cache(now)
                cached = _idempotency_cache.get((actor_id, idempotency_key))
                if cached is not None:
                    if cached.image_sha256 != submitted_sha or cached.book_id != book_id or cached.child_id != child_id:
                        raise HTTPException(
                            status_code=409,
                            detail="Upload identity already belongs to a different image",
                        )
                    if (
                        cached.response.review_status == "APPROVED" and not cached.response.matched
                        and current_review(cached.receipt, image_sha256=image_sha256, text=cached.response.ocr_text)
                    ):
                        cached_response = cached.response.model_copy(deep=True)
        # Stop known holds before any OCR provider receives a copy. The
        # delivery gate checks again after OCR and on verified references.
        if await self.repository.image_is_held(
            image_sha256, submitted_sha, actor_id=actor_id, child_id=child_id, book_id=book_id,
        ):
            raise HTTPException(status_code=409, detail="Trang này chưa sẵn sàng để đọc.")
        if cached_response is not None:
            return cached_response

        scan_job_id = uuid4()
        exact = await self._reviewed_image(actor_id, submitted_sha, book_id)
        if exact:
            return await self._build_scan_response(
                actor_id=actor_id, child_id=child_id,
                ocr_result={"text": exact[2].VerifiedText, "metadata": {"engine": "reviewed_image"}},
                scan_job_id=scan_job_id, request_id=request_id, idempotency_key=idempotency_key,
                book_id=book_id, elapsed_ms=0, exact=exact,
                image_sha256=image_sha256, submitted_sha=submitted_sha,
            )
        await self._release_db_read_txn()
        started_at = time.perf_counter()
        timeout_seconds = _resolve_scan_timeout_seconds()

        log_diagnostic(
            logger,
            logging.INFO,
            event="local_ocr_page_scan_started",
            stage="ocr_inference",
            request_id=request_id,
            scan_job_id=str(scan_job_id),
            book_id=str(book_id) if book_id else None,
        )

        try:
            if is_remote_ocr_mode():
                ocr_result = await self._run_remote_ocr_scan(
                    actor_id=actor_id,
                    scan_job_id=scan_job_id,
                    clean_bytes=clean_bytes,
                    image_sha256=image_sha256,
                    book_id=book_id,
                    idempotency_key=idempotency_key,
                    timeout_seconds=timeout_seconds,
                    submitted_sha=submitted_sha, child_id=child_id,
                )
            else:
                ocr_result = await asyncio.wait_for(
                    _run_local_ocr_in_executor(clean_bytes),
                    timeout=timeout_seconds,
                )
        except (TimeoutError, asyncio.TimeoutError) as exc:
            log_diagnostic(
                logger,
                logging.WARNING,
                event="local_ocr_page_scan_timeout",
                stage="ocr_inference",
                request_id=request_id,
                scan_job_id=str(scan_job_id),
                elapsed_ms=int((time.perf_counter() - started_at) * 1000),
            )
            raise HTTPException(
                status_code=504,
                detail="Quá trình nhận diện chữ mất quá nhiều thời gian, vui lòng thử lại.",
            ) from exc
        except HTTPException:
            raise
        except ValueError as exc:
            raise HTTPException(status_code=422, detail="Image decoding failed") from exc
        except Exception as exc:
            if _is_ocr_exception(exc, "OcrNoTextDetected"):
                log_diagnostic(
                    logger,
                    logging.INFO,
                    event="local_ocr_page_scan_no_text",
                    stage="ocr_inference",
                    request_id=request_id,
                    scan_job_id=str(scan_job_id),
                    elapsed_ms=int((time.perf_counter() - started_at) * 1000),
                )
                raise HTTPException(
                    status_code=422,
                    detail="Không thể nhận diện chữ trên trang sách này, vui lòng chụp rõ hơn.",
                ) from exc
            if _is_ocr_exception(exc, "OcrEngineUnavailable"):
                log_diagnostic(
                    logger,
                    logging.ERROR,
                    event="local_ocr_page_scan_unavailable",
                    stage="ocr_inference",
                    exception=exc,
                    request_id=request_id,
                    scan_job_id=str(scan_job_id),
                    elapsed_ms=int((time.perf_counter() - started_at) * 1000),
                )
                raise HTTPException(
                    status_code=503,
                    detail="Dịch vụ nhận diện chữ tạm thời chưa sẵn sàng, vui lòng thử lại sau.",
                ) from exc
            log_diagnostic(
                logger,
                logging.ERROR,
                event="local_ocr_page_scan_failed",
                stage="ocr_inference",
                exception=exc,
                request_id=request_id,
                scan_job_id=str(scan_job_id),
                elapsed_ms=int((time.perf_counter() - started_at) * 1000),
            )
            raise HTTPException(
                status_code=500,
                detail="Không thể nhận diện chữ trên trang sách này, vui lòng chụp rõ hơn.",
            ) from exc

        elapsed_ms = int((time.perf_counter() - started_at) * 1000)
        decision = await review_page(
            image_bytes=clean_bytes, expected_sha256=image_sha256,
            text=str(ocr_result.get("text") or ""), private=True,
        )
        response = await self._build_scan_response(
            actor_id=actor_id, child_id=child_id,
            decision=decision, image_sha256=image_sha256, submitted_sha=submitted_sha,
            ocr_result=ocr_result,
            scan_job_id=scan_job_id,
            request_id=request_id,
            idempotency_key=idempotency_key,
            book_id=book_id,
            elapsed_ms=elapsed_ms,
        )

        if idempotency_key is not None:
            now = time.monotonic()
            with _idempotency_lock:
                _prune_cache(now)
                _idempotency_cache[(actor_id, idempotency_key)] = _CachedScanEntry(
                    image_sha256=submitted_sha,
                    book_id=book_id,
                    child_id=child_id,
                    created_at=now,
                    response=response.model_copy(deep=True), receipt=decision.receipt,
                )

        # Safe correlation log only: NEVER log image bytes or recognized text!
        log_diagnostic(
            logger,
            logging.INFO,
            event="local_ocr_page_scan_completed",
            stage="ocr_inference",
            request_id=request_id,
            scan_job_id=str(scan_job_id),
            engine=response.provenance.engine,
            device=response.provenance.device,
            model_profile=response.provenance.model_profile,
            model_load_status=response.provenance.model_load_status,
            elapsed_ms=elapsed_ms,
            word_count=response.word_count,
            matched=response.matched,
            matched_book_id=str(response.matched_book_id) if response.matched_book_id else None,
        )
        return response

    async def _build_scan_response(
        self,
        *,
        actor_id: UUID,
        child_id: UUID | None,
        ocr_result: dict[str, Any],
        scan_job_id: UUID,
        request_id: str,
        idempotency_key: UUID | None,
        book_id: UUID | None,
        elapsed_ms: int,
        decision: PageDecision | None = None,
        image_sha256: str | None = None,
        submitted_sha: str | None = None,
        exact: tuple[Any, Any, Any, list[Any]] | None = None,
    ) -> LocalOcrPageScanRead:
        ocr_text = unicodedata.normalize("NFC", str(ocr_result.get("text", "")).strip())
        if not ocr_text:
            raise HTTPException(
                status_code=422,
                detail="Không thể nhận diện chữ trên trang sách này, vui lòng chụp rõ hơn.",
            )

        if exact or (decision and (decision.approved or decision.reason in {"PRINT_DIFFERS", "CHECK_SPELLING"})):
            if (not image_sha256 or not submitted_sha
                    or (exact and book_id is not None and book_id != exact[0].Id)
                    or await self.repository.image_is_held(
                        image_sha256, submitted_sha, actor_id=actor_id, child_id=child_id,
                        book_id=exact[0].Id if exact else book_id,
                        page_id=exact[1].Id if exact else None,
                        revision_id=exact[2].Id if exact else None,
                    )
            ):
                exact = None
                decision = PageDecision("REVIEW_REQUIRED", "CHECK_IMAGE")
        raw_words = ocr_result.get("words") if isinstance(ocr_result.get("words"), list) else []
        if decision and decision.approved:
            # Word boxes are worker evidence, not an independent source of
            # readable text. Only the reviewed spelling may reach TTS/highlights.
            from app.services.parent_private_book_post_ocr import align_edited_text_to_words

            raw_words = align_edited_text_to_words(ocr_text, raw_words)
        parsed_words: list[LocalOcrWordRead] = []
        for idx, raw_word in enumerate(raw_words):
            if not isinstance(raw_word, dict):
                continue
            surface = unicodedata.normalize("NFC", str(raw_word.get("text", "")).strip())
            if not surface:
                continue
            conf_raw = raw_word.get("ocr_confidence")
            conf: float | None = None
            if isinstance(conf_raw, (int, float)) and not isinstance(conf_raw, bool):
                conf_float = float(conf_raw)
                if math.isfinite(conf_float):
                    conf = max(0.0, min(1.0, conf_float))
            parsed_words.append(
                LocalOcrWordRead(
                    word_index=_safe_nonneg_int(raw_word.get("word_index"), idx),
                    line_index=_safe_nonneg_int(raw_word.get("line_index"), 0),
                    text=surface,
                    normalized_text=normalize_word(surface),
                    bbox=_normalize_bbox(raw_word.get("bbox") or raw_word.get("bounding_box")),
                    ocr_confidence=conf,
                    accent_alternative=accent_alternative(surface, raw_word.get("ocr_evidence")),
                )
            )

        metadata = (
            dict(ocr_result["metadata"])
            if isinstance(ocr_result.get("metadata"), dict)
            else {}
        )
        engine_statuses = {
            str(k): str(v)
            for k, v in (metadata.get("engine_statuses") or {}).items()
        } if isinstance(metadata.get("engine_statuses"), dict) else {}
        device = _detect_runtime_device(metadata)
        provenance = LocalOcrProvenanceRead(
            engine=str(metadata.get("engine") or "unknown"),
            device=device if device in ("cuda", "cpu", "unknown") else "unknown",
            engine_statuses=engine_statuses,
            model_profile=str(metadata["model_profile"]) if metadata.get("model_profile") else None,
            checkpoint_sha256=str(metadata["checkpoint_sha256"]) if metadata.get("checkpoint_sha256") else None,
            model_load_status=str(metadata["model_load_status"]) if metadata.get("model_load_status") else None,
            cloud_ocr_used=False,
            elapsed_ms=_safe_nonneg_int(elapsed_ms, 0),
        )

        # Only exact, re-authorized bytes can supply a library revision.
        matched = exact is not None
        matched_book_id = matched_book_title = matched_page_dto = None
        parent_draft = None
        review_hint = None
        if exact:
            m_book, m_page, m_rev, rev_words = exact
            matched_book_id, matched_book_title = m_book.Id, m_book.Title
            review_status = "VERIFIED_IMAGE"
            ocr_text = m_rev.VerifiedText
            parsed_words = [
                LocalOcrWordRead(
                    word_index=w.WordIndex, line_index=w.LineIndex, text=w.Text,
                    normalized_text=normalize_word(w.Text), bbox=_normalize_bbox(w.BoundingBox),
                ) for w in rev_words
            ]
            matched_page_dto = ReadingPageRead(
                page_id=m_page.Id, page_revision_id=m_rev.Id, page_number=m_page.PageNumber,
                confidence=1.0, width=max(1, _safe_nonneg_int(m_page.Width, 1000)),
                height=max(1, _safe_nonneg_int(m_page.Height, 1400)),
                words=[
                    ReadingPageWordRead(
                        word_id=w.Id, word_index=w.WordIndex, text=w.Text, bbox=_normalize_bbox(w.BoundingBox),
                    ) for w in rev_words
                ],
            )
            message = f"Ảnh trùng với trang {m_page.PageNumber} đã được kiểm tra trong sách “{m_book.Title}”."
        elif decision and decision.approved and current_review(
            decision.receipt, image_sha256=image_sha256, text=ocr_text,
        ) and words_match_review(ocr_text, ((w.word_index, w.text) for w in parsed_words)):
            review_status = "APPROVED"
            message = "Trang đã đạt kiểm tra chính tả và nội dung phù hợp với trẻ."
        else:
            # Old clients also get no readable passage on a hold.
            review_status = "UNAVAILABLE" if decision and decision.status == "UNAVAILABLE" else "REVIEW_REQUIRED"
            if decision and decision.reason in {"PRINT_DIFFERS", "CHECK_SPELLING"}:
                parent_draft = ParentScanDraft(text=ocr_text, words=parsed_words)
            elif decision and decision.reason == "CHECK_FRAMING":
                review_hint = "RETAKE_WITH_MARGIN"
            elif decision and decision.reason in {"READERS_DISAGREE", "CHECK_DETAIL_TEXT"}:
                review_hint = "RETAKE_CLEAR_PRINT"
            ocr_text, parsed_words = "", []
            message = (
                "ViRead chưa kiểm tra được đầy đủ. Trang này chưa mở cho bé."
                if review_status == "UNAVAILABLE"
                else "Trang này cần rà soát thêm trước khi bé đọc."
            )

        return LocalOcrPageScanRead(
            scan_job_id=scan_job_id,
            request_id=request_id,
            idempotency_key=idempotency_key,
            status="SUCCEEDED",
            ocr_text=ocr_text,
            word_count=len(parsed_words),
            words=parsed_words,
            provenance=provenance,
            matched=matched,
            matched_book_id=matched_book_id,
            matched_book_title=matched_book_title,
            review_status=review_status, review_hint=review_hint, parent_draft=parent_draft,
            match_confidence=1.0 if matched else 0.0,
            matched_page=matched_page_dto,
            message=message,
        )

    @staticmethod
    def _parse_optional_uuid(raw: object) -> UUID | None:
        if isinstance(raw, UUID):
            return raw
        if isinstance(raw, str) and raw.strip():
            try:
                return UUID(raw.strip())
            except ValueError:
                return None
        return None

    async def _serialize_scan_job(
        self,
        job: OcrInferenceJob,
        *,
        worker_online: bool,
        request_id: str,
        queue_position: int | None = None,
    ) -> LocalOcrPageScanJobRead:
        now_fallback = datetime.now(timezone.utc)
        created_at = job.CreatedAt or now_fallback
        updated_at = job.UpdatedAt or created_at
        proc_meta = dict(job.ProcessingMeta or {})
        child_id = self._parse_optional_uuid(proc_meta.get("child_id"))
        invalid_child = proc_meta.get("child_id") is not None and child_id is None
        effective_req_id = str(proc_meta.get("request_id") or request_id or "")
        effective_idem = self._parse_optional_uuid(proc_meta.get("idempotency_key"))
        raw_file_name = proc_meta.get("file_name")
        file_name = (
            str(raw_file_name).strip()[:180]
            if isinstance(raw_file_name, str) and raw_file_name.strip()
            else None
        )
        result_dto: LocalOcrPageScanRead | None = None
        error_code = job.ErrorCode
        job_status = str(job.Status)
        if job_status == "SUCCEEDED" and error_code is not None:
            job_status = "DEAD_LETTER"

        checking = review_pending(job)
        if checking:
            schedule_scan_review(job)
            job_status = "RUNNING"
        if job_status == "SUCCEEDED":
            payload = dict(job.ResultPayload or {})
            if payload.get("no_text_detected") or not str(payload.get("full_text") or "").strip():
                job_status = "DEAD_LETTER"
                error_code = error_code or "NO_TEXT_DETECTED"
            else:
                ocr_meta = dict(payload.get("ocr_meta") or {})
                ocr_meta.setdefault("runtime_device", str(ocr_meta.get("runtime_device") or "cpu"))
                if job.ModelProfile and not ocr_meta.get("model_profile"):
                    ocr_meta["model_profile"] = job.ModelProfile
                if job.ModelSha256 and not ocr_meta.get("checkpoint_sha256"):
                    ocr_meta["checkpoint_sha256"] = job.ModelSha256
                exact = None
                if not invalid_child and proc_meta.get("verified_reference") is True:
                    exact = await self._reviewed_image(
                        job.OwnerUserId, str(proc_meta.get("submitted_sha256") or ""), job.BookId,
                    )
                decision = PageDecision("UNAVAILABLE", "NO_CURRENT_REVIEW") if invalid_child else decision_for(job)
                result_dto = await self._build_scan_response(
                    actor_id=job.OwnerUserId, child_id=child_id,
                    decision=decision, image_sha256=job.ImageSha256, exact=exact,
                    submitted_sha=proc_meta.get("submitted_sha256"),
                    ocr_result={
                        "text": scan_text(job, decision),
                        "words": list(payload.get("words") or []),
                        "metadata": ocr_meta,
                    },
                    scan_job_id=job.Id,
                    request_id=effective_req_id,
                    idempotency_key=effective_idem,
                    book_id=job.BookId,
                    elapsed_ms=int(job.DurationMs or 0),
                )

        from app.services.ai_task_progress import (
            compute_ocr_job_progress,
            scan_error_feedback,
            scan_worker_phase,
        )

        worker_phase = "PAGE_REVIEW" if checking else scan_worker_phase(proc_meta)
        error_code, error_message = scan_error_feedback(job_status, error_code)
        progress_pct, _progress_mode = compute_ocr_job_progress(
            status=job_status,
            worker_phase=worker_phase,
            worker_online=worker_online,
        )
        return LocalOcrPageScanJobRead(
            job_id=job.Id,
            child_id=child_id,
            book_id=job.BookId,
            status=job_status,  # type: ignore[arg-type]
            worker_online=worker_online,
            created_at=created_at,
            updated_at=updated_at,
            file_name=file_name,
            queue_position=queue_position if job_status in ("QUEUED", "FAILED_RETRYABLE") else None,
            progress_pct=progress_pct,
            worker_phase=worker_phase,
            error_code=error_code,
            error_message=error_message,
            result=result_dto,
        )

    @staticmethod
    def _submit_local_review(job: OcrInferenceJob, source: bytes) -> None:
        # Local scans deliberately have no second copy in remote storage.
        # Give the uploader a retryable response instead of silently dropping
        # the only pixels that can be used to review this job.
        if not schedule_scan_review(job, source):
            raise HTTPException(
                status_code=503,
                detail="ViRead đang kiểm tra nhiều trang. Vui lòng thử lại sau một lát.",
                headers={"Retry-After": "10"},
            )

    async def enqueue_scan_page_job(
        self,
        actor_id: UUID,
        file: UploadFile,
        *,
        request_id: str,
        book_id: UUID | None = None,
        child_id: UUID | None = None,
        idempotency_key: UUID | None = None,
        idempotency_key_raw: str | None = None,
    ) -> LocalOcrPageScanJobRead:
        """Enqueue an asynchronous page OCR job (202 Accepted) without blocking on worker availability."""
        await self._authorize_scan(actor_id, child_id=child_id, book_id=book_id)
        clean_bytes, image_sha256, submitted_sha = await self._validated_upload(file)
        width, height, _fmt = await asyncio.to_thread(
            _probe_image_dimensions_and_format, clean_bytes
        )
        if await self.repository.image_is_held(
            image_sha256, submitted_sha, actor_id=actor_id, child_id=child_id, book_id=book_id,
        ):
            raise HTTPException(status_code=409, detail="Trang này chưa sẵn sàng để đọc.")

        effective_idem_raw = (
            str(idempotency_key)
            if idempotency_key is not None
            else (idempotency_key_raw.strip()[:120] if idempotency_key_raw and idempotency_key_raw.strip() else None)
        )
        effective_idem_uuid = idempotency_key or self._parse_optional_uuid(effective_idem_raw)
        job_idem_key = f"local_scan_job:{effective_idem_raw}" if effective_idem_raw else None
        identity = {
            "child_id": str(child_id) if child_id else None,
            "submitted_sha256": submitted_sha,
        }

        job_service = OcrInferenceJobService(self.repository.db)
        if job_idem_key is not None:
            existing = await job_service.repo.get_by_idempotency(
                JOB_KIND_LOCAL_SCAN, actor_id, job_idem_key
            )
            if existing is not None:
                meta = existing.ProcessingMeta if isinstance(existing.ProcessingMeta, dict) else {}
                # A library reference is re-authorized against the current book
                # by _serialize_scan_job. A new scan requires the current policy.
                route = {"verified_reference": True} if meta.get("verified_reference") is True else {"review_policy": POLICY}
                if not scan_matches_upload(
                    existing, owner_user_id=actor_id, book_id=book_id, image_sha256=image_sha256,
                    processing_meta={**identity, **route},
                ):
                    raise HTTPException(
                        status_code=409,
                        detail="Upload identity already belongs to a different image",
                    )
                if meta.get("temp_image_cleaned") and review_pending(existing):
                    # Only after ownership, both hashes, the intended child,
                    # book and policy match. Never retry a finished verdict.
                    self._submit_local_review(existing, clean_bytes)
                return await self._job_response(job_service, existing, request_id=request_id)

        exact = await self._reviewed_image(actor_id, submitted_sha, book_id)
        if exact:
            reference = {"text": exact[2].VerifiedText, "metadata": {"engine": "reviewed_image"}}
        else:
            reference = None
        await self._release_db_read_txn()
        scan_req_id = uuid4()
        storage_path = f"local-scans/{actor_id}/{scan_req_id}.jpg"
        upload_file_name = (getattr(file, "filename", None) or "").strip()[:180] or None
        proc_meta: dict[str, Any] = {
            "request_id": request_id,
            **identity,
            "idempotency_key": str(effective_idem_uuid) if effective_idem_uuid else None,
            "file_name": upload_file_name,
            "temp_image_ttl_hours": 72,
            **({"verified_reference": True} if exact else {"review_policy": POLICY}),
        }

        if reference or not is_remote_ocr_mode():
            # Dev/local in-process compatibility: execute and persist durable job row
            # so async polling works identically in both local and remote_worker modes.
            now = datetime.now(timezone.utc)
            started_at = time.perf_counter()
            timeout_seconds = _resolve_scan_timeout_seconds()
            try:
                ocr_result = reference or await asyncio.wait_for(
                    _run_local_ocr_in_executor(clean_bytes),
                    timeout=timeout_seconds,
                )
                duration_ms = int((time.perf_counter() - started_at) * 1000)
                text_val = unicodedata.normalize("NFC", str(ocr_result.get("text") or "")).strip()
                words_val = list(ocr_result.get("words") or [])
                meta_val = dict(ocr_result.get("metadata") or {})
                job = OcrInferenceJob(
                    Id=scan_req_id,
                    JobKind=JOB_KIND_LOCAL_SCAN,
                    Status="SUCCEEDED" if text_val else "DEAD_LETTER",
                    Priority=PRIORITY_LOCAL_SCAN,
                    IdempotencyKey=job_idem_key,
                    OwnerUserId=actor_id,
                    BookId=book_id,
                    LocalScanRequestId=str(scan_req_id),
                    ImageBucket=SUPABASE_PRIVATE_BOOKS_BUCKET,
                    ImagePath=storage_path,
                    ImageSha256=image_sha256,
                    ImageWidth=int(width),
                    ImageHeight=int(height),
                    ImageMimeType="image/jpeg",
                    ProcessingMeta={**proc_meta, "temp_image_cleaned": True},
                    ExpectedVersion=1,
                    FencingToken=0,
                    WorkerId="local-inprocess",
                    AttemptCount=1,
                    MaxAttempts=1,
                    ResultPayload={
                        "full_text": text_val,
                        "words": words_val,
                        "ocr_meta": meta_val,
                        "no_text_detected": not bool(text_val),
                    },
                    ErrorCode=None if text_val else "NO_TEXT_DETECTED",
                    ErrorMessage=None if text_val else "Không thể nhận diện chữ trên trang sách này, vui lòng chụp rõ hơn.",
                    DurationMs=duration_ms,
                    CreatedAt=now,
                    UpdatedAt=now,
                    CompletedAt=now,
                )
            except Exception as exc:
                err_code = (
                    "NO_TEXT_DETECTED"
                    if _is_ocr_exception(exc, "OcrNoTextDetected")
                    else (
                        "OCR_ENGINE_UNAVAILABLE"
                        if _is_ocr_exception(exc, "OcrEngineUnavailable")
                        else "OCR_PROCESSING_FAILED"
                    )
                )
                job = OcrInferenceJob(
                    Id=scan_req_id,
                    JobKind=JOB_KIND_LOCAL_SCAN,
                    Status="DEAD_LETTER",
                    Priority=PRIORITY_LOCAL_SCAN,
                    IdempotencyKey=job_idem_key,
                    OwnerUserId=actor_id,
                    BookId=book_id,
                    LocalScanRequestId=str(scan_req_id),
                    ImageBucket=SUPABASE_PRIVATE_BOOKS_BUCKET,
                    ImagePath=storage_path,
                    ImageSha256=image_sha256,
                    ImageWidth=int(width),
                    ImageHeight=int(height),
                    ImageMimeType="image/jpeg",
                    ProcessingMeta={**proc_meta, "temp_image_cleaned": True},
                    ExpectedVersion=1,
                    FencingToken=0,
                    WorkerId="local-inprocess",
                    AttemptCount=1,
                    MaxAttempts=1,
                    ErrorCode=err_code,
                    ErrorMessage="Không thể nhận diện chữ trên trang sách này, vui lòng chụp rõ hơn.",
                    CreatedAt=now,
                    UpdatedAt=now,
                    CompletedAt=now,
                )
            job, _ = await job_service.persist_completed_scan(job)
            await self.repository.db.commit()
            self._submit_local_review(job, clean_bytes)
            return await self._serialize_scan_job(
                job, worker_online=True, request_id=request_id
            )

        await asyncio.to_thread(
            storage_service.upload_object,
            storage_path,
            clean_bytes,
            "image/jpeg",
            bucket_name=SUPABASE_PRIVATE_BOOKS_BUCKET,
        )
        try:
            job = await job_service.enqueue_job(
                job_kind=JOB_KIND_LOCAL_SCAN,
                owner_user_id=actor_id,
                book_id=book_id,
                local_scan_request_id=str(scan_req_id),
                image_bucket=SUPABASE_PRIVATE_BOOKS_BUCKET,
                image_path=storage_path,
                image_sha256=image_sha256,
                image_width=int(width),
                image_height=int(height),
                image_mime_type="image/jpeg",
                priority=PRIORITY_LOCAL_SCAN,
                idempotency_key=job_idem_key,
                processing_meta=proc_meta,
            )
            # An overlapping upload can win after the initial lookup. Never
            # attach this file to another job, even when JPEG bytes match.
            if not scan_matches_upload(
                job, owner_user_id=actor_id, book_id=book_id,
                image_sha256=image_sha256, processing_meta=proc_meta,
            ):
                raise HTTPException(status_code=409, detail="Upload identity does not match this scan")
            await self.repository.db.commit()
        except Exception:
            await self.repository.db.rollback()
            try:
                await asyncio.to_thread(
                    storage_service.delete_object,
                    storage_path,
                    bucket_name=SUPABASE_PRIVATE_BOOKS_BUCKET,
                )
            except Exception:
                pass
            raise

        # A cached OCR result still needs a decision for this job.
        schedule_scan_review(job, clean_bytes)
        if (job.Status == "SUCCEEDED" and not review_pending(job)) or job.ImagePath != storage_path:
            try:
                await asyncio.to_thread(
                    storage_service.delete_object,
                    storage_path,
                    bucket_name=SUPABASE_PRIVATE_BOOKS_BUCKET,
                )
            except Exception:
                pass

        queue_position: int | None = None
        if job.Status in ("QUEUED", "FAILED_RETRYABLE"):
            positions = await self._safe_queue_positions(job_service, [job.Id])
            queue_position = positions.get(job.Id)

        return await self._job_response(
            job_service, job, request_id=request_id, queue_position=queue_position,
        )

    @staticmethod
    def _needs_ocr_worker(item: LocalOcrPageScanJobRead) -> bool:
        return item.worker_phase != "PAGE_REVIEW" and item.status in {
            "QUEUED", "CLAIMED", "RUNNING", "FAILED_RETRYABLE",
        }

    @staticmethod
    def _with_worker_state(item: LocalOcrPageScanJobRead, online: bool) -> LocalOcrPageScanJobRead:
        from app.services.ai_task_progress import compute_ocr_job_progress

        progress, _ = compute_ocr_job_progress(
            status=item.status, worker_phase=item.worker_phase, worker_online=online,
        )
        return item.model_copy(update={"worker_online": online, "progress_pct": progress})

    async def _job_response(
        self, service: OcrInferenceJobService, job: OcrInferenceJob, *,
        request_id: str, queue_position: int | None = None, refresh_worker: bool = False,
    ) -> LocalOcrPageScanJobRead:
        # Finish local authorization and snapshot the row first. Do not hold a
        # database connection or delay a completed page while waking an OCR host.
        item = await self._serialize_scan_job(
            job, worker_online=False, request_id=request_id, queue_position=queue_position,
        )
        await self._release_db_read_txn()
        online = await service.has_online_worker(probe_remote=refresh_worker or self._needs_ocr_worker(item))
        return self._with_worker_state(item, online)

    @staticmethod
    async def _safe_queue_positions(
        job_service: OcrInferenceJobService,
        job_ids: list[UUID],
    ) -> dict[UUID, int]:
        if not job_ids:
            return {}
        get_positions = getattr(job_service.repo, "get_queue_positions", None)
        if not callable(get_positions):
            return {}
        return await get_positions(job_ids)

    async def list_scan_page_jobs(
        self,
        actor_id: UUID,
        *,
        request_id: str,
        active_only: bool = True,
        limit: int = 10,
        child_id: UUID | None = None,
        book_id: UUID | None = None,
    ) -> LocalOcrPageScanJobListRead:
        """List authenticated parent's own queued/recent page scan OCR jobs (survives reloads)."""
        role = await self.repository.profile_role(actor_id)
        if role != "parent":
            raise HTTPException(status_code=403, detail="Parent access required")

        if child_id is not None and not await self.repository.child_belongs_to_parent(child_id, actor_id):
            raise HTTPException(status_code=404, detail="Child not found")
        job_service = OcrInferenceJobService(self.repository.db)
        rows = await job_service.repo.list_local_scans_for_owner(
            actor_id,
            active_only=active_only,
            limit=limit,
            child_id=child_id,
            book_id=book_id,
        )
        queued_ids = [row.Id for row in rows if row.Status in ("QUEUED", "FAILED_RETRYABLE")]
        positions = await self._safe_queue_positions(job_service, queued_ids)
        first_queued = next(
            (row for row in rows if str(row.Status or "").upper() == "QUEUED"),
            None,
        )
        if first_queued is not None:
            from app.services.remote_ocr_wakeup import (
                maybe_nudge_ocr_wakeup_for_stale_queued_job,
            )

            maybe_nudge_ocr_wakeup_for_stale_queued_job(
                job_id=first_queued.Id,
                created_at=first_queued.CreatedAt,
                reason="local_scan_list_nudge",
            )

        serialized_jobs: list[LocalOcrPageScanJobRead] = []
        for row in rows:
            serialized_jobs.append(
                await self._serialize_scan_job(
                    row,
                    worker_online=False,
                    request_id=request_id,
                    queue_position=positions.get(row.Id),
                )
            )
        await self._release_db_read_txn()
        worker_online = await job_service.has_online_worker(
            probe_remote=any(self._needs_ocr_worker(item) for item in serialized_jobs),
        )
        return LocalOcrPageScanJobListRead(
            worker_online=worker_online,
            jobs=[self._with_worker_state(item, worker_online) for item in serialized_jobs],
        )

    async def get_camera_submission(
        self, actor_id: UUID, submission_id: UUID, *, child_id: UUID, book_id: UUID | None,
    ) -> LocalOcrPageScanJobRead:
        """Resolve a lost camera receipt without uploading or processing a new photo."""
        await self._authorize_scan(actor_id, child_id=child_id, book_id=book_id)
        service = OcrInferenceJobService(self.repository.db)
        job = await service.repo.get_by_idempotency(
            JOB_KIND_LOCAL_SCAN, actor_id, f"local_scan_job:{submission_id}",
        )
        meta = job.ProcessingMeta if job is not None and isinstance(job.ProcessingMeta, dict) else {}
        if (
            job is None or job.BookId != book_id
            or meta.get("child_id") != str(child_id)
            or meta.get("idempotency_key") != str(submission_id)
            or meta.get("request_id") != str(submission_id)
        ):
            raise HTTPException(status_code=404, detail="Scan OCR job not found")
        return await self._job_response(service, job, request_id=str(submission_id))

    async def get_scan_page_job(
        self,
        actor_id: UUID,
        job_id: UUID,
        *,
        request_id: str,
    ) -> LocalOcrPageScanJobRead:
        role = await self.repository.profile_role(actor_id)
        if role != "parent":
            raise HTTPException(status_code=403, detail="Parent access required")

        job_service = OcrInferenceJobService(self.repository.db)
        job = await job_service.repo.get(job_id)
        if (
            job is None
            or job.JobKind != JOB_KIND_LOCAL_SCAN
            or job.OwnerUserId != actor_id
        ):
            raise HTTPException(status_code=404, detail="Scan OCR job not found")

        if str(job.Status or "").upper() == "QUEUED":
            from app.services.remote_ocr_wakeup import (
                maybe_nudge_ocr_wakeup_for_stale_queued_job,
            )

            maybe_nudge_ocr_wakeup_for_stale_queued_job(
                job_id=job.Id,
                created_at=job.CreatedAt,
                reason="local_scan_poll_nudge",
            )

        if job.Status in ("SUCCEEDED", "DEAD_LETTER", "CANCELLED") and not review_pending(job):
            await job_service._cleanup_local_scan_temp_object(job)
            try:
                await self.repository.db.commit()
            except Exception:
                await self.repository.db.rollback()
                job = await job_service.repo.get(job_id) or job

        queue_position: int | None = None
        if job.Status in ("QUEUED", "FAILED_RETRYABLE"):
            positions = await self._safe_queue_positions(job_service, [job.Id])
            queue_position = positions.get(job.Id)

        return await self._job_response(
            job_service, job, request_id=request_id, queue_position=queue_position,
        )

    async def review_edited_scan(
        self, actor_id: UUID, job_id: UUID, file: UploadFile, text: str, *, request_id: str,
    ) -> LocalOcrPageScanRead:
        """Check a parent's edit against the same uploaded page. Never trust the draft."""
        if await self.repository.profile_role(actor_id) != "parent":
            raise HTTPException(status_code=403, detail="Parent access required")
        jobs = OcrInferenceJobService(self.repository.db).repo
        job = await jobs.get(job_id)
        if job is None or job.JobKind != JOB_KIND_LOCAL_SCAN or job.OwnerUserId != actor_id:
            raise HTTPException(status_code=404, detail="Scan OCR job not found")
        adjusted = unicodedata.normalize("NFC", text.strip().replace("\r\n", "\n").replace("\r", "\n"))
        if not adjusted or len(adjusted.encode("utf-8")) > 5000:
            raise HTTPException(status_code=422, detail="Hãy kiểm tra lại từng trang ngắn hơn.")
        previous = decision_for(job)
        disputed = previous.approved or can_retry_parent_edit(job, adjusted)
        if not disputed and previous.reason not in {"PRINT_DIFFERS", "CHECK_SPELLING"}:
            raise HTTPException(status_code=409, detail="Trang chưa sẵn sàng để kiểm tra lại.")
        snapshot = scan_snapshot(job)
        prior_record = deepcopy(job.ResultPayload["reading_review"])
        meta = dict(job.ProcessingMeta or {})
        payload = dict(job.ResultPayload or {})
        child_id = self._parse_optional_uuid(meta.get("child_id"))
        if meta.get("child_id") is not None and (
            child_id is None or not await self.repository.child_belongs_to_parent(child_id, actor_id)
        ):
            raise HTTPException(status_code=404, detail="Child profile not found")
        expected = job.ImageSha256
        book_id = job.BookId
        await self._release_db_read_txn()
        clean, sha, original = await self._validated_upload(file)
        if sha != expected or original != meta.get("submitted_sha256"):
            raise HTTPException(status_code=409, detail="Ảnh đã thay đổi. Vui lòng quét lại trang.")
        # The parent has raised a concern about approved print. Retire the
        # old decision before slow AI work, including for readers on another
        # device. Do not persist the proposed text until all checks pass.
        if disputed:
            locked = await jobs.get(job_id, lock=True)
            if (
                locked is None or scan_snapshot(locked) != snapshot
                or not (decision_for(locked).approved or can_retry_parent_edit(locked, adjusted))
                or locked.ResultPayload.get("reading_review") != prior_record
            ):
                raise HTTPException(status_code=409, detail="Trang đã thay đổi. Vui lòng mở lại trang.")
            save_decision(locked, PageDecision("REVIEW_REQUIRED", "PARENT_EDIT_PENDING"), edited_text=adjusted)
            prior_record = deepcopy(locked.ResultPayload["reading_review"])
            await self.repository.db.commit()
        if await self.repository.image_is_held(
            sha, original, actor_id=actor_id, child_id=child_id, book_id=book_id,
        ):
            raise HTTPException(status_code=409, detail="Trang này chưa sẵn sàng để đọc.")
        await self._release_db_read_txn()
        started = time.perf_counter()
        review = await review_page(
            image_bytes=clean, expected_sha256=sha, text=adjusted, private=True,
        )
        if await self.repository.profile_role(actor_id) != "parent" or (
            child_id and not await self.repository.child_belongs_to_parent(child_id, actor_id)
        ):
            raise HTTPException(status_code=404, detail="Scan OCR job not found")
        current = await jobs.get(job_id, lock=True)
        if (
            current is None or scan_snapshot(current) != snapshot
            or decision_for(current).reason not in {"PRINT_DIFFERS", "CHECK_SPELLING", "PARENT_EDIT_PENDING"}
            or current.ResultPayload.get("reading_review") != prior_record
        ):
            raise HTTPException(status_code=409, detail="Trang đã thay đổi. Vui lòng mở lại trang.")
        if review.approved and current_review(review.receipt, image_sha256=sha, text=adjusted):
            if await self.repository.image_is_held(
                sha, original, actor_id=actor_id, child_id=child_id, book_id=book_id,
            ):
                raise HTTPException(status_code=409, detail="Trang này chưa sẵn sàng để đọc.")
            save_decision(current, review, edited_text=adjusted)
            await self.repository.db.commit()
        elif disputed and review.status == "UNAVAILABLE" and review.receipt is None:
            # Retry from the parent's tab, never from the original OCR. A
            # reload still sees a hold, with neither version available.
            save_decision(current, PageDecision("REVIEW_REQUIRED", "PARENT_EDIT_RETRY"), edited_text=adjusted)
            await self.repository.db.commit()
        elif disputed or review.status == "APPROVED" or (
            review.status == "REVIEW_REQUIRED" and review.reason not in {"CHECK_SPELLING", "PRINT_DIFFERS"}
        ):
            # Even a nominal approval with a mismatched receipt is unavailable.
            # A new safety objection must also retire a previously editable
            # spelling draft, or reopening the job would still expose it.
            held = review if review.status != "APPROVED" else PageDecision(
                "UNAVAILABLE", "NO_CURRENT_REVIEW",
            )
            save_decision(current, held)
            await self.repository.db.commit()
        else:
            await self._release_db_read_txn()
        return await self._build_scan_response(
            actor_id=actor_id, child_id=child_id,
            ocr_result={
                "text": adjusted,
                "words": list(payload.get("words") or []),
                "metadata": dict(payload.get("ocr_meta") or {}),
            },
            scan_job_id=job_id, request_id=request_id, idempotency_key=None, book_id=book_id,
            elapsed_ms=round((time.perf_counter() - started) * 1000),
            decision=review, image_sha256=sha, submitted_sha=original,
        )

    async def cancel_scan_page_job(
        self,
        actor_id: UUID,
        job_id: UUID,
        *,
        request_id: str,
    ) -> LocalOcrPageScanJobRead:
        role = await self.repository.profile_role(actor_id)
        if role != "parent":
            raise HTTPException(status_code=403, detail="Parent access required")

        job_service = OcrInferenceJobService(self.repository.db)
        job = await job_service.repo.get(job_id)
        if (
            job is None
            or job.JobKind != JOB_KIND_LOCAL_SCAN
            or job.OwnerUserId != actor_id
        ):
            raise HTTPException(status_code=404, detail="Scan OCR job not found")

        await job_service.cancel_job(job_id, reason="USER_CANCELLED")
        refreshed = await job_service.repo.get(job_id) or job
        # Cancelling returns the current worker state for the next queued job.
        return await self._job_response(job_service, refreshed, request_id=request_id, refresh_worker=True)


async def cleanup_expired_local_scan_objects(
    max_age_hours: int = 24,
    *,
    now: datetime | None = None,
    limit: int = 100,
    db: Any | None = None,
) -> int:
    """Sweep temporary `local-scans/` objects in private Storage for terminal jobs older than max_age_hours.

    Active/queued jobs (`QUEUED`, `CLAIMED`, `RUNNING`, `FAILED_RETRYABLE`) are NEVER cleaned up
    while waiting for the remote OCR worker (even when the laptop worker is turned off for 24-72+ hours).
    """
    from sqlalchemy.ext.asyncio import AsyncSession
    from app.database.session import AsyncSessionLocal

    current = now or datetime.now(timezone.utc)
    cutoff = current - timedelta(hours=max(1, int(max_age_hours)))
    cleaned = 0

    async def _sweep(session: Any) -> int:
        nonlocal cleaned
        job_svc = OcrInferenceJobService(session)
        rows = await job_svc.repo.expired_scan_images(
            job_kind=JOB_KIND_LOCAL_SCAN, cutoff=cutoff, limit=limit
        )
        if isinstance(session, AsyncSession):
            # Keep the cleanup snapshots across rollbacks and release the pool
            # permit before Storage I/O. The marker is merged under a fresh lock.
            for row in rows:
                session.expunge(row)
            await session.rollback()
        changed = False
        for row in rows:
            image_path = str(getattr(row, "ImagePath", "") or "")
            meta = dict(getattr(row, "ProcessingMeta", None) or {})
            if not image_path.startswith("local-scans/") or meta.get("temp_image_cleaned"):
                continue
            await job_svc._cleanup_local_scan_temp_object(row)
            if (getattr(row, "ProcessingMeta", None) or {}).get("temp_image_cleaned"):
                cleaned += 1
                changed = True
        if changed:
            await session.commit()
        return cleaned

    if db is not None:
        return await _sweep(db)
    async with AsyncSessionLocal() as session:
        return await _sweep(session)
