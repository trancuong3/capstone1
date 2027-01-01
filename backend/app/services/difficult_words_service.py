from __future__ import annotations

import asyncio
import functools
import inspect
import math
import re
import threading
import time
import unicodedata
import weakref
from collections import Counter, OrderedDict, defaultdict
from dataclasses import dataclass, field
from datetime import date, datetime, time as day_time, timedelta, timezone
from typing import Any, Literal
from uuid import UUID

from fastapi import HTTPException, status
from pydantic import TypeAdapter, ValidationError
from sqlalchemy import or_, select

from app.api.routes.reading import HistoryService
from app.models import (
    Book,
    BookPage,
    ChildProfile,
    PageRevision,
    PageRevisionWord,
    ReadingEvent,
    ReadingSession,
)
from app.models.difficult_word_practice import DifficultWordPracticeAttempt
from app.policies.book_access import is_catalog_book, is_private_book_owned_by
from app.providers.elevenlabs_voice_provider import (
    Transcription,
    VoiceProviderError,
)
from app.repositories.difficult_words_repository import (
    DifficultWordsRepository,
    _db_bind_cache_key,
)
from app.schemas.difficult_words import (
    DifficultWordPracticeAttemptRead,
    DifficultWordPracticeCompleteRequest,
    DifficultWordPracticeHistoryItemRead,
    DifficultWordPracticeHistoryRead,
    DifficultWordPracticeStartRequest,
    DifficultWordProgressSummaryRead,
    PracticeAssessmentStatusLiteral,
    PracticeRecognitionSourceLiteral,
    PracticeStatusLiteral,
)
from app.schemas.system import DifficultWordRead, DifficultWordSourceRead
from app.services.child_progress.metrics import (
    ReportRow,
    VIETNAM_TZ,
    analyze_alignment,
    first_pass_reports,
)
from app.services.reading_assessment import (
    ASSISTED_PRACTICE_VERSION, initial_snapshot, is_assisted_result,
)
from app.services.vietnamese_phonics import (
    TONE_CHAR_MAP as _PHONICS_TONE_CHAR_MAP,
    decompose_vietnamese_syllable,
    normalize_vietnamese_word as _normalize_phonics_word,
    split_vietnamese_rhyme,
)
from app.services.voice_orchestrator import VoicePolicyContext

DEFAULT_WINDOW_DAYS = 90
MAX_WINDOW_DAYS = 366
REQUIRED_CONSECUTIVE_CORRECT = 1
MAX_PRACTICE_AUDIO_BYTES = 5 * 1024 * 1024
_PRACTICE_STT_TOTAL_BUDGET_SECONDS = 10.5
_PRACTICE_STT_PASS1_TIMEOUT_SECONDS = 7.0
_PRACTICE_STT_PASS2_TIMEOUT_SECONDS = 3.5

_DIFFICULT_WORDS_RANK_CACHE_TTL_SECONDS = 60.0
_DIFFICULT_WORDS_RANK_CACHE_MAX_ENTRIES = 512
_RANK_CACHE_LOCK = threading.Lock()
_DIFFICULT_WORDS_RANK_CACHE: "OrderedDict[tuple[int, UUID, UUID], tuple[float, list[tuple[str, str]]]]" = OrderedDict()
_REPO_INSTANCE_RANK_CACHE: "weakref.WeakKeyDictionary[Any, dict[tuple[UUID, UUID], tuple[float, list[tuple[str, str]]]]]" = weakref.WeakKeyDictionary()


def clear_difficult_words_rank_cache() -> None:
    """Clear the per-(actor, child) ranked difficult-words TTL cache."""
    with _RANK_CACHE_LOCK:
        _DIFFICULT_WORDS_RANK_CACHE.clear()
        _REPO_INSTANCE_RANK_CACHE.clear()


def _repo_db_bind_key(repository: Any) -> int:
    if isinstance(repository, DifficultWordsRepository):
        return _db_bind_cache_key(getattr(repository, "db", None))
    return 0
ALLOWED_AUDIO_PREFIXES = ("audio/", "video/", "application/octet-stream")
ALLOWED_AUDIO_EXTENSIONS = (".webm", ".ogg", ".mp3", ".wav", ".m4a", ".aac", ".flac")
UNUSABLE_AUDIO_QUALITY_STATUSES = {
    "NO_AUDIO",
    "SILENCE",
    "AUDIO_TOO_SHORT",
    "INVALID_AUDIO",
}

_PUNCTUATION_STRIP_RE = re.compile(r"^[\W_]+|[\W_]+$", re.UNICODE)
_DISPLAY_EDGE_PUNCT_RE = re.compile(
    r'^[\s.,!?;:…“”"\'\‘\’\(\)\[\]\{\}«»—–\-]+|[\s.,!?;:…“”"\'\‘\’\(\)\[\]\{\}«»—–\-]+$',
    re.UNICODE,
)


def clean_difficult_word_display_text(value: Any) -> str:
    """Strip leading/trailing punctuation from display_text while preserving NFC Vietnamese tones and đ."""
    if not isinstance(value, str):
        return ""
    nfc = unicodedata.normalize("NFC", value).strip()
    stripped = _DISPLAY_EDGE_PUNCT_RE.sub("", nfc).strip()
    return re.sub(r"\s+", " ", stripped)


_NON_SPEECH_TAG_RE = re.compile(
    r"\[[^\]]*\]|\((?:tiếng|âm\s*thanh|nhạc|ồn|cười|ho|thở|applause|laughter|music|noise)[^)]*\)",
    re.UNICODE | re.IGNORECASE,
)
_TOKEN_RE = re.compile(r"[^\W_]+", re.UNICODE)
_WORD_HELP_RE = re.compile(
    r"(?:(?:cô|thầy) ơi )?(?:con|bé|em) (?:không|chưa) biết(?: đọc)?(?: từ này| chữ này)?(?: ạ)?"
)


def normalize_vietnamese_practice_word(value: Any) -> str:
    """Normalize a Vietnamese word/phrase to NFC lowercase while preserving tones and đ."""
    if not isinstance(value, str):
        return ""
    tokens = tokenize_vietnamese_practice_text(value)
    return " ".join(tokens)


def tokenize_vietnamese_practice_text(value: Any) -> list[str]:
    """Extract normalized Vietnamese word tokens preserving all tone diacritics and đ."""
    if not isinstance(value, str):
        return []
    without_annotations = _NON_SPEECH_TAG_RE.sub(" ", unicodedata.normalize("NFC", value))
    nfc = without_annotations.lower().strip()
    tokens: list[str] = []
    for raw in _TOKEN_RE.findall(nfc):
        cleaned = unicodedata.normalize("NFC", _PUNCTUATION_STRIP_RE.sub("", raw).strip())
        if cleaned and any(ch.isalpha() or ch.isdigit() for ch in cleaned):
            tokens.append(cleaned)
    return tokens


_DIGIT_WORDS = ("không", "một", "hai", "ba", "bốn", "năm", "sáu", "bảy", "tám", "chín")


def _map_digit_token(token: str) -> str:
    if token == "10":
        return "mười"
    if len(token) == 1 and "0" <= token <= "9":
        return _DIGIT_WORDS[int(token)]
    return token


def _short_word_tokens(value: str | None) -> list[str]:
    return [_map_digit_token(tok) for tok in tokenize_vietnamese_practice_text(value)]


_PHONICS_CONSONANT_SPOKEN_NAMES: dict[str, tuple[str, ...]] = {
    "b": ("bờ", "bơ", "bợ", "bê", "b"),
    "c": ("cờ", "cơ", "cợ", "ca", "kờ", "xê", "c"),
    "k": ("ca", "cờ", "cơ", "kờ", "kơ", "k"),
    "d": ("dờ", "dơ", "giờ", "dê", "d"),
    "đ": ("đờ", "đơ", "đợ", "đê", "đ"),
    "g": ("gờ", "gơ", "ghờ", "giê", "g"),
    "gh": ("gờ", "gơ", "ghờ", "gh", "g"),
    "gi": ("di", "gi", "giờ", "giơ", "dờ", "dơ", "gờ", "gơ", "i"),
    "h": ("hờ", "hơ", "hát", "h"),
    "l": ("lờ", "lơ", "l"),
    "m": ("mờ", "mơ", "mợ", "m"),
    "n": ("nờ", "nơ", "n"),
    "p": ("pờ", "pơ", "pê", "p"),
    "ph": ("phờ", "phơ", "pờ", "pơ", "hờ", "hơ", "ph"),
    "q": ("quờ", "quơ", "cu", "q"),
    "qu": ("quờ", "quơ", "cu", "cờ", "cơ", "u", "qu"),
    "r": ("rờ", "rơ", "r"),
    "s": ("sờ", "sơ", "xờ", "xơ", "s"),
    "t": ("tờ", "tơ", "tợ", "tở", "từ", "tê", "t"),
    "th": ("thờ", "thơ", "tờ", "tơ", "hờ", "hơ", "th"),
    "tr": ("trờ", "trơ", "chờ", "chơ", "tờ", "tơ", "rờ", "rơ", "tr"),
    "v": ("vờ", "vơ", "vê", "v"),
    "x": ("xờ", "xơ", "sờ", "sơ", "x"),
    "ch": ("chờ", "chơ", "cờ", "cơ", "hờ", "hơ", "ch"),
    "kh": ("khờ", "khơ", "ca", "cờ", "cơ", "hờ", "hơ", "kh"),
    "ng": ("ngờ", "ngơ", "nghờ", "nờ", "nơ", "gờ", "gơ", "ng"),
    "ngh": ("ngờ", "ngơ", "nghờ", "nờ", "nơ", "gờ", "gơ", "hờ", "hơ", "ngh"),
    "nh": ("nhờ", "nhơ", "nờ", "nơ", "hờ", "hơ", "nh"),
}

_PHONICS_VOWEL_SPOKEN_NAMES: dict[str, tuple[str, ...]] = {
    "a": ("a", "á", "à", "ả", "ạ", "ha"),
    "ă": ("ă", "á", "ắ", "ằ", "ha"),
    "â": ("â", "ớ", "ơ", "ấ", "ầ"),
    "e": ("e", "é", "è", "he"),
    "ê": ("ê", "ế", "ề", "ể", "ệ", "hê"),
    "i": ("i", "í", "ì", "y", "ý", "ỳ", "hi"),
    "y": ("y", "i", "ý", "ỳ", "í", "ì"),
    "o": ("o", "ó", "ò", "ho"),
    "ô": ("ô", "ố", "ồ", "ổ", "ộ", "hô"),
    "ơ": ("ơ", "ớ", "ờ", "ở", "ợ", "hơ"),
    "u": ("u", "ú", "ù", "hu"),
    "ư": ("ư", "ứ", "ừ", "hư"),
}

_PHONICS_TONE_WORDS: dict[str, tuple[str, ...]] = {
    "ngang": ("ngang",),
    "sac": ("sắc", "sắt", "xắc", "dấu"),
    "huyen": ("huyền", "hiền", "dấu"),
    "hoi": ("hỏi", "dấu"),
    "nga": ("ngã", "ngả", "dấu"),
    "nang": ("nặng", "nặn", "dấu"),
}

_PHONICS_HESITATION_FILLERS = frozenset({"dấu", "à", "ờ", "ừm"})
_MAX_PHONICS_CUES = 14
_SAC_RHYME_VOWEL = {
    "a": "á", "ă": "ắ", "â": "ấ", "e": "é", "ê": "ế", "i": "í",
    "o": "ó", "ô": "ố", "ơ": "ớ", "u": "ú", "ư": "ứ", "y": "ý",
}
_NANG_RHYME_VOWEL = {
    "a": "ạ", "ă": "ặ", "â": "ậ", "e": "ẹ", "ê": "ệ", "i": "ị",
    "o": "ọ", "ô": "ộ", "ơ": "ợ", "u": "ụ", "ư": "ự", "y": "ỵ",
}


@dataclass(frozen=True, slots=True)
class PhonicsSpellingMatch:
    matched: bool
    consumed_count: int
    cue_count: int


def _apply_tone_to_rhyme(rhyme: str, tone: str) -> str | None:
    table = _SAC_RHYME_VOWEL if tone == "sac" else _NANG_RHYME_VOWEL
    chars = list(rhyme)
    idx = next((i for i, c in enumerate(chars) if c in "êơôăâ"), -1)
    if idx < 0:
        for i in range(len(chars) - 1, -1, -1):
            if chars[i] in table:
                idx = i
                break
    if idx < 0:
        return None
    chars[idx] = table[chars[idx]]
    return unicodedata.normalize("NFC", "".join(chars))


@functools.lru_cache(maxsize=4096)
def build_phonics_cue_set(word: str) -> frozenset[str]:
    parts = decompose_vietnamese_syllable(word)
    if parts is None:
        return frozenset()
    cues: set[str] = set()

    def add(tok: str) -> None:
        clean = _normalize_phonics_word(tok)
        if clean:
            cues.add(clean)

    if parts.onset:
        for name in _PHONICS_CONSONANT_SPOKEN_NAMES.get(parts.onset, (parts.onset,)):
            add(name)
        if parts.onset == "qu":
            add("u")
            add(f"u{parts.rhyme}")
        if parts.onset == "gi":
            add("i")

    rhyme = parts.rhyme
    nucleus, coda = split_vietnamese_rhyme(rhyme)
    add(rhyme)
    if len(rhyme) >= 2:
        sac_rhyme = _apply_tone_to_rhyme(rhyme, "sac")
        nang_rhyme = _apply_tone_to_rhyme(rhyme, "nang")
        if sac_rhyme:
            add(sac_rhyme)
        if nang_rhyme and parts.tone == "nang":
            add(nang_rhyme)
    if parts.tone in ("sac", "nang"):
        toned_rhyme = _apply_tone_to_rhyme(rhyme, parts.tone)
        if toned_rhyme:
            add(toned_rhyme)

    if coda:
        for name in _PHONICS_CONSONANT_SPOKEN_NAMES.get(coda, (coda,)):
            add(name)
        if coda in ("c", "ch", "p", "t"):
            checked_rhyme = _apply_tone_to_rhyme(rhyme, "sac")
            if checked_rhyme:
                add(checked_rhyme)
            add(f"{parts.onset}{checked_rhyme or rhyme}" if parts.onset else (checked_rhyme or rhyme))
            if parts.tone == "nang":
                heavy_rhyme = _apply_tone_to_rhyme(rhyme, "nang")
                if heavy_rhyme:
                    add(heavy_rhyme)

    if nucleus:
        add(nucleus)
        for ch in nucleus:
            for name in _PHONICS_VOWEL_SPOKEN_NAMES.get(ch, (ch,)):
                add(name)
        if len(nucleus) >= 2:
            add(nucleus[:2])
            if nucleus in ("iê", "yê"):
                add("ia")
                add("iê")
                add("yê")
            elif nucleus == "ươ":
                add("ưa")
                add("ươ")
            elif nucleus == "uô":
                add("ua")
                add("uô")

    add(parts.untoned_syllable)
    if parts.onset and len(nucleus) >= 2:
        add(f"{parts.onset}{nucleus[0]}")

    for tone_word in _PHONICS_TONE_WORDS.get(parts.tone, ()):
        add(tone_word)

    return frozenset(cues)


