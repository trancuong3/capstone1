"""Offline/CLI precomputation script to populate `tts_audio_cache_entries` with 64 kbps MP3 clips.

Prefer running with `<workspace>\\tools\\voice-runtime\\.venv\\Scripts\\python.exe` (which includes
PyAV `libmp3lame` for 12x WAV->MP3 64 kbps compression) while the local voice worker
(`127.0.0.1:8010`) is running. Never prints secrets, JWTs, or DATABASE_URL.
"""
from __future__ import annotations

import argparse
import asyncio
import logging
import os
import re
import sys
import unicodedata
from decimal import Decimal
from pathlib import Path
from typing import Any
from uuid import UUID

REPO_ROOT = Path(__file__).resolve().parents[1]
WORKSPACE_PARENT = REPO_ROOT.parent
BACKEND_ROOT = REPO_ROOT / "backend"
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

# Append voice-runtime site-packages as a fallback so PyAV (`av` / libmp3lame) is available
# for 64 kbps MP3 compression without overriding backend ABI-pinned packages.
_VOICE_RUNTIME_ROOT = Path(
    os.getenv("VIREAD_VOICE_RUNTIME_DIR")
    or os.getenv("VIREAD_VOICE_RUNTIME_ROOT")
    or str(WORKSPACE_PARENT / "tools" / "voice-runtime")
)
_VOICE_SITE_PACKAGES = Path(
    os.getenv(
        "VIREAD_VOICE_RUNTIME_SITE_PACKAGES",
        str(_VOICE_RUNTIME_ROOT / ".venv" / "Lib" / "site-packages"),
    )
)
if _VOICE_SITE_PACKAGES.is_dir() and str(_VOICE_SITE_PACKAGES) not in sys.path:
    sys.path.append(str(_VOICE_SITE_PACKAGES))

from sqlalchemy import func, select  # noqa: E402

from app.database.session import AsyncSessionLocal, engine  # noqa: E402
from app.models import (  # noqa: E402
    Book,
    BookPage,
    DifficultWordPracticeAttempt,
    PageRevision,
    PageRevisionWord,
    TtsAudioCacheEntry,
)
from app.providers.local_voice_provider import (  # noqa: E402
    DEFAULT_LOCAL_VOICE_ID,
    LOCAL_TTS_MODEL_VERSION,
    STATIC_LOCAL_VOICES,
)
from app.repositories.tts_audio_cache_repository import TtsAudioCacheRepository  # noqa: E402
from app.services.tts_audio_cache_service import (  # noqa: E402
    ALLOWED_COACHING_PHRASES_ALL_RAW,
    ALLOWED_COACHING_PHRASES_RAW,
    CANONICAL_LOCAL_VOICE_IDS,
    TIMED_COACHING_PHRASES,
    ResolvedCacheTarget,
    TtsAudioCacheService,
    canonical_phonics_key,
    canonical_phonics_unit_key,
    canonical_tts_sha256,
    canonical_tts_text,
    get_tts_cache_max_bytes,
    preferred_cache_formats,
    transcode_to_mp3_64k,
)
from app.services.vietnamese_phonics import (  # noqa: E402
    CODA_SPOKEN,
    ONSET_SPOKEN,
    TONE_SPOKEN,
    VALID_VIETNAMESE_UNTONED_RHYMES,
    VOWEL_LETTER_SPOKEN,
    build_vietnamese_phonics_steps,
    normalize_vietnamese_word,
)
from app.services.voice_orchestrator import VoiceOrchestrator, VoicePolicyContext  # noqa: E402

logger = logging.getLogger("viread.precompute_tts_cache")

DEFAULT_PRECOMPUTE_SPEED = 0.9
COACHING_PHRASES: tuple[str, ...] = ALLOWED_COACHING_PHRASES_ALL_RAW

