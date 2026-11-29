from __future__ import annotations

import re
import unicodedata

# Vietnamese diacritic characters (both uppercase & lowercase)
_VIET_DIACRITIC_RE = re.compile(
    r"[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ"
    r"ÀÁẢÃẠĂẰẮẲẴẶÂẦẤẨẪẬÈÉẺẼẸÊỀẾỂỄỆÌÍỈĨỊÒÓỎÕỌÔỒỐỔỖỘƠỜỚỞỠỢÙÚỦŨỤƯỪỨỬỮỰỲÝỶỸỴĐ]"
)

# Valid Vietnamese syllable structure (for ALL-CAPS diacritic-less words like PHAN, NHI, TIN, CHO, KHOA)
_VIET_ONSETS = (
    "ngh", "ng", "nh", "ch", "gh", "gi", "kh", "ph", "qu", "th", "tr",
    "b", "c", "d", "đ", "g", "h", "k", "l", "m", "n", "p", "q", "r", "s", "t", "v", "x", "",
)
_VIET_CODAS = ("nh", "ng", "ch", "c", "m", "n", "p", "t", "")
_VIET_VOWELS = set("aeiouyàáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ")

# Common Latin uppercase acronyms that should be spelled phonetically in Vietnamese
_LATIN_LETTER_VIET_NAMES: dict[str, str] = {
    "A": "a", "B": "bê", "C": "xê", "D": "đê", "E": "e", "F": "ép",
    "G": "gờ", "H": "hát", "I": "i", "J": "di", "K": "ca", "L": "lờ",
    "M": "mờ", "N": "nờ", "O": "o", "P": "pê", "Q": "quy", "R": "rờ",
    "S": "ét", "T": "tê", "U": "u", "V": "vê", "W": "vê kép", "X": "ích",
    "Y": "i", "Z": "dét",
}

# Known non-Vietnamese uppercase abbreviations in academic/OCR text
_KNOWN_ACRONYMS = {
    "LEC", "LAB", "PDF", "AI", "TTS", "STT", "OCR", "API",
    "LAN", "APK", "URL", "HTTP", "HTTPS", "WIFI", "CPU", "GPU", "RAM",
    "THCS", "THPT", "USB", "SIM", "OTP", "QR",
}

_VIET_WORD_ABBREVIATIONS: dict[str, str] = {
    "SGK": "sách giáo khoa",
    "NXB": "nhà xuất bản",
}

_YEAR_RANGE_RE = re.compile(r"\b((?:19|20)\d{2})\s*[-–—]\s*((?:19|20)\d{2})\b")
_CODE_HYPHEN_RE = re.compile(r"\b([A-Z]{2,5})-(\d{1,5})\b")
_PROGRESS_SLASH_RE = re.compile(
    r"\b(Câu|câu|Bài|bài|Trang|trang|Phần|phần|Mục|mục)\s+(\d{1,3})\s*/\s*(\d{1,3})\b",
    re.UNICODE,
)
_VIET_DATE_SLASH_RE = re.compile(
    r"\b(Ngày|ngày)\s+(\d{1,2})\s*/\s*(\d{1,2})(?:\s*/\s*(\d{4}))?\b",
    re.UNICODE,
)
_PERCENT_RE = re.compile(r"(?<=\d)\s*%(?!\w)")
_WORD_TOKEN_RE = re.compile(r"[A-Za-zÀ-ỹĐđ]+")
_QUIZ_CHOICE_LABEL_RE = re.compile(
    r"\b(Đáp án|đáp án|Câu|câu|Phương án|phương án)\s+([ABCD])\s*[:.\-–—]\s*",
    re.UNICODE,
)
_LEADING_CHOICE_LABEL_RE = re.compile(r"(?:^|(?<=\n))([ABCD])\s*[:.\-–—]\s*", re.UNICODE)
_MID_ELLIPSIS_RE = re.compile(
    r'(?:^|(?<=\s)|(?<=["“\'‘\(]))(?:…|\.{3,})(?=\s|["”\'’\),.!?]|$)',
    re.UNICODE,
)
_ASCII_ELLIPSIS_RE = re.compile(r"\.{3,}")
_TRAILING_QUOTE_DASH_RE = re.compile(r'[\s"“\'‘\(\[\-–—]+$', re.UNICODE)
_CHOICE_LETTER_SPOKEN: dict[str, str] = {
    "A": "a",
    "B": "bê",
    "C": "xê",
    "D": "đê",
}
_PHONICS_SINGLE_CHAR_FIX: dict[str, str] = {
    "ă": "á",
    "â": "ớ",
    "đ": "đờ",
}