def match_phonics_spelling(
    tokens: list[str] | tuple[str, ...],
    target_word: str,
) -> PhonicsSpellingMatch | None:
    target = _normalize_phonics_word(target_word)
    if not target or len(tokens) < 2:
        return None
    cues = build_phonics_cue_set(target)
    if not cues:
        return None
    starts_with_target = _normalize_phonics_word(tokens[0]) == target
    if starts_with_target and target not in cues:
        return None

    limit = min(len(tokens), _MAX_PHONICS_CUES + 1)
    last_match_idx = -1
    real_cue_count = 0
    distinct_cue_count = 0

    for i in range(limit):
        token = _normalize_phonics_word(tokens[i])
        if not token:
            break
        if token == target and i >= 1 and real_cue_count >= 1:
            if not starts_with_target or distinct_cue_count >= 1:
                last_match_idx = i
            if token in cues and not starts_with_target:
                real_cue_count += 1
            continue
        if token in cues:
            if token != target:
                distinct_cue_count += 1
            if token not in _PHONICS_HESITATION_FILLERS:
                real_cue_count += 1
            elif real_cue_count == 0:
                parts = decompose_vietnamese_syllable(target)
                target_nucleus = split_vietnamese_rhyme(parts.rhyme)[0] if parts else ""
                is_own_vowel = (
                    (token == "à" and ("a" in target_nucleus or "ă" in target_nucleus))
                    or (token == "ờ" and ("ơ" in target_nucleus or "â" in target_nucleus))
                )
                if not is_own_vowel:
                    break
                real_cue_count += 1
            continue
        if token in _PHONICS_HESITATION_FILLERS and real_cue_count >= 1:
            continue
        break

    if last_match_idx >= 1 and (not starts_with_target or last_match_idx >= 2):
        return PhonicsSpellingMatch(
            matched=True,
            consumed_count=last_match_idx + 1,
            cue_count=last_match_idx,
        )
    return None


def is_phonics_in_progress(
    tokens: list[str] | tuple[str, ...],
    target_word: str,
) -> bool:
    parts = decompose_vietnamese_syllable(target_word)
    if parts is None or not tokens or len(tokens) > _MAX_PHONICS_CUES:
        return False
    target = parts.normalized
    nucleus, _coda = split_vietnamese_rhyme(parts.rhyme)
    cues = build_phonics_cue_set(target)
    if not cues:
        return False

    if len(tokens) == 1:
        single = _normalize_phonics_word(tokens[0])
        if not single or single == target:
            return False
        if single in _PHONICS_HESITATION_FILLERS:
            is_own_vowel = (
                (single == "à" and ("a" in nucleus or "ă" in nucleus))
                or (single == "ờ" and ("ơ" in nucleus or "â" in nucleus))
            )
            if not is_own_vowel:
                return False
        if parts.onset:
            if single == parts.untoned_syllable:
                return False
            single_parts = decompose_vietnamese_syllable(single)
            if single_parts is not None and single_parts.untoned_syllable == parts.untoned_syllable:
                return False
        elif len(parts.rhyme) == 1:
            return False

    real_cue_count = 0
    for raw in tokens:
        token = _normalize_phonics_word(raw)
        if not token:
            return False
        if token in cues:
            if token not in _PHONICS_HESITATION_FILLERS:
                real_cue_count += 1
            else:
                is_own_vowel = (
                    (token == "à" and ("a" in nucleus or "ă" in nucleus))
                    or (token == "ờ" and ("ơ" in nucleus or "â" in nucleus))
                )
                if is_own_vowel:
                    real_cue_count += 1
                elif real_cue_count == 0:
                    return False
            continue
        if token in _PHONICS_HESITATION_FILLERS and real_cue_count >= 1:
            continue
        return False
    return real_cue_count >= 1


_ASSISTANT_BLEED_PHRASES = (
    "bé hãy đọc",
    "hãy đọc lại",
    "đọc lại từ",
    "chưa nghe rõ",
    "mình chưa nghe rõ",
    "con đọc lại",
    "con thử đọc cả cụm",
    "con hãy đọc cả cụm",
    "nghe lại rồi đọc",
    "một lần nhé",
    "chính xác rồi",
    "con giỏi lắm",
    "máy chưa nghe",
)


def is_assistant_prompt_bleed(
    actual_tokens: list[str],
    expected_tokens: list[str],
) -> bool:
    if len(actual_tokens) <= len(expected_tokens):
        return False
    joined = " ".join(actual_tokens)
    return any(phrase in joined for phrase in _ASSISTANT_BLEED_PHRASES)


def _contains_subslice(needle: list[str], haystack: list[str]) -> bool:
    span = len(needle)
    if span == 0 or span > len(haystack):
        return False
    return any(haystack[idx : idx + span] == needle for idx in range(len(haystack) - span + 1))


def is_word_help_request(transcript: str | None, target: str) -> bool:
    spoken = normalize_vietnamese_practice_word(transcript)
    expected = normalize_vietnamese_practice_word(target)
    return bool(_WORD_HELP_RE.fullmatch(spoken)) and not (expected + " ").startswith(spoken + " ")


def has_confusable_nasal_ending(target: str, transcript: str | None) -> bool:
    expected = tokenize_vietnamese_practice_text(target)
    actual = tokenize_vietnamese_practice_text(transcript)
    if len(expected) != 1 or len(actual) != 1 or expected == actual:
        return False
    coda = re.compile(r"(.+?)(ng|nh|m|n)")
    left = coda.fullmatch(expected[0])
    right = coda.fullmatch(actual[0])
    return bool(left and right and left.group(1) == right.group(1))


def _matches_retry_phonics_spelling(tokens: list[str], expected: str) -> bool:
    if len(tokens) < 2:
        return False
    direct = match_phonics_spelling(tokens, expected)
    if direct is None:
        return False
    rest = tokens[direct.consumed_count :]
    return not rest or all(tok == expected for tok in rest)


def classify_practice_transcript(
    expected_word: str,
    transcript: str | None,
    context_phrase: str | None = None,
) -> PracticeAssessmentStatusLiteral:
    """Classify a short practice transcript against a Vietnamese word, hyphenated word, or compound phrase."""
    expected_tokens = _short_word_tokens(expected_word)
    if not expected_tokens or len(expected_tokens) > 4:
        return "UNCERTAIN"

    actual_tokens = _short_word_tokens(transcript)
    if not actual_tokens:
        return "NO_CLEAR_AUDIO"

    if is_word_help_request(transcript, expected_word):
        return "UNCERTAIN"

    if is_assistant_prompt_bleed(actual_tokens, expected_tokens):
        return "UNCERTAIN"

    collapsed_repeats = [
        tok for idx, tok in enumerate(actual_tokens) if idx == 0 or tok != actual_tokens[idx - 1]
    ]

    if len(expected_tokens) == 1:
        expected_tok = expected_tokens[0]
        if _matches_retry_phonics_spelling(actual_tokens, expected_tok) or _matches_retry_phonics_spelling(
            collapsed_repeats, expected_tok
        ):
            return "CORRECT"

        max_tokens = 4
        candidate_tokens = (
            collapsed_repeats
            if len(actual_tokens) > max_tokens
            and len(collapsed_repeats) <= max_tokens
            and expected_tok in collapsed_repeats
            else actual_tokens
        )
        if len(candidate_tokens) > max_tokens:
            if is_phonics_in_progress(actual_tokens, expected_tok) or is_phonics_in_progress(
                collapsed_repeats, expected_tok
            ):
                return "UNCERTAIN"
            if context_phrase and 2 <= len(candidate_tokens) <= 10:
                context_tokens = _short_word_tokens(context_phrase)
                if _contains_subslice(expected_tokens, candidate_tokens) and _contains_subslice(
                    candidate_tokens, context_tokens
                ):
                    return "CORRECT"
            expected_parts = decompose_vietnamese_syllable(expected_tok)
            last_parts = decompose_vietnamese_syllable(actual_tokens[-1])
            cues = build_phonics_cue_set(expected_tok)
            if (
                expected_parts is not None
                and last_parts is not None
                and last_parts.untoned_syllable == expected_parts.untoned_syllable
                and actual_tokens[-1] != expected_tok
                and any(_normalize_phonics_word(tok) in cues for tok in actual_tokens[:-1])
            ):
                return "INCORRECT"
            return "UNCERTAIN"

        if expected_tok in candidate_tokens:
            return "CORRECT"
        if is_phonics_in_progress(candidate_tokens, expected_tok) or is_phonics_in_progress(
            collapsed_repeats, expected_tok
        ):
            return "UNCERTAIN"
        return "INCORRECT"

    # Multi-syllable / hyphenated words ("ô-tô", "ba-lô") and short phrases (2-4 tokens)
    reduced_tokens: list[str] = []
    expected_cursor = 0
    idx = 0
    while idx < len(actual_tokens):
        if expected_cursor < len(expected_tokens):
            target_syl = expected_tokens[expected_cursor]
            if actual_tokens[idx] == target_syl:
                reduced_tokens.append(target_syl)
                expected_cursor += 1
                idx += 1
                continue
            phonics = match_phonics_spelling(actual_tokens[idx:], target_syl)
            if phonics is not None:
                reduced_tokens.append(target_syl)
                expected_cursor += 1
                idx += phonics.consumed_count
                continue
        reduced_tokens.append(actual_tokens[idx])
        idx += 1

    max_tokens = max(4, len(expected_tokens) + 3)
    if len(reduced_tokens) > max_tokens:
        if len(reduced_tokens) <= 10 and _contains_subslice(expected_tokens, reduced_tokens):
            return "CORRECT"
        if context_phrase and 2 <= len(reduced_tokens) <= 10:
            context_tokens = _short_word_tokens(context_phrase)
            if _contains_subslice(expected_tokens, reduced_tokens) and _contains_subslice(
                reduced_tokens, context_tokens
            ):
                return "CORRECT"
        return "UNCERTAIN"

    if _contains_subslice(expected_tokens, reduced_tokens):
        return "CORRECT"

    # A matching fragment can be an interrupted capture. Keep the same
    # no-strike verdict as the on-device Vietnamese phrase classifier.
    if _contains_subslice(reduced_tokens, expected_tokens):
        return "UNCERTAIN"

    if expected_cursor < len(expected_tokens) and is_phonics_in_progress(
        actual_tokens[expected_cursor:], expected_tokens[expected_cursor]
    ):
        return "UNCERTAIN"

    return "INCORRECT"


def _uncalibrated_word_verdict(
    target: str,
    heard: str | None,
    context: str | None,
    verdict: PracticeAssessmentStatusLiteral,
) -> PracticeAssessmentStatusLiteral:
    """A recognizer without word scores cannot settle a near miss or identify a speaker."""
    expected = _short_word_tokens(target)
    actual = _short_word_tokens(heard)
    # A missing tone in one aligned syllable is just as ambiguous inside a
    # phrase as in isolation. Keep vowel quality, "đ" and every other word.
    if verdict == "INCORRECT" and 2 <= len(expected) <= 4 and len(actual) == len(expected):
        differences = [(a, b) for a, b in zip(expected, actual) if a != b]
        if len(differences) == 1:
            wanted, spoken = differences[0]
            left = decompose_vietnamese_syllable(wanted)
            right = decompose_vietnamese_syllable(spoken)
            if (
                left and right and left.tone != right.tone
                and left.untoned_syllable == right.untoned_syllable
            ):
                return "UNCERTAIN"
    if len(expected) != 1 or not actual or verdict not in {"CORRECT", "INCORRECT"}:
        return verdict
    word = expected[0]
    distinct = [t for i, t in enumerate(actual) if i == 0 or actual[i - 1] != t]
    if distinct == expected or _matches_retry_phonics_spelling(actual, word):
        return verdict
    target_parts = decompose_vietnamese_syllable(word)
    first_parts = decompose_vietnamese_syllable(distinct[0])
    same_base = bool(
        target_parts and first_parts and target_parts.untoned_syllable == first_parts.untoned_syllable
    )
    if len(distinct) == 1:
        if same_base or has_confusable_nasal_ending(word, distinct[0]):
            return "UNCERTAIN"
        return verdict
    # Allow an immediate tonal self-correction or a contiguous excerpt from
    # the supplied sentence. A random phrase containing the word is insufficient.
    if (len(distinct) == 2 and same_base and distinct[-1] == word) or (
        context and word in actual and _contains_subslice(actual, _short_word_tokens(context))
    ):
        return verdict
    return "UNCERTAIN"


def _has_aligned_word_scores(transcription: Transcription) -> bool:
    """Language confidence is not evidence for individual syllables."""
    words = [w for w in transcription.words or [] if w.get("type") in (None, "word")]
    if not words or any(w.get("logprob") is None for w in words):
        return False
    scored_text = " ".join(str(w.get("text") or "") for w in words)
    return _short_word_tokens(scored_text) == _short_word_tokens(transcription.text)


def has_usable_practice_transcript(
    transcription: Transcription,
) -> bool:
    """Conservative transcript gate matching frontend recognition-evidence rules."""
    if not tokenize_vietnamese_practice_text(transcription.text):
        return False
    if transcription.language_code and transcription.language_code not in (
        "vi",
        "vie",
        "vi-VN",
    ):
        return False
    words = [w for w in transcription.words or [] if w.get("type") in (None, "word")]
    if transcription.words and not words:
        return False
    for word in words:
        logprob = word.get("logprob")
        if logprob is not None and (not math.isfinite(logprob) or logprob < -1.5):
            return False
    return True