_CORE_PHONICS_WARMUP_UNITS: tuple[str, ...] = (
    "sắc",
    "huyền",
    "hỏi",
    "ngã",
    "nặng",
    "a",
    "á",
    "ớ",
    "e",
    "ê",
    "i",
    "y",
    "o",
    "ô",
    "ơ",
    "u",
    "ư",
    "bờ",
    "cờ",
    "chờ",
    "dờ",
    "đờ",
    "gờ",
    "gi",
    "giờ",
    "hờ",
    "ca",
    "khờ",
    "lờ",
    "mờ",
    "nờ",
    "ngờ",
    "nhờ",
    "pờ",
    "phờ",
    "quờ",
    "rờ",
    "sờ",
    "tờ",
    "thờ",
    "trờ",
    "vờ",
    "xờ",
    "ương",
    "uyên",
    "oăng",
    "oanh",
    "uynh",
    "iêng",
    "uông",
)
ATOMIC_PHONICS_UNITS: tuple[str, ...] = tuple(
    dict.fromkeys(
        [
            *_CORE_PHONICS_WARMUP_UNITS,
            *(t for t in TONE_SPOKEN.values() if t),
            *VOWEL_LETTER_SPOKEN.values(),
            *ONSET_SPOKEN.values(),
            *CODA_SPOKEN.values(),
            *sorted(VALID_VIETNAMESE_UNTONED_RHYMES),
        ]
    )
)
CURATED_DIFFICULT_VIETNAMESE_WORDS: tuple[str, ...] = (
    "nghiêng",
    "khuyên",
    "khuỷu",
    "nguyệt",
    "quỳnh",
    "chuyên",
    "giếng",
    "chiến",
    "trường",
    "xuyên",
    "ngoằn",
    "ngoèo",
    "khúc",
    "nghìn",
    "ghế",
    "quả",
    "gió",
    "khỏe",
    "ngoan",
    "sương",
)

_TIMED_MAX_CHARACTERS = 5_000
_TIMED_MAX_WORDS = 800
_TOKEN_WITH_WS_RE = re.compile(r"\S+\s*")
_SENTENCE_END_RE = re.compile(r'[.!?…]["”’\')\]]*\s*$')
_PARA_BREAK_RE = re.compile(r"\n\s*\n")


def split_speech_text_chunks(
    text: str,
    max_characters: int = _TIMED_MAX_CHARACTERS,
    max_words: int = _TIMED_MAX_WORDS,
) -> list[list[str]]:
    """Mirror frontend `splitSpeechText(VerifiedText)` so `/timed` hashes match 1:1.

    Preserves exact capitalization and punctuation from `VerifiedText` and splits
    long pages at sentence/paragraph boundaries identically to `tts-text.ts`.
    """
    nfc_text = unicodedata.normalize("NFC", str(text or ""))
    matches = list(_TOKEN_WITH_WS_RE.finditer(nfc_text))
    chunks: list[list[str]] = []
    first = 0
    while first < len(matches):
        start = 0 if first == 0 else matches[first].start()
        nxt = first
        sentence_end = -1
        while nxt < len(matches) and (nxt - first) < max_words:
            end = matches[nxt].end()
            if (end - start) > max_characters:
                break
            segment = matches[nxt].group(0)
            if _SENTENCE_END_RE.search(segment) or _PARA_BREAK_RE.search(segment):
                sentence_end = nxt + 1
            nxt += 1
        if nxt == first:
            nxt = first + 1
        if nxt < len(matches) and sentence_end > first:
            nxt = sentence_end
        chunk_words = [
            unicodedata.normalize("NFC", m.group(0).strip())
            for m in matches[first:nxt]
            if m.group(0).strip()
        ]
        if chunk_words:
            chunks.append(chunk_words)
        first = nxt
    return chunks


