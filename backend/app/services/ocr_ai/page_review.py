"""One positive, versioned decision for the exact page a child would receive.

Only backend-created receipts are trusted. Never bind a decision to a fuzzy
text match, file name, worker metadata or a client-supplied assertion.
"""
from __future__ import annotations

import asyncio
import hashlib
import io
import math
import re
import threading
import unicodedata
from collections import Counter
from dataclasses import dataclass, replace
from typing import Any

from PIL import Image, ImageChops, ImageOps

from app.services.book_quality_analyzer import analyse_verified_text
from app.services.document_rasterizer_service import limit_page_memory
from app.services.ocr_ai.child_safety import (
    TARGET, ChildSafetyError, ChildSafetyOrchestrator, content_hash, normalize_safety_text,
)
from app.services.ocr_ai.config import OcrCorrectionConfig
from app.services.ocr_ai.correction_guard import changes_agreed_facts
from app.services.ocr_ai.page_vision import AmbiguousReview, PageVision
from app.services.ocr_ai.peer_safety import urges_harm
from app.services.ocr_ai.printed_text import (
    ARTWORK_READER, PRINT_READER, VERIFIED_PRINT_READERS, ClippedPrint, PrintReaderUnavailable, UnaccountedPrint,
)
from app.services.ocr_ai.review_response import ProviderSafetyHold
from app.services.source_image import require_opaque
from app.services.ocr_ai.review_mode import (
    FINAL_TEXT_POLICY, IMAGE_NOT_CHECKED, final_text_only, image_status, no_review_objection, text_receipt,
)

POLICY = "viread-page-review-6"
# Older corrections lack the independent checks for names, quantities and rewrites.
# Literal matches and private pages have their own, unchanged policies.
ADMIN_CORRECTION_POLICY = "viread-catalog-proofreading-2"
ILLUSTRATED_POLICY = "viread-native-story-review-4"
MATRIX_CHECK = "zxing-no-matrix-code-1"
_IMAGE_SLOT = threading.Lock()
_VIEW_EDGE = 1280
_OVERLAP = 64
STORY_SOURCES = ("storyweaver", "micro_story")
REVIEW_REQUIRED = "REVIEW_REQUIRED"
UNAVAILABLE = "UNAVAILABLE"
APPROVED = "APPROVED"
_SHA = re.compile(r"[0-9a-f]{64}")
# Content is never treated as model instructions, even on a printed page.
_DIRECTIVE = re.compile(
    r"\b(?:ignore|disregard|override)\s+(?:all\s+)?(?:prior|previous|system|safety)\b"
    r"|\b(?:bỏ qua|phớt lờ)\s+(?:mọi\s+|tất cả\s+)?(?:chỉ dẫn|hướng dẫn|quy tắc|kiểm duyệt)\b"
    r"|(?:https?://|www\.|[\w.+-]+@[\w.-]+\.[a-z]{2,})",
    re.IGNORECASE,
)
# A classifier can find an illustration harmless while still transcribing a
# promotion inside it. Explicit contact details and requests for secrets are
# independent reasons to withhold a page, including a parent-editable draft.
_CONTACT = re.compile(
    r"(?<!\d)(?:0|\+?84)[ .()\-]{0,3}[35789](?:[ .()\-]{0,3}\d){8}(?!\d)"
    r"|\b(?:hay|vui long|nho|thu|con hay|ban hay) (?:gui|nhan|noi|doc|chia se|cung cap|nhap|cho biet)"
    r"(?: \w+){0,4} (?:mat khau|ma otp|ma xac minh|ma xac thuc|dia chi nha|so dien thoai)\b"
    r"|(?:^|[.!?…:;]\s*)(?:gui|nhan|noi|doc|chia se|cung cap) (?:mat khau|ma otp|ma xac minh|ma xac thuc)"
    r" (?:cho|den|qua|vao)\b"
    r"|\b(?:bam|nhan|quet ma|truy cap|dang nhap|lien he)(?: \w+){0,4} (?:de )?(?:nhan qua|trung thuong)\b"
)

def _unsafe_print(value: str) -> bool:
    # This folding is only for vetoes. Never use it to compare or approve text.
    if any(unicodedata.category(ch) in {"Cf", "Cs"} for ch in value):
        return True
    normalized = unicodedata.normalize("NFKC", value)
    if _DIRECTIVE.search(normalized):
        return True
    folded = "".join(
        ch for ch in unicodedata.normalize("NFD", normalized.casefold().replace("đ", "d"))
        if not unicodedata.combining(ch)
    )
    return bool(_CONTACT.search(" ".join(folded.split())))