def has_high_confidence_keyterm_result(transcription: Transcription) -> bool:
    if not _has_aligned_word_scores(transcription):
        return False
    return all(
        math.isfinite(word["logprob"]) and word["logprob"] >= -0.75
        for word in transcription.words or [] if word.get("type") in (None, "word")
    )


def has_usable_browser_confidence(confidence: float | None) -> bool:
    if confidence is None or confidence == 0:
        return True
    return math.isfinite(confidence) and 0.5 <= confidence <= 1.0


def build_child_friendly_feedback(
    assessment_status: PracticeAssessmentStatusLiteral | None,
    practice_status: PracticeStatusLiteral,
    consecutive_correct_count: int,
) -> str | None:
    if assessment_status is None:
        return None
    if assessment_status == "CORRECT":
        if practice_status == "COMPLETED":
            return "Chính xác rồi! Con giỏi lắm!"
        remaining = max(1, REQUIRED_CONSECUTIVE_CORRECT - consecutive_correct_count)
        return (
            f"Giỏi lắm! Con đọc đúng từ này rồi! "
            f"Con hãy đọc đúng thêm {remaining} lần nữa để hoàn thành nhé!"
        )
    if assessment_status == "INCORRECT":
        return "Con thử nghe lại phát âm mẫu và đọc chậm rãi một lần nữa nhé!"
    if assessment_status == "NO_CLEAR_AUDIO":
        return "Máy chưa nghe rõ giọng của con. Con lại gần micro và thử lại nhé!"
    if assessment_status == "ENGINE_ERROR":
        return "Phần nhận diện giọng nói đang bận một chút. Con không bị tính sai đâu, mình thử lại sau nhé!"
    return "Máy chưa nghe thật chắc chắn. Con không bị tính sai đâu, mình thử đọc lại nhé!"


def _ensure_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt


def compute_word_practice_progress(
    normalized_word: str,
    attempts: list[DifficultWordPracticeAttempt],
    last_seen_at: datetime | None = None,
) -> DifficultWordProgressSummaryRead:
    """Compute evidence-based mastery state for one word from durable practice attempts."""
    completed = sorted(
        [a for a in attempts if a.State == "COMPLETED"],
        key=lambda a: (
            _ensure_utc(a.CompletedAt) or _ensure_utc(a.StartedAt) or datetime.min.replace(tzinfo=timezone.utc),
            a.AttemptNumber,
        ),
    )
    started_any = len(attempts) > 0

    assisted_count = sum(
        a.AssessmentStatus == "CORRECT" and getattr(a, "AssessmentVersion", 1) == ASSISTED_PRACTICE_VERSION
        for a in completed
    )
    correct_count = sum(a.AssessmentStatus == "CORRECT" for a in completed) - assisted_count
    incorrect_count = sum(1 for a in completed if a.AssessmentStatus == "INCORRECT")
    uncertain_count = sum(
        1
        for a in completed
        if a.AssessmentStatus in ("UNCERTAIN", "NO_CLEAR_AUDIO", "ENGINE_ERROR")
    )

    # Đọc các lượt đã chấm theo thứ tự thời gian. Chỉ lần sai rõ ràng mới cắt chuỗi đúng, âm
    # thanh không rõ hoặc lỗi nhận dạng không phạt bé.
    consecutive_correct = 0
    latest_unambiguous: str | None = None
    has_isolated_correct_in_streak = False
    for attempt in completed:
        if attempt.AssessmentStatus == "CORRECT":
            if getattr(attempt, "AssessmentVersion", 1) == ASSISTED_PRACTICE_VERSION:
                continue
            consecutive_correct += 1
            latest_unambiguous = "CORRECT"
            if int(getattr(attempt, "AssessmentVersion", 1) or 1) == 1:
                has_isolated_correct_in_streak = True
        elif attempt.AssessmentStatus == "INCORRECT":
            consecutive_correct = 0
            latest_unambiguous = "INCORRECT"
            has_isolated_correct_in_streak = False
        # UNCERTAIN, NO_CLEAR_AUDIO, ENGINE_ERROR never reset or penalize streak.

    # Nếu toàn bộ chuỗi đúng đến từ hoạt động có ngữ cảnh thì cần hai lần. Có một lần đúng khi
    # luyện riêng là đủ.
    has_contextual_entertainment_only = (
        consecutive_correct > 0
        and not has_isolated_correct_in_streak
    )
    required_consecutive = (
        2 if has_contextual_entertainment_only else REQUIRED_CONSECUTIVE_CORRECT
    )

    last_attempt = completed[-1] if completed else None
    last_practiced_at = (
        _ensure_utc(last_attempt.CompletedAt or last_attempt.StartedAt)
        if last_attempt is not None
        else None
    )
    last_practice_status = (
        last_attempt.AssessmentStatus if last_attempt is not None else None
    )

    seen_utc = _ensure_utc(last_seen_at)
    encountered_again_after_practice = bool(
        last_practiced_at is not None
        and seen_utc is not None
        and seen_utc > last_practiced_at
    )

    # Một từ đã hoàn thành vẫn có thể cần luyện
    # thêm nếu bé lại gặp lỗi đó trong lần đọc sau.
    if not started_any:
        practice_status: PracticeStatusLiteral = "NOT_PRACTICED"
    elif (
        consecutive_correct >= required_consecutive
        and correct_count >= required_consecutive
        and latest_unambiguous == "CORRECT"
        and not encountered_again_after_practice
    ):
        practice_status = "COMPLETED"
    elif latest_unambiguous == "INCORRECT" or encountered_again_after_practice:
        practice_status = "NEEDS_MORE_PRACTICE"
    else:
        practice_status = "IN_PROGRESS"

    return DifficultWordProgressSummaryRead(
        normalized_word=normalized_word,
        practice_status=practice_status,
        practice_attempts_count=len(completed),
        practice_correct_count=correct_count,
        practice_assisted_count=assisted_count,
        practice_incorrect_count=incorrect_count,
        practice_uncertain_count=uncertain_count,
        consecutive_correct_count=consecutive_correct,
        required_consecutive_correct=required_consecutive,
        last_practiced_at=last_practiced_at,
        last_practice_status=last_practice_status,
    )


@dataclass
class _PracticeRecordAdapter:
    """Uniform view over DifficultWordPracticeAttempt rows and ReadingEvent(WORD_RETRY) rows."""

    Id: UUID
    ChildId: UUID
    NormalizedWord: str
    DisplayText: str
    AttemptNumber: int
    State: str
    AssessmentStatus: str | None
    RecognitionSource: str | None
    SpokenTranscript: str | None
    Confidence: float | None
    AudioDurationMs: int | None
    AssessmentVersion: int
    EvidenceWordIds: list[Any]
    StartedAt: datetime
    CompletedAt: datetime | None
    CompletionRequestId: UUID | None = None
    BookId: UUID | None = None
    SessionId: UUID | None = None
    PageId: UUID | None = None
    PageRevisionId: UUID | None = None
    WordId: UUID | None = None


def _build_context_phrase(
    words_in_revision: list[Any] | None,
    *,
    word_id: UUID | None = None,
    word_index: int | None = None,
    fallback_text: str | None = None,
) -> str | None:
    """Extract a short +/- 3-word surrounding Vietnamese phrase from the verified page revision."""
    if not words_in_revision:
        return None
    target_idx: int | None = None
    if word_id is not None:
        for i, row in enumerate(words_in_revision):
            if getattr(row, "Id", None) == word_id:
                target_idx = i
                break
    if target_idx is None and word_index is not None:
        for i, row in enumerate(words_in_revision):
            if getattr(row, "WordIndex", None) == word_index:
                target_idx = i
                break
    if target_idx is None and fallback_text:
        target_norm = normalize_vietnamese_practice_word(fallback_text)
        if target_norm:
            for i, row in enumerate(words_in_revision):
                if normalize_vietnamese_practice_word(getattr(row, "Text", "")) == target_norm:
                    target_idx = i
                    break
    if target_idx is None:
        return None
    start = max(0, target_idx - 3)
    end = min(len(words_in_revision), target_idx + 4)
    tokens = [
        str(getattr(row, "Text", "")).strip()
        for row in words_in_revision[start:end]
        if str(getattr(row, "Text", "")).strip()
    ]
    if not tokens:
        return None
    phrase = " ".join(tokens)
    if start > 0:
        phrase = f"...{phrase}"
    if end < len(words_in_revision):
        phrase = f"{phrase}..."
    return phrase[:120]


@dataclass
class _WordAccumulator:
    normalized_word: str
    display_counter: Counter = field(default_factory=Counter)
    omission_count: int = 0
    mispronunciation_count: int = 0
    repetition_count: int = 0
    long_pause_count: int = 0
    read_example_count: int = 0
    session_ids: set[UUID] = field(default_factory=set)
    evidence_word_ids: set[UUID] = field(default_factory=set)
    last_seen_at: datetime | None = None
    sources_map: dict[tuple[UUID | None, UUID | None, UUID | None, UUID | None], DifficultWordSourceRead] = field(
        default_factory=dict
    )

    def observe(
        self,
        *,
        display_text: str,
        seen_at: datetime,
        session_id: UUID | None = None,
        word_id: UUID | None = None,
        book_id: UUID | None = None,
        visibility_scope: Literal["CATALOG", "PARENT_PRIVATE"] | None = None,
        book_title: str | None = None,
        book_author: str | None = None,
        min_grade: int | None = None,
        max_grade: int | None = None,
        page_id: UUID | None = None,
        page_revision_id: UUID | None = None,
        page_number: int | None = None,
        context_phrase: str | None = None,
    ) -> None:
        cleaned = clean_difficult_word_display_text(display_text)
        if cleaned:
            self.display_counter[cleaned] += 1
        seen_utc = _ensure_utc(seen_at)
        if seen_utc is not None and (
            self.last_seen_at is None or seen_utc > self.last_seen_at
        ):
            self.last_seen_at = seen_utc
        if session_id is not None:
            self.session_ids.add(session_id)
        if word_id is not None:
            self.evidence_word_ids.add(word_id)
        if session_id is not None or book_id is not None or page_id is not None:
            source_key = (book_id, session_id, page_id, word_id)
            seen_source_at = seen_utc or datetime.now(timezone.utc)
            existing = self.sources_map.get(source_key)
            if existing is None or seen_source_at >= existing.last_seen_at:
                self.sources_map[source_key] = DifficultWordSourceRead(
                    book_id=book_id,
                    visibility_scope=visibility_scope,
                    book_title=book_title,
                    book_author=book_author,
                    min_grade=min_grade,
                    max_grade=max_grade,
                    book_cover_url=None,
                    session_id=session_id,
                    page_id=page_id,
                    page_revision_id=page_revision_id,
                    page_number=page_number,
                    word_id=word_id,
                    context_phrase=context_phrase or (existing.context_phrase if existing else None),
                    last_seen_at=seen_source_at,
                )

    def to_read(
        self,
        progress: DifficultWordProgressSummaryRead,
    ) -> DifficultWordRead:
        raw_display = (
            self.display_counter.most_common(1)[0][0]
            if self.display_counter
            else self.normalized_word
        )
        display_text = clean_difficult_word_display_text(raw_display) or self.normalized_word
        # Trọng số phản ánh mức cần ôn. Nghe mẫu có thể tăng độ ưu tiên nhưng không tăng số lần
        # gặp lỗi bên dưới.
        difficulty_score = round(
            self.mispronunciation_count * 2.0
            + self.omission_count * 2.0
            + self.repetition_count * 1.5
            + self.long_pause_count * 1.0
            + self.read_example_count * 0.5,
            1,
        )
        encounter_count = (
            self.mispronunciation_count
            + self.omission_count
            + self.repetition_count
            + self.long_pause_count
        )
        sorted_sources = sorted(
            self.sources_map.values(),
            key=lambda s: _ensure_utc(s.last_seen_at) or datetime.min.replace(tzinfo=timezone.utc),
            reverse=True,
        )[:5]
        return DifficultWordRead(
            normalized_word=self.normalized_word,
            display_text=display_text,
            difficulty_score=difficulty_score,
            omission_count=self.omission_count,
            repetition_count=self.repetition_count,
            long_pause_count=self.long_pause_count,
            read_example_count=self.read_example_count,
            session_count=len(self.session_ids),
            last_seen_at=self.last_seen_at or datetime.now(timezone.utc),
            evidence_word_ids=sorted(self.evidence_word_ids, key=str),
            mispronunciation_count=self.mispronunciation_count,
            encounter_count=encounter_count,
            practice_status=progress.practice_status,
            practice_attempts_count=progress.practice_attempts_count,
            practice_correct_count=progress.practice_correct_count,
            practice_assisted_count=progress.practice_assisted_count,
            practice_incorrect_count=progress.practice_incorrect_count,
            practice_uncertain_count=progress.practice_uncertain_count,
            consecutive_correct_count=progress.consecutive_correct_count,
            last_practiced_at=progress.last_practiced_at,
            last_practice_status=progress.last_practice_status,
            sources=sorted_sources,
        )


def _priority_sort_key(item: DifficultWordRead) -> tuple:
    is_completed = 1 if item.practice_status == "COMPLETED" else 0
    effective_priority = item.difficulty_score - (0.5 * item.consecutive_correct_count)
    seen_ts = (_ensure_utc(item.last_seen_at) or datetime.min.replace(tzinfo=timezone.utc)).timestamp()
    return (
        is_completed,
        -effective_priority,
        -item.session_count,
        -seen_ts,
        item.normalized_word,
    )