async def _collect_page_targets(
    *,
    scope: str,
    book_id: UUID | None,
    limit: int | None,
) -> list[dict[str, Any]]:
    async with AsyncSessionLocal() as db:
        query = (
            select(
                Book.Id.label("book_id"),
                Book.VisibilityScope,
                Book.OwnerParentId,
                BookPage.Id.label("page_id"),
                PageRevision.Id.label("revision_id"),
                PageRevision.VerifiedText,
            )
            .join(BookPage, BookPage.BookId == Book.Id)
            .join(PageRevision, PageRevision.Id == BookPage.CurrentVerifiedRevisionId)
            .where(
                Book.IsDeleted.is_(False),
                Book.LifecycleStatus == "ACTIVE",
                Book.ModerationStatus == "ACTIVE",
                BookPage.LifecycleStatus == "ACTIVE",
                PageRevision.VerificationStatus == "VERIFIED",
                PageRevision.VerifiedText.is_not(None),
            )
            .order_by(Book.CreatedAt.asc(), BookPage.PageNumber.asc())
        )
        if book_id is not None:
            query = query.where(Book.Id == book_id)
        if scope == "catalog":
            query = query.where(Book.VisibilityScope == "CATALOG")
        elif scope == "private":
            query = query.where(Book.VisibilityScope == "PARENT_PRIVATE")
        if limit is not None and limit > 0:
            query = query.limit(limit)

        rows = (await db.execute(query)).all()
        targets: list[dict[str, Any]] = []
        for row in rows:
            raw_verified = unicodedata.normalize("NFC", str(row.VerifiedText or ""))
            text = canonical_tts_text(raw_verified)
            if not text:
                continue
            words_res = await db.execute(
                select(PageRevisionWord.NormalizedText, PageRevisionWord.Text)
                .where(PageRevisionWord.PageRevisionId == row.revision_id)
                .order_by(PageRevisionWord.WordIndex.asc())
            )
            tokens: list[str] = []
            for w in words_res.all():
                raw_norm = str(w.NormalizedText or "").strip()
                norm = (
                    normalize_vietnamese_word(raw_norm)
                    if raw_norm
                    else normalize_vietnamese_word(str(w.Text or ""))
                )
                if norm:
                    tokens.append(norm)
            if not tokens:
                for piece in text.split():
                    norm = normalize_vietnamese_word(piece)
                    if norm:
                        tokens.append(norm)
            entry_scope = "PRIVATE" if row.VisibilityScope == "PARENT_PRIVATE" else "CATALOG"
            targets.append(
                {
                    "scope": entry_scope,
                    "owner_parent_id": row.OwnerParentId if entry_scope == "PRIVATE" else None,
                    "book_id": row.book_id,
                    "page_id": row.page_id,
                    "page_revision_id": row.revision_id,
                    "verified_text": raw_verified,
                    "text": text,
                    "tokens": tokens,
                }
            )
        return targets


async def _load_existing_cache_keys(
    *,
    voice_id: str,
    speed: float,
) -> dict[tuple[str, str | None, str], bool]:
    formats = list(preferred_cache_formats(audio_format="mp3"))
    q_speed = Decimal(f"{float(speed):.2f}")
    async with AsyncSessionLocal() as db:
        rows = (
            await db.execute(
                select(
                    TtsAudioCacheEntry.Scope,
                    TtsAudioCacheEntry.OwnerParentId,
                    TtsAudioCacheEntry.ContentSha256,
                    TtsAudioCacheEntry.WordTimingsJson,
                ).where(
                    TtsAudioCacheEntry.Status == "ACTIVE",
                    TtsAudioCacheEntry.VoiceId == voice_id,
                    TtsAudioCacheEntry.Speed == q_speed,
                    TtsAudioCacheEntry.AudioFormat.in_(formats),
                )
            )
        ).all()
        existing: dict[tuple[str, str | None, str], bool] = {}
        for r in rows:
            key = (
                str(r.Scope),
                str(r.OwnerParentId) if r.OwnerParentId is not None else None,
                str(r.ContentSha256),
            )
            has_timings = bool(getattr(r, "WordTimingsJson", None))
            existing[key] = existing.get(key, False) or has_timings
        return existing


