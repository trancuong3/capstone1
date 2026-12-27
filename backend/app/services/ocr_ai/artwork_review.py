"""Validate final cover and illustration bytes separately from reading pages."""
from __future__ import annotations

import asyncio
import hashlib
import re
from typing import Any

from fastapi import HTTPException

from app.services.ocr_ai.child_safety import ChildSafetyOrchestrator, content_hash, normalize_safety_text
from app.services.ocr_ai.config import OcrCorrectionConfig
from app.services.ocr_ai.page_review import (
    MATRIX_CHECK, _details_match, _needs_review, _print_key, _views, complete_text_report, validate_source_file,
)
from app.services.ocr_ai.page_vision import AmbiguousReview, PageVision, ReviewUnavailable
from app.services.ocr_ai.printed_text import ARTWORK_READER, PRINT_READER, VERIFIED_PRINT_READERS
from app.services.ocr_ai.review_mode import IMAGE_NOT_CHECKED, UPLOADED_COVER_POLICY, final_text_only

ART_POLICY = "viread-artwork-review-4"


def reviewed_artwork(asset: Any, *, require_active: bool = True) -> bool:
    """A plain APPROVED or text-free flag never proves child image safety."""
    metadata = getattr(asset, "MetadataJson", None)
    sha = getattr(asset, "AssetHash", None)
    receipt = metadata.get("artwork_review") if isinstance(metadata, dict) else None
    role = getattr(asset, "AssetRole", None)
    if not (
        isinstance(receipt, dict)
        and receipt.get("role") == role and role in {"COVER", "PAGE_ILLUSTRATION"}
        and (not require_active or (getattr(asset, "ModerationStatus", None) == "APPROVED"
                                   and getattr(asset, "IsActive", False) is True))
        and isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{64}", sha)
        and receipt.get("image_sha256") == sha
    ):
        return False
    if receipt.get("policy") == UPLOADED_COVER_POLICY:
        return role == "COVER" and final_text_only() and receipt.get("image_safety") == IMAGE_NOT_CHECKED
    return bool(
        receipt.get("policy") == ART_POLICY and receipt.get("image_safety") == "SAFE"
        and receipt.get("matrix_check") == MATRIX_CHECK
        and type(receipt.get("views")) is int and receipt["views"] > 0
        and isinstance(receipt.get("vision_model"), str) and receipt["vision_model"].strip()
        and (
            (receipt.get("text") == "NONE"
             and receipt.get("artwork_print_reader") == ARTWORK_READER
             and (role == "COVER" or getattr(asset, "TextFreeVerified", False) is True))
            or (
                role == "COVER" and receipt.get("text") == "REVIEWED"
                and receipt.get("print_reader") in VERIFIED_PRINT_READERS
                and receipt.get("spelling") == "CORRECT" and receipt.get("text_safety") == "SUITABLE"
                and type(receipt.get("text_chunks")) is int and receipt["text_chunks"] > 0
                and isinstance(receipt.get("text_sha256"), str)
                and re.fullmatch(r"[0-9a-f]{64}", receipt["text_sha256"])
            )
        )
    )


async def check_artwork(
    data: bytes, *, private: bool, role: str, allow_text: bool = False,
    config: OcrCorrectionConfig | None = None, vision: PageVision | None = None,
    propagate_outages: bool = False,
) -> dict[str, Any] | None:
    """Only a complete decision for bytes that will actually be served may be persisted."""
    if role not in {"COVER", "PAGE_ILLUSTRATION"}:
        return None
    try:
        config = config or OcrCorrectionConfig.for_page_review(private=private)
        inspector = vision or PageVision(config)
        async with asyncio.timeout(config.total_timeout_seconds):
            views = await asyncio.to_thread(_views, data)
            seen_text: list[str] = []
            for view in views:
                verdict = await inspector.inspect_artwork(view)
                if verdict.get("image_safety") != "SAFE":
                    return None
                printed = verdict.get("printed_text")
                if not isinstance(printed, str):
                    return None
                if verdict.get("text_presence") == "NONE" and printed == "":
                    seen_text.append("")
                    continue
                if (
                    role != "COVER" or not allow_text or verdict.get("text_presence") != "PRESENT"
                    or not printed.strip() or _needs_review(printed)
                ):
                    return None
                seen_text.append(normalize_safety_text(printed))
            receipt = {
                "policy": ART_POLICY, "role": role, "image_sha256": hashlib.sha256(data).hexdigest(),
                "image_safety": "SAFE", "vision_model": inspector.model, "views": len(views),
                "matrix_check": MATRIX_CHECK,
                "text": "NONE",
            }
            entire = " ".join(seen_text[0].split())
            details = seen_text[1:]
            if not entire:
                # Small text in a corner can be missed by a vision model that
                # otherwise classifies the illustration as safe. Never accept
                # a missing or failed second opinion as absence of print.
                if any(details) or await inspector.artwork_has_print(data) is not False:
                    return None
                receipt["artwork_print_reader"] = ARTWORK_READER
            else:
                if len(entire.encode("utf-8")) > 5000 or (details and not _details_match(entire, details)):
                    return None
                if _print_key(await inspector.read_print(data)) != entire:
                    return None
                safety = await ChildSafetyOrchestrator(config).analyze(entire)
                if (
                    not complete_text_report(safety, entire) or safety.get("findings") != []
                    or safety.get("suitability") != "SUITABLE"
                ):
                    return None
                proof = await inspector.proofread(entire, "")
                if proof.get("child_safety") != "SAFE" or proof.get("spelling") != "CORRECT":
                    return None
                receipt.update(
                    text="REVIEWED", spelling="CORRECT", text_safety="SUITABLE", print_reader=PRINT_READER,
                    text_sha256=content_hash(entire), text_chunks=safety["chunks_total"],
                )
            return receipt
    except AmbiguousReview:
        # An ambiguous model reply is a completed hold, not an outage.
        return None
    except (ReviewUnavailable, TimeoutError):
        if propagate_outages:
            raise
        return None
    except Exception:
        return None


async def require_cover_review(data: bytes, *, private: bool, allow_text: bool) -> dict[str, Any]:
    # Only uploaded and extracted covers use allow_text. Generated artwork
    # continues through its own review, independent of the reading workflow.
    if allow_text and final_text_only():
        try:
            await asyncio.to_thread(validate_source_file, data)
        except Exception as exc:
            raise HTTPException(status_code=422, detail="Không đọc được tệp bìa. ViRead vẫn giữ bìa cũ.") from exc
        return {
            "policy": UPLOADED_COVER_POLICY, "role": "COVER",
            "image_sha256": hashlib.sha256(data).hexdigest(), "image_safety": IMAGE_NOT_CHECKED,
        }
    receipt = await check_artwork(data, private=private, role="COVER", allow_text=allow_text)
    if not receipt:
        raise HTTPException(
            status_code=422,
            detail="Chưa kiểm tra được đầy đủ hình ảnh và chữ trên bìa. ViRead vẫn giữ bìa cũ.",
        )
    return receipt
