"""Review the final digital text and its separate, text-free illustrations.

This gate is for internally composed private stories only. A scan always
requires an independent transcription of the uploaded page.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
from dataclasses import dataclass
from typing import Any, Sequence

import httpx
from fastapi import HTTPException

from app.services.ocr_ai.artwork_review import check_artwork
from app.services.ocr_ai.child_safety import ChildSafetyOrchestrator, content_hash, normalize_safety_text
from app.services.ocr_ai.config import OcrCorrectionConfig
from app.services.ocr_ai.page_review import (
    APPROVED, ILLUSTRATED_POLICY, MATRIX_CHECK, STORY_SOURCES, _needs_review, complete_text_report,
    current_private_review,
)
from app.services.ocr_ai.page_vision import PageVision
from app.services.ocr_ai.printed_text import ARTWORK_READER
from app.services.tutor_questions.text_utils import normalize_text


@dataclass(frozen=True)
class DraftComprehensionQuestion:
    page_number: int
    prompt: str
    choices: tuple[str, ...]
    correct_answer: str
    difficulty: str = "EASY"

    def digest(self) -> str:
        # Preserve boundaries, accents and order. A newline, shuffled choice
        # or new answer must not reuse the evidence for another question.
        return hashlib.sha256(json.dumps(
            [self.page_number, self.prompt, self.choices, self.correct_answer],
            ensure_ascii=False, separators=(",", ":"),
        ).encode("utf-8")).hexdigest()


def _hold() -> HTTPException:
    return HTTPException(status_code=422, detail="STORYWEAVER_REVIEW_REQUIRED")


async def review_story_pages(
    *, source: str, context: str, pages: Sequence[tuple[str, bytes]],
    questions: Sequence[DraftComprehensionQuestion] = (), config: OcrCorrectionConfig | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
) -> list[dict[str, Any]]:
    """Withhold the complete book on any uncertain text, answer or picture."""
    if source not in STORY_SOURCES or not pages or not context:
        raise _hold()
    if source == "micro_story" and not questions:
        raise _hold()
    question_text = []
    for q in questions:
        if (
            type(q.page_number) is not int or not 1 <= q.page_number <= len(pages)
            or not 2 <= len(q.choices) <= 4 or q.correct_answer not in q.choices
            or any(not isinstance(choice, str) or not normalize_text(choice) for choice in q.choices)
            or len({normalize_text(choice) for choice in q.choices}) != len(q.choices)
        ):
            raise _hold()
        question_text.extend((q.prompt, *q.choices, q.correct_answer))
    parts = [context, *(text for text, _ in pages), *question_text]
    if any(not part or part != normalize_safety_text(part) or _needs_review(part) for part in parts):
        raise _hold()
    full_text = "\n".join(parts)
    try:
        config = config or OcrCorrectionConfig.for_page_review(private=True)
        if config.local_enabled:
            config = config.local_only_copy()
        inspector = PageVision(config, transport=transport)
        safety = ChildSafetyOrchestrator(config, transport=transport)
        async with asyncio.timeout(config.total_timeout_seconds):
            report = await safety.analyze(full_text)
            if not complete_text_report(report, full_text):
                raise HTTPException(status_code=503, detail="STORYWEAVER_REVIEW_UNAVAILABLE")
            if report.get("suitability") != "SUITABLE" or report.get("findings") != []:
                raise _hold()

            # Check all answers, including the distractors that a child sees.
            groups = [text for text, _ in pages]
            if questions:
                groups.append("\n".join(question_text))
            for group in groups:
                if len((context + group).encode("utf-8")) > 5000:
                    raise _hold()
                proof = await inspector.proofread(group, context)
                if proof.get("spelling") != "CORRECT" or proof.get("child_safety") != "SAFE":
                    raise _hold()

            receipts = []
            for page_number, (text, image) in enumerate(pages, start=1):
                artwork = await check_artwork(
                    image, private=True, role="PAGE_ILLUSTRATION", allow_text=False,
                    config=config, vision=inspector,
                )
                sha = hashlib.sha256(image).hexdigest()
                if (
                    not artwork or artwork.get("image_sha256") != sha
                    or artwork.get("image_safety") != "SAFE" or artwork.get("text") != "NONE"
                    or artwork.get("matrix_check") != MATRIX_CHECK
                    or artwork.get("artwork_print_reader") != ARTWORK_READER
                ):
                    raise _hold()
                receipt = {
                    "policy": ILLUSTRATED_POLICY, "status": APPROVED, "source": source,
                    "image_sha256": sha, "text_sha256": content_hash(text),
                    "context_sha256": content_hash(context), "story_sha256": content_hash(full_text),
                    "question_sha256": [q.digest() for q in questions if q.page_number == page_number],
                    "text_safety": "SUITABLE", "spelling": "CORRECT", "image_safety": "SAFE",
                    "illustration_text": "NONE", "complete_story_checked": True,
                    "artwork_print_reader": ARTWORK_READER,
                    "matrix_check": MATRIX_CHECK,
                    "text_chunks": report["chunks_total"], "views": artwork["views"],
                    "vision_model": artwork["vision_model"],
                }
                if not current_private_review(
                    {source: True}, {source: True, "source_image_sha256": sha, "page_review": receipt},
                    text=text, context=context,
                ):
                    raise _hold()
                receipts.append(receipt)
            return receipts
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=503, detail="STORYWEAVER_REVIEW_UNAVAILABLE") from None