async def _collect_difficult_words(*, limit: int | None = 300) -> list[tuple[str, UUID | None]]:
    """Collect real difficult words encountered by learners alongside curated Grade-1 traps."""
    words: list[tuple[str, UUID | None]] = []
    seen: set[str] = set()
    try:
        async with AsyncSessionLocal() as db:
            stmt = (
                select(
                    DifficultWordPracticeAttempt.NormalizedWord,
                    func.max(DifficultWordPracticeAttempt.BookId).label("book_id"),
                )
                .group_by(DifficultWordPracticeAttempt.NormalizedWord)
                .order_by(func.count(DifficultWordPracticeAttempt.Id).desc())
            )
            if limit is not None and limit > 0:
                stmt = stmt.limit(limit)
            rows = (await db.execute(stmt)).all()
            for row in rows:
                w = normalize_vietnamese_word(str(row.NormalizedWord or ""))
                if w and w not in seen:
                    seen.add(w)
                    words.append((w, row.book_id))
    except Exception as exc:
        logger.debug("difficult_words_db_collect_skipped error=%s", type(exc).__name__)

    for word in CURATED_DIFFICULT_VIETNAMESE_WORDS:
        norm = normalize_vietnamese_word(word)
        if norm and norm not in seen:
            seen.add(norm)
            words.append((norm, None))
    return words[:limit] if (limit is not None and limit > 0) else words


async def _current_cache_bytes() -> int:
    async with AsyncSessionLocal() as db:
        return await TtsAudioCacheRepository(db).total_active_bytes()


# Work item tuple: (target, cache_text, tts_text, timed_tokens, is_word_sample, phonics_steps)
PrecomputeWorkItem = tuple[
    ResolvedCacheTarget,
    str,
    str,
    list[str] | None,
    bool,
    list[dict[str, Any]] | None,
]


