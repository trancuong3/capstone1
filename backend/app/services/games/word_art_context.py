"""Bind a reading error to one complete sentence in the reviewed text."""
from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from uuid import UUID

from app.repositories.word_illustration_repository import ApprovedPage, WordEvidence
from app.services.games.sentence_extraction import extract_verified_sentences
from app.services.ocr_ai.artwork_review import ART_POLICY
from app.services.ocr_ai.page_review import MATRIX_CHECK, _unsafe_print
from app.services.ocr_ai.printed_text import ARTWORK_READER
from app.services.reviewed_reading_words import words_match_review
from app.services.text_alignment import normalize_text

POLICY = "word-in-context-6"


@dataclass(frozen=True, repr=False)
class WordArtContext:
    key: str
    word: str
    sentence: str
    occurrence: int
    private: bool
    book_id: UUID
    revision_id: UUID


def build_context(
    parent_id: UUID, requested: str, ref: WordEvidence, page: ApprovedPage,
) -> WordArtContext | None:
    """The request is a selector only. Never interpolate it into a model prompt."""
    rows = page.words
    if not words_match_review(page.text, ((row.WordIndex, row.Text) for row in rows)):
        return None
    if ref.aligned:
        # Old comparisons split hyphenated words, unlike the publication tokenizer.
        positions = [row for row in rows for _ in normalize_text(row.Text)]
        if type(ref.index) is not int or not 0 <= ref.index < len(positions):
            return None
        ids = (positions[ref.index].Id,)
    else:
        ids = ref.word_ids
    if not ids or len(ids) > 6:
        return None
    index = next((row.WordIndex for row in rows if row.Id == ids[0]), None)
    if index is None or (not ref.aligned and ref.index is not None and index != ref.index):
        return None
    selected = rows[index:index + len(ids)]
    if tuple(row.Id for row in selected) != ids:
        return None
    word = " ".join(part for row in selected for part in normalize_text(row.Text))
    if word != requested or any(c.isdigit() for row in selected for c in row.Text):
        return None
    sentences = extract_verified_sentences(page.text, rows, min_tokens=2, max_tokens=90)
    for sentence in sentences:
        if not set(ids).issubset(token.token_id for token in sentence.tokens):
            continue
        text = sentence.text
        first_letter = next((c for c in text if c.isalpha()), "")
        if not first_letter.isupper() or re.match(r"""^[\s"'“‘«(\[{–—-]*(?:…|\.{2,})""", text):
            return None
        # The extractor may have consumed a leading ellipsis as a punctuation-only span.
        if (re.match(r"^\s*(?:…|\.{2,})", page.text)
                and page.text.lstrip(" \n\t\r….").startswith(text)):
            return None
        # An unfinished page, instruction or contact detail is never sent to a provider.
        if (len(text) > 480 or not re.search(r"""[.!?…]["'’”»)\]}]*$""", text)
                or _unsafe_print(text) or re.search(r"(?:\d[\s().-]*){6}", text)):
            return None
        # Keep the precise sense for both "đá" in "Bé đá hòn đá ra sân."
        # Model inputs use a one-based occurrence, never the private word IDs.
        parts = word.split()
        before: list[str] = []
        for token in sentence.tokens:
            if token.token_id == ids[0]:
                break
            before.extend(normalize_text(token.text))
        all_parts = normalize_text(text)
        if all_parts[len(before):len(before) + len(parts)] != parts:
            return None
        occurrence = 1 + sum(
            all_parts[i:i + len(parts)] == parts for i in range(len(before))
        )
        material = [
            POLICY, ART_POLICY, ARTWORK_READER, MATRIX_CHECK, str(parent_id), page.private,
            str(ref.book_id), str(ref.page_id), str(ref.revision_id), page.image_sha,
            page.book_context_sha, hashlib.sha256(page.text.encode()).hexdigest(), word, text, occurrence,
        ]
        key = hashlib.sha256(json.dumps(material, ensure_ascii=False).encode()).hexdigest()
        return WordArtContext(key, word, text, occurrence, page.private, ref.book_id, ref.revision_id)
    return None
