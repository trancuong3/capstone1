"""Shared rules for short-lived Vietnamese stories and chants."""

from __future__ import annotations

import asyncio
from contextvars import Context
import re
import time
from typing import Any
import unicodedata
from uuid import UUID

from app.services.active_weak_words import normalize_focus_phrase, tokenize_focus_phrase


_UNSAFE_TEXT = re.compile(
    r"\b(?:giết|chết|máu|đâm|chém|tự\s*tử|ma\s*quỷ|kinh\s*dị|rượu|bia|thuốc\s*lá|"
    r"ngu\s*ngốc|đồ\s*ngu|đần\s*độn|xấu\s*xa|chửi|đánh\s*đập|bạo\s*lực)\b"
    r"|https?\s*:|www\.|[<>@{}\[\]\\\ufffd]|\b\w+\.(?:com|vn|net|org)\b",
    re.IGNORECASE,
)


def safe_activity_text(value: Any, *, limit: int = 200) -> str:
    if not isinstance(value, str) or len(value) > limit * 3:
        return ""
    nfc = unicodedata.normalize("NFC", value)
    if any(unicodedata.category(c).startswith("C") for c in nfc):
        return ""
    clean = " ".join(nfc.split())
    if not 1 <= len(clean) <= limit or _UNSAFE_TEXT.search(clean):
        return ""
    return clean


def target_span(text: str, word: str) -> tuple[int, int] | None:
    """Map a single tone-exact occurrence back to whole display slots, including ô-tô."""
    wanted = tokenize_focus_phrase(word)
    if not wanted:
        return None
    syllables = []
    slots = []
    for index, token in enumerate(text.split()):
        parts = tokenize_focus_phrase(token)
        syllables.extend(parts)
        slots.extend([index] * len(parts))
    size = len(wanted)
    matches = [
        i for i in range(len(syllables) - size + 1) if syllables[i:i + size] == wanted
    ]
    if len(matches) != 1:
        return None
    start = matches[0]
    end = start + size
    if (start and slots[start - 1] == slots[start]) or (
        end < len(slots) and slots[end - 1] == slots[end]
    ):
        return None
    return slots[start], slots[end - 1] - slots[start] + 1


def choose_activity_line(
    word: str,
    examples: tuple[str, ...],
    frames: tuple[str, ...],
    bounds: tuple[int, int],
    index: int,
    variant: int,
) -> str:
    """Use meaningful examples when available. Skip frames that repeat the target."""
    low, high = bounds
    usable = [
        line
        for line in examples
        if low <= len(tokenize_focus_phrase(line)) <= high and target_span(line, word)
    ]
    # A word from another grade can have just one example in the current range.
    # Fill out the rotation so two turns never replay the exact same line.
    # Khi thiếu câu phù hợp, thử thêm mẫu có sẵn. Vẫn phải kiểm tra độ dài và vị trí trọn vẹn
    # của từ mục tiêu.
    if len(usable) < 3:
        usable.extend(
            line
            for line in frames
            if low <= len(tokenize_focus_phrase(line)) <= high and target_span(line, word)
        )
    if not usable:
        raise ValueError("No suitable Vietnamese practice line")
    return unicodedata.normalize("NFC", usable[(index + variant) % len(usable)])


def replay_prompt(variant: int) -> str:
    if not variant:
        return ""
    settings = (
        "một chuyến dã ngoại ven suối",
        "hội trăng rằm ở sân trường",
        "khu vườn sau cơn mưa",
        "thư viện nhỏ của lớp",
        "ngày hội thả diều",
    )
    setting = settings[(variant - 1) % len(settings)]
    return f"\nHãy đổi bối cảnh sang {setting}. Dùng hình ảnh mới và nối các câu thành một câu chuyện."


def _expire_generated(cache, lock, deadline: float) -> None:
    with lock:
        # Event loops may fire up to one clock tick early on Windows.
        # Sweep through this scheduled deadline without evicting later refreshes.
        now = max(deadline, time.monotonic())
        for key in [key for key, entry in cache.items() if entry[0] <= now]:
            cache.pop(key, None)


def expire_generated_later(cache, lock, lifetime: float) -> None:
    # Retain only the shared cache and lock, never a request, individual key, text, or ORM session.
    asyncio.get_running_loop().call_later(
        lifetime, _expire_generated, cache, lock, time.monotonic() + lifetime, context=Context()
    )


def discard_completed_content(cache, parent_id: UUID, child_id: UUID, words: list[str]) -> None:
    """Called under the service lock after ownership and signed claims are verified."""
    owner = (str(parent_id), str(child_id))
    expected = tuple(dict.fromkeys(normalize_focus_phrase(word) for word in words))
    for key in list(cache):
        # Chỉ dọn nội dung của đúng phụ huynh, bé và bộ từ đã luyện để không ảnh hưởng bài đang
        # mở của hồ sơ khác.
        if key[:2] != owner:
            continue
        if tuple(dict.fromkeys(word for word, _weak in key[4])) == expected:
            del cache[key]