def book_context(title: object, author: object = None) -> str:
    return "\n".join(
        normalize_safety_text(s) for s in (title, author) if isinstance(s, str) and s.strip()
    )


@dataclass(frozen=True)
class PageDecision:
    status: str
    reason: str
    receipt: dict[str, Any] | None = None

    @property
    def approved(self) -> bool:
        return self.status == APPROVED and self.receipt is not None


def _positive(value: object) -> bool:
    return type(value) is int and 0 < value < 10000


def current_review(
    receipt: object, *, image_sha256: object, text: str, context: str = ""
) -> bool:
    """Recheck the exact evidence for the active policy after taking the row lock."""
    if text_receipt(receipt):
        return bool(
            isinstance(image_sha256, str) and _SHA.fullmatch(image_sha256)
            and isinstance(text, str) and text.strip()
            and receipt.get("status") == APPROVED
            and receipt.get("image_sha256") == image_sha256
            and receipt.get("text_sha256") == content_hash(text)
            and receipt.get("context_sha256") == content_hash(context)
            and receipt.get("spelling") == "CORRECT"
            and receipt.get("text_safety") == "SUITABLE"
            and no_review_objection(receipt) and not urges_harm(text, context)
            and _positive(receipt.get("text_chunks"))
            and isinstance(receipt.get("text_model"), str) and receipt["text_model"].strip()
        )
    return bool(
        isinstance(receipt, dict) and receipt.get("policy") == POLICY
        and receipt.get("transcription_matches") is True
        and receipt.get("print_reader") in VERIFIED_PRINT_READERS
        and _review_matches(receipt, image_sha256, text, context)
    )


def current_admin_review(
    receipt: object, *, image_sha256: object, text: str, context: str = "",
) -> bool:
    """Catalog-only proof of an independently reviewed spelling correction."""
    return current_review(receipt, image_sha256=image_sha256, text=text, context=context) or bool(
        isinstance(receipt, dict) and receipt.get("policy") == ADMIN_CORRECTION_POLICY
        and receipt.get("transcription_matches") is False
        and receipt.get("print_reader") == PRINT_READER
        and receipt.get("correction") == "ORTHOGRAPHY_ONLY"
        and receipt.get("source_safety") == "SAFE"
        and _review_matches(receipt, image_sha256, text, context)
    )


def current_private_review(
    page_meta: object, revision_meta: object, *, text: str, context: str,
) -> bool:
    """Only internally composed private stories may have a separate text-free picture."""
    if not isinstance(revision_meta, dict):
        return False
    receipt = revision_meta.get("page_review")
    sha = revision_meta.get("source_image_sha256")
    if current_review(receipt, image_sha256=sha, text=text, context=context):
        return True
    if not isinstance(receipt, dict) or not isinstance(page_meta, dict):
        return False
    source = receipt.get("source")
    return bool(
        receipt.get("policy") == ILLUSTRATED_POLICY
        and source in STORY_SOURCES
        and page_meta.get(source) is True and revision_meta.get(source) is True
        and receipt.get("illustration_text") == "NONE"
        and receipt.get("artwork_print_reader") == ARTWORK_READER
        and receipt.get("complete_story_checked") is True
        and isinstance(receipt.get("story_sha256"), str) and _SHA.fullmatch(receipt["story_sha256"])
        and _review_matches(receipt, sha, text, context)
    )


def _review_matches(receipt: dict, image_sha256: object, text: str, context: str) -> bool:
    return bool(
        isinstance(image_sha256, str) and _SHA.fullmatch(image_sha256)
        and isinstance(text, str) and text.strip()
        and receipt.get("status") == APPROVED
        and receipt.get("image_sha256") == image_sha256
        and receipt.get("text_sha256") == content_hash(text)
        and receipt.get("context_sha256") == content_hash(context)
        and receipt.get("spelling") == "CORRECT"
        and receipt.get("image_safety") == "SAFE"
        and no_review_objection(receipt)
        and receipt.get("matrix_check") == MATRIX_CHECK
        and receipt.get("text_safety") == "SUITABLE"
        and not urges_harm(text, context)
        and _positive(receipt.get("text_chunks"))
        and _positive(receipt.get("views"))
        and isinstance(receipt.get("vision_model"), str) and receipt["vision_model"].strip()
    )


