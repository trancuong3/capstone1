from __future__ import annotations

import re
import unicodedata
from bisect import bisect_left
from collections import defaultdict
from dataclasses import dataclass
from typing import Iterable
from uuid import UUID


_TERMINAL_PUNCTUATION = frozenset(".!?…")
_CLOSING_PUNCTUATION = frozenset("\"'’”»)]}")


@dataclass(frozen=True)
class SentenceToken:
    token_id: UUID
    text: str


@dataclass(frozen=True)
class ExtractedSentence:
    text: str
    tokens: tuple[SentenceToken, ...]


def normalize_token(value: str) -> str:
    """Normalize comparison text while preserving Vietnamese tone marks."""
    value = unicodedata.normalize("NFC", value).strip().casefold()
    while value and unicodedata.category(value[0]).startswith(("P", "S")) and value[0] not in {"'", "-"}:
        value = value[1:]
    while value and unicodedata.category(value[-1]).startswith(("P", "S")) and value[-1] not in {"'", "-"}:
        value = value[:-1]
    edge_trimmed = value.strip("'-")
    if edge_trimmed:
        value = edge_trimmed
    return re.sub(r"\s+", " ", value).strip()


def _sentence_spans(text: str) -> list[tuple[int, int]]:
    spans: list[tuple[int, int]] = []
    start = 0
    index = 0
    saw_terminal = False

    while index < len(text):
        character = text[index]
        if character not in _TERMINAL_PUNCTUATION:
            index += 1
            continue
        if (
            character == "."
            and index > 0
            and index + 1 < len(text)
            and text[index - 1].isdigit()
            and text[index + 1].isdigit()
        ):
            index += 1
            continue

        end = index + 1
        while end < len(text) and text[end] in _TERMINAL_PUNCTUATION:
            end += 1
        while end < len(text) and text[end] in _CLOSING_PUNCTUATION:
            end += 1
        if end < len(text) and not text[end].isspace():
            index = end
            continue

        saw_terminal = True
        if text[start:end].strip():
            spans.append((start, end))
        while end < len(text) and text[end].isspace():
            end += 1
        start = end
        index = end

    if start < len(text) and text[start:].strip():
        spans.append((start, len(text)))

    if not saw_terminal and "\n" in text:
        spans = []
        line_start = 0
        for line in text.splitlines(keepends=True):
            line_end = line_start + len(line)
            if line.strip():
                spans.append((line_start, line_end))
            line_start = line_end
    if not spans and text.strip():
        spans = [(0, len(text))]
    return spans


def _looks_like_sentence(text: str, tokens: list[str]) -> bool:
    if not tokens or "\ufffd" in text or any(ord(char) < 32 and char not in "\r\n\t" for char in text):
        return False
    if all(not any(char.isalpha() for char in token) for token in tokens):
        return False
    letters = sum(char.isalpha() for char in text)
    visible = sum(not char.isspace() for char in text)
    if visible and letters / visible < 0.45:
        return False
    normalized = " ".join(normalize_token(token) for token in tokens)
    if text.rstrip().endswith(":") and normalized.startswith(("chương ", "bài ", "phần ", "mục ")):
        return False
    return True


def extract_verified_sentences(
    verified_text: str | None,
    words: Iterable[object],
    *,
    min_tokens: int = 3,
    max_tokens: int = 14,
) -> list[ExtractedSentence]:
    """Require a contiguous, ordered run of verified word IDs per sentence.

    OCR sometimes stores dialogue marks and punctuation as separate rows. They
    belong to the display text, never to the set of playable words. A bad line
    must not invalidate unrelated, fully aligned sentences on the same page.
    """
    if not isinstance(verified_text, str):
        return []
    canonical_text = unicodedata.normalize("NFC", verified_text).strip()
    if not canonical_text or min_tokens < 1 or max_tokens < min_tokens:
        return []

    ordered_words = list(words)
    # New revisions number the entire verified page in reading order. OCR
    # line geometry can be stale after correction. Older rows restart at 0.
    indices = {getattr(word, "WordIndex", 0) for word in ordered_words}
    if len(indices) == len(ordered_words):
        ordered_words.sort(key=lambda word: int(getattr(word, "WordIndex", 0)))
    else:
        ordered_words.sort(
            key=lambda word: (
                int(getattr(word, "LineIndex", 0)),
                int(getattr(word, "WordIndex", 0)),
                str(getattr(word, "Id", "")),
            )
        )
    canonical_text = re.sub(r"[ \t]+([.,!?…:;”’»)\]}])", r"\1", canonical_text)
    canonical_text = re.sub(r"([“‘«(\[{])[ \t]+", r"\1", canonical_text)
    positions: dict[str, list[int]] = defaultdict(list)
    row_tokens: list[str] = []
    token_ids: list[UUID] = []
    for word in ordered_words:
        row_text = getattr(word, "Text", None)
        row_id = getattr(word, "Id", None)
        if not isinstance(row_text, str) or not isinstance(row_id, UUID):
            return []
        if not any(c.isalnum() for c in row_text):
            continue
        normalized = normalize_token(row_text)
        positions[normalized].append(len(row_tokens))
        row_tokens.append(normalized)
        token_ids.append(row_id)

    sentences: list[ExtractedSentence] = []
    seen_token_ids: set[UUID] = set()
    cursor = 0
    # Đối chiếu từng câu với các từ đã duyệt theo thứ tự. Chỉ tạo vòng khi khớp được dãy mã từ
    # và không dùng lại mã của câu trước.
    for start, end in _sentence_spans(canonical_text):
        display_text = " ".join(canonical_text[start:end].split())
        display_tokens = [token for token in display_text.split() if any(c.isalnum() for c in token)]
        if not display_tokens:
            continue
        expected = [normalize_token(token) for token in display_tokens]
        starts = positions.get(expected[0], [])
        for index in range(bisect_left(starts, cursor), len(starts)):
            first_index = starts[index]
            if row_tokens[first_index:first_index + len(expected)] == expected:
                break
        else:
            continue
        cursor = first_index + len(expected)
        if not min_tokens <= len(expected) <= max_tokens or not _looks_like_sentence(display_text, display_tokens):
            continue
        sentence_token_ids = token_ids[first_index:cursor]
        if len(set(sentence_token_ids)) != len(expected) or not seen_token_ids.isdisjoint(sentence_token_ids):
            continue
        seen_token_ids.update(sentence_token_ids)
        tokens = tuple(
            SentenceToken(token_id=token_id, text=display)
            for token_id, display in zip(sentence_token_ids, display_tokens, strict=True)
        )
        sentences.append(ExtractedSentence(text=display_text, tokens=tokens))
    return sentences
