"""Server-only temporary book policy. Missing evidence never counts as a visual pass."""
from __future__ import annotations

import os

FINAL_TEXT_POLICY = "viread-final-text-1"
PROOFREAD_PROMPT_VERSION = "viread-ocr-proofread-v1"
UPLOADED_COVER_POLICY = "viread-uploaded-cover-1"
IMAGE_NOT_CHECKED = "NOT_CHECKED"
IMAGE_CHECKED = "AI_CONFIRMED_SAFE"


def final_text_only() -> bool:
    # Use the full review for an unrecognized setting. A client cannot toggle
    # the policy and an unavailable provider never selects the other path.
    return os.getenv("VIREAD_BOOK_IMAGE_REVIEW_ENABLED", "false").strip().lower() in {
        "0", "false", "off", "no",
    }


def text_receipt(receipt: object) -> bool:
    return bool(
        final_text_only() and isinstance(receipt, dict)
        and receipt.get("policy") == FINAL_TEXT_POLICY
        and receipt.get("image_safety") == IMAGE_NOT_CHECKED
    )


def image_status(receipt: object) -> str:
    if text_receipt(receipt):
        return IMAGE_NOT_CHECKED
    if isinstance(receipt, dict) and receipt.get("image_safety") == "SAFE":
        return IMAGE_CHECKED
    return "NOT_REVIEWED"


def complete_review_scope(scope: object) -> bool:
    if not isinstance(scope, dict) or scope.get("requires_admin_visual_review") is not False:
        return False
    receipt = scope.get("page_review")
    if text_receipt(receipt):
        return (
            scope.get("modality") == "TEXT_ONLY"
            and scope.get("image_visual_safety_checked") is False
            and scope.get("chunks_checked") == scope.get("total_chunks") == receipt.get("text_chunks")
        )
    return scope.get("image_visual_safety_checked") is True