async def _build_precompute_work_items(
    *,
    scope: str = "catalog",
    book_id: UUID | None = None,
    limit: int | None = None,
    include_words: bool = True,
    include_coaching: bool = True,
    include_phonics: bool = False,
    include_phonics_units: bool = False,
    include_difficult_words: bool = False,
) -> list[PrecomputeWorkItem]:
    items: list[PrecomputeWorkItem] = []
    coaching_target = ResolvedCacheTarget(
        scope="COACHING",
        owner_parent_id=None,
        book_id=None,
        page_id=None,
        page_revision_id=None,
        can_store_on_miss=True,
    )

    # 1. Atomic phonics units (shared blocks for dynamic assembly across all 8 voices)
    if include_phonics_units and book_id is None and scope in {"all", "catalog", "coaching"}:
        for unit in ATOMIC_PHONICS_UNITS:
            unit_key = canonical_phonics_unit_key(unit)
            if unit_key:
                items.append((coaching_target, unit_key, unit, None, True, None))

    # 2. Catalog/private books: timed page chunks + single words + whole-word phonics
    seen_words: set[tuple[str, str | None, str]] = set()
    seen_phonics: set[tuple[str, str | None, str]] = set()
    if scope != "coaching":
        pages = await _collect_page_targets(scope=scope, book_id=book_id, limit=limit)
        for page in pages:
            target = ResolvedCacheTarget(
                scope=page["scope"],
                owner_parent_id=page["owner_parent_id"],
                book_id=page["book_id"],
                page_id=page["page_id"],
                page_revision_id=page["page_revision_id"],
                can_store_on_miss=True,
            )
            raw_verified = str(page.get("verified_text") or page.get("text") or "")
            timed_chunks = split_speech_text_chunks(raw_verified)
            if not timed_chunks and page.get("tokens"):
                timed_chunks = [list(page["tokens"])]
            for page_tokens in timed_chunks:
                timed_key_text = canonical_tts_text(" ".join(page_tokens))
                if timed_key_text:
                    items.append((target, timed_key_text, timed_key_text, page_tokens, False, None))
            if include_words or include_phonics:
                for raw_token in page.get("tokens") or []:
                    token = normalize_vietnamese_word(raw_token)
                    if not token:
                        continue
                    word_target = ResolvedCacheTarget(
                        scope=page["scope"],
                        owner_parent_id=page["owner_parent_id"],
                        book_id=page["book_id"],
                        page_id=None,
                        page_revision_id=None,
                        can_store_on_miss=True,
                    )
                    dedup = (
                        page["scope"],
                        str(page["owner_parent_id"]) if page["owner_parent_id"] else None,
                        token,
                    )
                    if include_words and dedup not in seen_words:
                        seen_words.add(dedup)
                        items.append((word_target, token, token, None, True, None))
                    if include_phonics:
                        phonics_scope = "PRIVATE" if page["scope"] == "PRIVATE" else "COACHING"
                        phonics_owner = page["owner_parent_id"] if phonics_scope == "PRIVATE" else None
                        phonics_dedup = (
                            phonics_scope,
                            str(phonics_owner) if phonics_owner else None,
                            token,
                        )
                        if phonics_dedup not in seen_phonics:
                            steps = build_vietnamese_phonics_steps(token)
                            if steps:
                                seen_phonics.add(phonics_dedup)
                                phonics_key, _ = canonical_phonics_key(steps)
                                phonics_target = ResolvedCacheTarget(
                                    scope=phonics_scope,
                                    owner_parent_id=phonics_owner,
                                    book_id=page["book_id"] if phonics_scope == "PRIVATE" else None,
                                    page_id=None,
                                    page_revision_id=None,
                                    can_store_on_miss=True,
                                )
                                items.append((phonics_target, phonics_key, phonics_key, None, False, steps))

    # 3. Difficult words + their phonics breakdowns
    if include_difficult_words and scope in {"all", "catalog"}:
        difficult_entries = await _collect_difficult_words(limit=limit)
        for word_text, attempt_book_id in difficult_entries:
            if book_id is not None and attempt_book_id != book_id:
                continue
            if include_words and attempt_book_id is not None:
                dedup = ("CATALOG", None, word_text)
                if dedup not in seen_words:
                    seen_words.add(dedup)
                    word_target = ResolvedCacheTarget(
                        scope="CATALOG",
                        owner_parent_id=None,
                        book_id=attempt_book_id,
                        page_id=None,
                        page_revision_id=None,
                        can_store_on_miss=True,
                    )
                    items.append((word_target, word_text, word_text, None, True, None))
            if include_phonics:
                phonics_dedup = ("COACHING", None, word_text)
                if phonics_dedup not in seen_phonics:
                    steps = build_vietnamese_phonics_steps(word_text)
                    if steps:
                        seen_phonics.add(phonics_dedup)
                        phonics_key, _ = canonical_phonics_key(steps)
                        items.append((coaching_target, phonics_key, phonics_key, None, False, steps))

    # 4. Coaching & game prompts
    if include_coaching and book_id is None and scope in {"all", "catalog", "coaching"}:
        for phrase in COACHING_PHRASES:
            canonical_phrase = canonical_tts_text(phrase)
            if not canonical_phrase:
                continue
            if canonical_phrase in TIMED_COACHING_PHRASES:
                items.append(
                    (
                        coaching_target,
                        canonical_phrase,
                        canonical_phrase,
                        canonical_phrase.split(),
                        False,
                        None,
                    )
                )
            else:
                items.append(
                    (coaching_target, canonical_phrase, canonical_phrase, None, False, None)
                )

    return items


