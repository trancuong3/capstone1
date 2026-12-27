"""Keep the words a child sees and hears bound to the reviewed transcript."""
from __future__ import annotations

import unicodedata
from collections.abc import Iterable

from fastapi import HTTPException

from app.services.ocr_text_utils import normalize_word


def require_reviewed_source(page, revision, *, text: str, context: str, private: bool) -> dict:
    """Check the actual rows exported offline after the database eligibility filter."""
    from app.services.ocr_ai.page_review import current_private_review, current_admin_review

    meta = revision.ProcessingMeta if isinstance(revision.ProcessingMeta, dict) else {}
    path = meta.get("source_image_path")
    receipt = meta.get("page_review")
    checked = (
        current_private_review(getattr(page, "ProcessingMeta", None), meta, text=text, context=context)
        if private else current_admin_review(
            receipt, image_sha256=meta.get("source_image_sha256"), text=text, context=context,
        )
    )
    if (
        not checked or not isinstance(path, str) or not path.strip()
        or path != page.ImagePath or page.CurrentVerifiedRevisionId != revision.Id
    ):
        raise HTTPException(
            status_code=409,
            detail={"code": "CONTENT_NOT_READY", "message": "Trang sách chưa được xác minh đầy đủ."},
        )
    return receipt


def words_match_review(verified_text: str, words: Iterable[tuple[int, str]]) -> bool:
    """Match the publication tokenizer without folding case, accents or punctuation.

    Reading and offline layouts are stored independently from VerifiedText. A
    matching revision ID alone cannot vouch for a partial or stale word table.
    Standalone punctuation (for example an em dash) has no highlighted word.
    """
    if not isinstance(verified_text, str) or not verified_text.strip():
        return False
    expected = [
        token for token in unicodedata.normalize("NFC", verified_text).split()
        if normalize_word(token)
    ]
    count = 0
    for index, token in words:
        if (
            type(index) is not int or index != count or index >= len(expected)
            or not isinstance(token, str)
            or unicodedata.normalize("NFC", token) != expected[index]
        ):
            return False
        count += 1
    return count > 0 and count == len(expected)


def require_reviewed_words(verified_text: str, words: Iterable[tuple[int, str]]) -> None:
    if words_match_review(verified_text, words):
        return
    raise HTTPException(
        status_code=409,
        detail={
            "code": "CONTENT_NOT_READY",
            "message": "Các từ trên trang chưa khớp đầy đủ với nội dung đã duyệt.",
        },
    )