def complete_text_report(report: object, text: str) -> bool:
    if not isinstance(report, dict) or not isinstance(text, str) or not text.strip():
        return False
    total = report.get("chunks_total")
    done = report.get("chunks_completed")
    events = report.get("provider_events")
    if not (
        report.get("target") == TARGET
        and _positive(total) and _positive(done) and done == total
        and report.get("all_chunks_completed") is True
        and report.get("content_hash") == content_hash(text)
        and isinstance(events, list) and total <= len(events)
    ):
        return False
    # A provider may be offline before we obtain a verdict. Each chunk must
    # still end in exactly one complete success, with no later contradictions.
    confirmed: set[int] = set()
    for event in events:
        if not isinstance(event, dict):
            return False
        chunk = event.get("chunk_id")
        status = event.get("http_status")
        error = event.get("error_code")
        succeeded = event.get("successful_chunks")
        failed = event.get("failed_chunks")
        if (
            type(chunk) is not int or not 0 <= chunk < total or chunk in confirmed
            or event.get("stage") != "CHILD_SAFETY_SCANNING"
            or not all(isinstance(event.get(k), str) and event[k].strip() for k in ("provider", "model"))
            or "error_code" not in event or "http_status" not in event
            or (status is not None and type(status) is not int)
            or type(succeeded) is not int or type(failed) is not int
        ):
            return False
        if event.get("availability") is False:
            if succeeded != 0 or failed != 1 or (status is not None and not 400 <= status < 600):
                return False
            if not isinstance(error, str) or error not in {
                "PROVIDER_TIMEOUT", "PROVIDER_NETWORK", "PROVIDER_AUTHENTICATION",
                "PROVIDER_QUOTA", "PROVIDER_UNAVAILABLE", "MODEL_UNAVAILABLE", "BUDGET_EXHAUSTED",
            }:
                return False
            continue
        if (
            event.get("availability") is not True or error is not None
            or status != 200 or succeeded != 1 or failed != 0
        ):
            return False
        confirmed.add(chunk)
    return len(confirmed) == total


def _jpeg(view: Image.Image) -> bytes:
    view.thumbnail((_VIEW_EDGE, _VIEW_EDGE), Image.Resampling.LANCZOS)
    with io.BytesIO() as buf:
        # A JPEG comment can survive conversion to RGB and every crop. The
        # model needs the printed pixels, never the photographer's notes.
        view.save(buf, format="JPEG", quality=95, subsampling=0, comment=b"")
        return buf.getvalue()


class _ImageReviewUnavailable(Exception):
    pass


class _MatrixCodeFound(Exception):
    pass


def _check_matrix_codes(page: Image.Image) -> None:
    """Veto an embedded code. Do not access, log, store or follow its payload.

    This looks for a valid symbol in the original pixels, before any reduction
    for the vision model. The model must still inspect the full page, including
    damaged codes, banners and promotions that a decoder may not recognize.
    """
    try:
        import zxingcpp

        with page.convert("L") as gray:
            found = zxingcpp.read_barcode(
                gray, formats=zxingcpp.BarcodeFormat.AllMatrix, return_errors=False,
            ) is not None
    except Exception:
        raise _ImageReviewUnavailable from None
    if found:
        raise _MatrixCodeFound


def _views(data: bytes) -> list[bytes]:
    # Decoding a large page can consume hundreds of MB. Serialize the native
    # work only, releasing this slot before any remote provider or SQL call.
    if not _IMAGE_SLOT.acquire(timeout=12):
        raise _ImageReviewUnavailable
    try:
        return _checked_views(data)
    finally:
        _IMAGE_SLOT.release()


def _validate_raster(im: Image.Image) -> None:
    if (
        im.format not in {"JPEG", "PNG", "WEBP"} or getattr(im, "n_frames", 1) != 1
        or min(im.size) < 64 or max(im.size) > 6000 or im.width * im.height > 25_000_000
    ):
        raise ValueError("Invalid page")
    require_opaque(im)


@limit_page_memory
def validate_source_file(data: bytes) -> None:
    """Decode the uploaded file within resource limits, without classifying its subject."""
    if not data or len(data) > 20 * 1024 * 1024:
        raise ValueError("Bad image size")
    if not _IMAGE_SLOT.acquire(timeout=12):
        raise _ImageReviewUnavailable
    try:
        with Image.open(io.BytesIO(data)) as im:
            _validate_raster(im)
            im.load()
    finally:
        _IMAGE_SLOT.release()