def is_likely_vietnamese_syllable(word: str) -> bool:
    """Return True if word looks like a valid Vietnamese syllable (with or without diacritics)."""
    lower = unicodedata.normalize("NFC", word).lower()
    if not lower or len(lower) > 8:
        return False
    if _VIET_DIACRITIC_RE.search(lower):
        return True
    if word.upper() in _KNOWN_ACRONYMS:
        return False
    # Check onset + vowel core + valid coda
    for onset in _VIET_ONSETS:
        if onset and not lower.startswith(onset):
            continue
        rest = lower[len(onset):]
        if not rest:
            continue
        for coda in _VIET_CODAS:
            if coda and not rest.endswith(coda):
                continue
            nucleus = rest[: len(rest) - len(coda)] if coda else rest
            if not nucleus or len(nucleus) > 3:
                continue
            if all(ch in _VIET_VOWELS for ch in nucleus):
                return True
    return False


def _spell_acronym_vietnamese(code: str) -> str:
    letters = [_LATIN_LETTER_VIET_NAMES.get(ch, ch.lower()) for ch in code.upper()]
    return " ".join(letters)


def _replace_code_hyphen(match: re.Match[str]) -> str:
    prefix = match.group(1)
    digits = match.group(2)
    return f"{_spell_acronym_vietnamese(prefix)} {digits}"


def _replace_viet_date_slash(match: re.Match[str]) -> str:
    prefix = match.group(1)
    day = int(match.group(2))
    month = int(match.group(3))
    year = match.group(4)
    if not (1 <= day <= 31 and 1 <= month <= 12):
        return match.group(0)
    if year:
        return f"{prefix} {day} tháng {month} năm {year}"
    return f"{prefix} {day} tháng {month}"


def _normalize_uppercase_token(match: re.Match[str], *, is_sentence_start: bool) -> str:
    token = match.group(0)
    if len(token) < 2 or not token.isupper():
        return token
    expanded_word = _VIET_WORD_ABBREVIATIONS.get(token)
    if expanded_word:
        return expanded_word[0].upper() + expanded_word[1:] if is_sentence_start else expanded_word
    if token in _KNOWN_ACRONYMS:
        return _spell_acronym_vietnamese(token)
    if is_likely_vietnamese_syllable(token):
        lower = token.lower()
        return lower[0].upper() + lower[1:] if is_sentence_start else lower
    # Unknown all-caps Latin abbreviation (e.g., MTH, CS)
    if len(token) <= 4 and token.isascii():
        return _spell_acronym_vietnamese(token)
    return token.lower()