async def _synthesize_and_store_item(
    *,
    orchestrator: VoiceOrchestrator,
    item: PrecomputeWorkItem,
    voice_id: str,
    speed: float,
    existing_keys: dict[tuple[str, str | None, str], bool] | set[tuple[str, str | None, str]],
    used_bytes: int,
    max_bytes: int,
    dry_run: bool,
    stats: dict[str, int],
) -> int:
    target, cache_text, tts_text, tokens, is_word_sample, phonics_steps = item
    stats["planned"] += 1
    cache_key = (
        target.scope,
        str(target.owner_parent_id) if target.owner_parent_id is not None else None,
        canonical_tts_sha256(cache_text),
    )
    needs_timings = bool(tokens or phonics_steps)
    if isinstance(existing_keys, dict):
        is_satisfied = existing_keys.get(cache_key, False) if needs_timings else (cache_key in existing_keys)
    else:
        is_satisfied = cache_key in existing_keys

    if is_satisfied:
        stats["cached_hit"] += 1
        return used_bytes

    if dry_run:
        logger.info("[dry-run] would precompute voice=%s scope=%s chars=%d", voice_id, target.scope, len(cache_text))
        return used_bytes

    if used_bytes >= max_bytes:
        stats["skipped_quota"] += 1
        return used_bytes

    try:
        if phonics_steps:
            phonics_speech = await orchestrator.local.synthesize_phonics(
                steps=phonics_steps,
                voice_id=voice_id,
                speed=speed,
                accept="audio/mpeg",
                audio_format="mp3",
            )
            raw_bytes, raw_ct = phonics_speech.audio, phonics_speech.content_type
            model_ver = phonics_speech.model_version or LOCAL_TTS_MODEL_VERSION
            dur = phonics_speech.duration_seconds
            word_timings = [
                {
                    "id": s.id,
                    "index": s.index,
                    "start": s.start,
                    "end": s.end,
                }
                for s in phonics_speech.step_timings
            ]
        elif tokens:
            speech = await orchestrator.local.synthesize_timed(
                words=tokens,
                voice_id=voice_id,
                speed=speed,
                accept="audio/mpeg",
                audio_format="mp3",
            )
            raw_bytes, raw_ct = speech.audio, speech.content_type
            model_ver = speech.model_version or LOCAL_TTS_MODEL_VERSION
            dur = speech.duration_seconds
            word_timings = [
                {"index": w.index, "start": w.start, "end": w.end}
                for w in speech.words
            ]
        else:
            audio = await orchestrator.local.synthesize(
                text=tts_text,
                voice_id=voice_id,
                speed=speed,
                word_sample=is_word_sample,
                accept="audio/mpeg",
                audio_format="mp3",
            )
            raw_bytes, raw_ct = audio.content, audio.content_type
            model_ver = audio.model_version or LOCAL_TTS_MODEL_VERSION
            dur = None
            word_timings = None

        compressed, _fmt = transcode_to_mp3_64k(raw_bytes, raw_ct)
        if used_bytes + len(compressed) > max_bytes:
            stats["skipped_quota"] += 1
            return used_bytes

        async with AsyncSessionLocal() as db:
            stored = await TtsAudioCacheService(db).store_cached_audio(
                target=target,
                normalized_text=cache_text,
                voice_id=voice_id,
                model_version=model_ver,
                speed=speed,
                audio_bytes=compressed,
                source_content_type=_fmt,
                duration_seconds=dur,
                word_timings_json=word_timings,
            )
            if stored:
                used_bytes += len(compressed)
                if isinstance(existing_keys, dict):
                    existing_keys[cache_key] = existing_keys.get(cache_key, False) or bool(word_timings)
                else:
                    existing_keys.add(cache_key)
                stats["synthesized"] += 1
            else:
                stats["errors"] += 1
    except Exception as exc:
        stats["errors"] += 1
        logger.warning(
            "precompute_item_failed voice=%s scope=%s words=%d kind=%s error=%s",
            voice_id,
            target.scope,
            len(tokens) if tokens else (len(phonics_steps) if phonics_steps else len(tts_text.split())),
            "phonics" if phonics_steps else ("timed" if tokens else ("word" if is_word_sample else "tts")),
            type(exc).__name__,
        )
    return used_bytes