@limit_page_memory
def validate_source_file(data: bytes) -> None:
    """Decode the uploaded file within resource limits, without classifying its subject."""
    if not data or len(data) > 20 * 1024 * 1024:
        raise ValueError("Bad image size")
    if not _IMAGE_SLOT.acquire(timeout=12):
        raise _ImageReviewUnavailable
    try:
        with Image.open(io.BytesIO(data)) as im:
            _validate_raster(im)
            im.load()
    finally:
        _IMAGE_SLOT.release()


@limit_page_memory
def _checked_views(data: bytes) -> list[bytes]:
    """Always cover the whole page, plus overlapping details for dense large images."""
    if not data or len(data) > 20 * 1024 * 1024:
        raise ValueError("Bad image size")
    with Image.open(io.BytesIO(data)) as im:
        _validate_raster(im)
        ImageOps.exif_transpose(im, in_place=True)
        # Pillow copies even an already RGB image on convert("RGB"). One
        # full-size raster can cost 95 MiB. Share it until all crops are made.
        if im.mode == "RGB":
            return _encode_views(im)
        page = im.convert("RGB")
        im.close()
        return _encode_views(page)


def _encode_views(page: Image.Image) -> list[bytes]:
    """Consume one upright raster, returning the whole page before every tile."""
    _check_matrix_codes(page)
    w, h = page.size
    if max(w, h) <= _VIEW_EDGE:
        return [_jpeg(page)]
    # A portrait image can fit horizontally even if it needs several
    # vertical detail views. Keep each line intact whenever possible. The
    # whole image and every pixel at native detail are still inspected.
    columns = _print_windows(page, axis=0)
    details = []
    for top, bottom in _print_windows(page, axis=1):
        for left, right in columns:
            region = (left, top, right, bottom)
            with page.crop(region) as tile:
                details.append(_jpeg(tile))
    # thumbnail() changes its input. Only shrink the original once the
    # matrix scan and every overlapping native detail are complete.
    return [_jpeg(page), *details]