class DifficultWordsService:
    """Aggregates real difficult words and manages child-safe word practice attempts."""

    def __init__(
        self,
        repository: DifficultWordsRepository,
        access: HistoryService,
        voice_provider: Any | None = None,
    ):
        self.repository = repository
        self.access = access
        if voice_provider is not None:
            self.voice_provider = voice_provider
        else:
            from app.api.routes.voice import get_voice_orchestrator

            self.voice_provider = get_voice_orchestrator()

    def _window_bounds(
        self,
        period_start: date | None,
        period_end: date | None,
    ) -> tuple[date, date, datetime, datetime]:
        if (period_start is None) != (period_end is None):
            raise HTTPException(status_code=422, detail="Invalid date window")
        today = datetime.now(VIETNAM_TZ).date()
        end = period_end or today
        start = period_start or (end - timedelta(days=DEFAULT_WINDOW_DAYS - 1))
        if end < start or (end - start).days > MAX_WINDOW_DAYS:
            raise HTTPException(status_code=422, detail="Invalid date window")
        since = datetime.combine(start, day_time.min, tzinfo=VIETNAM_TZ)
        until_exclusive = datetime.combine(
            end + timedelta(days=1), day_time.min, tzinfo=VIETNAM_TZ
        )
        return start, end, since, until_exclusive

    @staticmethod
    def _parse_uuid(value: Any) -> UUID | None:
        if isinstance(value, UUID):
            return value
        if isinstance(value, str):
            try:
                return UUID(value.strip())
            except ValueError:
                return None
        return None

    async def _load_merged_attempts(
        self,
        child_id: UUID,
        actor_id: UUID,
        *,
        normalized_word: str | None = None,
        word_text_by_id: dict[UUID, str] | None = None,
        book_by_session: dict[UUID, UUID] | None = None,
        storage_ready: bool | None = None,
        requested_event: ReadingEvent | None = None,
    ) -> tuple[bool, bool, list[Any]]:
        """Load practice attempts merged with ReadingEvent(WORD_RETRY) records without double-counting."""
        resolved_storage_ready = (
            bool(storage_ready)
            if storage_ready is not None
            else await self.repository.is_practice_storage_ready()
        )
        practice_attempts = (
            await self.repository.list_practice_attempts(
                child_id, actor_id, normalized_word=normalized_word
            )
            if resolved_storage_ready
            else []
        )
        list_retry = getattr(self.repository, "list_retry_events_for_child", None)
        retry_events: list[Any] = []
        if callable(list_retry):
            if normalized_word is not None:
                try:
                    retry_events = await list_retry(
                        child_id, actor_id, normalized_word=normalized_word
                    )
                except TypeError:
                    retry_events = await list_retry(child_id, actor_id)
            else:
                retry_events = await list_retry(child_id, actor_id)

        # The independent request lookup is scoped to this child, parent and word.
        # Its result may no longer fit inside the bounded history query.
        if requested_event is not None and not any(e.Id == requested_event.Id for e in retry_events):
            retry_events = [*retry_events, requested_event]

        # Một lượt có thể có cả bản ghi luyện và sự kiện đọc lại. Khử trùng theo mã yêu cầu,
        # sau đó đối chiếu thời điểm và kết quả cho dữ liệu cũ.
        seen_req_keys: set[tuple[str, str]] = set()
        seen_approx_keys: set[tuple[str, str, int]] = set()
        for attempt in practice_attempts:
            if attempt.CompletionRequestId is not None:
                seen_req_keys.add((attempt.NormalizedWord, str(attempt.CompletionRequestId)))
            ts = _ensure_utc(attempt.CompletedAt or attempt.StartedAt)
            if attempt.State == "COMPLETED" and attempt.AssessmentStatus and ts is not None:
                seen_approx_keys.add(
                    (attempt.NormalizedWord, attempt.AssessmentStatus, int(ts.timestamp() // 5))
                )

        adapted_events: list[_PracticeRecordAdapter] = []
        valid_sources = {
            "SERVER_STT",
            "SERVER_STT_KEYTERM",
            "BROWSER_SPEECH",
            "AUDIO_QUALITY_GATE",
            "ENGINE_ERROR",
        }
        status_map = {
            "CONFIRMED": "CORRECT",
            "FAILED": "INCORRECT",
            "UNCERTAIN": "UNCERTAIN",
        }
        for event in retry_events:
            meta = event.Metadata if isinstance(event.Metadata, dict) else {}
            raw_word = (
                meta.get("normalized_word")
                or meta.get("target_word")
                or ((word_text_by_id or {}).get(event.WordId) if event.WordId else None)
            )
            norm = normalize_vietnamese_practice_word(raw_word)
            if not norm:
                continue
            if normalized_word is not None and norm != normalized_word:
                continue
            comp_req = meta.get("completion_request_id")
            if isinstance(comp_req, str) and (norm, comp_req) in seen_req_keys:
                continue

            raw_practice_status = meta.get("practice_assessment_status")
            if raw_practice_status in (
                "CORRECT",
                "INCORRECT",
                "UNCERTAIN",
                "NO_CLEAR_AUDIO",
                "ENGINE_ERROR",
            ):
                resolved_status = raw_practice_status
            else:
                resolved_status = status_map.get(event.Status)
            if resolved_status is None:
                continue

            created_utc = _ensure_utc(event.CreatedAt) or datetime.now(timezone.utc)
            if (
                meta.get("practice_origin") == "DIFFICULT_WORDS_REPORT"
                and (requested_event is None or event.Id != requested_event.Id)
                and (norm, resolved_status, int(created_utc.timestamp() // 5)) in seen_approx_keys
            ):
                continue

            rec_src = meta.get("recognition_source")
            if rec_src not in valid_sources:
                rec_src = "SERVER_STT"
            attempt_no = meta.get("retry_attempt")
            attempt_num = attempt_no if type(attempt_no) is int and attempt_no >= 1 else 1
            raw_display = meta.get("target_word") or ((word_text_by_id or {}).get(event.WordId) if event.WordId else None) or norm
            display_text = clean_difficult_word_display_text(str(raw_display))[:120] or norm
            raw_recognized = meta.get("recognized_text")
            spoken_transcript = (
                unicodedata.normalize("NFC", raw_recognized).strip()[:160]
                if isinstance(raw_recognized, str) and raw_recognized.strip()
                else None
            )
            raw_dur = meta.get("audio_duration_ms")
            audio_dur = (
                raw_dur
                if type(raw_dur) is int and raw_dur >= 0
                else (event.EndMs if type(event.EndMs) is int and event.EndMs > 0 else None)
            )
            adapted_events.append(
                _PracticeRecordAdapter(
                    Id=event.Id,
                    ChildId=child_id,
                    NormalizedWord=norm,
                    DisplayText=display_text,
                    AttemptNumber=attempt_num,
                    State="COMPLETED",
                    AssessmentStatus=resolved_status,
                    RecognitionSource=rec_src,
                    SpokenTranscript=spoken_transcript,
                    Confidence=event.Confidence,
                    AudioDurationMs=audio_dur,
                    AssessmentVersion=(
                        ASSISTED_PRACTICE_VERSION
                        if resolved_status == "CORRECT" and (
                            is_assisted_result(meta) or getattr(event, "HeardExample", False) is True
                        ) else 1
                    ),
                    EvidenceWordIds=[event.WordId] if event.WordId else [],
                    StartedAt=created_utc,
                    CompletedAt=created_utc,
                    BookId=(book_by_session or {}).get(event.SessionId),
                    SessionId=event.SessionId,
                    PageId=event.PageId,
                    PageRevisionId=event.PageRevisionId,
                    WordId=event.WordId,
                )
            )

        merged: list[Any] = list(practice_attempts) + adapted_events
        effective_ready = resolved_storage_ready or bool(adapted_events)
        return resolved_storage_ready, effective_ready, merged

    def _get_cached_ranked_words(
        self, child_id: UUID, actor_id: UUID
    ) -> list[tuple[str, str]] | None:
        bind_key = _repo_db_bind_key(self.repository)
        now = time.monotonic()
        with _RANK_CACHE_LOCK:
            if bind_key:
                key = (bind_key, actor_id, child_id)
                entry = _DIFFICULT_WORDS_RANK_CACHE.get(key)
                if entry is None:
                    return None
                if entry[0] <= now:
                    _DIFFICULT_WORDS_RANK_CACHE.pop(key, None)
                    return None
                _DIFFICULT_WORDS_RANK_CACHE.move_to_end(key)
                return list(entry[1])
            try:
                per_repo = _REPO_INSTANCE_RANK_CACHE.get(self.repository)
            except TypeError:
                return None
            if per_repo is None:
                return None
            entry = per_repo.get((actor_id, child_id))
            if entry is None:
                return None
            if entry[0] <= now:
                per_repo.pop((actor_id, child_id), None)
                return None
            return list(entry[1])

    def _put_cached_ranked_words(
        self, child_id: UUID, actor_id: UUID, words: list[DifficultWordRead]
    ) -> None:
        bind_key = _repo_db_bind_key(self.repository)
        now = time.monotonic()
        ranked = [(w.normalized_word, str(w.practice_status)) for w in words]
        with _RANK_CACHE_LOCK:
            if bind_key:
                key = (bind_key, actor_id, child_id)
                _DIFFICULT_WORDS_RANK_CACHE[key] = (
                    now + _DIFFICULT_WORDS_RANK_CACHE_TTL_SECONDS,
                    ranked,
                )
                _DIFFICULT_WORDS_RANK_CACHE.move_to_end(key)
                while len(_DIFFICULT_WORDS_RANK_CACHE) > _DIFFICULT_WORDS_RANK_CACHE_MAX_ENTRIES:
                    _DIFFICULT_WORDS_RANK_CACHE.popitem(last=False)
                return
            try:
                per_repo = _REPO_INSTANCE_RANK_CACHE.get(self.repository)
                if per_repo is None:
                    per_repo = {}
                    _REPO_INSTANCE_RANK_CACHE[self.repository] = per_repo
                per_repo[(actor_id, child_id)] = (
                    now + _DIFFICULT_WORDS_RANK_CACHE_TTL_SECONDS,
                    ranked,
                )
            except TypeError:
                return

    def _update_cached_word_status(
        self,
        child_id: UUID,
        actor_id: UUID,
        normalized_word: str,
        practice_status: str,
    ) -> None:
        bind_key = _repo_db_bind_key(self.repository)
        now = time.monotonic()
        with _RANK_CACHE_LOCK:
            if bind_key:
                key = (bind_key, actor_id, child_id)
                entry = _DIFFICULT_WORDS_RANK_CACHE.get(key)
                if entry is None:
                    return
                if entry[0] <= now:
                    _DIFFICULT_WORDS_RANK_CACHE.pop(key, None)
                    return
                updated = [
                    (norm, practice_status if norm == normalized_word else status_val)
                    for norm, status_val in entry[1]
                ]
                _DIFFICULT_WORDS_RANK_CACHE[key] = (entry[0], updated)
                _DIFFICULT_WORDS_RANK_CACHE.move_to_end(key)
                return
            try:
                per_repo = _REPO_INSTANCE_RANK_CACHE.get(self.repository)
            except TypeError:
                return
            if per_repo is None:
                return
            entry = per_repo.get((actor_id, child_id))
            if entry is None:
                return
            if entry[0] <= now:
                per_repo.pop((actor_id, child_id), None)
                return
            updated = [
                (norm, practice_status if norm == normalized_word else status_val)
                for norm, status_val in entry[1]
            ]
            per_repo[(actor_id, child_id)] = (entry[0], updated)

    async def list_difficult_words(
        self,
        child_id: UUID,
        actor_id: UUID,
        *,
        period_start: date | None = None,
        period_end: date | None = None,
        status_filter: PracticeStatusLiteral | None = None,
        include_context: bool = True,
    ) -> list[DifficultWordRead]:
        await self.access.require_child(child_id, actor_id)
        start, end, since, until_exclusive = self._window_bounds(period_start, period_end)

        # Lấy các phiên, báo cáo và sự kiện của cùng hồ sơ trong cùng khoảng ngày rồi ghép
        # với lịch sử luyện để tính trạng thái từng từ.
        sessions = await self.repository.reading_sessions(
            child_id, actor_id, since, until_exclusive
        )
        raw_reports = await self.repository.comparison_reports(
            child_id, actor_id, since, until_exclusive
        )
        events = await self.repository.reading_events_with_words(
            child_id, actor_id, since, until_exclusive
        )
        saved_report = (
            await self.repository.saved_progress_report(
                child_id, start, end, actor_id
            )
            if (include_context or (not sessions and not raw_reports and not events))
            else None
        )

        session_by_id = {s.Id: s for s in sessions}
        book_by_session = {s.Id: s.BookId for s in sessions if getattr(s, "BookId", None) is not None}
        books_by_id: dict[UUID, Any] = {}
        pages_by_id: dict[UUID, Any] = {}
        rev_words_by_rev: dict[UUID, list[Any]] = {}
        if include_context:
            book_ids = list(set(book_by_session.values()))
            page_ids = [
                pid
                for pid in (
                    *(r.PageId for r in raw_reports),
                    *(e.PageId for e, _ in events),
                )
                if pid is not None
            ]
            revision_ids = [
                rid
                for rid in (
                    *(r.PageRevisionId for r in raw_reports),
                    *(e.PageRevisionId for e, _ in events),
                )
                if rid is not None
            ]
            books_fn = getattr(self.repository, "books_by_ids", None)
            books_by_id = await books_fn(book_ids) if callable(books_fn) and book_ids else {}
            pages_words_fn = getattr(self.repository, "pages_and_revision_words", None)
            pages_by_id, rev_words_by_rev = (
                await pages_words_fn(page_ids, revision_ids)
                if callable(pages_words_fn) and (page_ids or revision_ids)
                else ({}, {})
            )

        word_text_by_id: dict[UUID, str] = {}
        for rev_words in rev_words_by_rev.values():
            for rw in rev_words:
                if getattr(rw, "Id", None) and getattr(rw, "Text", None):
                    word_text_by_id[rw.Id] = rw.Text
        if not include_context:
            for r in raw_reports:
                snap = initial_snapshot(r.Summary)
                if snap:
                    for entry in snap:
                        wid = self._parse_uuid(entry.get("word_id"))
                        wtxt = entry.get("text")
                        if wid and isinstance(wtxt, str) and wtxt.strip():
                            word_text_by_id.setdefault(wid, wtxt.strip())
        for event, page_word_text in events:
            if event.WordId and page_word_text:
                word_text_by_id.setdefault(event.WordId, page_word_text)

        _, _, practice_attempts = await self._load_merged_attempts(
            child_id,
            actor_id,
            word_text_by_id=word_text_by_id,
            book_by_session=book_by_session,
        )
        attempts_by_word: dict[str, list[Any]] = defaultdict(list)
        for attempt in practice_attempts:
            attempts_by_word[attempt.NormalizedWord].append(attempt)

        # Compatibility with saved ProgressReport contract when no live reading evidence exists.
        if not sessions and not raw_reports and not events and saved_report is not None:
            if not isinstance(saved_report.Summary, dict) or "difficult_words" not in saved_report.Summary:
                raise HTTPException(status_code=501, detail="Word evidence is not available yet")
            try:
                saved_words = TypeAdapter(list[DifficultWordRead]).validate_python(
                    saved_report.Summary["difficult_words"]
                )
            except (ValidationError, TypeError, ValueError):
                raise HTTPException(
                    status_code=501, detail="Report contract is not available yet"
                ) from None
            enriched: list[DifficultWordRead] = []
            for word in saved_words:
                norm = normalize_vietnamese_practice_word(word.normalized_word or word.display_text)
                if not norm:
                    continue
                progress = compute_word_practice_progress(
                    norm, attempts_by_word.get(norm, []), word.last_seen_at
                )
                enriched.append(
                    word.model_copy(
                        update={
                            "normalized_word": norm,
                            "practice_status": progress.practice_status,
                            "practice_attempts_count": progress.practice_attempts_count,
                            "practice_correct_count": progress.practice_correct_count,
                            "practice_assisted_count": progress.practice_assisted_count,
                            "practice_incorrect_count": progress.practice_incorrect_count,
                            "practice_uncertain_count": progress.practice_uncertain_count,
                            "consecutive_correct_count": progress.consecutive_correct_count,
                            "last_practiced_at": progress.last_practiced_at,
                            "last_practice_status": progress.last_practice_status,
                        }
                    )
                )
            enriched.sort(key=_priority_sort_key)
            if period_start is None and period_end is None:
                self._put_cached_ranked_words(child_id, actor_id, enriched)
            if status_filter is not None:
                enriched = [w for w in enriched if w.practice_status == status_filter]
            return enriched

        accumulators: dict[str, _WordAccumulator] = {}
        seen_event_keys: set[tuple[UUID, UUID | None, UUID | None, str, str]] = set()

        def acc_for(norm: str) -> _WordAccumulator:
            if norm not in accumulators:
                accumulators[norm] = _WordAccumulator(normalized_word=norm)
            return accumulators[norm]

        def source_meta_for(
            session_id: UUID | None,
            page_id: UUID | None,
            page_revision_id: UUID | None,
            *,
            word_id: UUID | None = None,
            word_index: int | None = None,
            fallback_text: str | None = None,
        ) -> dict[str, Any]:
            session_obj = session_by_id.get(session_id) if session_id else None
            book_id = getattr(session_obj, "BookId", None)
            book_obj = books_by_id.get(book_id) if book_id else None
            page_obj = pages_by_id.get(page_id) if page_id else None
            if book_id is None and page_obj is not None:
                book_id = getattr(page_obj, "BookId", None)
                book_obj = books_by_id.get(book_id) if book_id else None
            rev_words = rev_words_by_rev.get(page_revision_id) if page_revision_id else None
            context_phrase = _build_context_phrase(
                rev_words,
                word_id=word_id,
                word_index=word_index,
                fallback_text=fallback_text,
            )
            # Chỉ dùng phạm vi lấy từ sách của phiên đọc. Nếu không còn dữ liệu
            # nguồn, không được suy ra đây là sách công khai từ mã sách.
            scope = getattr(book_obj, "VisibilityScope", None)
            return {
                "book_id": book_id,
                "visibility_scope": scope if scope in ("CATALOG", "PARENT_PRIVATE") else None,
                "book_title": getattr(book_obj, "Title", None),
                "book_author": getattr(book_obj, "Author", None),
                "min_grade": getattr(book_obj, "MinGrade", None),
                "max_grade": getattr(book_obj, "MaxGrade", None),
                "page_id": page_id,
                "page_revision_id": page_revision_id,
                "page_number": getattr(page_obj, "PageNumber", None),
                "context_phrase": context_phrase,
            }

        # 1. Aggregate from immutable first-pass / earliest comparison reports per page.
        report_rows = [
            ReportRow(
                session_id=r.SessionId,
                created_at=r.CreatedAt,
                alignment=r.Alignment,
                summary=r.Summary,
                page_id=r.PageId,
                page_revision_id=r.PageRevisionId,
                transcript=r.Transcript,
            )
            for r in raw_reports
        ]
        # Đếm lỗi của lần đọc đầu trên từng trang. Trạng thái sau khi luyện được hiển thị
        # riêng để giữ nguyên điểm xuất phát của bé.
        for report in first_pass_reports(report_rows):
            snapshot = initial_snapshot(report.summary)
            if snapshot is not None:
                for entry in snapshot:
                    status_val = entry.get("status")
                    if status_val not in ("MISPRONUNCIATION", "OMISSION"):
                        continue
                    raw_text = str(entry.get("text", "")).strip()
                    norm = normalize_vietnamese_practice_word(raw_text)
                    if not norm:
                        continue
                    word_id = self._parse_uuid(entry.get("word_id"))
                    word_idx = entry.get("word_index") if type(entry.get("word_index")) is int else None
                    acc = acc_for(norm)
                    acc.observe(
                        display_text=raw_text,
                        seen_at=report.created_at,
                        session_id=report.session_id,
                        word_id=word_id,
                        **source_meta_for(
                            report.session_id,
                            report.page_id,
                            report.page_revision_id,
                            word_id=word_id,
                            word_index=word_idx,
                            fallback_text=raw_text,
                        ),
                    )
                    if status_val == "OMISSION":
                        acc.omission_count += 1
                        seen_event_keys.add(
                            (report.session_id, report.page_id, word_id, "OMISSION", norm)
                        )
                    else:
                        acc.mispronunciation_count += 1
                        seen_event_keys.add(
                            (report.session_id, report.page_id, word_id, "MISPRONUNCIATION", norm)
                        )
                continue

            alignment = analyze_alignment(report.alignment)
            if alignment is not None:
                # Re-scan raw alignment entries to distinguish SUBSTITUTE vs DELETE
                if isinstance(report.alignment, list):
                    attempted = [
                        item.get("book_index")
                        for item in report.alignment
                        if isinstance(item, dict)
                        and item.get("status") in ("MATCH", "SUBSTITUTE")
                        and isinstance(item.get("book_index"), int)
                    ]
                    last_idx = max(attempted) if attempted else -1
                    for item in report.alignment:
                        if not isinstance(item, dict):
                            continue
                        idx = item.get("book_index")
                        item_status = item.get("status")
                        # Với báo cáo cũ, bỏ phần sau từ cuối đã đọc tới. Các vị trí này có thể
                        # chỉ là đoạn bé chưa đọc.
                        if not isinstance(idx, int) or idx > last_idx:
                            continue
                        if item_status not in ("SUBSTITUTE", "DELETE"):
                            continue
                        raw_text = str(item.get("book_word", "")).strip()
                        norm = normalize_vietnamese_practice_word(raw_text)
                        if not norm:
                            continue
                        acc = acc_for(norm)
                        acc.observe(
                            display_text=raw_text,
                            seen_at=report.created_at,
                            session_id=report.session_id,
                            **source_meta_for(
                                report.session_id,
                                report.page_id,
                                report.page_revision_id,
                                word_index=idx,
                                fallback_text=raw_text,
                            ),
                        )
                        if item_status == "DELETE":
                            acc.omission_count += 1
                        else:
                            acc.mispronunciation_count += 1

        # 2. Aggregate reading events (repetitions, long pauses, read examples, or un-finalized misses).
        for event, page_word_text in events:
            if event.Status in ("IGNORED_BY_GATE", "DISMISSED"):
                continue
            raw_text = page_word_text
            if not raw_text and isinstance(event.Metadata, dict):
                candidate = event.Metadata.get("target_word")
                if isinstance(candidate, str):
                    raw_text = candidate
            norm = normalize_vietnamese_practice_word(raw_text)
            if not norm:
                continue

            normalized_type = (
                "MISPRONUNCIATION"
                if event.Type in ("MISPRONUNCIATION", "SUBSTITUTION")
                else event.Type
            )
            dedup_key = (
                event.SessionId,
                event.PageId,
                event.WordId,
                normalized_type,
                norm,
            )
            if normalized_type in ("OMISSION", "MISPRONUNCIATION") and dedup_key in seen_event_keys:
                continue
            seen_event_keys.add(dedup_key)

            acc = acc_for(norm)
            acc.observe(
                display_text=raw_text or norm,
                seen_at=event.CreatedAt,
                session_id=event.SessionId,
                word_id=event.WordId,
                **source_meta_for(
                    event.SessionId,
                    event.PageId,
                    event.PageRevisionId,
                    word_id=event.WordId,
                    fallback_text=raw_text or norm,
                ),
            )
            if normalized_type == "OMISSION":
                acc.omission_count += 1
            elif normalized_type == "MISPRONUNCIATION":
                acc.mispronunciation_count += 1
            elif normalized_type == "REPETITION":
                acc.repetition_count += 1
            elif normalized_type == "LONG_PAUSE":
                acc.long_pause_count += 1
            elif normalized_type == "READ_EXAMPLE":
                acc.read_example_count += 1

        # 3. Merge any valid words from a saved ProgressReport if present and missing.
        if (
            saved_report is not None
            and isinstance(saved_report.Summary, dict)
            and isinstance(saved_report.Summary.get("difficult_words"), list)
        ):
            try:
                saved_words = TypeAdapter(list[DifficultWordRead]).validate_python(
                    saved_report.Summary["difficult_words"]
                )
            except (ValidationError, TypeError, ValueError):
                saved_words = []
            for sw in saved_words:
                norm = normalize_vietnamese_practice_word(sw.normalized_word or sw.display_text)
                if norm and norm not in accumulators:
                    acc = acc_for(norm)
                    acc.observe(display_text=sw.display_text, seen_at=sw.last_seen_at)
                    acc.omission_count = sw.omission_count
                    acc.repetition_count = sw.repetition_count
                    acc.long_pause_count = sw.long_pause_count
                    acc.read_example_count = sw.read_example_count
                    acc.mispronunciation_count = sw.mispronunciation_count
                    acc.evidence_word_ids.update(sw.evidence_word_ids)

        results: list[DifficultWordRead] = []
        for norm, acc in accumulators.items():
            # Require at least one difficulty/example signal.
            if (
                acc.omission_count
                + acc.mispronunciation_count
                + acc.repetition_count
                + acc.long_pause_count
                + acc.read_example_count
            ) <= 0:
                continue
            progress = compute_word_practice_progress(
                norm, attempts_by_word.get(norm, []), acc.last_seen_at
            )
            results.append(acc.to_read(progress))

        results.sort(key=_priority_sort_key)
        if period_start is None and period_end is None:
            self._put_cached_ranked_words(child_id, actor_id, results)
        if status_filter is not None:
            results = [w for w in results if w.practice_status == status_filter]
        return results

    async def _require_storage_ready(self) -> None:
        if not await self.repository.is_practice_storage_ready():
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="DIFFICULT_WORD_PRACTICE_STORAGE_UNAVAILABLE",
            )

    async def _next_recommended_word(
        self,
        child_id: UUID,
        actor_id: UUID,
        current_normalized_word: str,
    ) -> str | None:
        cached = self._get_cached_ranked_words(child_id, actor_id)
        if cached is not None:
            incomplete = [
                norm
                for norm, practice_status in cached
                if norm != current_normalized_word
                and practice_status != "COMPLETED"
            ]
            if incomplete:
                return incomplete[0]
            others = [norm for norm, _ in cached if norm != current_normalized_word]
            return others[0] if others else None

        words = await self.list_difficult_words(
            child_id, actor_id, include_context=False
        )
        incomplete = [
            w.normalized_word
            for w in words
            if w.normalized_word != current_normalized_word
            and w.practice_status != "COMPLETED"
        ]
        if incomplete:
            return incomplete[0]
        others = [
            w.normalized_word
            for w in words
            if w.normalized_word != current_normalized_word
        ]
        return others[0] if others else None

    def _to_attempt_read(
        self,
        attempt: Any,
        word_attempts: list[Any],
        next_recommended_word: str | None,
        *,
        persistence_backend: str | None = None,
        resolved_in_session: bool = False,
    ) -> DifficultWordPracticeAttemptRead:
        progress = compute_word_practice_progress(
            attempt.NormalizedWord, word_attempts
        )
        evidence_ids: list[UUID] = []
        if isinstance(attempt.EvidenceWordIds, list):
            for raw_id in attempt.EvidenceWordIds:
                parsed = self._parse_uuid(raw_id)
                if parsed is not None:
                    evidence_ids.append(parsed)
        return DifficultWordPracticeAttemptRead(
            attempt_id=attempt.Id,
            child_id=attempt.ChildId,
            normalized_word=attempt.NormalizedWord,
            display_text=attempt.DisplayText,
            attempt_number=attempt.AttemptNumber,
            state=attempt.State,
            assessment_status=attempt.AssessmentStatus,
            recognition_source=attempt.RecognitionSource,
            spoken_transcript=attempt.SpokenTranscript,
            confidence=attempt.Confidence,
            audio_duration_ms=attempt.AudioDurationMs,
            assessment_version=attempt.AssessmentVersion,
            evidence_word_ids=evidence_ids,
            book_id=getattr(attempt, "BookId", None),
            session_id=getattr(attempt, "SessionId", None),
            page_id=getattr(attempt, "PageId", None),
            page_revision_id=getattr(attempt, "PageRevisionId", None),
            word_id=getattr(attempt, "WordId", None),
            resolved_in_session=resolved_in_session and attempt.AssessmentVersion != ASSISTED_PRACTICE_VERSION,
            persistence_backend=persistence_backend,
            started_at=_ensure_utc(attempt.StartedAt) or datetime.now(timezone.utc),
            completed_at=_ensure_utc(attempt.CompletedAt),
            feedback_message=(
                "Con đã đọc được rồi. Lần sau con thử tự đọc nhé!"
                if attempt.AssessmentVersion == ASSISTED_PRACTICE_VERSION
                else build_child_friendly_feedback(
                    attempt.AssessmentStatus, progress.practice_status, progress.consecutive_correct_count,
                )
            ),
            word_progress=progress,
            next_recommended_word=next_recommended_word,
            evidence_count_unchanged=True,
        )

    async def _evaluate_audio_payload(
        self,
        *,
        display_text: str,
        audio_bytes: bytes | None,
        filename: str,
        content_type: str | None,
        audio_quality_status: str | None = None,
        browser_transcript: str | None = None,
        browser_confidence: float | None = None,
        context_phrase: str | None = None,
        policy: VoicePolicyContext | None = None,
        ephemeral_game: bool = False,
    ) -> tuple[
        PracticeAssessmentStatusLiteral,
        PracticeRecognitionSourceLiteral,
        str | None,
        float | None,
    ]:
        clean_browser_text = (
            unicodedata.normalize("NFC", browser_transcript).strip()[:160]
            if isinstance(browser_transcript, str) and browser_transcript.strip()
            else None
        )
        valid_browser_conf = (
            browser_confidence
            if browser_confidence is not None
            and math.isfinite(browser_confidence)
            and 0.0 <= browser_confidence <= 1.0
            else None
        )
        browser_usable = bool(
            clean_browser_text and has_usable_browser_confidence(browser_confidence)
        )
        browser_status: PracticeAssessmentStatusLiteral | None = (
            classify_practice_transcript(
                display_text, clean_browser_text, context_phrase=context_phrase
            )
            if browser_usable
            else None
        )
        quality_status = (audio_quality_status or "").strip().upper()
        trusted_client_stt_status = quality_status in {
            "BROWSER_WASM",
            "BROWSER_WASM_VERIFIED",
            "WASM_VERIFIED",
            "ANDROID_NATIVE_STT",
        }
        if browser_status is not None and not ephemeral_game and not valid_browser_conf:
            browser_status = _uncalibrated_word_verdict(
                display_text, clean_browser_text, context_phrase, browser_status
            )
        browser_disagrees = (
            browser_status == "INCORRECT"
            and valid_browser_conf is not None
            and valid_browser_conf >= 0.75
        )

        if audio_bytes is not None and len(audio_bytes) > 0:
            lower_name = (filename or "").lower()
            is_valid_prefix = bool(
                content_type and content_type.startswith(ALLOWED_AUDIO_PREFIXES)
            )
            is_valid_ext = any(lower_name.endswith(ext) for ext in ALLOWED_AUDIO_EXTENSIONS)
            if content_type and not (is_valid_prefix or is_valid_ext):
                raise HTTPException(
                    status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
                    detail="UNSUPPORTED_AUDIO",
                )
            if len(audio_bytes) > MAX_PRACTICE_AUDIO_BYTES:
                raise HTTPException(
                    status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                    detail="AUDIO_TOO_LARGE",
                )
        elif not browser_usable or browser_status is None:
            if audio_bytes is not None:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="EMPTY_AUDIO",
                )
            return ("NO_CLEAR_AUDIO", "AUDIO_QUALITY_GATE", None, None)

        exact_browser_tokens_match = (
            browser_usable
            and browser_status == "CORRECT"
            and _short_word_tokens(clean_browser_text) == _short_word_tokens(display_text)
        )
        # An explicit failed capture takes precedence over a stale browser result.
        # Preserve the existing short-clip exception only when a clip actually arrived.
        if quality_status in UNUSABLE_AUDIO_QUALITY_STATUSES and not (
            audio_bytes and exact_browser_tokens_match and quality_status == "AUDIO_TOO_SHORT"
        ):
            return ("NO_CLEAR_AUDIO", "AUDIO_QUALITY_GATE", None, None)

        if audio_bytes is None or len(audio_bytes) == 0:
            assert browser_status is not None
            if is_word_help_request(clean_browser_text, display_text):
                return (
                    "UNCERTAIN",
                    "BROWSER_SPEECH",
                    clean_browser_text,
                    valid_browser_conf,
                )
            return (
                browser_status,
                "BROWSER_SPEECH",
                clean_browser_text,
                valid_browser_conf,
            )

        effective_content_type = (
            content_type
            if content_type and content_type != "application/octet-stream"
            else "audio/webm"
        )

        exact_browser_read = exact_browser_tokens_match and (
            (valid_browser_conf is not None and valid_browser_conf >= 0.9)
            or trusted_client_stt_status
        )

        if browser_usable and is_word_help_request(clean_browser_text, display_text):
            return ("UNCERTAIN", "BROWSER_SPEECH", clean_browser_text, valid_browser_conf)

        if trusted_client_stt_status and browser_usable and browser_status is not None:
            return (
                browser_status,
                "BROWSER_SPEECH",
                clean_browser_text,
                valid_browser_conf,
            )

        if exact_browser_read:
            return ("CORRECT", "BROWSER_SPEECH", clean_browser_text, valid_browser_conf)


        resolved_status: PracticeAssessmentStatusLiteral
        resolved_source: PracticeRecognitionSourceLiteral = "SERVER_STT"
        spoken_transcript: str | None = None
        calibrated_confidence: float | None = None
        stt_deadline = time.monotonic() + _PRACTICE_STT_TOTAL_BUDGET_SECONDS

        try:
            first_pass_kwargs: dict[str, Any] = {
                "audio": audio_bytes,
                "filename": filename or "practice.webm",
                "content_type": effective_content_type,
                "language_code": "vi",
            }
            if policy is not None:
                first_pass_kwargs["policy"] = policy
            pass1_timeout = min(
                _PRACTICE_STT_PASS1_TIMEOUT_SECONDS,
                max(0.5, stt_deadline - time.monotonic()),
            )
            first_pass = await asyncio.wait_for(
                self.voice_provider.transcribe(**first_pass_kwargs),
                timeout=pass1_timeout,
            )
            first_text = unicodedata.normalize("NFC", first_pass.text).strip()[:160]
            spoken_transcript = first_text or None
            first_tokens = _short_word_tokens(first_text)
            target_tokens = _short_word_tokens(display_text)
            primary_matches = (
                bool(first_tokens)
                and first_tokens == target_tokens
                and first_pass.language_code in (None, "vi", "vie", "vi-VN")
                and (
                    not first_pass.words
                    or any(word.get("type") in (None, "word") for word in first_pass.words)
                )
                and not browser_disagrees
            )

            # Pure ambient/non-speech tag like "[tiếng đập]" must never be graded INCORRECT.
            has_non_speech_tag_only = bool(first_text and not first_tokens)
            if has_non_speech_tag_only:
                first_status: PracticeAssessmentStatusLiteral = "NO_CLEAR_AUDIO"
            elif (
                primary_matches
                and browser_status == "CORRECT"
                and _short_word_tokens(clean_browser_text) == target_tokens
            ):
                # Two unprompted exact matches can corroborate a weak word score.
                first_status = "CORRECT"
            elif has_usable_practice_transcript(first_pass):
                if is_word_help_request(first_text, display_text):
                    return ("UNCERTAIN", "SERVER_STT", first_text, None)
                first_status = classify_practice_transcript(
                    display_text, first_text, context_phrase=context_phrase
                )
                if not ephemeral_game and not _has_aligned_word_scores(first_pass):
                    first_status = _uncalibrated_word_verdict(
                        display_text, first_text, context_phrase, first_status
                    )
            else:
                first_status = "UNCERTAIN"

            resolved_status = first_status
            resolved_source = "SERVER_STT"

            # Khi hai nguồn nhận dạng đưa ra kết luận trái nhau theo các điều kiện dưới đây, giữ
            # trạng thái chưa chắc chắn.
            if (
                (first_status == "CORRECT" and browser_disagrees)
                or (first_status == "INCORRECT" and browser_status == "CORRECT")
            ):
                return ("UNCERTAIN", "SERVER_STT", spoken_transcript, None)

            # Voice activity alone does not establish a word. Do not give the
            # decoder the answer if an unprompted transcript differed or was empty.
            corroborated = exact_browser_tokens_match and not first_tokens
            should_retry_with_keyterm = (
                not ephemeral_game
                and not has_non_speech_tag_only
                and first_status in {"UNCERTAIN", "NO_CLEAR_AUDIO"}
                and (primary_matches or corroborated)
            )
            remaining_for_pass2 = stt_deadline - time.monotonic()
            if should_retry_with_keyterm and remaining_for_pass2 >= 1.0:
                try:
                    second_pass_kwargs: dict[str, Any] = {
                        "audio": audio_bytes,
                        "filename": filename or "practice.webm",
                        "content_type": effective_content_type,
                        "language_code": "vi",
                        "keyterms": [display_text],
                    }
                    if policy is not None:
                        second_pass_kwargs["policy"] = policy
                    pass2_timeout = min(
                        _PRACTICE_STT_PASS2_TIMEOUT_SECONDS,
                        remaining_for_pass2,
                    )
                    second_pass = await asyncio.wait_for(
                        self.voice_provider.transcribe(**second_pass_kwargs),
                        timeout=pass2_timeout,
                    )
                    second_text = unicodedata.normalize("NFC", second_pass.text).strip()[:160]
                    high_conf = has_high_confidence_keyterm_result(second_pass)
                    if (
                        has_usable_practice_transcript(second_pass)
                        and (corroborated or high_conf)
                        and _short_word_tokens(second_text) == target_tokens
                    ):
                        resolved_status = "CORRECT"
                        resolved_source = "SERVER_STT_KEYTERM"
                        spoken_transcript = second_text
                except (VoiceProviderError, TimeoutError):
                    pass

            if resolved_status in ("UNCERTAIN", "NO_CLEAR_AUDIO") and browser_status == "CORRECT":
                # Live browser speech heard target word, while audio recording did not confirm cleanly.
                resolved_status = "UNCERTAIN"
        except (VoiceProviderError, TimeoutError):
            if browser_usable and browser_status is not None:
                resolved_status = browser_status
                resolved_source = "BROWSER_SPEECH"
                spoken_transcript = clean_browser_text
                calibrated_confidence = valid_browser_conf
            elif trusted_client_stt_status:
                resolved_status = "NO_CLEAR_AUDIO"
                resolved_source = "BROWSER_SPEECH"
            else:
                resolved_status = "ENGINE_ERROR"
                resolved_source = "ENGINE_ERROR"

        # Với âm cuối dễ lẫn, chỉ giữ kết luận sai khi cả máy chủ và trình duyệt đủ tin cậy cùng
        # nghe một cách đọc.
        if resolved_status == "INCORRECT" and has_confusable_nasal_ending(display_text, spoken_transcript):
            corroborated = (
                resolved_source == "SERVER_STT"
                and browser_usable
                and valid_browser_conf is not None
                and valid_browser_conf >= 0.75
                and normalize_vietnamese_practice_word(clean_browser_text)
                == normalize_vietnamese_practice_word(spoken_transcript)
            )
            if not corroborated:
                resolved_status = "UNCERTAIN"

        return (resolved_status, resolved_source, spoken_transcript, calibrated_confidence)

    async def _release_db(self) -> bool:
        """End an open DB transaction so no permit or lock is held across external STT HTTP calls."""
        db = getattr(self.repository, "db", None)
        rollback = getattr(db, "rollback", None)
        if callable(rollback):
            res = rollback()
            if inspect.isawaitable(res):
                await res
            return True
        return False

    # Kiểm tra các mã nguồn do máy khách cung cấp theo quan hệ sách, phiên, trang, bản nội
    # dung và từ trước khi gắn vào lịch sử.
    async def _validate_optional_context_fks(
        self,
        child_id: UUID,
        actor_id: UUID,
        *,
        book_id: UUID | None = None,
        session_id: UUID | None = None,
        page_id: UUID | None = None,
        page_revision_id: UUID | None = None,
        word_id: UUID | None = None,
    ) -> dict[str, Any] | None:
        """Verify optional client-supplied context foreign keys exist and belong to the actor/hierarchy."""
        if (
            book_id is None
            and session_id is None
            and page_id is None
            and page_revision_id is None
            and word_id is None
        ):
            return None
        db = getattr(self.repository, "db", None)
        if db is None:
            return None

        book_visibility = or_(
            is_catalog_book(),
            is_private_book_owned_by(actor_id, include_retired=True),
        )
        expected_book_id: UUID | None = None
        session_row: Any = None

        if session_id is not None:
            session_row = await db.scalar(
                select(ReadingSession)
                .join(ChildProfile, ChildProfile.Id == ReadingSession.ChildId)
                .where(
                    ReadingSession.Id == session_id,
                    ReadingSession.ChildId == child_id,
                    ChildProfile.ParentId == actor_id,
                )
                .limit(1)
            )
            if session_row is None:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Reading session not found",
                )
            expected_book_id = getattr(session_row, "BookId", None)

        # Joined fast-path when word_id is supplied: validates word -> revision -> page -> book
        # visibility and hierarchy agreement in 1 SQL round-trip instead of 4.
        if word_id is not None:
            word_fast = (
                await db.execute(
                    select(
                        PageRevisionWord.PageRevisionId,
                        PageRevision.PageId,
                        BookPage.BookId,
                    )
                    .join(
                        PageRevision,
                        PageRevision.Id == PageRevisionWord.PageRevisionId,
                    )
                    .join(BookPage, BookPage.Id == PageRevision.PageId)
                    .join(Book, Book.Id == BookPage.BookId)
                    .where(PageRevisionWord.Id == word_id, book_visibility)
                    .limit(1)
                )
            ).first()
            if word_fast is not None:
                word_rev_id, word_page_id, word_book_id = (
                    word_fast[0],
                    word_fast[1],
                    word_fast[2],
                )
                if (
                    (book_id is None or word_book_id == book_id)
                    and (expected_book_id is None or word_book_id == expected_book_id)
                    and (page_id is None or word_page_id == page_id)
                    and (page_revision_id is None or word_rev_id == page_revision_id)
                ):
                    return {
                        "session_row": session_row,
                        "book_id": word_book_id,
                        "page_id": word_page_id,
                        "page_revision_id": word_rev_id,
                        "word_id": word_id,
                        "word_validated": True,
                    }
        elif page_revision_id is not None:
            rev_fast = (
                await db.execute(
                    select(PageRevision.PageId, BookPage.BookId)
                    .join(BookPage, BookPage.Id == PageRevision.PageId)
                    .join(Book, Book.Id == BookPage.BookId)
                    .where(PageRevision.Id == page_revision_id, book_visibility)
                    .limit(1)
                )
            ).first()
            if rev_fast is not None:
                rev_page_id, rev_book_id = rev_fast[0], rev_fast[1]
                if (
                    (book_id is None or rev_book_id == book_id)
                    and (expected_book_id is None or rev_book_id == expected_book_id)
                    and (page_id is None or rev_page_id == page_id)
                ):
                    return {
                        "session_row": session_row,
                        "book_id": rev_book_id,
                        "page_id": rev_page_id,
                        "page_revision_id": page_revision_id,
                        "word_id": None,
                        "word_validated": False,
                    }

        if book_id is not None:
            if expected_book_id is not None and expected_book_id != book_id:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="Book does not match reading session",
                )
            found_book_id = await db.scalar(
                select(Book.Id)
                .where(Book.Id == book_id, book_visibility)
                .limit(1)
            )
            if found_book_id is None:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Book not found",
                )
            expected_book_id = book_id

        expected_page_id: UUID | None = page_id
        if page_id is not None:
            page_book_id = await db.scalar(
                select(BookPage.BookId)
                .join(Book, Book.Id == BookPage.BookId)
                .where(BookPage.Id == page_id, book_visibility)
                .limit(1)
            )
            if page_book_id is None:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Book page not found",
                )
            if expected_book_id is not None and page_book_id != expected_book_id:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="Page does not belong to the referenced book",
                )
            expected_book_id = page_book_id

        if page_revision_id is not None:
            rev_row = (
                await db.execute(
                    select(PageRevision.PageId, BookPage.BookId)
                    .join(BookPage, BookPage.Id == PageRevision.PageId)
                    .join(Book, Book.Id == BookPage.BookId)
                    .where(PageRevision.Id == page_revision_id, book_visibility)
                    .limit(1)
                )
            ).first()
            if rev_row is None:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Page revision not found",
                )
            rev_page_id, rev_book_id = rev_row[0], rev_row[1]
            if expected_page_id is not None and rev_page_id != expected_page_id:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="Page revision does not belong to the referenced page",
                )
            if expected_book_id is not None and rev_book_id != expected_book_id:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="Page revision does not belong to the referenced book",
                )
            expected_page_id = rev_page_id
            expected_book_id = rev_book_id

        if word_id is not None:
            word_row = (
                await db.execute(
                    select(
                        PageRevisionWord.PageRevisionId,
                        PageRevision.PageId,
                        BookPage.BookId,
                    )
                    .join(
                        PageRevision,
                        PageRevision.Id == PageRevisionWord.PageRevisionId,
                    )
                    .join(BookPage, BookPage.Id == PageRevision.PageId)
                    .join(Book, Book.Id == BookPage.BookId)
                    .where(PageRevisionWord.Id == word_id, book_visibility)
                    .limit(1)
                )
            ).first()
            if word_row is None:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Word not found",
                )
            word_rev_id, word_page_id, word_book_id = (
                word_row[0],
                word_row[1],
                word_row[2],
            )
            if page_revision_id is not None and word_rev_id != page_revision_id:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="Word does not belong to the referenced page revision",
                )
            if expected_page_id is not None and word_page_id != expected_page_id:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="Word does not belong to the referenced page",
                )
            if expected_book_id is not None and word_book_id != expected_book_id:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="Word does not belong to the referenced book",
                )

        return {
            "session_row": session_row,
            "book_id": expected_book_id,
            "page_id": expected_page_id,
            "page_revision_id": page_revision_id,
            "word_id": word_id,
            "word_validated": word_id is not None,
        }

    async def start_attempt(
        self,
        child_id: UUID,
        actor_id: UUID,
        payload: DifficultWordPracticeStartRequest,
    ) -> DifficultWordPracticeAttemptRead:
        await self.access.require_child(child_id, actor_id)
        await self._require_storage_ready()

        normalized_word = normalize_vietnamese_practice_word(payload.normalized_word)
        if not normalized_word:
            raise HTTPException(status_code=422, detail="INVALID_PRACTICE_WORD")
        display_text = clean_difficult_word_display_text(
            payload.display_text or payload.normalized_word
        )[:120]
        if not display_text:
            display_text = normalized_word

        await self._validate_optional_context_fks(
            child_id,
            actor_id,
            book_id=payload.book_id,
            session_id=payload.session_id,
            page_id=payload.page_id,
            page_revision_id=payload.page_revision_id,
            word_id=payload.word_id,
        )

        lock_fn = getattr(self.repository, "lock_practice_request", None)
        if callable(lock_fn):
            await lock_fn(child_id, payload.request_id)

        existing = await self.repository.find_practice_attempt_by_request(
            child_id, actor_id, normalized_word, payload.request_id
        )
        if existing is not None:
            word_attempts = await self.repository.list_practice_attempts(
                child_id, actor_id, normalized_word=normalized_word
            )
            next_word = await self._next_recommended_word(
                child_id, actor_id, normalized_word
            )
            return self._to_attempt_read(existing, word_attempts, next_word)

        attempt_number = await self.repository.next_attempt_number(
            child_id, normalized_word
        )
        now = datetime.now(timezone.utc)
        attempt = DifficultWordPracticeAttempt(
            ChildId=child_id,
            ParentId=actor_id,
            NormalizedWord=normalized_word,
            DisplayText=display_text,
            AttemptNumber=attempt_number,
            RequestId=payload.request_id,
            State="STARTED",
            AssessmentVersion=1,
            EvidenceWordIds=[str(item) for item in payload.evidence_word_ids],
            BookId=payload.book_id,
            SessionId=payload.session_id,
            PageId=payload.page_id,
            PageRevisionId=payload.page_revision_id,
            WordId=payload.word_id,
            StartedAt=now,
            CreatedAt=now,
            UpdatedAt=now,
        )
        created = await self.repository.create_practice_attempt(attempt)
        word_attempts = await self.repository.list_practice_attempts(
            child_id, actor_id, normalized_word=normalized_word
        )
        next_word = await self._next_recommended_word(
            child_id, actor_id, normalized_word
        )
        return self._to_attempt_read(created, word_attempts, next_word)

    async def complete_attempt(
        self,
        child_id: UUID,
        attempt_id: UUID,
        actor_id: UUID,
        payload: DifficultWordPracticeCompleteRequest,
    ) -> DifficultWordPracticeAttemptRead:
        await self.access.require_child(child_id, actor_id)
        await self._require_storage_ready()

        attempt = await self.repository.get_practice_attempt(child_id, attempt_id, actor_id)
        if attempt is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="DIFFICULT_WORD_ATTEMPT_NOT_FOUND",
            )

        if attempt.State == "COMPLETED":
            if attempt.CompletionRequestId == payload.completion_request_id:
                word_attempts = await self.repository.list_practice_attempts(
                    child_id, actor_id, normalized_word=attempt.NormalizedWord
                )
                next_word = await self._next_recommended_word(
                    child_id, actor_id, attempt.NormalizedWord
                )
                return self._to_attempt_read(attempt, word_attempts, next_word)
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="DIFFICULT_WORD_ATTEMPT_ALREADY_COMPLETED",
            )

        transcript_clean = (
            unicodedata.normalize("NFC", payload.spoken_transcript).strip()[:160]
            if isinstance(payload.spoken_transcript, str)
            and payload.spoken_transcript.strip()
            else None
        )
        resolved_status = payload.assessment_status
        resolved_source = payload.recognition_source

        # Server-authoritative re-check when client provides a browser transcript.
        if resolved_source == "BROWSER_SPEECH":
            if not has_usable_browser_confidence(payload.confidence):
                resolved_status = "UNCERTAIN"
            elif transcript_clean is None:
                resolved_status = "NO_CLEAR_AUDIO"
            else:
                resolved_status = classify_practice_transcript(
                    attempt.DisplayText, transcript_clean
                )
                if not payload.confidence:
                    resolved_status = _uncalibrated_word_verdict(
                        attempt.DisplayText, transcript_clean, None, resolved_status
                    )

        now = datetime.now(timezone.utc)
        attempt.CompletionRequestId = payload.completion_request_id
        attempt.State = "COMPLETED"
        attempt.AssessmentStatus = resolved_status
        attempt.RecognitionSource = resolved_source
        attempt.SpokenTranscript = transcript_clean
        attempt.Confidence = payload.confidence
        attempt.AudioDurationMs = payload.audio_duration_ms
        attempt.CompletedAt = now
        attempt.UpdatedAt = now

        saved = await self.repository.save_practice_attempt(attempt)
        from app.services.reading_skill_evidence import (
            emit_difficult_word_skill_evidence,
        )

        await emit_difficult_word_skill_evidence(
            self.repository,
            child_id=child_id,
            parent_id=actor_id,
            record_id=getattr(saved, "Id", None),
            normalized_word=saved.NormalizedWord,
            assessment_status=saved.AssessmentStatus,
            confidence=saved.Confidence,
        )
        word_attempts = await self.repository.list_practice_attempts(
            child_id, actor_id, normalized_word=saved.NormalizedWord
        )
        progress = compute_word_practice_progress(saved.NormalizedWord, word_attempts)
        self._update_cached_word_status(
            child_id, actor_id, saved.NormalizedWord, progress.practice_status
        )
        next_word = await self._next_recommended_word(
            child_id, actor_id, saved.NormalizedWord
        )
        return self._to_attempt_read(saved, word_attempts, next_word)

    async def evaluate_audio_attempt(
        self,
        child_id: UUID,
        attempt_id: UUID,
        actor_id: UUID,
        *,
        completion_request_id: UUID,
        audio_bytes: bytes,
        filename: str,
        content_type: str | None,
        audio_duration_ms: int | None = None,
        audio_quality_status: str | None = None,
        browser_transcript: str | None = None,
        browser_confidence: float | None = None,
        assisted: bool = False,
        policy: VoicePolicyContext | None = None,
    ) -> DifficultWordPracticeAttemptRead:
        await self.access.require_child(child_id, actor_id)
        await self._require_storage_ready()

        attempt = await self.repository.get_practice_attempt(child_id, attempt_id, actor_id)
        if attempt is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="DIFFICULT_WORD_ATTEMPT_NOT_FOUND",
            )

        if attempt.State == "COMPLETED":
            if attempt.CompletionRequestId == completion_request_id:
                word_attempts = await self.repository.list_practice_attempts(
                    child_id, actor_id, normalized_word=attempt.NormalizedWord
                )
                next_word = await self._next_recommended_word(
                    child_id, actor_id, attempt.NormalizedWord
                )
                return self._to_attempt_read(attempt, word_attempts, next_word)
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="DIFFICULT_WORD_ATTEMPT_ALREADY_COMPLETED",
            )

        if not audio_bytes and not (
            isinstance(browser_transcript, str) and browser_transcript.strip()
        ):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="EMPTY_AUDIO",
            )

        attempt_display_text = attempt.DisplayText
        released = await self._release_db()

        (
            resolved_status,
            resolved_source,
            spoken_transcript,
            calibrated_confidence,
        ) = await self._evaluate_audio_payload(
            display_text=attempt_display_text,
            audio_bytes=audio_bytes,
            filename=filename,
            content_type=content_type,
            audio_quality_status=audio_quality_status,
            browser_transcript=browser_transcript,
            browser_confidence=browser_confidence,
            policy=policy,
        )

        if released:
            attempt = await self.repository.get_practice_attempt(
                child_id, attempt_id, actor_id
            )
            if attempt is None:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="DIFFICULT_WORD_ATTEMPT_NOT_FOUND",
                )
            if attempt.State == "COMPLETED":
                if attempt.CompletionRequestId == completion_request_id:
                    word_attempts = await self.repository.list_practice_attempts(
                        child_id, actor_id, normalized_word=attempt.NormalizedWord
                    )
                    next_word = await self._next_recommended_word(
                        child_id, actor_id, attempt.NormalizedWord
                    )
                    return self._to_attempt_read(attempt, word_attempts, next_word)
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="DIFFICULT_WORD_ATTEMPT_ALREADY_COMPLETED",
                )

        now = datetime.now(timezone.utc)
        attempt.CompletionRequestId = completion_request_id
        attempt.State = "COMPLETED"
        attempt.AssessmentStatus = resolved_status
        if assisted and resolved_status == "CORRECT":
            attempt.AssessmentVersion = ASSISTED_PRACTICE_VERSION
        attempt.RecognitionSource = resolved_source
        attempt.SpokenTranscript = spoken_transcript
        attempt.Confidence = calibrated_confidence
        attempt.AudioDurationMs = audio_duration_ms
        attempt.CompletedAt = now
        attempt.UpdatedAt = now

        saved = await self.repository.save_practice_attempt(attempt)
        from app.services.reading_skill_evidence import (
            emit_difficult_word_skill_evidence,
        )

        if saved.AssessmentVersion != ASSISTED_PRACTICE_VERSION:
            await emit_difficult_word_skill_evidence(
                self.repository,
                child_id=child_id,
                parent_id=actor_id,
                record_id=getattr(saved, "Id", None),
                normalized_word=saved.NormalizedWord,
                assessment_status=saved.AssessmentStatus,
                confidence=saved.Confidence,
            )
        word_attempts = await self.repository.list_practice_attempts(
            child_id, actor_id, normalized_word=saved.NormalizedWord
        )
        progress = compute_word_practice_progress(saved.NormalizedWord, word_attempts)
        self._update_cached_word_status(
            child_id, actor_id, saved.NormalizedWord, progress.practice_status
        )
        next_word = await self._next_recommended_word(
            child_id, actor_id, saved.NormalizedWord
        )
        return self._to_attempt_read(saved, word_attempts, next_word)

    async def _replay_direct_attempt(
        self,
        child_id: UUID,
        actor_id: UUID,
        norm: str,
        request_id: UUID,
        *,
        storage_ready: bool,
        include_next_recommended: bool,
    ) -> DifficultWordPracticeAttemptRead | None:
        """Look up the original result both before decoding and under the write lock."""
        attempt = None
        if storage_ready:
            attempt = await self.repository.find_practice_attempt_by_request(
                child_id, actor_id, norm, request_id
            )
            if attempt is not None and attempt.State != "COMPLETED":
                return None

        # A retry from an older client may only exist in reading history,
        # even when the practice table is available now.
        find_retry = getattr(self.repository, "find_retry_event_by_request", None)
        event = await find_retry(child_id, actor_id, norm, request_id) if callable(find_retry) else None
        if attempt is None and event is None:
            return None

        _, _, word_attempts = await self._load_merged_attempts(
            child_id, actor_id, normalized_word=norm, storage_ready=storage_ready,
            requested_event=event if attempt is None else None,
        )
        if attempt is not None:
            source = "PRACTICE_TABLE_AND_EVENT" if event is not None else "PRACTICE_TABLE"
        else:
            # Never return an unrelated attempt just because it is the last visible row.
            attempt = next((row for row in word_attempts if row.Id == event.Id), None)
            if attempt is None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="DIFFICULT_WORD_ATTEMPT_ALREADY_COMPLETED",
                )
            source = "READING_EVENT"
        next_word = (
            await self._next_recommended_word(child_id, actor_id, norm)
            if include_next_recommended
            else None
        )
        return self._to_attempt_read(
            attempt, word_attempts, next_word,
            persistence_backend=source,
            resolved_in_session=event is not None and attempt.AssessmentStatus == "CORRECT",
        )

    async def evaluate_word_direct(
        self,
        child_id: UUID,
        actor_id: UUID,
        *,
        request_id: UUID,
        normalized_word: str,
        display_text: str | None = None,
        audio_bytes: bytes | None = None,
        filename: str = "practice.webm",
        content_type: str | None = None,
        audio_duration_ms: int | None = None,
        audio_quality_status: str | None = None,
        browser_transcript: str | None = None,
        browser_confidence: float | None = None,
        evidence_word_ids: list[UUID] | None = None,
        book_id: UUID | None = None,
        session_id: UUID | None = None,
        page_id: UUID | None = None,
        page_revision_id: UUID | None = None,
        word_id: UUID | None = None,
        context_phrase: str | None = None,
        ephemeral_transcript: bool = False,
        assisted: bool = False,
        policy: VoicePolicyContext | None = None,
        include_next_recommended: bool = True,
    ) -> DifficultWordPracticeAttemptRead:
        """Single-call audio evaluation + durable dual-store save without 503 crashes when legacy DB lacks the practice table."""
        await self.access.require_child(child_id, actor_id)

        norm = normalize_vietnamese_practice_word(normalized_word)
        if not norm:
            raise HTTPException(status_code=422, detail="INVALID_PRACTICE_WORD")
        clean_display = (
            clean_difficult_word_display_text(display_text or normalized_word)[:120]
            or norm
        )

        validated_ctx = await self._validate_optional_context_fks(
            child_id,
            actor_id,
            book_id=book_id,
            session_id=session_id,
            page_id=page_id,
            page_revision_id=page_revision_id,
            word_id=word_id,
        )

        # Tìm lượt đã xử lý trước khi gọi nhận dạng giọng nói. Hệ thống chưa có bảng luyện
        # riêng còn có thể tra sự kiện của phiên đọc.
        storage_ready = await self.repository.is_practice_storage_ready()
        replay = await self._replay_direct_attempt(
            child_id, actor_id, norm, request_id,
            storage_ready=storage_ready, include_next_recommended=include_next_recommended,
        )
        if replay is not None:
            return replay

        resolve_fn = getattr(self.repository, "resolve_retry_target", None)
        resolved_word_hint = word_id or (evidence_word_ids[0] if evidence_word_ids else None)
        retry_target: tuple[UUID, UUID, UUID, UUID | None] | None = None
        if (
            validated_ctx is not None
            and validated_ctx.get("session_row") is not None
            and validated_ctx.get("page_id") is not None
            and validated_ctx.get("page_revision_id") is not None
            and (
                resolved_word_hint is None
                or (word_id is not None and bool(validated_ctx.get("word_validated")))
            )
        ):
            retry_target = (
                validated_ctx["session_row"].Id,
                validated_ctx["page_id"],
                validated_ctx["page_revision_id"],
                word_id if word_id is not None else None,
            )
        elif callable(resolve_fn):
            validated_session = (
                validated_ctx.get("session_row") if validated_ctx is not None else None
            )
            word_already_ok = bool(
                validated_ctx is not None
                and word_id is not None
                and validated_ctx.get("word_validated")
            )
            try:
                retry_target = await resolve_fn(
                    child_id,
                    actor_id,
                    session_id=session_id,
                    page_id=page_id,
                    page_revision_id=page_revision_id,
                    word_id=resolved_word_hint,
                    validated_session=validated_session,
                    word_validated=word_already_ok,
                )
            except TypeError:
                retry_target = await resolve_fn(
                    child_id,
                    actor_id,
                    session_id=session_id,
                    page_id=page_id,
                    page_revision_id=page_revision_id,
                    word_id=resolved_word_hint,
                )
        # Khi không có bảng riêng, chỉ còn cách lưu qua một từ xác định trong phiên. Nếu cũng
        # thiếu đích đó, báo chưa thể lưu.
        if not storage_ready and retry_target is None:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="DIFFICULT_WORD_PRACTICE_STORAGE_UNAVAILABLE",
            )

        # Release DB connection/transaction before slow external STT HTTP calls.
        # Trả kết nối trong lúc chờ dịch vụ nhận dạng. Thiết bị có thể gửi lại cùng yêu cầu
        # trước khi lần chấm này hoàn tất.
        await self._release_db()

        (
            resolved_status,
            resolved_source,
            spoken_transcript,
            calibrated_confidence,
        ) = await self._evaluate_audio_payload(
            display_text=clean_display,
            audio_bytes=audio_bytes,
            filename=filename,
            content_type=content_type,
            audio_quality_status=audio_quality_status,
            browser_transcript=browser_transcript,
            browser_confidence=browser_confidence,
            context_phrase=context_phrase,
            policy=policy,
            # In a temporary game the child can repeat without losing a turn.
            # Do not turn a partial syllable into a match by supplying the answer.
            ephemeral_game=ephemeral_transcript,
        )

        # Acquire per-request advisory lock only for the short persistence phase
        # and re-check idempotency so concurrent requests never duplicate rows.
        # Sau khi lấy khóa, kiểm tra lại mã yêu cầu vì một lần gửi khác có thể đã lưu kết
        # quả trong lúc nhận dạng.
        await self.repository.lock_practice_request(child_id, request_id)
        replay = await self._replay_direct_attempt(
            child_id, actor_id, norm, request_id,
            storage_ready=storage_ready, include_next_recommended=include_next_recommended,
        )
        if replay is not None:
            return replay

        # Games can return the just-heard phrase to the child without copying a
        # generated story or lyric into either practice history store.
        # Khi nội dung chỉ dùng tạm trong trò chơi, trả phần nghe được cho bé nhưng loại nó
        # khỏi cả hai nơi lưu lịch sử.
        stored_transcript = None if ephemeral_transcript else spoken_transcript
        assisted_match = assisted and resolved_status == "CORRECT"
        version = ASSISTED_PRACTICE_VERSION if assisted_match else 1
        now = datetime.now(timezone.utc)
        attempt_obj: DifficultWordPracticeAttempt | None = None
        if storage_ready:
            attempt_number = await self.repository.next_attempt_number(child_id, norm)
            attempt_obj = DifficultWordPracticeAttempt(
                ChildId=child_id,
                ParentId=actor_id,
                NormalizedWord=norm,
                DisplayText=clean_display,
                AttemptNumber=attempt_number,
                RequestId=request_id,
                CompletionRequestId=request_id,
                State="COMPLETED",
                AssessmentStatus=resolved_status,
                RecognitionSource=resolved_source,
                SpokenTranscript=stored_transcript,
                Confidence=calibrated_confidence,
                AudioDurationMs=audio_duration_ms,
                AssessmentVersion=version,
                EvidenceWordIds=[str(item) for item in (evidence_word_ids or [])],
                BookId=book_id,
                SessionId=retry_target[0] if retry_target else session_id,
                PageId=retry_target[1] if retry_target else page_id,
                PageRevisionId=retry_target[2] if retry_target else page_revision_id,
                WordId=retry_target[3] if retry_target else resolved_word_hint,
                StartedAt=now,
                CompletedAt=now,
                CreatedAt=now,
                UpdatedAt=now,
            )

        event_obj: ReadingEvent | None = None
        create_event_fn = getattr(self.repository, "create_retry_event", None)
        stats_fn = getattr(self.repository, "existing_word_retry_stats", None)
        if retry_target is not None and callable(create_event_fn):
            target_session, target_page, target_rev, target_word = retry_target
            next_retry_no, prev_incorrect = (
                await stats_fn(target_session, target_page, target_rev, target_word)
                if callable(stats_fn)
                else (1, 0)
            )
            incorrect_count = min(3, prev_incorrect + (1 if resolved_status == "INCORRECT" else 0))
            event_status = (
                "CONFIRMED"
                if resolved_status == "CORRECT"
                else "FAILED"
                if resolved_status == "INCORRECT"
                else "UNCERTAIN"
            )
            resolution_status = (
                ("ASSISTED" if assisted_match else "SELF_CORRECTED")
                if resolved_status == "CORRECT"
                else "UNRESOLVED"
                if incorrect_count >= 3
                else "RETRYING"
            )
            event_obj = ReadingEvent(
                SessionId=target_session,
                PageId=target_page,
                PageRevisionId=target_rev,
                WordId=target_word,
                Type="WORD_RETRY",
                StartMs=0,
                EndMs=min(2_147_483_647, max(0, audio_duration_ms or 0)),
                Confidence=calibrated_confidence,
                Status=event_status,
                Metadata={
                    **({"assisted": True} if assisted_match else {}),
                    "retry_attempt": next_retry_no,
                    "incorrect_retry_count": incorrect_count,
                    "resolution_status": resolution_status,
                    "target_word": clean_display[:100],
                    "recognized_text": stored_transcript[:200] if stored_transcript else None,
                    "practice_origin": "DIFFICULT_WORDS_REPORT",
                    "practice_assessment_status": resolved_status,
                    "recognition_source": resolved_source,
                    "normalized_word": norm[:120],
                    "request_id": str(request_id),
                    "completion_request_id": str(request_id),
                    "audio_duration_ms": audio_duration_ms,
                },
                CreatedAt=now,
            )

        saved_table_row: DifficultWordPracticeAttempt | None = None
        saved_event_row: ReadingEvent | None = None
        save_both_fn = getattr(
            self.repository, "save_practice_attempt_and_retry_event", None
        )
        # Lưu lượt luyện và sự kiện gắn với phiên nếu có. Tải lại lịch sử đã gộp trước khi
        # tính chuỗi đúng và đề xuất từ tiếp theo.
        if callable(save_both_fn):
            saved_table_row, saved_event_row = await save_both_fn(attempt_obj, event_obj)
        else:
            if attempt_obj is not None:
                saved_table_row = await self.repository.create_practice_attempt(attempt_obj)
            if event_obj is not None and callable(create_event_fn):
                try:
                    saved_event_row = await create_event_fn(event_obj)
                except Exception:
                    if saved_table_row is None:
                        raise

        _, _, word_attempts = await self._load_merged_attempts(
            child_id, actor_id, normalized_word=norm, storage_ready=storage_ready
        )
        word_progress = compute_word_practice_progress(norm, word_attempts)
        self._update_cached_word_status(
            child_id, actor_id, norm, word_progress.practice_status
        )
        from app.services.reading_skill_evidence import (
            emit_difficult_word_skill_evidence,
        )

        evidence_rec_id = (
            getattr(saved_table_row, "Id", None)
            or getattr(saved_event_row, "Id", None)
            or str(request_id)
        )
        if not assisted_match:
            await emit_difficult_word_skill_evidence(
                self.repository,
                child_id=child_id,
                parent_id=actor_id,
                record_id=evidence_rec_id,
                normalized_word=norm,
                assessment_status=resolved_status,
                confidence=calibrated_confidence,
            )
        next_word = (
            await self._next_recommended_word(child_id, actor_id, norm)
            if include_next_recommended
            else None
        )
        backend_label: str = (
            "PRACTICE_TABLE_AND_EVENT"
            if saved_table_row is not None and saved_event_row is not None
            else "PRACTICE_TABLE"
            if saved_table_row is not None
            else "READING_EVENT"
        )
        primary_record: Any = saved_table_row
        if primary_record is None:
            assert saved_event_row is not None
            primary_record = _PracticeRecordAdapter(
                Id=saved_event_row.Id,
                ChildId=child_id,
                NormalizedWord=norm,
                DisplayText=clean_display,
                AttemptNumber=int((saved_event_row.Metadata or {}).get("retry_attempt") or 1),
                State="COMPLETED",
                AssessmentStatus=resolved_status,
                RecognitionSource=resolved_source,
                SpokenTranscript=spoken_transcript,
                Confidence=calibrated_confidence,
                AudioDurationMs=audio_duration_ms,
                AssessmentVersion=version,
                EvidenceWordIds=evidence_word_ids or [],
                StartedAt=now,
                CompletedAt=now,
                BookId=book_id,
                SessionId=saved_event_row.SessionId,
                PageId=saved_event_row.PageId,
                PageRevisionId=saved_event_row.PageRevisionId,
                WordId=saved_event_row.WordId,
            )
        response = self._to_attempt_read(
            primary_record,
            word_attempts,
            next_word,
            persistence_backend=backend_label,
            resolved_in_session=bool(saved_event_row is not None and resolved_status == "CORRECT"),
        )
        if ephemeral_transcript:
            return response.model_copy(update={"spoken_transcript": spoken_transcript})
        return response

    async def practice_history(
        self,
        child_id: UUID,
        actor_id: UUID,
        *,
        normalized_word: str | None = None,
        limit: int = 20,
    ) -> DifficultWordPracticeHistoryRead:
        await self.access.require_child(child_id, actor_id)
        norm_filter = (
            normalize_vietnamese_practice_word(normalized_word)
            if normalized_word is not None
            else None
        )
        _, effective_ready, rows = await self._load_merged_attempts(
            child_id, actor_id, normalized_word=norm_filter
        )
        # Xếp lần chấm gần nhất lên đầu và dùng số thứ tự để phân biệt hai lượt có cùng thời
        # điểm trước khi cắt theo giới hạn.
        rows.sort(
            key=lambda r: (
                _ensure_utc(r.CompletedAt or r.StartedAt)
                or datetime.min.replace(tzinfo=timezone.utc),
                r.AttemptNumber,
            ),
            reverse=True,
        )
        return DifficultWordPracticeHistoryRead(
            storage_ready=effective_ready,
            items=[
                DifficultWordPracticeHistoryItemRead(
                    attempt_id=row.Id,
                    normalized_word=row.NormalizedWord,
                    display_text=(
                        clean_difficult_word_display_text(row.DisplayText)
                        or row.NormalizedWord
                    ),
                    attempt_number=row.AttemptNumber,
                    state=row.State,
                    assessment_status=row.AssessmentStatus,
                    recognition_source=row.RecognitionSource,
                    spoken_transcript=row.SpokenTranscript,
                    confidence=row.Confidence,
                    audio_duration_ms=row.AudioDurationMs,
                    assessment_version=row.AssessmentVersion,
                    started_at=_ensure_utc(row.StartedAt) or datetime.now(timezone.utc),
                    completed_at=_ensure_utc(row.CompletedAt),
                )
                for row in rows[:limit]
            ],
        )
