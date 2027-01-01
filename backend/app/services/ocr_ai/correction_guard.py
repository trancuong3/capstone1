"""Independent vetoes for catalog corrections after the full visual review.

These comparisons never approve a page. The underlying receipt still binds
the exact, unmodified image, final text and book context.
"""
from __future__ import annotations

import re
import unicodedata
from collections import Counter


_NUMBER = re.compile(r"[+-]?\d+(?:[.,]\d+)*")
_WORD = re.compile(r"[^\W\d_]+")
_QUANTITIES = frozenset(
    "không một mốt hai ba bốn tư năm lăm sáu bảy bẩy tám chín mười mươi "
    "trăm nghìn ngàn triệu tỷ tỉ".split()
)
_NEGATIONS = frozenset("không khong chưa chẳng đừng chớ cấm".split())


def _base(word: str) -> str:
    value = unicodedata.normalize("NFD", word.casefold().replace("đ", "d"))
    return "".join(ch for ch in value if not unicodedata.combining(ch))


def _name_key(word: str) -> tuple[str, str]:
    # Hòa/Hoà have the same letters and tone. Hòa/Hóa and Hùng/Hưng do not.
    tones = "\u0300\u0301\u0303\u0309\u0323"
    letters = unicodedata.normalize("NFD", word)
    return "".join(c for c in letters if c not in tones), "".join(c for c in letters if c in tones)


def _changed(first: list[str], second: list[str], edited: list[str]) -> bool:
    """A disagreement elsewhere must not hide a confirmed fact at this position."""
    if first == second:
        return edited != first
    return len(first) == len(second) == len(edited) and any(
        a == b != c for a, b, c in zip(first, second, edited)
    )


def _possible_typo(a: str, b: str) -> bool:
    """Allow a single missing, doubled, mistyped or transposed letter for AI review."""
    if a == b:
        return True
    if len(a) > len(b):
        a, b = b, a
    if len(b) - len(a) > 1:
        return False
    i = next((n for n, (left, right) in enumerate(zip(a, b)) if left != right), len(a))
    if len(a) < len(b):
        return a[i:] == b[i + 1:]
    return a[i + 1:] == b[i + 1:] or (
        a[i:i + 2] == b[i:i + 2][::-1] and a[i + 2:] == b[i + 2:]
    )


def _names(text: str) -> set[str]:
    # A sentence starts with a capital and some books print entire headings
    # in capitals. Neither alone tells us that a word is a character's name.
    end = 0
    names = set()
    for match in _WORD.finditer(text):
        if end and match[0].istitle() and not re.search(r"[.!?…]", text[end:match.start()]):
            names.add(_base(match[0]))
        end = match.end()
    return names


def changes_agreed_facts(whole: str, literal: str, final: str) -> bool:
    texts = (whole, literal, final)
    if _changed(*(_NUMBER.findall(text) for text in texts)):
        return True

    words = [_WORD.findall(text.casefold()) for text in texts]
    rows = [[_base(w) for w in row] for row in words]
    # An unaccented syllable can be ambiguous. Activate its marker only
    # when an actual reading supplies the corresponding word.
    for vocabulary in (_NEGATIONS, _QUANTITIES):
        active = {_base(w) for row in words for w in row if w in vocabulary}
        markers = [
            [key for word, key in zip(tokens, keys) if word in vocabulary or word in active]
            for tokens, keys in zip(words, rows)
        ]
        if _changed(*markers):
            return True

    candidates = set().union(*(_names(text) for text in texts))
    first, second, edited = (Counter(row) for row in rows)
    agreed = {k for k in candidates if first[k] == second[k]}
    if any(edited[k] != first[k] for k in agreed):
        return True
    # Preserve the order and existing accents of corroborated names. A
    # missing accent in both readings still permits restoring it.
    names = [[w for k, w in zip(keys, row) if k in agreed] for keys, row in zip(rows, words)]
    for a, b, c in zip(*names):
        if _base(a) == _base(b) != _base(c):
            return True
        if a != _base(a) and _name_key(a) == _name_key(b) != _name_key(c):
            return True

    # Word wrapping, punctuation and repairing a missing space alone are
    # not a rewrite. Only compare other words with aligned source evidence.
    a, b, c = rows
    if len(a) == len(b) != len(c):
        return "".join(c) not in ("".join(a), "".join(b))
    if len(a) == len(b) == len(c):
        return any(x == y != z and not _possible_typo(x, z) for x, y, z in zip(a, b, c))
    return False