def _collapse_tts_whitespace(text: str, *, preserve_line_breaks: bool) -> str:
    if not preserve_line_breaks:
        return re.sub(r"\s+", " ", text).strip()
    s = text.replace("\r\n", "\n").replace("\r", "\n")
    s = re.sub(r"[^\S\n]+", " ", s)
    s = re.sub(r" *\n *", "\n", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip()


def _is_sentence_or_line_start(text: str, pos: int) -> bool:
    before_raw = text[:pos]
    before_stripped = _TRAILING_QUOTE_DASH_RE.sub("", before_raw)
    if not before_stripped:
        return True
    gap = before_raw[len(before_stripped):]
    if "\n" in gap:
        return True
    return before_stripped[-1] in ".!?:;…\n"


def normalize_vietnamese_tts_text(
    text: str,
    *,
    expand_ranges_and_codes: bool = True,
    for_phonics_step: bool = False,
    redact_quiz_blanks: bool = False,
    preserve_line_breaks: bool = False,
) -> str:
    """Normalize Vietnamese text for clear, full-tone TTS synthesis (VieNeu & Google).

    - Enforces Unicode NFC to preserve all 6 Vietnamese tones.
    - Expands Quiz choice labels ("Đáp án C: Quả táo." -> "Đáp án xê, Quả táo.").
    - Replaces fill-in-the-blank ellipses ("…" / "...") with ", chỗ trống, " ONLY when
      `redact_quiz_blanks=True`; otherwise preserves natural ellipsis "…" so stories
      and poems never speak "chỗ trống" out loud.
    - Preserves single/double `\n` line breaks when `preserve_line_breaks=True` so
      titles, poetry lines, and dialogue turns retain structural pauses.
    - Converts ALL-CAPS Vietnamese words (TRƯỜNG, TOÁN, PHAN, NHI, BẬC...) to natural
      lowercase/sentence-case so neither Google TTS nor VieNeu misreads them as acronyms.
    - Handles single-character phonics sounds ("ă" -> "á", "â" -> "ớ", "đ" -> "đờ")
      when `for_phonics_step=True`.
    - Optionally normalizes year ranges (2024-2025 -> 2024 đến 2025) and course codes
      (MTH-341 -> mờ tê hát 341).
    """
    raw_nfc = unicodedata.normalize("NFC", text or "").replace("\r\n", "\n").replace("\r", "\n")
    cleaned = _collapse_tts_whitespace(raw_nfc, preserve_line_breaks=preserve_line_breaks)
    if not cleaned:
        return ""

    if not for_phonics_step:
        cleaned = _QUIZ_CHOICE_LABEL_RE.sub(
            lambda m: f"{m.group(1)} {_CHOICE_LETTER_SPOKEN.get(m.group(2), m.group(2).lower())}, ",
            cleaned,
        )
        cleaned = _LEADING_CHOICE_LABEL_RE.sub(
            lambda m: f"{_CHOICE_LETTER_SPOKEN.get(m.group(1), m.group(1).lower())}, ",
            cleaned,
        )
        if redact_quiz_blanks:
            cleaned = _MID_ELLIPSIS_RE.sub(", chỗ trống, ", cleaned)
            cleaned = re.sub(r"(?:^|(?<=\n)),\s*chỗ trống", "Chỗ trống", cleaned)
        else:
            cleaned = _ASCII_ELLIPSIS_RE.sub("…", cleaned)
            cleaned = re.sub(r"[^\S\n]+…", "…", cleaned)
            cleaned = re.sub(r"…(?=[A-Za-zÀ-ỹĐđ0-9])", "… ", cleaned)

        cleaned = re.sub(r"[^\S\n]+,", ",", cleaned)
        cleaned = re.sub(r",(?:[^\S\n]*,)+", ",", cleaned)
        cleaned = re.sub(r"(?:^|(?<=\n)),\s*", "", cleaned)
        cleaned = _collapse_tts_whitespace(cleaned, preserve_line_breaks=preserve_line_breaks)

    if expand_ranges_and_codes and not for_phonics_step:
        cleaned = _PROGRESS_SLASH_RE.sub(r"\1 \2 trên \3", cleaned)
        cleaned = _VIET_DATE_SLASH_RE.sub(_replace_viet_date_slash, cleaned)
        cleaned = _PERCENT_RE.sub(" phần trăm", cleaned)
    if expand_ranges_and_codes:
        cleaned = _YEAR_RANGE_RE.sub(r"\1 đến \2", cleaned)
        cleaned = _CODE_HYPHEN_RE.sub(_replace_code_hyphen, cleaned)

    # Normalize ALL-CAPS tokens while keeping sentence-start & line-start capitalization
    out_parts: list[str] = []
    last_end = 0
    for m in _WORD_TOKEN_RE.finditer(cleaned):
        prefix = cleaned[last_end : m.start()]
        out_parts.append(prefix)
        is_start = _is_sentence_or_line_start(cleaned, m.start())
        out_parts.append(_normalize_uppercase_token(m, is_sentence_start=is_start))
        last_end = m.end()
    out_parts.append(cleaned[last_end:])

    result = "".join(out_parts)
    normalized = unicodedata.normalize(
        "NFC",
        _collapse_tts_whitespace(result, preserve_line_breaks=preserve_line_breaks),
    )
    if for_phonics_step and normalized.lower() in _PHONICS_SINGLE_CHAR_FIX:
        return _PHONICS_SINGLE_CHAR_FIX[normalized.lower()]
    return normalized