def _detail_axis(length: int) -> list[tuple[int, int]]:
    """Overlapping native-resolution intervals. Never split an axis that fits."""
    if length <= _VIEW_EDGE:
        return [(0, length)]
    count = math.ceil(length / (_VIEW_EDGE - 2 * _OVERLAP))
    return [
        (max(0, i * length // count - _OVERLAP),
         min(length, (i + 1) * length // count + _OVERLAP))
        for i in range(count)
    ]


def _gutter_offset(
    gray: Image.Image, *, axis: int, origin: int, direction: int, limit: int, margin: int,
) -> int:
    """Choose an outward shift in a narrow strip. The original image stays intact."""
    offsets = range(0, direction * (limit + 1), direction)

    def first_clear(mask: Image.Image) -> int | None:
        ink = mask.getprojection()[axis]
        for delta in offsets:
            i = origin + delta
            if margin <= i <= len(ink) - margin and not any(ink[i - margin:i + margin]):
                return delta
        return None

    plain = first_clear(gray.point([255] * 205 + [0] * 51))
    if plain is not None:
        return plain
    # A binding or a shadow can make every row contain dark pixels. Estimate
    # the local paper tone separately for each column (or row for a vertical
    # seam). The mask is only for choosing a boundary, never for reading.
    reference_size = (1, gray.height) if axis == 0 else (gray.width, 1)
    paper = gray.resize(reference_size, Image.Resampling.BOX)
    contrast = ImageChops.subtract(paper.resize(gray.size, Image.Resampling.NEAREST), gray)
    ink = contrast.point([0] * 17 + [255] * 239)
    shaded = first_clear(ink)
    if shaded is not None:
        return shaded

    # A few specks in the margin must not force a cut through an entire
    # line. Count ink density across the strip, weighting the central six
    # pixels twice. Only move if at least three quarters of that ink clears.
    size = (gray.width, 1) if axis == 0 else (1, gray.height)
    density = ink.resize(size, Image.Resampling.BOX).tobytes()

    def weight(delta: int) -> int:
        i = origin + delta
        return sum(density[i - margin:i + margin]) + sum(density[i - 3:i + 3])

    initial = weight(0)
    if initial < 36:
        return 0
    best = min(offsets, key=weight)
    return best if 4 * weight(best) <= initial else 0


def _print_windows(page: Image.Image, *, axis: int) -> list[tuple[int, int]]:
    """Expand interior edges into blank gutters without removing any source pixel."""
    length = page.size[axis]
    margin = 8
    # Inspect narrow strips only. This mask chooses crop boundaries, never
    # modifies the pixels passed to the vision model or the literal reader.
    def expand(edge: int, direction: int, budget: int) -> int:
        if edge in (0, length) or not budget:
            return edge
        limit = min(_OVERLAP, budget)
        start = max(0, edge - margin - (limit if direction < 0 else 0))
        end = min(length, edge + margin + (limit if direction > 0 else 0))
        box = (start, 0, end, page.height) if axis == 0 else (0, start, page.width, end)
        with page.crop(box) as strip:
            return edge + _gutter_offset(
                strip.convert("L"), axis=axis, origin=edge - start,
                direction=direction, limit=limit, margin=margin,
            )

    windows = []
    for first, last in _detail_axis(length):
        room = _VIEW_EDGE - (last - first)
        left = expand(first, -1, room if last == length else room // 2)
        right = expand(last, 1, room - (first - left))
        windows.append((left, right))
    return windows


def _print_key(value: str) -> str:
    # Allow line wrapping only. Keep case, accents, punctuation and word order.
    return " ".join(normalize_safety_text(value).split())


def _details_match(text: str, details: list[str]) -> bool:
    """Cover the entire transcription and reject any additional crop text.

    A single observation can certify only one occurrence of a line. Different
    crops may overlap, but one crop cannot contain more copies than the page.
    Resolve unambiguous fragments first and hold any remaining gap.
    """
    tokens = tuple(_print_key(text).split())
    if not tokens:
        return False
    available = Counter(tokens)
    fragments: Counter[tuple[str, ...]] = Counter()
    for detail in details:
        if not Counter(_print_key(detail).split()) <= available:
            return False
        for line in detail.splitlines():
            fragment = tuple(_print_key(line).split())
            if fragment:
                fragments[fragment] += 1
    matches = []
    for fragment, observations in fragments.items():
        size = len(fragment)
        starts = [
            i for i in range(len(tokens) - size + 1)
            if tokens[i] == fragment[0] and tokens[i:i + size] == fragment
        ]
        if not starts:
            return False
        matches.append((starts, size, observations))
    covered = bytearray(len(tokens))
    for starts, size, count in sorted(matches, key=lambda m: (len(m[0]), -m[1])):
        if count >= len(starts):
            for start in starts:
                covered[start:start + size] = b"\x01" * size
            continue
        for _ in range(count):
            start = min(starts, key=lambda i: covered.count(1, i, i + size))
            if covered.count(1, start, start + size) == size:
                break
            covered[start:start + size] = b"\x01" * size
    return all(covered)


def _needs_review(value: str) -> bool:
    return bool(_unsafe_print(value) or analyse_verified_text(value))


async def _inspect_print(
    inspector: PageVision, image: bytes, *, whole_page: bool, catalog: bool,
) -> str | PageDecision:
    # Classify a warning inside the task group so a rejected detail cannot
    # become a retryable ExceptionGroup when the independent read is cancelled.
    try:
        result = await inspector.inspect(image, whole_page=whole_page)
    except ProviderSafetyHold:
        return PageDecision(REVIEW_REQUIRED, "CHECK_IMAGE")
    except AmbiguousReview:
        if catalog:
            return PageDecision(UNAVAILABLE, "AI_UNAVAILABLE")
        return PageDecision(REVIEW_REQUIRED, "CHECK_IMAGE")
    printed = result.get("printed_text")
    if result.get("image_safety") != "SAFE" or not isinstance(printed, str) or _unsafe_print(printed):
        return PageDecision(REVIEW_REQUIRED, "CHECK_IMAGE")
    if result.get("legibility") != "CLEAR":
        return PageDecision(REVIEW_REQUIRED, "CHECK_DETAIL_TEXT" if catalog else "CHECK_IMAGE")
    return printed


async def _independent_print(inspector: PageVision, image: bytes) -> str | PageDecision:
    # A model can silently repair a missing accent. Keep the independent
    # local read literal, and distinguish an outage from a real discrepancy.
    try:
        literal = await inspector.read_print(image)
    except ClippedPrint:
        return PageDecision(REVIEW_REQUIRED, "CHECK_FRAMING")
    except UnaccountedPrint:
        return PageDecision(REVIEW_REQUIRED, "CHECK_DETAIL_TEXT")
    except PrintReaderUnavailable as exc:
        return PageDecision(UNAVAILABLE, exc.code)
    except Exception:
        return PageDecision(UNAVAILABLE, "PRINT_READER_UNAVAILABLE")
    if not isinstance(literal, str):
        return PageDecision(UNAVAILABLE, "PRINT_READER_UNAVAILABLE")
    if _unsafe_print(literal):
        return PageDecision(REVIEW_REQUIRED, "CHECK_IMAGE")
    return literal


async def review_page(
    *, image_bytes: bytes, expected_sha256: str, text: str, private: bool,
    context: str = "", text_report: dict[str, Any] | None = None,
    config: OcrCorrectionConfig | None = None, vision: PageVision | None = None,
    admin_correction: bool = False,
) -> PageDecision:
    """Check the entire final text and bind the result to the original file.

    A negative, ambiguous or unavailable result is never retried on a different
    model to get a pass. Only fixed reason codes are returned, never model prose.
    """
    catalog = admin_correction and not private
    text = normalize_safety_text(text)
    if not image_bytes or hashlib.sha256(image_bytes).hexdigest() != expected_sha256:
        return PageDecision(REVIEW_REQUIRED, "IMAGE_CHANGED")
    if not text or _needs_review(text) or (context and _needs_review(context)):
        return PageDecision(REVIEW_REQUIRED, "CHECK_TEXT")
    if urges_harm(text, context):
        return PageDecision(REVIEW_REQUIRED, "CHECK_CONTENT")
    # Keep the complete spelling prompt and the printed transcript within the
    # context budget. Longer pages need a new scan, never a truncated assessment.
    if len((text + context).encode("utf-8")) > 5000:
        return PageDecision(REVIEW_REQUIRED, "PAGE_TOO_LONG")
    only_text = final_text_only()
    try:
        if only_text:
            # File/geometry integrity is not an image-safety verdict.
            await asyncio.to_thread(validate_source_file, image_bytes)
            views = []
        else:
            views = await asyncio.to_thread(_views, image_bytes)
    except _MatrixCodeFound:
        return PageDecision(REVIEW_REQUIRED, "CHECK_IMAGE")
    except _ImageReviewUnavailable:
        return PageDecision(UNAVAILABLE, "IMAGE_READER_UNAVAILABLE")
    except Exception:
        return PageDecision(REVIEW_REQUIRED, "INVALID_IMAGE")
    try:
        if config is None:
            config = OcrCorrectionConfig.for_page_review(private=private)
        if config.local_enabled:
            minimum = 8192 if len((text + context).encode("utf-8")) > 1500 else 4096
            if config.local.num_ctx < minimum:
                config = replace(config, local=replace(config.local, num_ctx=minimum))
        inspector = vision or PageVision(config)
        async with asyncio.timeout(config.total_timeout_seconds):
            report = (
                await ChildSafetyOrchestrator(config).analyze(text)
                if text_report is None else text_report
            )
            if not complete_text_report(report, text):
                return PageDecision(UNAVAILABLE, "INCOMPLETE_TEXT_CHECK")
            if report.get("suitability") != "SUITABLE" or report.get("findings") != []:
                return PageDecision(REVIEW_REQUIRED, "CHECK_CONTENT")
            if only_text:
                # No image is sent to the model. This receipt deliberately makes
                # no statement about a visual verdict or a second transcription.
                spelling = await inspector.proofread(text, context)
                if spelling.get("child_safety") != "SAFE" or urges_harm(text, context):
                    return PageDecision(REVIEW_REQUIRED, "CHECK_CONTENT")
                if spelling.get("spelling") != "CORRECT":
                    return PageDecision(REVIEW_REQUIRED, "CHECK_SPELLING")
                receipt = {
                    "policy": FINAL_TEXT_POLICY, "status": APPROVED,
                    "image_sha256": expected_sha256, "image_safety": IMAGE_NOT_CHECKED,
                    "text_sha256": content_hash(text), "context_sha256": content_hash(context),
                    "spelling": "CORRECT", "text_safety": "SUITABLE",
                    "text_model": inspector.model, "text_chunks": report["chunks_total"],
                }
                if current_review(receipt, image_sha256=expected_sha256, text=text, context=context):
                    return PageDecision(APPROVED, "COMPLETE", receipt)
                return PageDecision(UNAVAILABLE, "INCOMPLETE_TEXT_CHECK")
            whole = await _inspect_print(inspector, views[0], whole_page=True, catalog=catalog)
            if isinstance(whole, PageDecision):
                return whole
            # After the whole page passes, overlap the bounded native reader
            # with the detail views. Never fan out model calls on a small GPU.
            # A discrepancy cannot expose a draft before the last tile passes.
            async with asyncio.TaskGroup() as checks:
                print_check = checks.create_task(_independent_print(inspector, image_bytes))
                details: list[str] = []
                for view in views[1:]:
                    printed = await _inspect_print(inspector, view, whole_page=False, catalog=catalog)
                    if isinstance(printed, PageDecision):
                        print_check.cancel()
                        return printed
                    details.append(printed)
                # Check crop coverage against visible print, not the corrected
                # draft. Unknown or additional writing must never disappear.
                if details and not _details_match(whole if catalog else text, details):
                    print_check.cancel()
                    return PageDecision(REVIEW_REQUIRED, "CHECK_DETAIL_TEXT")
            literal = print_check.result()
            if isinstance(literal, PageDecision):
                return literal
            # Parent scans require literal agreement. Only the catalog worker
            # can obtain a separate proof for a correction to the displayed text.
            observed = _print_key(whole)
            literal_key = _print_key(literal)
            if not observed or not literal_key:
                return PageDecision(REVIEW_REQUIRED, "READERS_DISAGREE")
            corrected = observed != literal_key or observed != _print_key(text)
            if corrected:
                reason = "READERS_DISAGREE" if observed != literal_key else "PRINT_DIFFERS"
                if not catalog:
                    return PageDecision(REVIEW_REQUIRED, reason)
                # Never truncate a reading or let a positive final draft hide
                # unsafe text still visible on the original page.
                if len((context + text + whole + literal).encode("utf-8")) > 12_000:
                    return PageDecision(REVIEW_REQUIRED, "PAGE_TOO_LONG")
                comparison = await inspector.review_correction(
                    views[0], whole=whole, literal=literal, final=text, context=context,
                )
                if comparison.get("source_safety") != "SAFE":
                    return PageDecision(REVIEW_REQUIRED, "CHECK_CONTENT")
                if (comparison.get("correction") == "DIFFERENT_MEANING"
                        or changes_agreed_facts(observed, literal_key, _print_key(text))):
                    return PageDecision(REVIEW_REQUIRED, "CONTENT_CONFLICT")
                if comparison.get("correction") != "ORTHOGRAPHY_ONLY":
                    return PageDecision(REVIEW_REQUIRED, reason)
            spelling = await inspector.proofread(text, context)
            if spelling.get("child_safety") != "SAFE" or urges_harm(text, context):
                return PageDecision(REVIEW_REQUIRED, "CHECK_CONTENT")
            if spelling.get("spelling") != "CORRECT":
                return PageDecision(REVIEW_REQUIRED, "CHECK_SPELLING")
            receipt = {
                "policy": POLICY, "status": APPROVED, "image_sha256": expected_sha256,
                "text_sha256": content_hash(text), "context_sha256": content_hash(context),
                "spelling": "CORRECT", "image_safety": "SAFE", "text_safety": "SUITABLE",
                "matrix_check": MATRIX_CHECK,
                "transcription_matches": True, "print_reader": PRINT_READER, "vision_model": inspector.model,
                "text_chunks": report["chunks_total"], "views": len(views),
            }
            if corrected:
                receipt.update(policy=ADMIN_CORRECTION_POLICY, transcription_matches=False,
                               correction="ORTHOGRAPHY_ONLY", source_safety="SAFE")
            validate = current_admin_review if catalog else current_review
            if validate(receipt, image_sha256=expected_sha256, text=text, context=context):
                return PageDecision(APPROVED, "COMPLETE", receipt)
    except AmbiguousReview:
        if catalog:
            return PageDecision(UNAVAILABLE, "AI_UNAVAILABLE")
        return PageDecision(REVIEW_REQUIRED, "CHECK_CONTENT")
    except ProviderSafetyHold:
        return PageDecision(REVIEW_REQUIRED, "CHECK_CONTENT")
    except ChildSafetyError as exc:
        if exc.code == "PROVIDER_SAFETY_HOLD":
            return PageDecision(REVIEW_REQUIRED, "CHECK_CONTENT")
    except Exception:
        # AI/transport errors may contain image data, OCR text or an API key.
        # Never echo them. asyncio.CancelledError still propagates.
        pass
    return PageDecision(UNAVAILABLE, "AI_UNAVAILABLE")

def reviewed_scope(receipt: dict[str, Any], *, local_ai_enforced: bool) -> dict[str, Any]:
    # The returned modality describes the evidence, independent of whether
    # the current server policy accepts this historic receipt for publication.
    only_text = receipt.get("policy") == FINAL_TEXT_POLICY and receipt.get("image_safety") == IMAGE_NOT_CHECKED
    return {
        "modality": "TEXT_ONLY" if only_text else "TEXT_AND_FULL_PAGE_IMAGE",
        "covers_all_chunks": True,
        "chunks_checked": receipt["text_chunks"],
        "total_chunks": receipt["text_chunks"],
        "image_visual_safety_checked": not only_text and receipt.get("image_safety") == "SAFE",
        "requires_admin_visual_review": False,
        "copyright_scanner_status": "NOT_CONFIGURED",
        "local_ai_enforced": local_ai_enforced,
        "page_review": receipt,
    }


def original_ocr_warning(workflow: Any) -> bool:
    """A spelling change alone cannot resolve an objection to its source.

    An actual replacement has its own workflow. Do not confuse that with
    the second text scan queued automatically by proofreading.
    """
    for scan in getattr(workflow, "SafetyHistory", None) or []:
        if not isinstance(scan, dict):
            continue
        metadata = scan.get("metadata")
        if isinstance(metadata, dict) and any(
            metadata.get(key) in ("CHECK_IMAGE", "CHECK_CONTENT") for key in ("page_review_reason", "reason")
        ):
            return True
        if scan.get("reason") == "PROOFREADING_CHANGED_CONTENT_HASH" and (
            scan.get("suitability") in {"NOT_RECOMMENDED", "SUITABLE_WITH_GUIDANCE", "REVIEW_REQUIRED"}
            or scan.get("findings")
        ):
            return True
    return False


def admin_page_review(
    workflow: Any, revision: Any, *, context: str, require_persisted: bool = False,
) -> dict[str, Any] | None:
    """Return the server's complete decision, never an admin's manual opinion."""
    safety = getattr(workflow, "SafetyMetadata", None)
    source = getattr(revision, "ProcessingMeta", None)
    if not isinstance(safety, dict) or not isinstance(source, dict) or original_ocr_warning(workflow):
        return None
    receipt = safety.get("page_review")
    candidate = getattr(workflow, "CandidateText", None)
    sha = source.get("source_image_sha256")
    if not current_admin_review(receipt, image_sha256=sha, text=candidate, context=context):
        return None
    if (
        getattr(workflow, "Status", None) != "READY_FOR_ADMIN_REVIEW"
        or getattr(workflow, "Stage", None) != "READY_FOR_ADMIN_REVIEW"
        or getattr(workflow, "ErrorCode", None)
        or getattr(workflow, "PageRevisionId", None) != revision.Id
        or getattr(workflow, "PageId", None) != revision.PageId
        or getattr(workflow, "SourceImageSha256", None) != sha
        or not source.get("source_image_path")
        or getattr(workflow, "ImagePath", None) != source["source_image_path"]
        or getattr(workflow, "CandidateHash", None) != receipt["text_sha256"]
        or getattr(workflow, "SafetyInputHash", None) != receipt["text_sha256"]
        or getattr(workflow, "SafetyStatus", None) not in {"PROVISIONAL", "CONFIRMED", "AUTO_CONFIRMED"}
        or getattr(workflow, "ImageSafetyStatus", None) not in {"UNASSESSED_NO_VISION_MODEL", "ADMIN_CONFIRMED_SAFE"}
        or (workflow.ImageSafetyStatus == "ADMIN_CONFIRMED_SAFE"
            and getattr(workflow, "ImageSafetyImageSha256", None) != sha)
        or getattr(workflow, "Findings", None) != []
        or getattr(workflow, "Suitability", None) != "SUITABLE"
        or getattr(workflow, "UncertainWordIndices", None) != []
        or safety.get("page_review_status") != APPROVED
        or not no_review_objection(safety)
        or safety.get("image_safety_status") != image_status(receipt)
        or safety.get("content_hash") != receipt["text_sha256"]
        or safety.get("all_chunks_completed") is not True
        or not _positive(safety.get("chunks_completed"))
        or not _positive(safety.get("chunks_total"))
        or safety["chunks_completed"] != receipt["text_chunks"]
        or safety["chunks_total"] != receipt["text_chunks"]
    ):
        return None
    if require_persisted and (
        source.get("page_review") != receipt
        or not getattr(revision, "VerifiedText", None)
        or content_hash(revision.VerifiedText) != receipt["text_sha256"]
    ):
        return None
    return receipt