async def run_precompute(
    *,
    scope: str = "catalog",
    book_id: UUID | None = None,
    voice_id: str = DEFAULT_LOCAL_VOICE_ID,
    speed: float = DEFAULT_PRECOMPUTE_SPEED,
    dry_run: bool = False,
    limit: int | None = None,
    include_words: bool = True,
    include_coaching: bool = True,
    include_phonics: bool = False,
    include_phonics_units: bool = False,
    include_difficult_words: bool = False,
    worker_url: str | None = None,
) -> dict[str, int]:
    if worker_url:
        os.environ["VIREAD_LOCAL_VOICE_WORKER_URL"] = worker_url.strip()

    max_bytes = get_tts_cache_max_bytes()
    used_bytes = await _current_cache_bytes()
    orchestrator = VoiceOrchestrator()
    policy = VoicePolicyContext(
        provider_mode="local_only",
        allow_google_tts=False,
        accept="audio/mpeg",
        audio_format="mp3",
    )
    stats = {"planned": 0, "cached_hit": 0, "synthesized": 0, "skipped_quota": 0, "errors": 0}
    items = await _build_precompute_work_items(
        scope=scope,
        book_id=book_id,
        limit=limit,
        include_words=include_words,
        include_coaching=include_coaching,
        include_phonics=include_phonics,
        include_phonics_units=include_phonics_units,
        include_difficult_words=include_difficult_words,
    )
    existing_keys = await _load_existing_cache_keys(voice_id=voice_id, speed=speed)
    for item in items:
        used_bytes = await _synthesize_and_store_item(
            orchestrator=orchestrator,
            item=item,
            voice_id=voice_id,
            speed=speed,
            existing_keys=existing_keys,
            used_bytes=used_bytes,
            max_bytes=max_bytes,
            dry_run=dry_run,
            stats=stats,
        )
    del policy
    return stats


async def run_precompute_round_robin(
    *,
    scope: str = "catalog",
    book_id: UUID | None = None,
    voice_ids: list[str] | tuple[str, ...] | None = None,
    speed: float = DEFAULT_PRECOMPUTE_SPEED,
    dry_run: bool = False,
    limit: int | None = None,
    include_words: bool = True,
    include_coaching: bool = True,
    include_phonics: bool = True,
    include_phonics_units: bool = True,
    include_difficult_words: bool = True,
    worker_url: str | None = None,
) -> dict[str, Any]:
    """Precompute round-robin across all 8 canonical voices so Northern voices never starve Central/South."""
    if worker_url:
        os.environ["VIREAD_LOCAL_VOICE_WORKER_URL"] = worker_url.strip()

    targets_voices = list(voice_ids) if voice_ids else list(CANONICAL_LOCAL_VOICE_IDS)
    max_bytes = get_tts_cache_max_bytes()
    used_bytes = await _current_cache_bytes()
    orchestrator = VoiceOrchestrator()

    items = await _build_precompute_work_items(
        scope=scope,
        book_id=book_id,
        limit=limit,
        include_words=include_words,
        include_coaching=include_coaching,
        include_phonics=include_phonics,
        include_phonics_units=include_phonics_units,
        include_difficult_words=include_difficult_words,
    )

    existing_by_voice: dict[str, Any] = {}
    per_voice_stats: dict[str, dict[str, int]] = {}
    for vid in targets_voices:
        loaded_keys = await _load_existing_cache_keys(voice_id=vid, speed=speed)
        existing_by_voice[vid] = dict(loaded_keys) if isinstance(loaded_keys, dict) else set(loaded_keys)
        per_voice_stats[vid] = {
            "planned": 0,
            "cached_hit": 0,
            "synthesized": 0,
            "skipped_quota": 0,
            "errors": 0,
        }

    total_stats: dict[str, int] = {
        "planned": 0,
        "cached_hit": 0,
        "synthesized": 0,
        "skipped_quota": 0,
        "errors": 0,
    }
    execution_order: list[tuple[str, str]] = []

    for item in items:
        for vid in targets_voices:
            execution_order.append((vid, item[1]))
            before = dict(per_voice_stats[vid])
            used_bytes = await _synthesize_and_store_item(
                orchestrator=orchestrator,
                item=item,
                voice_id=vid,
                speed=speed,
                existing_keys=existing_by_voice[vid],
                used_bytes=used_bytes,
                max_bytes=max_bytes,
                dry_run=dry_run,
                stats=per_voice_stats[vid],
            )
            for k in total_stats:
                total_stats[k] += per_voice_stats[vid][k] - before[k]

    return {
        **total_stats,
        "voices": targets_voices,
        "per_voice": per_voice_stats,
        "execution_order": execution_order,
    }


