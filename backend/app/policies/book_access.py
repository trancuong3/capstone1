"""Canonical Actor x Resource x State access policy for catalog and parent private books.

Every list, detail, preview, reading, history, management, and image endpoint must
use these expressions/helpers so private parent books can never leak across families,
into anonymous endpoints, into public catalog counts/searches, or past an Admin suspension.
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
from typing import Sequence
from uuid import UUID

from sqlalchemy import String, and_, cast, exists, func, literal, not_, or_, select, true
from sqlalchemy.orm import aliased
from sqlalchemy.sql import quoted_name
from sqlalchemy.sql.functions import Function

from app.services.ocr_ai.page_review import (
    ADMIN_CORRECTION_POLICY, ILLUSTRATED_POLICY, MATRIX_CHECK, POLICY, STORY_SOURCES,
)
from app.services.ocr_ai.peer_safety import SQL_PATTERN as PEER_HARM_INSTRUCTIONS
from app.services.ocr_ai.printed_text import ARTWORK_READER, PRINT_READER, VERIFIED_PRINT_READERS
from app.services.ocr_ai.review_mode import FINAL_TEXT_POLICY, IMAGE_NOT_CHECKED, final_text_only

from app.database.config import APP_ENVIRONMENT, SUPABASE_PRIVATE_BOOKS_BUCKET
from app.diagnostic_logging import log_diagnostic
from app.models import (
    AdminAiWorkflow,
    Book,
    BookPage,
    PageRevision,
    ParentBookPageSubmission,
    Profile,
)
from app.services.storage_service import (
    create_cached_signed_image_urls,
    create_cached_signed_image_urls_async,
    create_signed_image_url,
    is_local_storage_enabled,
)

logger = logging.getLogger(__name__)
_ORIGINAL_CREATE_SIGNED_IMAGE_URL = create_signed_image_url
_ORIGINAL_CREATE_CACHED_SIGNED_IMAGE_URLS_ASYNC = create_cached_signed_image_urls_async
PRIVATE_SIGNED_URL_TTL_SECONDS = 300

VISIBILITY_CATALOG = "CATALOG"
VISIBILITY_PARENT_PRIVATE = "PARENT_PRIVATE"
MODERATION_ACTIVE = "ACTIVE"
MODERATION_SUSPENDED = "SUSPENDED"


def is_catalog_book():
    """Match shared system catalog books only (never parent private books)."""
    return Book.VisibilityScope == VISIBILITY_CATALOG


def is_private_book():
    """Match parent-owned private books only."""
    return Book.VisibilityScope == VISIBILITY_PARENT_PRIVATE


# Ràng buộc sách riêng với phụ huynh sở hữu ngay trong truy vấn, bao gồm điều kiện vòng đời phù hợp
# thao tác.
def is_private_book_owned_by(actor_id: UUID, *, include_retired: bool = False):
    """Match private books owned by `actor_id` (management scope; includes drafts/suspended, excludes deleted/RETIRED by default)."""
    criteria = [
        Book.VisibilityScope == VISIBILITY_PARENT_PRIVATE,
        Book.OwnerParentId == actor_id,
    ]
    if not include_retired:
        criteria.append(Book.LifecycleStatus == "ACTIVE")
    return and_(*criteria)


def _private_page_has_incomplete_multipage_batch():
    """True when a committed page belongs to a multi-page upload batch that still has held/pending pages."""
    return exists(
        select(ParentBookPageSubmission.Id)
        .where(
            ParentBookPageSubmission.BookId == BookPage.BookId,
            ParentBookPageSubmission.BatchTotalPages > 1,
            cast(ParentBookPageSubmission.BatchId, String)
            == BookPage.ProcessingMeta["parent_submission_batch_id"].as_string(),
            ParentBookPageSubmission.WorkflowStatus.not_in(("ADDED_TO_BOOK", "CANCELLED")),
        )
        .correlate(BookPage)
    )


def unsafe_image_flag(revision_id, image_sha256):
    """A human hold applies to the revision and every copy of the same image.

    Use a separate alias so matching an approved workflow in the outer query
    cannot hide alerts recorded in another workflow. Legacy flags may lack a
    digest and therefore still apply to their own revision only.
    """
    # Fresh scans have no revision, so only a complete server-side digest
    # identifies the material. Never interpret missing input as "no hold".
    if revision_id is None and (
        image_sha256 is None
        or (isinstance(image_sha256, str) and not re.fullmatch(r"[0-9a-f]{64}", image_sha256))
    ):
        return true()
    flagged = aliased(AdminAiWorkflow)
    matches = [] if revision_id is None else [flagged.PageRevisionId == revision_id]
    if image_sha256 is not None:
        matches.extend((
            flagged.SourceImageSha256 == image_sha256,
            flagged.ImageSafetyImageSha256 == image_sha256,
        ))
    return exists(
        select(flagged.Id).where(
            # Keep this fixed status visible to the partial index even when
            # PostgreSQL chooses a generic plan for a prepared query.
            flagged.ImageSafetyStatus == literal("ADMIN_FLAGGED_UNSAFE", literal_execute=True),
            or_(*matches),
        ).correlate_except(flagged)
    )


def no_review_objection_sql(report):
    """Mirror no_review_objection() in queries that authorize child access."""
    return and_(
        func.jsonb_typeof(report).is_not_distinct_from("object"),
        or_(report["reason"].as_string().is_(None), report["reason"].as_string() == "COMPLETE"),
        or_(report["page_review_reason"].as_string().is_(None),
            report["page_review_reason"].as_string() == "COMPLETE"),
        # PostgreSQL ->> converts both missing keys and explicit JSON null to
        # SQL NULL. Only missing optional fields may use the legacy defaults.
        or_(func.jsonb_exists(report, "suitability").is_(False),
            report["suitability"].as_string().is_not_distinct_from("SUITABLE")),
        or_(func.jsonb_exists(report, "findings").is_(False), report["findings"] == []),
    )


def has_current_page_review():
    """Positive child-read gate, shared by catalog and private books.

    Revision markers alone cannot authorize reading. Bind the decision to the
    current raster, text and book metadata even when older rows say VERIFIED.
    """
    review = PageRevision.ProcessingMeta["page_review"]
    sha = PageRevision.ProcessingMeta["source_image_sha256"].as_string()
    checked_book = aliased(Book)
    context = func.concat_ws(
        "\n", func.nullif(func.btrim(checked_book.Title), ""),
        func.nullif(func.btrim(checked_book.Author), ""),
    )

    def digest(value):
        return func.encode(func.sha256(func.convert_to(value, "UTF8")), "hex")

    def urges_harm(value):
        # Match the Python/offline veto's NFKC folding without changing the
        # stored bytes, receipt digests or exact candidate comparison.
        # Quote the function name to use PostgreSQL's ordinary two-argument
        # call. The keyword form treats NFKC as a column in SQLite.
        folded = Function(quoted_name("normalize", True), value, "NFKC", type_=String())
        return folded.regexp_match(PEER_HARM_INSTRUCTIONS)

    full_evidence = and_(
        func.jsonb_contains(review, func.jsonb_build_object(
            "image_safety", "SAFE", "matrix_check", MATRIX_CHECK,
        )),
        func.jsonb_typeof(review["views"]) == "number",
        func.jsonb_typeof(review["vision_model"]) == "string",
        review["views"].as_string().regexp_match("^[1-9][0-9]{0,3}$"),
        func.length(func.btrim(review["vision_model"].as_string())) > 0,
    )
    text_evidence = and_(
        func.jsonb_contains(review, func.jsonb_build_object(
            "policy", FINAL_TEXT_POLICY, "image_safety", IMAGE_NOT_CHECKED,
        )),
        func.jsonb_typeof(review["text_model"]) == "string",
        func.length(func.btrim(review["text_model"].as_string())) > 0,
    ) if final_text_only() else False
    return and_(
        PageRevision.VerifiedText.is_not(None),
        func.length(func.btrim(PageRevision.VerifiedText)) > 0,
        PageRevision.ProcessingMeta["source_image_path"].as_string() == BookPage.ImagePath,
        sha.regexp_match("^[0-9a-f]{64}$"),
        ~unsafe_image_flag(PageRevision.Id, sha),
        no_review_objection_sql(review),
        func.jsonb_contains(review, func.jsonb_build_object(
            "status", "APPROVED", "spelling", "CORRECT", "text_safety", "SUITABLE",
        )),
        review["image_sha256"].as_string() == sha,
        review["text_sha256"].as_string() == digest(PageRevision.VerifiedText),
        # Old hashes can still match the exact command that a model misclassified.
        ~urges_harm(PageRevision.VerifiedText),
        func.jsonb_typeof(review["text_chunks"]) == "number",
        review["text_chunks"].as_string().regexp_match("^[1-9][0-9]{0,3}$"),
        exists(
            select(checked_book.Id).where(
                checked_book.Id == BookPage.BookId,
                review["context_sha256"].as_string() == digest(context),
                ~urges_harm(context),
                or_(
                    text_evidence,
                    and_(
                        full_evidence,
                        func.jsonb_contains(review, func.jsonb_build_object(
                            "policy", POLICY, "transcription_matches", True,
                        )),
                        func.jsonb_typeof(review["print_reader"]) == "string",
                        review["print_reader"].as_string().in_(VERIFIED_PRINT_READERS),
                    ),
                    and_(
                        full_evidence,
                        checked_book.VisibilityScope == VISIBILITY_CATALOG,
                        func.jsonb_contains(review, func.jsonb_build_object(
                            "policy", ADMIN_CORRECTION_POLICY, "transcription_matches", False,
                            "print_reader", PRINT_READER, "correction", "ORTHOGRAPHY_ONLY",
                            "source_safety", "SAFE",
                        )),
                    ),
                    and_(
                        full_evidence,
                        checked_book.VisibilityScope == VISIBILITY_PARENT_PRIVATE,
                        review["story_sha256"].as_string().regexp_match("^[0-9a-f]{64}$"),
                        func.jsonb_contains(review, func.jsonb_build_object(
                            "policy", ILLUSTRATED_POLICY, "illustration_text", "NONE",
                            "artwork_print_reader", ARTWORK_READER,
                            "complete_story_checked", True,
                        )),
                        or_(*(and_(
                            review["source"].as_string() == source,
                            func.jsonb_contains(BookPage.ProcessingMeta, func.jsonb_build_object(source, True)),
                            func.jsonb_contains(PageRevision.ProcessingMeta, func.jsonb_build_object(source, True)),
                        ) for source in STORY_SOURCES)),
                    ),
                ),
            ).correlate(BookPage, PageRevision)
        ),
    )


def is_private_page_readable():
    """Committed ACTIVE+VERIFIED page of a private book not blocked by an incomplete multi-page batch."""
    return and_(
        BookPage.LifecycleStatus == "ACTIVE",
        PageRevision.Id == BookPage.CurrentVerifiedRevisionId,
        PageRevision.PageId == BookPage.Id,
        PageRevision.VerificationStatus == "VERIFIED",
        has_current_page_review(),
        not_(_private_page_has_incomplete_multipage_batch()),
    )


# Kết hợp quyền sở hữu và bằng chứng sách đủ trang đọc được trước khi hiện trong danh sách của bé.
def is_private_book_readable_by(actor_id: UUID | None, *, require_active: bool = True):
    """True only when `actor_id` is the active owner parent, book is ACTIVE & not SUSPENDED,
    and at least one verified committed page is ready (not part of an incomplete held multi-page batch).
    """
    if actor_id is None:
        return Book.Id.is_(None)  # Always false in SQL

    owner_is_active_parent = exists(
        select(Profile.Id).where(
            Profile.Id == actor_id,
            Profile.Role == "parent",
            Profile.Active == 1,
        )
    )
    has_ready_page = exists(
        select(BookPage.Id)
        .join(PageRevision, PageRevision.Id == BookPage.CurrentVerifiedRevisionId)
        .where(
            BookPage.BookId == Book.Id,
            is_private_page_readable(),
        )
        .correlate(Book)
    )
    # A private multi-page upload must not reveal a partial book, even if
    # older rows were marked VERIFIED before image review was introduced.
    unreviewed_page = exists(
        select(BookPage.Id)
        .where(
            BookPage.BookId == Book.Id,
            BookPage.LifecycleStatus.in_(("ACTIVE", "PROCESSING")),
            not_(exists(select(PageRevision.Id).where(is_private_page_readable()).correlate(BookPage))),
        ).correlate(Book)
    )
    criteria = [
        Book.VisibilityScope == VISIBILITY_PARENT_PRIVATE,
        Book.OwnerParentId == actor_id,
        Book.ModerationStatus == MODERATION_ACTIVE,
        Book.IsDeleted.is_(False),
        owner_is_active_parent,
        has_ready_page,
        not_(unreviewed_page),
    ]
    if require_active:
        criteria.append(Book.LifecycleStatus == "ACTIVE")
    return and_(*criteria)


def public_api_base_url(request_base_url: str | None = None) -> str:
    """Resolve base URL used when building authenticated private media proxy URLs."""
    configured = (
        os.getenv("BACKEND_PUBLIC_URL")
        or os.getenv("API_PUBLIC_URL")
        or ""
    ).strip().rstrip("/")
    if configured:
        return configured
    if request_base_url:
        return request_base_url.rstrip("/")
    return "http://127.0.0.1:8000"


def reviewed_page_image_url(
    book_id: UUID, page_id: UUID, revision_id: UUID, *, base_url: str | None = None,
) -> str:
    """An address only. Loading it requires fresh authorization and the exact reviewed bytes."""
    return (
        f"{public_api_base_url(base_url)}/books/catalog/{book_id}/pages/{page_id}/image"
        f"?revision_id={revision_id}"
    )


def is_private_storage_path_owned_by(
    storage_path: str | None,
    owner_id: UUID,
    *,
    book_id: UUID | None = None,
) -> bool:
    """Verify a private Storage object path sits strictly inside the owner/book namespace."""
    if not isinstance(storage_path, str):
        return False
    cleaned = storage_path.strip()
    if (
        not cleaned
        or cleaned.startswith(("/", "\\", "http://", "https://"))
        or "\\" in cleaned
        or ".." in cleaned.split("/")
    ):
        return False
    expected_prefix = (
        f"private-books/{owner_id}/{book_id}/"
        if book_id is not None
        else f"private-books/{owner_id}/"
    )
    return cleaned.startswith(expected_prefix)


def _try_proxyless_private_signed_url(
    storage_path: str | None,
    *,
    owner_id: UUID | None = None,
    book_id: UUID | None = None,
    ttl_seconds: int = PRIVATE_SIGNED_URL_TTL_SECONDS,
) -> str | None:
    """Create a short-lived owner-scoped Supabase Storage URL when proxyless serving is active."""
    if not isinstance(storage_path, str) or not storage_path.strip():
        return None
    if is_local_storage_enabled():
        return None
    if owner_id is not None and not is_private_storage_path_owned_by(
        storage_path, owner_id, book_id=book_id
    ):
        log_diagnostic(
            logger,
            logging.WARNING,
            event="private_storage_path_scope_mismatch",
            stage="book_access",
        )
        return None
    force_proxyless = (
        (os.getenv("VIREAD_PROXYLESS_PRIVATE_URLS") or "").strip().lower()
        in {"1", "true", "yes", "on"}
    )
    if (
        APP_ENVIRONMENT == "test"
        and (os.getenv("SUPABASE_KEY") or "").strip() == "isolated-test-key"
        and create_signed_image_url is _ORIGINAL_CREATE_SIGNED_IMAGE_URL
        and not force_proxyless
    ):
        return None
    try:
        if create_signed_image_url is not _ORIGINAL_CREATE_SIGNED_IMAGE_URL:
            return create_signed_image_url(
                storage_path.strip(),
                bucket_name=SUPABASE_PRIVATE_BOOKS_BUCKET,
                ttl_seconds=ttl_seconds,
            )
        return create_cached_signed_image_urls(
            [storage_path.strip()],
            bucket_name=SUPABASE_PRIVATE_BOOKS_BUCKET,
            ttl_seconds=ttl_seconds,
            cache_ttl_seconds=min(120.0, max(0.0, ttl_seconds - 60.0)),
        )[0]
    except Exception as exc:
        log_diagnostic(
            logger,
            logging.WARNING,
            event="private_signed_url_fallback_to_proxy",
            stage="book_access",
            exception=exc,
        )
        return None


async def _try_proxyless_private_signed_urls_async(
    items: Sequence[tuple[str | None, UUID | None, UUID | None]],
    *,
    ttl_seconds: int = PRIVATE_SIGNED_URL_TTL_SECONDS,
) -> list[str | None]:
    """Batch-create short-lived owner-scoped Storage URLs when proxyless serving is active."""
    if not items:
        return []
    if is_local_storage_enabled():
        return [None] * len(items)

    force_proxyless = (
        (os.getenv("VIREAD_PROXYLESS_PRIVATE_URLS") or "").strip().lower()
        in {"1", "true", "yes", "on"}
    )
    if (
        APP_ENVIRONMENT != "production"
        and (os.getenv("SUPABASE_KEY") or "").strip() == "isolated-test-key"
        and create_signed_image_url is _ORIGINAL_CREATE_SIGNED_IMAGE_URL
        and create_cached_signed_image_urls_async is _ORIGINAL_CREATE_CACHED_SIGNED_IMAGE_URLS_ASYNC
        and not force_proxyless
    ):
        return [None] * len(items)

    results: list[str | None] = [None] * len(items)
    eligible_indices: list[int] = []
    eligible_paths: list[str] = []

    for idx, (storage_path, owner_id, book_id) in enumerate(items):
        if not isinstance(storage_path, str) or not storage_path.strip():
            continue
        if owner_id is not None and not is_private_storage_path_owned_by(
            storage_path, owner_id, book_id=book_id
        ):
            log_diagnostic(
                logger,
                logging.WARNING,
                event="private_storage_path_scope_mismatch",
                stage="book_access",
            )
            continue
        eligible_indices.append(idx)
        eligible_paths.append(storage_path.strip())

    if not eligible_paths:
        return results

    if create_signed_image_url is not _ORIGINAL_CREATE_SIGNED_IMAGE_URL:
        for idx, clean_path in zip(eligible_indices, eligible_paths):
            try:
                results[idx] = await asyncio.to_thread(
                    create_signed_image_url,
                    clean_path,
                    bucket_name=SUPABASE_PRIVATE_BOOKS_BUCKET,
                    ttl_seconds=ttl_seconds,
                )
            except Exception as exc:
                log_diagnostic(
                    logger,
                    logging.WARNING,
                    event="private_signed_url_fallback_to_proxy",
                    stage="book_access",
                    exception=exc,
                )
        return results

    try:
        signed = await create_cached_signed_image_urls_async(
            eligible_paths,
            bucket_name=SUPABASE_PRIVATE_BOOKS_BUCKET,
            ttl_seconds=ttl_seconds,
            cache_ttl_seconds=min(120.0, max(0.0, ttl_seconds - 60.0)),
        )
        for idx, url in zip(eligible_indices, signed):
            results[idx] = url
    except Exception as exc:
        log_diagnostic(
            logger,
            logging.WARNING,
            event="private_signed_url_fallback_to_proxy",
            stage="book_access",
            exception=exc,
        )
    return results


def private_page_image_url(
    book_id: UUID,
    page_id: UUID,
    *,
    revision_id: UUID | None = None,
    base_url: str | None = None,
    storage_path: str | None = None,
    owner_id: UUID | None = None,
) -> str:
    # Only the authenticated endpoint can recheck the current committed page.
    root = public_api_base_url(base_url)
    suffix = f"?revision_id={revision_id}" if revision_id is not None else ""
    return f"{root}/books/my-books/{book_id}/pages/{page_id}/image{suffix}"


async def private_page_image_urls_async(
    book_id: UUID,
    items: Sequence[tuple[UUID, UUID | None, str | None]],
    *,
    base_url: str | None = None,
    owner_id: UUID | None = None,
    ttl_seconds: int = PRIVATE_SIGNED_URL_TTL_SECONDS,
) -> list[str]:
    """Never mint a bearer link for a committed original, even for the owner."""
    return [
        private_page_image_url(book_id, page_id, revision_id=revision_id, base_url=base_url)
        for page_id, revision_id, _ in items
    ]


def private_submission_image_url(
    book_id: UUID,
    submission_id: UUID,
    *,
    base_url: str | None = None,
    storage_path: str | None = None,
    owner_id: UUID | None = None,
) -> str:
    signed_url = _try_proxyless_private_signed_url(
        storage_path,
        owner_id=owner_id,
        book_id=book_id,
    )
    if signed_url:
        return signed_url
    root = public_api_base_url(base_url)
    return f"{root}/books/my-books/{book_id}/submissions/{submission_id}/image"


async def private_submission_image_urls_async(
    book_id: UUID,
    items: Sequence[tuple[UUID, str | None] | tuple[UUID, str | None, UUID | None]],
    *,
    base_url: str | None = None,
    owner_id: UUID | None = None,
    ttl_seconds: int = PRIVATE_SIGNED_URL_TTL_SECONDS,
) -> list[str]:
    """Batch-resolve private submission image URLs using cached async signing or proxy fallback."""
    if not items:
        return []
    sign_items = [
        (item[1], item[2] if len(item) > 2 else owner_id, book_id)
        for item in items
    ]
    signed_urls = await _try_proxyless_private_signed_urls_async(
        sign_items,
        ttl_seconds=ttl_seconds,
    )
    root = public_api_base_url(base_url)
    output: list[str] = []
    for item, signed_url in zip(items, signed_urls):
        submission_id = item[0]
        if signed_url:
            output.append(signed_url)
        else:
            output.append(f"{root}/books/my-books/{book_id}/submissions/{submission_id}/image")
    return output


def admin_submission_image_url(
    submission_id: UUID,
    *,
    base_url: str | None = None,
    storage_path: str | None = None,
) -> str:
    signed_url = _try_proxyless_private_signed_url(storage_path)
    if signed_url:
        return signed_url
    root = public_api_base_url(base_url)
    return f"{root}/books/admin/quality/user-books/submissions/{submission_id}/image"


async def admin_submission_image_url_async(
    submission_id: UUID,
    *,
    base_url: str | None = None,
    storage_path: str | None = None,
    ttl_seconds: int = PRIVATE_SIGNED_URL_TTL_SECONDS,
) -> str:
    signed_url = (
        await _try_proxyless_private_signed_urls_async(
            [(storage_path, None, None)],
            ttl_seconds=ttl_seconds,
        )
    )[0]
    if signed_url:
        return signed_url
    root = public_api_base_url(base_url)
    return f"{root}/books/admin/quality/user-books/submissions/{submission_id}/image"


def admin_flow2_candidate_crop_url(
    candidate_id: UUID,
    *,
    base_url: str | None = None,
) -> str:
    root = public_api_base_url(base_url)
    return f"{root}/books/admin/quality/user-books/flow2-candidates/{candidate_id}/crop"


def is_book_private(book: Book) -> bool:
    return getattr(book, "VisibilityScope", VISIBILITY_CATALOG) == VISIBILITY_PARENT_PRIVATE