def resolve_precompute_voice_ids(voice_id: str, voices_arg: str | None) -> list[str]:
    """Resolve one or more target local voice IDs (`--voices all` or comma-separated list)."""
    if not voices_arg or not voices_arg.strip():
        return [voice_id]
    cleaned = voices_arg.strip()
    if cleaned.lower() == "all":
        return list(CANONICAL_LOCAL_VOICE_IDS) or [str(v["voice_id"]) for v in STATIC_LOCAL_VOICES]
    selected: list[str] = []
    seen: set[str] = set()
    for part in cleaned.split(","):
        vid = part.strip()
        if vid and vid not in seen:
            seen.add(vid)
            selected.append(vid)
    return selected or [voice_id]


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Precompute ViRead TTS cache clips (64 kbps MP3).")
    parser.add_argument("--scope", choices=("catalog", "private", "all", "coaching"), default="catalog")
    parser.add_argument("--book-id", type=str, default=None)
    parser.add_argument("--voice-id", type=str, default=None)
    parser.add_argument(
        "--voices",
        type=str,
        default=None,
        help="Optional comma-separated voice IDs or 'all' (default when --voice-id omitted) for all 8 curated regional voices.",
    )
    parser.add_argument("--speed", type=float, default=DEFAULT_PRECOMPUTE_SPEED)
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--worker-url", type=str, default=None)
    parser.add_argument("--no-words", action="store_true")
    parser.add_argument("--no-coaching", action="store_true")
    parser.add_argument("--no-phonics", action="store_true")
    parser.add_argument("--no-phonics-units", action="store_true")
    parser.add_argument("--no-difficult-words", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    return parser.parse_args()


async def _async_main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    args = _parse_args()
    book_uuid = UUID(args.book_id) if args.book_id else None
    voices_arg = args.voices if args.voices is not None else ("all" if args.voice_id is None else None)
    voice_ids = resolve_precompute_voice_ids(args.voice_id or DEFAULT_LOCAL_VOICE_ID, voices_arg)
    try:
        res = await run_precompute_round_robin(
            scope=args.scope,
            book_id=book_uuid,
            voice_ids=voice_ids,
            speed=args.speed,
            dry_run=args.dry_run,
            limit=args.limit,
            include_words=not args.no_words,
            include_coaching=not args.no_coaching,
            include_phonics=not args.no_phonics,
            include_phonics_units=not args.no_phonics_units,
            include_difficult_words=not args.no_difficult_words,
            worker_url=args.worker_url,
        )
        for vid in voice_ids:
            vstats = res["per_voice"][vid]
            print(
                "precompute_summary",
                f"voice={vid}",
                f"planned={vstats['planned']}",
                f"cached_hit={vstats['cached_hit']}",
                f"synthesized={vstats['synthesized']}",
                f"skipped_quota={vstats['skipped_quota']}",
                f"errors={vstats['errors']}",
            )
        if len(voice_ids) > 1:
            print(
                "precompute_total",
                f"voices={len(voice_ids)}",
                f"planned={res['planned']}",
                f"cached_hit={res['cached_hit']}",
                f"synthesized={res['synthesized']}",
                f"skipped_quota={res['skipped_quota']}",
                f"errors={res['errors']}",
            )
        return 0 if res["errors"] == 0 else 1
    finally:
        await engine.dispose()


if __name__ == "__main__":
    raise SystemExit(asyncio.run(_async_main()))
