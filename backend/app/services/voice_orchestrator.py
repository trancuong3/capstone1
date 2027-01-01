"""Central Local-First Voice Orchestrator & SessionVoiceLock Policy Engine.

Enforces:
  1. Local-by-default (`local_only`) for both STT and TTS on Windows loopback (`127.0.0.1:8010`).
  2. Controlled Google Cloud fallback (`local_with_google_fallback`) with independent parent
     toggles (`allow_google_stt`, `allow_google_tts`).
  3. STT fallback ONLY on technical local failure (`UNAVAILABLE`, `TIMEOUT`, `BUSY`) at segment
     boundaries — NEVER on quiet audio, child hesitation, or mispronunciation.
  4. Strict "Một buổi, một giọng" (`SessionVoiceLock`): TTS NEVER switches voice, gender,
     region, or provider mid-session.
  5. Safe redacted diagnostics (zero audio bytes, transcripts, or secrets in logs).
"""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import logging
import math
import time
import unicodedata
import wave
from collections import OrderedDict
from dataclasses import dataclass, replace
from io import BytesIO
from typing import Any, Awaitable, Callable, Literal
from uuid import UUID

from app.providers.elevenlabs_voice_provider import (
    ElevenLabsVoiceProvider,
    VoiceProviderError,
)
from app.providers.google_voice_provider import (
    GOOGLE_TTS_MODEL_VERSION,
    GOOGLE_VOICE_BY_ID,
    GoogleCloudVoiceProvider,
)
from app.providers.local_voice_provider import (
    DEFAULT_LOCAL_VOICE_ID,
    LOCAL_TTS_MODEL_VERSION,
    STATIC_LOCAL_VOICES,
    LocalPhonicsSpeech,
    LocalPhonicsStepTiming,
    LocalSynthesizedAudio,
    LocalTimedSpeech,
    LocalTimedWord,
    LocalTranscription,
    LocalVoiceProvider,
    LocalVoiceTechnicalError,
)
from app.request_context import get_request_id
from app.services.tts_audio_cache_service import (
    CANONICAL_LOCAL_VOICE_IDS,
    CachedTtsHit,
    ResolvedCacheTarget,
    TtsAudioCacheService,
    canonical_phonics_key,
    canonical_phonics_unit_key,
    canonical_tts_text,
    detect_audio_content_type,
    folded_catalog_tts_text,
    is_tts_cache_enabled,
)
from app.services.vietnamese_tts_normalizer import normalize_vietnamese_tts_text
from app.services.vietnamese_phonics import (
    TONE_CHAR_MAP as _PHONICS_TONE_CHAR_MAP,
    VALID_VIETNAMESE_UNTONED_RHYMES as _VALID_VIETNAMESE_UNTONED_RHYMES,
    _resolve_underlying_rhyme,
    decompose_vietnamese_syllable,
    normalize_vietnamese_word,
    split_vietnamese_rhyme,
)

logger = logging.getLogger("viread.voice_orchestrator")

MAX_CONTRASTIVE_KEYTERMS = 14
PEDAGOGICAL_PHONICS_PAUSE_MIN_MS = 80
PEDAGOGICAL_PHONICS_PAUSE_MAX_MS = 450
PEDAGOGICAL_PHONICS_PAUSE_DEFAULT_MS = 420
_PROHIBITED_ENGLISH_ELEVENLABS_VOICE_IDS: frozenset[str] = frozenset(
    {
        "cgSgspJ2msm6clMCkdW9",  # Jessica (English-base ElevenLabs default)
        "JBFqnCBsd6RMkjVDRZzb",  # George (English-base ElevenLabs premade)
    }
)
_MPEG_BITRATES_V1_L3 = (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0)
_MPEG_BITRATES_V2_L3 = (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0)
_MPEG_SAMPLE_RATES = {
    3: (44100, 48000, 32000),   # MPEG-1
    2: (22050, 24000, 16000),   # MPEG-2
    0: (11025, 12000, 8000),    # MPEG-2.5
}
_ALL_TONES: tuple[str, ...] = ("ngang", "sac", "huyen", "hoi", "nga", "nang")
_CHECKED_TONES: tuple[str, ...] = ("sac", "nang")
_NASAL_CODAS: tuple[str, ...] = ("m", "n", "ng", "nh")
_STOPPED_CODAS: tuple[str, ...] = ("t", "c", "p", "ch")
_VOWEL_WITH_TONE: dict[tuple[str, str], str] = {
    **{
        (base, tone): toned
        for toned, (base, tone) in _PHONICS_TONE_CHAR_MAP.items()
    },
    **{
        (base, "ngang"): base
        for base in ("a", "ă", "â", "e", "ê", "i", "o", "ô", "ơ", "u", "ư", "y")
    },
}


def _tone_vowel_index(nucleus: str, coda: str) -> int:
    for idx in range(len(nucleus) - 1, -1, -1):
        if nucleus[idx] in "ăâêôơư":
            return idx
    if coda and len(nucleus) >= 2:
        return 1
    if len(nucleus) >= 3:
        return 1
    if len(nucleus) == 2 and nucleus in ("oa", "oe", "uy"):
        return 0
    return 0


def _render_vietnamese_syllable(
    onset: str, nucleus: str, coda: str, tone: str
) -> str | None:
    if not nucleus:
        return None
    idx = _tone_vowel_index(nucleus, coda)
    ch = nucleus[idx]
    toned = _VOWEL_WITH_TONE.get((ch, tone))
    if toned is None:
        return None
    return unicodedata.normalize(
        "NFC", f"{onset}{nucleus[:idx]}{toned}{nucleus[idx + 1:]}{coda}"
    )


def _expand_syllable_contrastive_terms(syllable: str) -> list[str]:
    parts = decompose_vietnamese_syllable(syllable)
    if parts is None:
        return []
    canonical_rhyme = _resolve_underlying_rhyme(parts.onset, parts.rhyme)
    nucleus, coda = split_vietnamese_rhyme(canonical_rhyme)
    if not nucleus:
        return []

    out: list[str] = [parts.normalized]
    tones = _CHECKED_TONES if coda in _STOPPED_CODAS else _ALL_TONES
    for tone in tones:
        if tone == parts.tone:
            continue
        variant = _render_vietnamese_syllable(parts.onset, nucleus, coda, tone)
        if variant:
            out.append(variant)

    coda_group = (
        _NASAL_CODAS
        if coda in _NASAL_CODAS
        else _STOPPED_CODAS
        if coda in _STOPPED_CODAS
        else ()
    )
    for alt_coda in coda_group:
        if alt_coda == coda:
            continue
        candidate_rhyme = _resolve_underlying_rhyme(parts.onset, f"{nucleus}{alt_coda}")
        if candidate_rhyme not in _VALID_VIETNAMESE_UNTONED_RHYMES:
            continue
        competitor = _render_vietnamese_syllable(
            parts.onset, nucleus, alt_coda, parts.tone
        )
        if competitor:
            out.append(competitor)
        if coda in _STOPPED_CODAS:
            alt_tone = "sac" if parts.tone == "nang" else "nang"
            alt_comp = _render_vietnamese_syllable(
                parts.onset, nucleus, alt_coda, alt_tone
            )
            if alt_comp:
                out.append(alt_comp)

    if parts.onset == "đ":
        d_variant = _render_vietnamese_syllable("d", nucleus, coda, parts.tone)
        if d_variant:
            out.append(d_variant)
    elif parts.onset == "d":
        dd_variant = _render_vietnamese_syllable("đ", nucleus, coda, parts.tone)
        if dd_variant:
            out.append(dd_variant)

    return out


def build_contrastive_vietnamese_keyterms(
    keyterms: list[str] | None,
    *,
    max_items: int = MAX_CONTRASTIVE_KEYTERMS,
) -> list[str]:
    """Expand Vietnamese target keyterms into their 6-tone + close-coda contrastive family."""
    if not keyterms:
        return []
    limit = max(1, int(max_items))
    result: list[str] = []
    seen: set[str] = set()

    def _add(term: str) -> bool:
        cleaned = unicodedata.normalize("NFC", term).strip()
        if not cleaned:
            return False
        key = cleaned.lower()
        if key in seen:
            return False
        if len(result) >= limit:
            return False
        seen.add(key)
        result.append(cleaned)
        return True

    single_syllables: list[str] = []
    for raw in keyterms:
        if not isinstance(raw, str):
            continue
        cleaned = unicodedata.normalize("NFC", raw).strip()
        if not cleaned:
            continue
        _add(cleaned)
        tokens = [
            normalize_vietnamese_word(tok)
            for tok in cleaned.replace("-", " ").split()
        ]
        tokens = [tok for tok in tokens if tok]
        if len(tokens) == 1:
            single_syllables.append(tokens[0])
        elif len(tokens) == 2 and "-" in cleaned:
            single_syllables.extend(tokens)

    for syl in single_syllables:
        for variant in _expand_syllable_contrastive_terms(syl):
            if len(result) >= limit:
                return result
            _add(variant)

    return result[:limit]

VoiceProviderMode = Literal["local_only", "local_with_google_fallback"]


@dataclass(frozen=True, slots=True)
class VoicePolicyContext:
    provider_mode: VoiceProviderMode = "local_only"
    allow_google_stt: bool = False
    allow_google_tts: bool = False
    session_id: str | None = None
    page_id: str | None = None
    turn_id: str | None = None
    source: str | None = None
    accept: str | None = None
    audio_format: str | None = None
    actor_id: UUID | None = None
    book_id: UUID | None = None
    page_revision_id: UUID | None = None
    cache_scope: str | None = None
    allow_voice_switch: bool = False
    requested_gender: str | None = None


_TURN_CACHE_MAX = 512
_TURN_CACHE_TTL_SECONDS = 120.0
_turn_results: "OrderedDict[tuple[str, str, str, str], tuple[float, LocalTranscription]]" = (
    OrderedDict()
)
_turn_inflight: dict[tuple[str, str, str, str], asyncio.Future[LocalTranscription]] = {}

_SESSION_LOCK_MAX = 1024
_SESSION_LOCK_TTL_SECONDS = 4 * 3600.0
_session_voice_locks: "OrderedDict[tuple[str, str], tuple[float, str, str]]" = OrderedDict()
_tts_inflight: dict[tuple[Any, ...], asyncio.Future[Any]] = {}

_ELEVENLABS_QUOTA_COOLDOWN_SECONDS = 300.0
_ELEVENLABS_FAILURE_COOLDOWN_SECONDS = 45.0
_elevenlabs_tts_cooldown_until: float = 0.0
_elevenlabs_stt_cooldown_until: float = 0.0


def clear_voice_orchestrator_caches() -> None:
    global _elevenlabs_tts_cooldown_until, _elevenlabs_stt_cooldown_until
    _turn_results.clear()
    _turn_inflight.clear()
    _session_voice_locks.clear()
    _tts_inflight.clear()
    _elevenlabs_tts_cooldown_until = 0.0
    _elevenlabs_stt_cooldown_until = 0.0


def _prune_session_voice_locks(now: float) -> None:
    expired = [
        key
        for key, (ts, _, _) in _session_voice_locks.items()
        if now - ts > _SESSION_LOCK_TTL_SECONDS
    ]
    for key in expired:
        _session_voice_locks.pop(key, None)
    while len(_session_voice_locks) > _SESSION_LOCK_MAX:
        _session_voice_locks.popitem(last=False)


def _prune_turn_cache(now: float) -> None:
    expired = [
        key
        for key, (ts, _) in _turn_results.items()
        if now - ts > _TURN_CACHE_TTL_SECONDS
    ]
    for key in expired:
        _turn_results.pop(key, None)
    while len(_turn_results) > _TURN_CACHE_MAX:
        _turn_results.popitem(last=False)


_TRANSIENT_BUSY_CODES = frozenset(
    {
        "VOICE_WORKER_BUSY",
        "LOCAL_VOICE_BUSY",
        "LOCAL_TTS_BUSY",
        "LOCAL_STT_BUSY",
    }
)


async def _call_local_with_busy_retry(call_fn: Any) -> Any:
    """Keep offline fixed voices primary by retrying once on transient BUSY before any online failover."""
    try:
        return await call_fn()
    except LocalVoiceTechnicalError as err:
        if err.code not in _TRANSIENT_BUSY_CODES:
            raise
        await asyncio.sleep(0.20)
        return await call_fn()


def _resolve_local_voice_region_gender(
    voice_id: str,
    explicit_gender: str | None = None,
) -> tuple[str, str]:
    region = "north"
    gender = "female"
    for item in STATIC_LOCAL_VOICES:
        if item.get("voice_id") == voice_id:
            region = str(item.get("region") or "north")
            gender = str(item.get("gender") or "female")
            return region, gender
    lower = voice_id.lower()
    if "central" in lower or "trung" in lower:
        region = "central"
    elif (
        "south" in lower
        or "mien_nam" in lower
        or "mien-nam" in lower
        or "nam_bo" in lower
        or "wavenet_b" in lower
        or "wavenet_c" in lower
    ):
        region = "south"
    if any(
        marker in lower
        for marker in (
            "thien_minh",
            "quang_son",
            "thai_son",
            "neural2_d",
            "wavenet_b",
            "_male",
            "-male",
            "male_",
            "thay_",
        )
    ):
        gender = "male"
    elif explicit_gender in ("male", "female"):
        gender = explicit_gender
    return region, gender


def _map_local_voice_to_google_backup(voice_id: str) -> str:
    region, gender = _resolve_local_voice_region_gender(voice_id)
    if region == "south":
        return (
            "google_vi_vn_wavenet_b"
            if gender == "male"
            else "google_vi_vn_wavenet_c"
        )
    return (
        "google_vi_vn_neural2_d"
        if gender == "male"
        else "google_vi_vn_neural2_a"
    )


def _map_local_voice_to_google_backup_with_reason(voice_id: str) -> tuple[str, str]:
    region, _gender = _resolve_local_voice_region_gender(voice_id)
    backup_id = _map_local_voice_to_google_backup(voice_id)
    reason = (
        "central_mapped_to_north_google"
        if region == "central"
        else "local_tts_unavailable"
    )
    return backup_id, reason


def _clamp_pedagogical_pause_ms(raw_pause_ms: Any) -> int:
    try:
        val = (
            int(raw_pause_ms)
            if raw_pause_ms is not None
            else PEDAGOGICAL_PHONICS_PAUSE_DEFAULT_MS
        )
    except (TypeError, ValueError):
        val = PEDAGOGICAL_PHONICS_PAUSE_DEFAULT_MS
    return max(
        PEDAGOGICAL_PHONICS_PAUSE_MIN_MS,
        min(PEDAGOGICAL_PHONICS_PAUSE_MAX_MS, val),
    )


def _resolve_phonics_step_unit_spoken(step: dict[str, Any]) -> str:
    raw = str(step.get("spoken_text") or "").strip()
    if not raw:
        return ""
    norm = normalize_vietnamese_tts_text(
        raw,
        for_phonics_step=True,
        preserve_line_breaks=False,
        frame_quoted_targets=False,
    )
    return canonical_tts_text(norm or raw).lower()


def _assemble_wav_phonics_steps(
    step_clips: list[tuple[dict[str, Any], CachedTtsHit]],
) -> tuple[bytes, str, float, list[LocalPhonicsStepTiming]] | None:
    decoded: list[tuple[dict[str, Any], bytes, int, int, int, int]] = []
    params: tuple[int, int, int] | None = None
    for step, hit in step_clips:
        try:
            with wave.open(BytesIO(hit.content), "rb") as wf:
                nch = wf.getnchannels()
                sw = wf.getsampwidth()
                sr = wf.getframerate()
                nframes = wf.getnframes()
                pcm = wf.readframes(nframes)
        except Exception:
            return None
        if sr <= 0 or nframes <= 0 or not pcm:
            return None
        cur_params = (nch, sw, sr)
        if params is None:
            params = cur_params
        elif params != cur_params:
            return None
        decoded.append((step, pcm, nframes, nch, sw, sr))

    if not decoded or params is None:
        return None

    nch, sw, sr = params
    chunks: list[bytes] = []
    timings: list[LocalPhonicsStepTiming] = []
    cur_samples = 0
    for idx, (step, pcm, nframes, _c, _s, _r) in enumerate(decoded):
        start_s = round(cur_samples / float(sr), 3)
        chunks.append(pcm)
        cur_samples += nframes
        end_s = round(max(start_s, cur_samples / float(sr)), 3)
        timings.append(
            LocalPhonicsStepTiming(
                id=str(step.get("id") or f"step_{idx}"),
                index=idx,
                start=start_s,
                end=end_s,
            )
        )
        if idx < len(decoded) - 1:
            pause_ms = _clamp_pedagogical_pause_ms(step.get("pause_after_ms"))
            pause_frames = max(1, int(round(sr * (pause_ms / 1000.0))))
            chunks.append(b"\x00" * (pause_frames * nch * sw))
            cur_samples += pause_frames

    out_buf = BytesIO()
    with wave.open(out_buf, "wb") as out_wf:
        out_wf.setnchannels(nch)
        out_wf.setsampwidth(sw)
        out_wf.setframerate(sr)
        out_wf.writeframes(b"".join(chunks))
    total_dur = round(cur_samples / float(sr), 3)
    return out_buf.getvalue(), "audio/wav", total_dur, timings


def _extract_mp3_frames(
    blob: bytes,
) -> tuple[list[bytes], int, int, tuple[int, int, int, int], int] | None:
    """Parse raw MPEG Layer III frames (excluding ID3 & Xing/VBRI headers) for PyAV-less splice."""
    if not blob:
        return None
    offset = 0
    if len(blob) >= 10 and blob[:3] == b"ID3":
        tag_size = (
            ((blob[6] & 0x7F) << 21)
            | ((blob[7] & 0x7F) << 14)
            | ((blob[8] & 0x7F) << 7)
            | (blob[9] & 0x7F)
        )
        offset = min(len(blob), 10 + tag_size)
    end_limit = len(blob)
    if end_limit - offset >= 128 and blob[end_limit - 128 : end_limit - 125] == b"TAG":
        end_limit -= 128

    frames: list[bytes] = []
    common_sr: int | None = None
    common_spf: int | None = None
    template: tuple[int, int, int, int] | None = None
    template_len = 0

    pos = offset
    while pos + 4 <= end_limit:
        b0 = blob[pos]
        b1 = blob[pos + 1]
        if b0 != 0xFF or (b1 & 0xE0) != 0xE0:
            pos += 1
            continue
        ver_bits = (b1 >> 3) & 0x03
        layer_bits = (b1 >> 1) & 0x03
        if ver_bits == 1 or layer_bits != 1:
            pos += 1
            continue
        b2 = blob[pos + 2]
        b3 = blob[pos + 3]
        br_idx = (b2 >> 4) & 0x0F
        sr_idx = (b2 >> 2) & 0x03
        padding = (b2 >> 1) & 0x01
        if br_idx in (0, 15) or sr_idx == 3:
            pos += 1
            continue
        sr_table = _MPEG_SAMPLE_RATES.get(ver_bits)
        if not sr_table:
            pos += 1
            continue
        sr = sr_table[sr_idx]
        bitrate_kbps = (
            _MPEG_BITRATES_V1_L3[br_idx]
            if ver_bits == 3
            else _MPEG_BITRATES_V2_L3[br_idx]
        )
        if bitrate_kbps <= 0:
            pos += 1
            continue
        spf = 1152 if ver_bits == 3 else 576
        coeff = 144000 if ver_bits == 3 else 72000
        frame_len = (coeff * bitrate_kbps) // sr + padding
        if frame_len < 4 or pos + frame_len > end_limit:
            break
        frame_bytes = blob[pos : pos + frame_len]
        if not frames and (b"Xing" in frame_bytes[:48] or b"Info" in frame_bytes[:48]):
            pos += frame_len
            continue
        if common_sr is None:
            common_sr = sr
            common_spf = spf
        elif common_sr != sr or common_spf != spf:
            return None
        frames.append(frame_bytes)
        if template is None:
            hdr_b1 = b1 | 0x01  # protection_bit=1 (no CRC word)
            hdr_b2 = b2 & 0xFD  # padding=0
            no_pad_len = (coeff * bitrate_kbps) // sr
            if no_pad_len >= 4:
                template = (b0, hdr_b1, hdr_b2, b3)
                template_len = no_pad_len
        pos += frame_len

    if not frames or common_sr is None or common_spf is None or template is None:
        return None
    return frames, common_sr, common_spf, template, template_len


def _assemble_mp3_phonics_steps(
    step_clips: list[tuple[dict[str, Any], CachedTtsHit]],
) -> tuple[bytes, str, float, list[LocalPhonicsStepTiming]] | None:
    parsed_steps: list[tuple[dict[str, Any], list[bytes], int, int, bytes]] = []
    common_sr: int | None = None
    common_spf: int | None = None
    for step, hit in step_clips:
        extracted = _extract_mp3_frames(hit.content)
        if extracted is None:
            return None
        frames, sr, spf, hdr, tmpl_len = extracted
        if common_sr is None:
            common_sr = sr
            common_spf = spf
        elif common_sr != sr or common_spf != spf:
            return None
        silent_frame = bytes(hdr) + (b"\x00" * (tmpl_len - 4))
        parsed_steps.append((step, frames, sr, spf, silent_frame))

    if not parsed_steps or common_sr is None or common_spf is None:
        return None

    min_pause_frames = max(1, math.ceil((PEDAGOGICAL_PHONICS_PAUSE_MIN_MS / 1000.0) * common_sr / common_spf))
    max_pause_frames = max(
        min_pause_frames,
        math.floor((PEDAGOGICAL_PHONICS_PAUSE_MAX_MS / 1000.0) * common_sr / common_spf),
    )

    out_chunks: list[bytes] = []
    timings: list[LocalPhonicsStepTiming] = []
    cur_samples = 0
    for idx, (step, frames, sr, spf, silent_frame) in enumerate(parsed_steps):
        start_s = round(cur_samples / float(sr), 3)
        out_chunks.extend(frames)
        cur_samples += len(frames) * spf
        end_s = round(max(start_s, cur_samples / float(sr)), 3)
        timings.append(
            LocalPhonicsStepTiming(
                id=str(step.get("id") or f"step_{idx}"),
                index=idx,
                start=start_s,
                end=end_s,
            )
        )
        if idx < len(parsed_steps) - 1:
            pause_ms = _clamp_pedagogical_pause_ms(step.get("pause_after_ms"))
            raw_frames = round((pause_ms / 1000.0) * sr / spf)
            pause_frames = max(min_pause_frames, min(max_pause_frames, raw_frames))
            out_chunks.append(silent_frame * pause_frames)
            cur_samples += pause_frames * spf

    total_dur = round(cur_samples / float(sr), 3)
    return b"".join(out_chunks), "audio/mpeg", total_dur, timings


def _assemble_pyav_phonics_steps(
    step_clips: list[tuple[dict[str, Any], CachedTtsHit]],
    *,
    prefer_mp3: bool,
) -> tuple[bytes, str, float, list[LocalPhonicsStepTiming]] | None:
    try:
        import av  # type: ignore[import-not-found]
    except ImportError:
        return None

    target_rate: int | None = None
    decoded_steps: list[tuple[dict[str, Any], bytes, int]] = []
    try:
        for step, hit in step_clips:
            in_buf = BytesIO(hit.content)
            step_pcm_parts: list[bytes] = []
            step_samples = 0
            with av.open(in_buf, mode="r") as in_container:
                in_stream = next((s for s in in_container.streams if s.type == "audio"), None)
                if in_stream is None:
                    return None
                if target_rate is None:
                    target_rate = int(getattr(in_stream, "sample_rate", None) or 24000)
                resampler = av.audio.resampler.AudioResampler(
                    format="s16",
                    layout="mono",
                    rate=target_rate,
                )
                for frame in in_container.decode(in_stream):
                    for resampled in resampler.resample(frame):
                        plane_bytes = bytes(resampled.planes[0])[: resampled.samples * 2]
                        if plane_bytes:
                            step_pcm_parts.append(plane_bytes)
                            step_samples += resampled.samples
                for resampled in resampler.resample(None):
                    plane_bytes = bytes(resampled.planes[0])[: resampled.samples * 2]
                    if plane_bytes:
                        step_pcm_parts.append(plane_bytes)
                        step_samples += resampled.samples
            if step_samples <= 0:
                return None
            decoded_steps.append((step, b"".join(step_pcm_parts), step_samples))
    except Exception:
        return None

    if not decoded_steps or not target_rate:
        return None

    pcm_chunks: list[bytes] = []
    timings: list[LocalPhonicsStepTiming] = []
    cur_samples = 0
    for idx, (step, step_pcm, step_samples) in enumerate(decoded_steps):
        start_s = round(cur_samples / float(target_rate), 3)
        pcm_chunks.append(step_pcm)
        cur_samples += step_samples
        end_s = round(max(start_s, cur_samples / float(target_rate)), 3)
        timings.append(
            LocalPhonicsStepTiming(
                id=str(step.get("id") or f"step_{idx}"),
                index=idx,
                start=start_s,
                end=end_s,
            )
        )
        if idx < len(decoded_steps) - 1:
            pause_ms = _clamp_pedagogical_pause_ms(step.get("pause_after_ms"))
            pause_samples = max(1, int(round(target_rate * (pause_ms / 1000.0))))
            pcm_chunks.append(b"\x00" * (pause_samples * 2))
            cur_samples += pause_samples

    combined_pcm = b"".join(pcm_chunks)
    total_dur = round(cur_samples / float(target_rate), 3)

    if prefer_mp3:
        try:
            out_buf = BytesIO()
            with av.open(out_buf, mode="w", format="mp3") as out_container:
                out_stream = out_container.add_stream("libmp3lame", rate=target_rate)
                out_stream.layout = "mono"
                out_stream.bit_rate = 64_000
                enc_resampler = av.audio.resampler.AudioResampler(
                    format="s16p",
                    layout="mono",
                    rate=target_rate,
                )
                chunk_samples = 1152
                step_bytes = chunk_samples * 2
                for pos in range(0, len(combined_pcm), step_bytes):
                    slice_bytes = combined_pcm[pos : pos + step_bytes]
                    nsamples = len(slice_bytes) // 2
                    if nsamples <= 0:
                        continue
                    frame = av.AudioFrame(format="s16", layout="mono", samples=nsamples)
                    frame.rate = target_rate
                    frame.planes[0].update(slice_bytes)
                    for rframe in enc_resampler.resample(frame):
                        for packet in out_stream.encode(rframe):
                            out_container.mux(packet)
                for rframe in enc_resampler.resample(None):
                    for packet in out_stream.encode(rframe):
                        out_container.mux(packet)
                for packet in out_stream.encode(None):
                    out_container.mux(packet)
            mp3_bytes = out_buf.getvalue()
            if mp3_bytes:
                return mp3_bytes, "audio/mpeg", total_dur, timings
        except Exception:
            pass

    wav_buf = BytesIO()
    with wave.open(wav_buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(target_rate)
        wf.writeframes(combined_pcm)
    return wav_buf.getvalue(), "audio/wav", total_dur, timings


def _assemble_atomic_phonics_clips(
    step_clips: list[tuple[dict[str, Any], CachedTtsHit]],
    *,
    accept: str | None = None,
    audio_format: str | None = None,
) -> tuple[bytes, str, float, list[LocalPhonicsStepTiming]] | None:
    if not step_clips:
        return None
    detected_types = [
        detect_audio_content_type(hit.content, hit.content_type)
        for _step, hit in step_clips
    ]
    fmt_clean = (audio_format or "").strip().lower()
    accept_clean = (accept or "").lower()
    wants_wav = fmt_clean in {"wav", "audio/wav", "audio/x-wav", "audio/wave"}
    wants_mp3 = fmt_clean in {"mp3", "audio/mpeg", "audio/mp3"} or (
        not wants_wav and "audio/mpeg" in accept_clean and "audio/wav" not in accept_clean
    )
    all_wav = all(ct == "audio/wav" for ct in detected_types)
    all_mp3 = all(ct == "audio/mpeg" for ct in detected_types)

    if all_wav and not wants_mp3:
        wav_res = _assemble_wav_phonics_steps(step_clips)
        if wav_res is not None:
            return wav_res

    prefer_mp3 = wants_mp3 or (all_mp3 and not wants_wav)
    pyav_res = _assemble_pyav_phonics_steps(step_clips, prefer_mp3=prefer_mp3)
    if pyav_res is not None:
        return pyav_res

    if all_mp3:
        mp3_res = _assemble_mp3_phonics_steps(step_clips)
        if mp3_res is not None:
            return mp3_res

    if all_wav:
        return _assemble_wav_phonics_steps(step_clips)
    return None


class VoiceOrchestrator:
    def __init__(
        self,
        *,
        local_provider: LocalVoiceProvider | None = None,
        google_provider: GoogleCloudVoiceProvider | None = None,
        elevenlabs_provider: ElevenLabsVoiceProvider | None = None,
    ) -> None:
        self.local = local_provider or LocalVoiceProvider()
        self.google = google_provider or GoogleCloudVoiceProvider()
        self.elevenlabs = (
            elevenlabs_provider
            if elevenlabs_provider is not None
            else ElevenLabsVoiceProvider()
        )

    async def aclose(self) -> None:
        aclose_local = getattr(self.local, "aclose", None)
        if callable(aclose_local):
            await aclose_local()
        aclose_google = getattr(self.google, "aclose", None)
        if callable(aclose_google):
            await aclose_google()
        aclose_el = getattr(self.elevenlabs, "aclose", None)
        if callable(aclose_el):
            await aclose_el()

    async def get_status(self) -> dict[str, Any]:
        local_health = await self.local.get_health()
        is_configured = (
            bool(local_health["configured"])
            if "configured" in local_health
            else (
                self.local.is_configured()
                if callable(getattr(self.local, "is_configured", None))
                else True
            )
        )
        is_loopback = bool(getattr(self.local, "is_loopback", True))
        mode = (
            "unconfigured"
            if not is_configured
            else ("loopback" if is_loopback else "remote_https")
        )
        return {
            "default_mode": "local_only",
            "default_voice_id": DEFAULT_LOCAL_VOICE_ID,
            "local": {
                "configured": is_configured,
                "mode": mode,
                "available": bool(local_health.get("available")),
                "stt_ready": bool(local_health.get("stt_ready")),
                "tts_ready": bool(local_health.get("tts_ready")),
                "error_code": local_health.get("error_code"),
                "stt_error_code": local_health.get("stt_error_code"),
                "tts_error_code": local_health.get("tts_error_code"),
                "worker_version": local_health.get("worker_version"),
                "latency_ms": local_health.get("latency_ms"),
                "stt_model_version": local_health.get("stt_model_version"),
                "stt_mode": local_health.get("stt_mode"),
                "tts_precision": local_health.get("tts_precision"),
                "active_voices": local_health.get("active_voices") or [v["voice_id"] for v in STATIC_LOCAL_VOICES],
                "tts_model_version": local_health.get("tts_model_version"),
            },
            "google": {
                "stt_configured": self.google.is_stt_configured(),
                "tts_configured": self.google.is_tts_configured(),
                "stt_cooldown": self.google.is_stt_in_cooldown(),
                "tts_cooldown": self.google.is_tts_in_cooldown(),
            },
            "elevenlabs": self._elevenlabs_status(),
        }

    def _is_elevenlabs_tts_in_cooldown(self) -> bool:
        fn = getattr(self.elevenlabs, "is_tts_in_cooldown", None)
        if callable(fn) and fn():
            return True
        if time.monotonic() < _elevenlabs_tts_cooldown_until:
            return True
        fp = getattr(self.elevenlabs, "_key_fingerprint", None)
        gender_fn = getattr(self.elevenlabs, "get_voice_id_for_gender", None)
        if callable(gender_fn):
            from app.providers.elevenlabs_voice_provider import is_voice_marked_unavailable

            female_vid = gender_fn("female")
            male_vid = gender_fn("male")
            female_blocked = not female_vid or is_voice_marked_unavailable(fp, female_vid)
            male_blocked = not male_vid or is_voice_marked_unavailable(fp, male_vid)
            if female_blocked and male_blocked:
                return True
        return False

    def _is_elevenlabs_stt_in_cooldown(self) -> bool:
        fn = getattr(self.elevenlabs, "is_stt_in_cooldown", None)
        if callable(fn) and fn():
            return True
        return time.monotonic() < _elevenlabs_stt_cooldown_until

    @staticmethod
    def _mark_elevenlabs_cooldown(
        capability: Literal["tts", "stt"], err: VoiceProviderError
    ) -> None:
        global _elevenlabs_tts_cooldown_until, _elevenlabs_stt_cooldown_until
        code_upper = str(getattr(err, "code", "") or "").upper()
        status_code = getattr(err, "status_code", None)
        cooldown_s: float = 0.0
        if (
            "QUOTA" in code_upper
            or "RATE_LIMIT" in code_upper
            or status_code == 429
        ):
            cooldown_s = _ELEVENLABS_QUOTA_COOLDOWN_SECONDS
        elif (
            code_upper
            in {
                "STT_TIMEOUT",
                "STT_NETWORK_ERROR",
                "STT_AUTH_FAILED",
                "STT_TEMPORARILY_UNAVAILABLE",
                "TTS_TIMEOUT",
                "TTS_NETWORK_ERROR",
                "TTS_AUTH_FAILED",
                "SPEECH_UNAVAILABLE",
            }
            or (isinstance(status_code, int) and status_code >= 500)
        ):
            cooldown_s = _ELEVENLABS_FAILURE_COOLDOWN_SECONDS
        if cooldown_s > 0.0:
            until = time.monotonic() + cooldown_s
            if capability == "tts":
                _elevenlabs_tts_cooldown_until = max(_elevenlabs_tts_cooldown_until, until)
            else:
                _elevenlabs_stt_cooldown_until = max(_elevenlabs_stt_cooldown_until, until)

    def _elevenlabs_status(self) -> dict[str, Any]:
        is_conf_fn = getattr(self.elevenlabs, "is_configured", None)
        el_configured = bool(callable(is_conf_fn) and is_conf_fn())
        gender_fn = getattr(self.elevenlabs, "get_voice_id_for_gender", None)
        male_voice_id = (
            gender_fn("male")
            if el_configured and callable(gender_fn)
            else None
        )
        return {
            "configured": el_configured,
            "stt_configured": el_configured,
            "tts_configured": el_configured,
            "male_tts_configured": bool(male_voice_id),
            "stt_cooldown": self._is_elevenlabs_stt_in_cooldown(),
            "tts_cooldown": self._is_elevenlabs_tts_in_cooldown(),
            "model_id": self.elevenlabs.get_configured_model_id(),
            "voice_id": self.elevenlabs.get_configured_voice_id(),
        }

    async def list_voices(
        self,
        *,
        policy: VoicePolicyContext | None = None,
    ) -> dict[str, Any]:
        ctx = policy or VoicePolicyContext()
        local_voices, local_live = await self.local.list_voices()
        voices = list(local_voices)
        if (
            ctx.provider_mode == "local_with_google_fallback"
            and ctx.allow_google_tts
            and self.google.is_tts_configured()
        ):
            voices.extend(self.google.list_backup_voices())
        return {
            "voices": voices,
            "default_voice_id": DEFAULT_LOCAL_VOICE_ID,
            "local_worker_ready": local_live,
            "google_tts_available": self.google.is_tts_configured(),
        }

    def _validate_google_tts_allowed(self, policy: VoicePolicyContext) -> None:
        if (
            policy.provider_mode != "local_with_google_fallback"
            or not policy.allow_google_tts
        ):
            raise VoiceProviderError(status_code=403, code="GOOGLE_TTS_DISABLED")
        if not self.google.is_tts_configured():
            raise VoiceProviderError(
                status_code=503, code="GOOGLE_TTS_UNCONFIGURED"
            )

    @staticmethod
    def _speech_cache_partition(
        ctx: VoicePolicyContext, target: ResolvedCacheTarget | None
    ) -> str | None:
        """Keep worker caches and in-flight synthesis inside the same grant."""
        if target and target.scope == "COACHING" and target.can_store_on_miss:
            # Only approved common prompts may use the worker's prewarmed clips.
            return None
        if target is not None and target.book_id:
            key = (
                "grant", target.scope, target.owner_parent_id, target.book_id,
                target.page_id, target.page_revision_id,
            )
        else:
            # A caller-supplied scope by itself never grants shared caching.
            key = (
                ctx.cache_scope, ctx.actor_id, ctx.book_id,
                ctx.page_id, ctx.page_revision_id,
            )
            if not any(key):
                return None
            key = ("request", *key)
        # This is a cache namespace, never a credential. The worker needs no
        # profile or book identifiers. It already keys the text and voice.
        encoded = json.dumps(key, default=str, separators=(",", ":"))
        return hashlib.sha256(encoded.encode("utf-8")).hexdigest()

    def _local_audio_kwargs(
        self, ctx: VoicePolicyContext, fn: Callable[..., Any], partition: str | None
    ) -> dict[str, str]:
        extra: dict[str, str] = {}
        if partition:
            if not self._fn_accepts_kwarg(fn, "cache_partition"):
                raise VoiceProviderError(status_code=503, code="LOCAL_TTS_UNAVAILABLE")
            extra["cache_partition"] = partition
        if ctx.accept:
            extra["accept"] = ctx.accept
        if ctx.audio_format:
            extra["audio_format"] = ctx.audio_format
        return extra

    @staticmethod
    def _parse_optional_uuid(raw: UUID | str | None) -> UUID | None:
        if raw is None or isinstance(raw, UUID):
            return raw
        try:
            return UUID(str(raw).strip())
        except (TypeError, ValueError):
            return None

    @staticmethod
    def _voice_region(voice_id: str) -> str:
        for item in STATIC_LOCAL_VOICES:
            if item.get("voice_id") == voice_id:
                return str(item.get("region") or "north")
        google_meta = GOOGLE_VOICE_BY_ID.get(voice_id)
        if google_meta is not None:
            return str(google_meta.get("region") or "north")
        return "north"

    @staticmethod
    def _fn_accepts_kwarg(fn: Any, name: str) -> bool:
        try:
            params = inspect.signature(fn).parameters
        except (TypeError, ValueError):
            return False
        return name in params or any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
        )

    async def _run_tts_single_flight(
        self,
        key: tuple[Any, ...],
        coro_factory: Callable[[], Awaitable[Any]],
    ) -> Any:
        existing = _tts_inflight.get(key)
        if existing is not None:
            return await asyncio.shield(existing)
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[Any] = loop.create_future()
        _tts_inflight[key] = fut
        try:
            result = await coro_factory()
            if not fut.done():
                fut.set_result(result)
            return result
        except BaseException as exc:
            if not fut.done():
                if isinstance(exc, asyncio.CancelledError):
                    fut.cancel()
                else:
                    fut.set_exception(exc)
                    _ = fut.exception()
            raise
        finally:
            if _tts_inflight.get(key) is fut:
                _tts_inflight.pop(key, None)

    def update_session_voice_lock(
        self,
        ctx: VoicePolicyContext,
        voice_id: str,
    ) -> dict[str, Any]:
        """Explicitly update a session's locked voice (called when parent changes voice while paused)."""
        raw_sid = (ctx.session_id or "").strip()[:80]
        if not raw_sid:
            raise VoiceProviderError(status_code=422, code="SESSION_ID_REQUIRED")
        cleaned_voice = (voice_id or "").strip() or DEFAULT_LOCAL_VOICE_ID
        if cleaned_voice.startswith("google_"):
            self._validate_google_tts_allowed(ctx)
            if cleaned_voice not in GOOGLE_VOICE_BY_ID:
                raise VoiceProviderError(status_code=404, code="VOICE_NOT_FOUND")
            canonical_voice = cleaned_voice
            provider = "google"
        else:
            canonical_voice, _ = LocalVoiceProvider._resolve_target_voice_id(cleaned_voice)
            provider = "local"

        now = time.monotonic()
        _prune_session_voice_locks(now)
        lock_key = (str(ctx.actor_id or "-"), raw_sid)
        _session_voice_locks[lock_key] = (now, canonical_voice, provider)
        _session_voice_locks.move_to_end(lock_key)
        return {
            "session_id": raw_sid,
            "voice_id": canonical_voice,
            "provider": provider,
            "locked": True,
        }

    async def _resolve_cache_target(
        self,
        db: Any,
        ctx: VoicePolicyContext,
        *,
        normalized_text: str | None = None,
    ) -> tuple[TtsAudioCacheService | None, ResolvedCacheTarget | None]:
        page_uuid = self._parse_optional_uuid(ctx.page_id)
        scoped = bool(ctx.book_id or page_uuid or ctx.page_revision_id)
        cache_enabled = is_tts_cache_enabled()
        if db is None or (not scoped and not cache_enabled):
            return None, None
        if not (ctx.book_id or page_uuid or ctx.page_revision_id or ctx.cache_scope):
            return None, None
        svc = TtsAudioCacheService(db)
        target = await svc.resolve_target(
            actor_id=ctx.actor_id,
            book_id=ctx.book_id,
            page_id=page_uuid,
            page_revision_id=ctx.page_revision_id,
            cache_scope=ctx.cache_scope,
            normalized_text=normalized_text,
            allow_cache_write=False,
            defer_allowlist_check=True,
        )
        # The worker also caches synthesized audio. Even with database
        # caching off, retain the revision resolved for page-only requests.
        return (svc if cache_enabled else None), target

    def _resolve_elevenlabs_tts_voice(
        self, policy: VoicePolicyContext, requested_voice_id: str
    ) -> str | None:
        """Allow ElevenLabs TTS ONLY when parent opted into cloud fallback, gender matches,
        and never under English-base fallback voices (Jessica/George) for local_* Vietnamese voices.
        """
        if not self.elevenlabs.is_configured() or self._is_elevenlabs_tts_in_cooldown():
            return None
        if (
            policy.provider_mode != "local_with_google_fallback"
            or not policy.allow_google_tts
        ):
            return None
        _region, gender = _resolve_local_voice_region_gender(
            requested_voice_id,
            explicit_gender=policy.requested_gender,
        )
        el_voice_id = self.elevenlabs.get_voice_id_for_gender(gender)
        if not isinstance(el_voice_id, str) or not el_voice_id.strip():
            return None
        clean_el = el_voice_id.strip()
        if (
            (requested_voice_id or "").strip().startswith("local_")
            and clean_el in _PROHIBITED_ENGLISH_ELEVENLABS_VOICE_IDS
        ):
            logger.warning(
                "tts_elevenlabs_blocked_english_voice requested=%s blocked_el=%s",
                requested_voice_id,
                clean_el,
            )
            return None
        return clean_el

    def _can_use_elevenlabs_stt(self, policy: VoicePolicyContext) -> bool:
        return (
            self.elevenlabs.is_configured()
            and not self._is_elevenlabs_stt_in_cooldown()
            and policy.provider_mode == "local_with_google_fallback"
            and policy.allow_google_stt
        )

    def _can_fallback_unlocked_tts(
        self,
        policy: VoicePolicyContext,
        *,
        local_error_code: str | None = None,
    ) -> bool:
        return (
            (
                not policy.session_id
                or local_error_code == "LOCAL_VOICE_UNCONFIGURED"
            )
            and policy.provider_mode == "local_with_google_fallback"
            and policy.allow_google_tts
            and self.google.is_tts_configured()
            and not self.google.is_tts_in_cooldown()
        )

    def _validate_session_voice_lock(
        self,
        ctx: VoicePolicyContext,
        voice_id: str,
    ) -> tuple[tuple[str, str], str, str] | None:
        """Validate against any existing session voice lock without poisoning on a failed first turn."""
        raw_sid = (ctx.session_id or "").strip()[:80]
        if not raw_sid:
            return None
        if voice_id.startswith("google_"):
            canonical_voice = voice_id
            requested_provider = "google"
        else:
            canonical_voice, _ = LocalVoiceProvider._resolve_target_voice_id(voice_id)
            requested_provider = "local"

        now = time.monotonic()
        _prune_session_voice_locks(now)
        lock_key = (str(ctx.actor_id or "-"), raw_sid)
        existing = _session_voice_locks.get(lock_key)
        # So giọng đã chốt với nguồn và mã giọng được yêu cầu. Chỉ chuyển sang lựa chọn khác khi
        # phiên cho phép thay đổi.
        if existing is not None:
            _ts, locked_voice_id, locked_provider = existing
            if locked_provider != requested_provider or locked_voice_id != canonical_voice:
                if ctx.allow_voice_switch:
                    _session_voice_locks[lock_key] = (
                        now,
                        canonical_voice,
                        requested_provider,
                    )
                    _session_voice_locks.move_to_end(lock_key)
                    logger.info(
                        "tts_session_voice_lock_updated session=%s from=%s(%s) to=%s(%s) request_id=%s",
                        raw_sid,
                        locked_voice_id,
                        locked_provider,
                        canonical_voice,
                        requested_provider,
                        get_request_id(),
                    )
                    return
                logger.warning(
                    "tts_session_voice_lock_rejected session=%s locked=%s(%s) requested=%s(%s) request_id=%s",
                    raw_sid,
                    locked_voice_id,
                    locked_provider,
                    canonical_voice,
                    requested_provider,
                    get_request_id(),
                )
                raise VoiceProviderError(
                    status_code=409,
                    code="SESSION_VOICE_LOCKED",
                )
            _session_voice_locks.move_to_end(lock_key)
            _session_voice_locks[lock_key] = (now, locked_voice_id, locked_provider)
            return None

        return (lock_key, canonical_voice, requested_provider)

    def _commit_session_voice_lock(
        self,
        pending: tuple[tuple[str, str], str, str] | None,
    ) -> None:
        """Commit a newly established session voice lock only once audio synthesis or cache lookup succeeds."""
        if pending is None:
            return
        lock_key, canonical_voice, requested_provider = pending
        now = time.monotonic()
        _prune_session_voice_locks(now)
        existing = _session_voice_locks.get(lock_key)
        if existing is not None:
            _ts, locked_voice_id, locked_provider = existing
            if locked_provider != requested_provider or locked_voice_id != canonical_voice:
                raise VoiceProviderError(
                    status_code=409,
                    code="SESSION_VOICE_LOCKED",
                )
            _session_voice_locks.move_to_end(lock_key)
            _session_voice_locks[lock_key] = (now, locked_voice_id, locked_provider)
            return
        _session_voice_locks[lock_key] = (now, canonical_voice, requested_provider)
        _session_voice_locks.move_to_end(lock_key)

    def _enforce_session_voice_lock(
        self,
        ctx: VoicePolicyContext,
        voice_id: str,
    ) -> None:
        """Validate and immediately commit a session voice lock (backward-compatible helper)."""
        pending = self._validate_session_voice_lock(ctx, voice_id)
        self._commit_session_voice_lock(pending)

    async def synthesize(
        self,
        *,
        text: str,
        requested_voice_id: str | None = None,
        speed: float = 1.0,
        word_sample: bool = False,
        phonics_step: bool = False,
        policy: VoicePolicyContext | None = None,
        db: Any = None,
        background_tasks: Any = None,
    ) -> LocalSynthesizedAudio:
        ctx = policy or VoicePolicyContext()
        voice_id = (requested_voice_id or "").strip() or DEFAULT_LOCAL_VOICE_ID
        t0 = time.perf_counter()

        pending_lock = self._validate_session_voice_lock(ctx, voice_id)
        is_google_voice = voice_id.startswith("google_")
        if is_google_voice:
            self._validate_google_tts_allowed(ctx)

        normalized_text = canonical_tts_text(text)
        cache_svc, cache_target = await self._resolve_cache_target(
            db, ctx, normalized_text=normalized_text
        )
        if phonics_step:
            # Skip shared storage for a single sound. Keep the checked page
            # revision for local synthesis and in-flight deduplication.
            cache_svc = None

        scope_key = self._speech_cache_partition(ctx, cache_target)
        sf_key = (
            "tts",
            id(self.local),
            id(self.google),
            voice_id,
            round(float(speed), 2),
            bool(word_sample),
            bool(phonics_step),
            normalized_text,
            scope_key,
            ctx.audio_format or ctx.accept or "",
            ctx.provider_mode,
            bool(ctx.allow_google_tts),
            bool(ctx.session_id),
        )

        async def _execute() -> LocalSynthesizedAudio:
            if cache_svc is not None and cache_target is not None and normalized_text:
                hit = await cache_svc.lookup_cached_audio(
                    target=cache_target,
                    normalized_text=normalized_text,
                    voice_id=voice_id,
                    model_version=GOOGLE_TTS_MODEL_VERSION if is_google_voice else None,
                    preferred_model_version=None if is_google_voice else LOCAL_TTS_MODEL_VERSION,
                    speed=speed,
                    accept=ctx.accept,
                    audio_format=ctx.audio_format,
                    background_tasks=background_tasks,
                )
                if hit is not None:
                    logger.info(
                        "tts_ok provider=precomputed_cache scope=%s voice=%s ms=%.1f session=%s request_id=%s",
                        hit.scope,
                        hit.resolved_voice_id,
                        (time.perf_counter() - t0) * 1000,
                        ctx.session_id or "-",
                        get_request_id(),
                    )
                    return LocalSynthesizedAudio(
                        content=hit.content,
                        content_type=hit.content_type,
                        resolved_voice_id=hit.resolved_voice_id,
                        region=self._voice_region(hit.resolved_voice_id),
                        model_version=hit.model_version,
                        provider="precomputed_cache",
                        used_fallback_voice=False,
                        cache_hit=True,
                        cache_scope=hit.scope,
                        cached_speed=hit.cached_speed,
                    )

            if is_google_voice:
                google_kwargs: dict[str, Any] = {
                    "text": text,
                    "voice_id": voice_id,
                    "speed": speed,
                }
                if ctx.accept and self._fn_accepts_kwarg(self.google.synthesize, "accept"):
                    google_kwargs["accept"] = ctx.accept
                if ctx.audio_format and self._fn_accepts_kwarg(self.google.synthesize, "audio_format"):
                    google_kwargs["audio_format"] = ctx.audio_format
                audio = await self.google.synthesize(**google_kwargs)
                if (
                    cache_svc is not None
                    and cache_target is not None
                    and cache_target.can_store_on_miss
                    and normalized_text
                ):
                    await cache_svc.schedule_store_cached_audio(
                        background_tasks=background_tasks,
                        target=cache_target,
                        normalized_text=normalized_text,
                        voice_id=audio.resolved_voice_id,
                        model_version=audio.model_version or GOOGLE_TTS_MODEL_VERSION,
                        speed=speed,
                        audio_bytes=audio.content,
                        source_content_type=audio.content_type,
                    )
                logger.info(
                    "tts_ok provider=google voice=%s ms=%.1f session=%s request_id=%s",
                    audio.resolved_voice_id,
                    (time.perf_counter() - t0) * 1000,
                    ctx.session_id or "-",
                    get_request_id(),
                )
                return audio

            # Local voice locked: NEVER switch to Google or to another local voice!
            try:
                local_kwargs: dict[str, Any] = {
                    "text": text,
                    "voice_id": voice_id,
                    "speed": speed,
                    "word_sample": word_sample,
                    **self._local_audio_kwargs(ctx, self.local.synthesize, scope_key),
                }
                if phonics_step and self._fn_accepts_kwarg(
                    self.local.synthesize, "phonics_step"
                ):
                    local_kwargs["phonics_step"] = True
                audio = await _call_local_with_busy_retry(
                    lambda: self.local.synthesize(**local_kwargs)
                )
                if (
                    cache_svc is not None
                    and cache_target is not None
                    and cache_target.can_store_on_miss
                    and normalized_text
                ):
                    await cache_svc.schedule_store_cached_audio(
                        background_tasks=background_tasks,
                        target=cache_target,
                        normalized_text=normalized_text,
                        voice_id=audio.resolved_voice_id,
                        model_version=audio.model_version or LOCAL_TTS_MODEL_VERSION,
                        speed=speed,
                        audio_bytes=audio.content,
                        source_content_type=audio.content_type,
                    )
                logger.info(
                    "tts_ok provider=local voice=%s ms=%.1f session=%s request_id=%s",
                    audio.resolved_voice_id,
                    (time.perf_counter() - t0) * 1000,
                    ctx.session_id or "-",
                    get_request_id(),
                )
                return audio
            except LocalVoiceTechnicalError as local_err:
                el_voice_id = self._resolve_elevenlabs_tts_voice(ctx, voice_id)
                if el_voice_id:
                    t_el = time.perf_counter()
                    _el_region, req_gender = _resolve_local_voice_region_gender(
                        voice_id,
                        explicit_gender=ctx.requested_gender,
                    )
                    el_kwargs: dict[str, Any] = {
                        "text": text,
                        "requested_voice_id": el_voice_id,
                        "speed": speed,
                    }
                    if self._fn_accepts_kwarg(self.elevenlabs.synthesize, "expected_gender"):
                        el_kwargs["expected_gender"] = req_gender
                    if self._fn_accepts_kwarg(
                        self.elevenlabs.synthesize, "allow_default_fallback"
                    ):
                        el_kwargs["allow_default_fallback"] = False
                    try:
                        el_audio = await self.elevenlabs.synthesize(**el_kwargs)
                    except VoiceProviderError as el_err:
                        self._mark_elevenlabs_cooldown("tts", el_err)
                        if not self._can_fallback_unlocked_tts(ctx, local_error_code=local_err.code):
                            raise
                        logger.warning(
                            "tts_elevenlabs_fail_falling_back_to_google code=%s voice=%s session=%s request_id=%s",
                            getattr(el_err, "code", "SPEECH_UNAVAILABLE"),
                            voice_id,
                            ctx.session_id or "-",
                            get_request_id(),
                        )
                    else:
                        el_resolved_voice = (
                            el_audio.resolved_voice_id
                            or el_voice_id
                            or self.elevenlabs.get_configured_voice_id()
                        )
                        el_model = self.elevenlabs.get_configured_model_id()
                        # NEVER cache ElevenLabs cloud fallback audio under a `local_*`
                        # voice_id in `tts_audio_cache_entries` so VieNeu precomputed
                        # cache rows are never contaminated across providers/voices.
                        logger.info(
                            "tts_ok provider=elevenlabs reason=%s voice=%s ms=%.1f session=%s request_id=%s",
                            local_err.code,
                            el_resolved_voice,
                            (time.perf_counter() - t_el) * 1000,
                            ctx.session_id or "-",
                            get_request_id(),
                        )
                        return LocalSynthesizedAudio(
                            content=el_audio.content,
                            content_type=el_audio.content_type or "audio/mpeg",
                            resolved_voice_id=el_resolved_voice,
                            region=self._voice_region(voice_id),
                            model_version=el_model,
                            provider="elevenlabs",
                            used_fallback_voice=False,
                        )
                if not self._can_fallback_unlocked_tts(ctx, local_error_code=local_err.code):
                    logger.warning(
                        "tts_fail provider=local reason=%s voice=%s ms=%.1f session=%s request_id=%s",
                        local_err.code,
                        voice_id,
                        (time.perf_counter() - t0) * 1000,
                        ctx.session_id or "-",
                        get_request_id(),
                    )
                    raise
                backup_voice_id, backup_reason = _map_local_voice_to_google_backup_with_reason(voice_id)
                t_google = time.perf_counter()
                google_kwargs = {
                    "text": text,
                    "voice_id": backup_voice_id,
                    "speed": speed,
                }
                if ctx.accept and self._fn_accepts_kwarg(self.google.synthesize, "accept"):
                    google_kwargs["accept"] = ctx.accept
                if ctx.audio_format and self._fn_accepts_kwarg(self.google.synthesize, "audio_format"):
                    google_kwargs["audio_format"] = ctx.audio_format
                audio = await self.google.synthesize(**google_kwargs)
                fallback_audio = replace(
                    audio,
                    used_fallback_voice=True,
                    fallback_reason=backup_reason or local_err.code,
                )
                logger.info(
                    "tts_ok provider=google fallback=1 reason=%s backup_reason=%s voice=%s ms=%.1f session=- request_id=%s",
                    local_err.code,
                    backup_reason,
                    fallback_audio.resolved_voice_id,
                    (time.perf_counter() - t_google) * 1000,
                    get_request_id(),
                )
                return fallback_audio

        result = await self._run_tts_single_flight(sf_key, _execute)
        self._commit_session_voice_lock(pending_lock)
        return result

    @staticmethod
    def _align_cached_word_timings(
        *,
        words: list[str],
        raw_timings: list[dict[str, Any]],
        cached_text: str | None = None,
        duration_seconds: float | None = None,
    ) -> list[LocalTimedWord] | None:
        if not words or not raw_timings:
            return None

        parsed_raw: list[tuple[float, float]] = []
        max_end = 0.0
        for item in raw_timings:
            if not isinstance(item, dict):
                return None
            try:
                s_val = float(item["start"])
                e_val = float(item["end"])
            except (KeyError, TypeError, ValueError):
                return None
            if not (math.isfinite(s_val) and math.isfinite(e_val)) or s_val < 0 or e_val < 0:
                return None
            max_end = max(max_end, s_val, e_val)
            parsed_raw.append((s_val, max(s_val, e_val)))

        if duration_seconds is not None:
            if not math.isfinite(float(duration_seconds)) or float(duration_seconds) <= 0.0:
                if max_end <= 0.0:
                    return None
                effective_duration = max_end
            else:
                effective_duration = float(duration_seconds)
        else:
            effective_duration = max_end
            if effective_duration <= 0.0:
                return None

        if len(raw_timings) == len(words):
            clamped: list[LocalTimedWord] = []
            prev_end = 0.0
            for idx, (s_val, e_val) in enumerate(parsed_raw):
                start = round(max(prev_end, min(effective_duration, s_val)), 3)
                end = round(max(start, min(effective_duration, e_val)), 3)
                clamped.append(LocalTimedWord(index=idx, start=start, end=end))
                prev_end = end
            return clamped

        req_spoken: list[tuple[int, str]] = []
        for idx, token in enumerate(words):
            folded_tok = folded_catalog_tts_text(token)
            if folded_tok:
                req_spoken.append((idx, folded_tok))
        if not req_spoken:
            return None

        matched_by_req_idx: dict[int, tuple[float, float]] = {}
        cached_tokens = canonical_tts_text(cached_text).split() if cached_text else []
        if cached_tokens and len(cached_tokens) == len(parsed_raw):
            cached_spoken: list[tuple[str, tuple[float, float]]] = []
            for tok, timing in zip(cached_tokens, parsed_raw):
                folded_tok = folded_catalog_tts_text(tok)
                if folded_tok:
                    cached_spoken.append((folded_tok, timing))
            if len(cached_spoken) != len(req_spoken) or any(
                r_tok != c_tok
                for (_, r_tok), (c_tok, _) in zip(req_spoken, cached_spoken)
            ):
                return None
            for (req_idx, _), (_, timing) in zip(req_spoken, cached_spoken):
                matched_by_req_idx[req_idx] = timing
        elif len(parsed_raw) == len(req_spoken):
            for (req_idx, _), timing in zip(req_spoken, parsed_raw):
                matched_by_req_idx[req_idx] = timing
        else:
            return None

        aligned: list[LocalTimedWord] = []
        prev_end = 0.0
        for idx in range(len(words)):
            pair = matched_by_req_idx.get(idx)
            if pair is not None:
                start = round(max(prev_end, min(effective_duration, pair[0])), 3)
                end = round(max(start, min(effective_duration, pair[1])), 3)
                aligned.append(LocalTimedWord(index=idx, start=start, end=end))
                prev_end = end
            else:
                zero = round(min(effective_duration, prev_end), 3)
                aligned.append(LocalTimedWord(index=idx, start=zero, end=zero))
        return aligned

    async def synthesize_timed(
        self,
        *,
        words: list[str],
        requested_voice_id: str | None = None,
        speed: float = 1.0,
        policy: VoicePolicyContext | None = None,
        db: Any = None,
        background_tasks: Any = None,
    ) -> LocalTimedSpeech:
        ctx = policy or VoicePolicyContext()
        voice_id = (requested_voice_id or "").strip() or DEFAULT_LOCAL_VOICE_ID
        t0 = time.perf_counter()

        pending_lock = self._validate_session_voice_lock(ctx, voice_id)
        is_google_voice = voice_id.startswith("google_")
        if is_google_voice:
            self._validate_google_tts_allowed(ctx)

        normalized_text = canonical_tts_text(" ".join(words))
        cache_svc, cache_target = await self._resolve_cache_target(
            db, ctx, normalized_text=normalized_text
        )

        scope_key = self._speech_cache_partition(ctx, cache_target)
        sf_key = (
            "tts_timed",
            id(self.local),
            id(self.google),
            voice_id,
            round(float(speed), 2),
            tuple(words),
            scope_key,
            ctx.audio_format or ctx.accept or "",
            ctx.provider_mode,
            bool(ctx.allow_google_tts),
            bool(ctx.session_id),
        )

        async def _execute() -> LocalTimedSpeech:
            if cache_svc is not None and cache_target is not None and normalized_text:
                hit = await cache_svc.lookup_cached_audio(
                    target=cache_target,
                    normalized_text=normalized_text,
                    voice_id=voice_id,
                    model_version=GOOGLE_TTS_MODEL_VERSION if is_google_voice else None,
                    preferred_model_version=None if is_google_voice else LOCAL_TTS_MODEL_VERSION,
                    speed=speed,
                    accept=ctx.accept,
                    audio_format=ctx.audio_format,
                    require_word_timings=True,
                    background_tasks=background_tasks,
                )
                if hit is not None and isinstance(hit.word_timings_json, list):
                    timings = self._align_cached_word_timings(
                        words=words,
                        raw_timings=hit.word_timings_json,
                        cached_text=getattr(hit, "normalized_text", None),
                        duration_seconds=hit.duration_seconds,
                    )
                else:
                    timings = None
                safe_duration = 0.0
                if hit is not None and timings is not None:
                    raw_dur = hit.duration_seconds
                    if raw_dur is not None and math.isfinite(float(raw_dur)) and float(raw_dur) > 0.0:
                        safe_duration = round(float(raw_dur), 3)
                    else:
                        safe_duration = round(max((t.end for t in timings), default=0.0), 3)
                if hit is not None and timings is not None and safe_duration > 0.0:
                    logger.info(
                        "tts_timed_ok provider=precomputed_cache scope=%s voice=%s words=%d ms=%.1f session=%s request_id=%s",
                        hit.scope,
                        hit.resolved_voice_id,
                        len(words),
                        (time.perf_counter() - t0) * 1000,
                        ctx.session_id or "-",
                        get_request_id(),
                    )
                    return LocalTimedSpeech(
                        audio=hit.content,
                        content_type=hit.content_type,
                        duration_seconds=safe_duration,
                        words=timings,
                        resolved_voice_id=hit.resolved_voice_id,
                        region=self._voice_region(hit.resolved_voice_id),
                        model_version=hit.model_version,
                        provider="precomputed_cache",
                        used_fallback_voice=False,
                        cache_hit=True,
                        cache_scope=hit.scope,
                        cached_speed=hit.cached_speed,
                    )

            if is_google_voice:
                google_timed_kwargs: dict[str, Any] = {
                    "words": words,
                    "voice_id": voice_id,
                    "speed": speed,
                }
                if ctx.accept and self._fn_accepts_kwarg(self.google.synthesize_timed, "accept"):
                    google_timed_kwargs["accept"] = ctx.accept
                if ctx.audio_format and self._fn_accepts_kwarg(self.google.synthesize_timed, "audio_format"):
                    google_timed_kwargs["audio_format"] = ctx.audio_format
                speech = await self.google.synthesize_timed(**google_timed_kwargs)
                if (
                    cache_svc is not None
                    and cache_target is not None
                    and cache_target.can_store_on_miss
                    and normalized_text
                ):
                    await cache_svc.schedule_store_cached_audio(
                        background_tasks=background_tasks,
                        target=cache_target,
                        normalized_text=normalized_text,
                        voice_id=speech.resolved_voice_id,
                        model_version=speech.model_version or GOOGLE_TTS_MODEL_VERSION,
                        speed=speed,
                        audio_bytes=speech.audio,
                        source_content_type=speech.content_type,
                        duration_seconds=speech.duration_seconds,
                        word_timings_json=[
                            {"index": w.index, "start": w.start, "end": w.end}
                            for w in speech.words
                        ],
                    )
                logger.info(
                    "tts_timed_ok provider=google voice=%s words=%d ms=%.1f session=%s request_id=%s",
                    speech.resolved_voice_id,
                    len(words),
                    (time.perf_counter() - t0) * 1000,
                    ctx.session_id or "-",
                    get_request_id(),
                )
                return speech

            try:
                speech = await _call_local_with_busy_retry(
                    lambda: self.local.synthesize_timed(
                        words=words,
                        voice_id=voice_id,
                        speed=speed,
                        **self._local_audio_kwargs(ctx, self.local.synthesize_timed, scope_key),
                    )
                )
                if (
                    cache_svc is not None
                    and cache_target is not None
                    and cache_target.can_store_on_miss
                    and normalized_text
                ):
                    await cache_svc.schedule_store_cached_audio(
                        background_tasks=background_tasks,
                        target=cache_target,
                        normalized_text=normalized_text,
                        voice_id=speech.resolved_voice_id,
                        model_version=speech.model_version or LOCAL_TTS_MODEL_VERSION,
                        speed=speed,
                        audio_bytes=speech.audio,
                        source_content_type=speech.content_type,
                        duration_seconds=speech.duration_seconds,
                        word_timings_json=[
                            {"index": w.index, "start": w.start, "end": w.end}
                            for w in speech.words
                        ],
                    )
                logger.info(
                    "tts_timed_ok provider=local voice=%s words=%d ms=%.1f session=%s request_id=%s",
                    speech.resolved_voice_id,
                    len(words),
                    (time.perf_counter() - t0) * 1000,
                    ctx.session_id or "-",
                    get_request_id(),
                )
                return speech
            except LocalVoiceTechnicalError as local_err:
                el_voice_id = self._resolve_elevenlabs_tts_voice(ctx, voice_id)
                if el_voice_id:
                    t_el = time.perf_counter()
                    _el_region, el_expected_gender = _resolve_local_voice_region_gender(
                        voice_id,
                        explicit_gender=ctx.requested_gender,
                    )
                    req_gender = el_expected_gender
                    el_timed_kwargs: dict[str, Any] = {
                        "words": words,
                        "requested_voice_id": el_voice_id,
                        "speed": speed,
                    }
                    if self._fn_accepts_kwarg(self.elevenlabs.synthesize_timed, "expected_gender"):
                        el_timed_kwargs["expected_gender"] = el_expected_gender
                    if self._fn_accepts_kwarg(self.elevenlabs.synthesize_timed, "region"):
                        el_timed_kwargs["region"] = self._voice_region(voice_id)
                    if self._fn_accepts_kwarg(
                        self.elevenlabs.synthesize_timed, "allow_default_fallback"
                    ):
                        el_timed_kwargs["allow_default_fallback"] = False
                    try:
                        el_timed = await self.elevenlabs.synthesize_timed(**el_timed_kwargs)
                    except VoiceProviderError as el_err:
                        self._mark_elevenlabs_cooldown("tts", el_err)
                        if not self._can_fallback_unlocked_tts(ctx, local_error_code=local_err.code):
                            raise
                        logger.warning(
                            "tts_timed_elevenlabs_fail_falling_back_to_google code=%s voice=%s session=%s request_id=%s",
                            getattr(el_err, "code", "SPEECH_UNAVAILABLE"),
                            voice_id,
                            ctx.session_id or "-",
                            get_request_id(),
                        )
                    else:
                        el_timed = replace(el_timed, region=self._voice_region(voice_id))
                        # NEVER store ElevenLabs fallback audio under a `local_*` voice_id.
                        logger.info(
                            "tts_timed_ok provider=elevenlabs reason=%s voice=%s words=%d ms=%.1f session=%s request_id=%s",
                            local_err.code,
                            el_timed.resolved_voice_id,
                            len(words),
                            (time.perf_counter() - t_el) * 1000,
                            ctx.session_id or "-",
                            get_request_id(),
                        )
                        return el_timed
                if not self._can_fallback_unlocked_tts(ctx, local_error_code=local_err.code):
                    logger.warning(
                        "tts_timed_fail provider=local reason=%s voice=%s ms=%.1f session=%s request_id=%s",
                        local_err.code,
                        voice_id,
                        (time.perf_counter() - t0) * 1000,
                        ctx.session_id or "-",
                        get_request_id(),
                    )
                    raise
                backup_voice_id, backup_reason = _map_local_voice_to_google_backup_with_reason(voice_id)
                google_timed_kwargs = {
                    "words": words,
                    "voice_id": backup_voice_id,
                    "speed": speed,
                }
                if ctx.accept and self._fn_accepts_kwarg(self.google.synthesize_timed, "accept"):
                    google_timed_kwargs["accept"] = ctx.accept
                if ctx.audio_format and self._fn_accepts_kwarg(self.google.synthesize_timed, "audio_format"):
                    google_timed_kwargs["audio_format"] = ctx.audio_format
                timed = await self.google.synthesize_timed(**google_timed_kwargs)
                logger.info(
                    "tts_timed_ok provider=google fallback=1 reason=%s backup_reason=%s voice=%s session=- request_id=%s",
                    local_err.code,
                    backup_reason,
                    timed.resolved_voice_id,
                    get_request_id(),
                )
                return replace(
                    timed,
                    used_fallback_voice=True,
                    fallback_reason=backup_reason or local_err.code,
                )

        result = await self._run_tts_single_flight(sf_key, _execute)
        self._commit_session_voice_lock(pending_lock)
        return result

    async def _try_assemble_atomic_phonics_from_cache(
        self,
        *,
        steps: list[dict[str, Any]],
        voice_id: str,
        speed: float,
        ctx: VoicePolicyContext,
        cache_svc: TtsAudioCacheService | None,
        cache_target: ResolvedCacheTarget | None,
        background_tasks: Any = None,
    ) -> LocalPhonicsSpeech | None:
        if cache_svc is None or not steps:
            return None
        if voice_id.startswith("google_") or (
            voice_id not in CANONICAL_LOCAL_VOICE_IDS and not voice_id.startswith("local_")
        ):
            return None

        # Every clip in a book lesson must belong to the authorized version,
        # including the last word. Only standalone coaching uses the shared bank.
        unit_target = cache_target or ResolvedCacheTarget(
            scope="COACHING",
            owner_parent_id=None,
            book_id=None,
            page_id=None,
            page_revision_id=None,
            can_store_on_miss=False,
        )

        step_clips: list[tuple[dict[str, Any], CachedTtsHit]] = []
        for idx, step in enumerate(steps):
            raw_spoken = str(step.get("spoken_text") or "").strip()
            if not raw_spoken:
                return None
            unit_spoken = _resolve_phonics_step_unit_spoken(step)
            raw_lower = canonical_tts_text(raw_spoken).lower()

            candidate_keys: list[tuple[ResolvedCacheTarget, str]] = []
            if unit_spoken:
                unit_key = canonical_phonics_unit_key(unit_spoken)
                if unit_key:
                    candidate_keys.append((unit_target, unit_key))
            if raw_lower and raw_lower != unit_spoken:
                raw_unit_key = canonical_phonics_unit_key(raw_lower)
                if raw_unit_key:
                    candidate_keys.append((unit_target, raw_unit_key))

            is_word_step = str(step.get("id") or "").strip().lower() == "word" or (
                len(steps) > 1 and idx == len(steps) - 1
            )
            if is_word_step and cache_target is not None:
                word_canon = canonical_tts_text(raw_spoken)
                if word_canon:
                    candidate_keys.append((cache_target, word_canon))
                if raw_lower and raw_lower != word_canon:
                    candidate_keys.append((cache_target, raw_lower))

            hit: CachedTtsHit | None = None
            for target_for_step, lookup_key in candidate_keys:
                hit = await cache_svc.lookup_cached_audio(
                    target=target_for_step,
                    normalized_text=lookup_key,
                    voice_id=voice_id,
                    model_version=None,
                    preferred_model_version=LOCAL_TTS_MODEL_VERSION,
                    speed=speed,
                    accept=ctx.accept,
                    audio_format=ctx.audio_format,
                    require_word_timings=False,
                    background_tasks=background_tasks,
                )
                if hit is not None and hit.content:
                    break
            if hit is None or not hit.content:
                return None
            step_clips.append((step, hit))

        assembled = _assemble_atomic_phonics_clips(
            step_clips,
            accept=ctx.accept,
            audio_format=ctx.audio_format,
        )
        if assembled is None:
            return None
        audio_bytes, content_type, duration_seconds, timings = assembled
        return LocalPhonicsSpeech(
            audio=audio_bytes,
            content_type=content_type,
            duration_seconds=duration_seconds,
            step_timings=timings,
            resolved_voice_id=voice_id,
            region=self._voice_region(voice_id),
            model_version=LOCAL_TTS_MODEL_VERSION,
            provider="precomputed_cache",
            cache_hit=True,
            cache_scope=step_clips[0][1].scope,
            cached_speed=step_clips[0][1].cached_speed,
        )

    async def synthesize_phonics(
        self,
        *,
        steps: list[dict[str, Any]],
        requested_voice_id: str | None = None,
        speed: float = 1.0,
        policy: VoicePolicyContext | None = None,
        db: Any = None,
        background_tasks: Any = None,
    ) -> LocalPhonicsSpeech:
        ctx = policy or VoicePolicyContext()
        voice_id = (requested_voice_id or "").strip() or DEFAULT_LOCAL_VOICE_ID
        t0 = time.perf_counter()

        pending_lock = self._validate_session_voice_lock(ctx, voice_id)
        is_google_voice = voice_id.startswith("google_")
        if is_google_voice:
            self._validate_google_tts_allowed(ctx)

        phonics_key, _ = canonical_phonics_key(steps)
        cache_svc, cache_target = await self._resolve_cache_target(
            db, ctx, normalized_text=phonics_key
        )

        scope_key = self._speech_cache_partition(ctx, cache_target)
        sf_key = (
            "tts_phonics",
            id(self.local),
            id(self.google),
            voice_id,
            round(float(speed), 2),
            phonics_key,
            scope_key,
            ctx.audio_format or ctx.accept or "",
            ctx.provider_mode,
            bool(ctx.allow_google_tts),
            bool(ctx.session_id),
        )

        async def _execute() -> LocalPhonicsSpeech:
            if cache_svc is not None and cache_target is not None:
                hit = await cache_svc.lookup_cached_audio(
                    target=cache_target,
                    normalized_text=phonics_key,
                    voice_id=voice_id,
                    model_version=GOOGLE_TTS_MODEL_VERSION if is_google_voice else None,
                    preferred_model_version=None if is_google_voice else LOCAL_TTS_MODEL_VERSION,
                    speed=speed,
                    accept=ctx.accept,
                    audio_format=ctx.audio_format,
                    require_word_timings=True,
                    background_tasks=background_tasks,
                )
                # Bản đánh vần lưu sẵn chỉ dùng được khi số mốc khớp số bước. Nếu thiếu thời
                # lượng hợp lệ, lấy mốc kết thúc xa nhất.
                if (
                    hit is not None
                    and isinstance(hit.word_timings_json, list)
                    and len(hit.word_timings_json) == len(steps)
                ):
                    raw_dur = hit.duration_seconds
                    max_step_end = max(
                        (
                            float(item.get("end", 0.0))
                            for item in hit.word_timings_json
                            if isinstance(item, dict)
                        ),
                        default=0.0,
                    )
                    safe_dur = (
                        round(float(raw_dur), 3)
                        if raw_dur is not None and math.isfinite(float(raw_dur)) and float(raw_dur) > 0.0
                        else round(max_step_end, 3)
                    )
                    if safe_dur > 0.0:
                        timings: list[LocalPhonicsStepTiming] = []
                        prev_end = 0.0
                        for idx, item in enumerate(hit.word_timings_json):
                            start = round(
                                max(prev_end, min(safe_dur, float(item.get("start", 0.0)))),
                                3,
                            )
                            end = round(
                                max(start, min(safe_dur, float(item.get("end", start)))),
                                3,
                            )
                            timings.append(
                                LocalPhonicsStepTiming(
                                    id=str(item.get("id") or steps[idx]["id"]),
                                    index=int(item.get("index", idx)),
                                    start=start,
                                    end=end,
                                )
                            )
                            prev_end = end
                        logger.info(
                            "tts_phonics_ok provider=precomputed_cache scope=%s voice=%s steps=%d ms=%.1f session=%s request_id=%s",
                            hit.scope,
                            hit.resolved_voice_id,
                            len(steps),
                            (time.perf_counter() - t0) * 1000,
                            ctx.session_id or "-",
                            get_request_id(),
                        )
                        return LocalPhonicsSpeech(
                            audio=hit.content,
                            content_type=hit.content_type,
                            duration_seconds=safe_dur,
                            step_timings=timings,
                            resolved_voice_id=hit.resolved_voice_id,
                            region=self._voice_region(hit.resolved_voice_id),
                            model_version=hit.model_version,
                            provider="precomputed_cache",
                            cache_hit=True,
                            cache_scope=hit.scope,
                            cached_speed=hit.cached_speed,
                        )

            # Khi chưa có bản ghép phù hợp, thử ghép các âm đã lưu trước khi yêu cầu tạo lại
            # toàn bộ bài đánh vần.
            if not is_google_voice:
                assembled_speech = await self._try_assemble_atomic_phonics_from_cache(
                    steps=steps,
                    voice_id=voice_id,
                    speed=speed,
                    ctx=ctx,
                    cache_svc=cache_svc,
                    cache_target=cache_target,
                    background_tasks=background_tasks,
                )
                if assembled_speech is not None:
                    logger.info(
                        "tts_phonics_ok provider=precomputed_cache assembled=1 voice=%s steps=%d ms=%.1f session=%s request_id=%s",
                        voice_id,
                        len(steps),
                        (time.perf_counter() - t0) * 1000,
                        ctx.session_id or "-",
                        get_request_id(),
                    )
                    return assembled_speech

            if is_google_voice:
                speech = await self.google.synthesize_phonics(
                    steps=steps, voice_id=voice_id, speed=speed
                )
                if (
                    cache_svc is not None
                    and cache_target is not None
                    and cache_target.can_store_on_miss
                ):
                    await cache_svc.schedule_store_cached_audio(
                        background_tasks=background_tasks,
                        target=cache_target,
                        normalized_text=phonics_key,
                        voice_id=speech.resolved_voice_id,
                        model_version=speech.model_version or GOOGLE_TTS_MODEL_VERSION,
                        speed=speed,
                        audio_bytes=speech.audio,
                        source_content_type=speech.content_type,
                        duration_seconds=speech.duration_seconds,
                        word_timings_json=[
                            {
                                "id": s.id,
                                "index": s.index,
                                "start": s.start,
                                "end": s.end,
                            }
                            for s in speech.step_timings
                        ],
                    )
                logger.info(
                    "tts_phonics_ok provider=google voice=%s steps=%d ms=%.1f session=%s request_id=%s",
                    speech.resolved_voice_id,
                    len(steps),
                    (time.perf_counter() - t0) * 1000,
                    ctx.session_id or "-",
                    get_request_id(),
                )
                return speech

            try:
                speech = await _call_local_with_busy_retry(
                    lambda: self.local.synthesize_phonics(
                        steps=steps,
                        voice_id=voice_id,
                        speed=speed,
                        **self._local_audio_kwargs(ctx, self.local.synthesize_phonics, scope_key),
                    )
                )
                if (
                    cache_svc is not None
                    and cache_target is not None
                    and cache_target.can_store_on_miss
                ):
                    await cache_svc.schedule_store_cached_audio(
                        background_tasks=background_tasks,
                        target=cache_target,
                        normalized_text=phonics_key,
                        voice_id=speech.resolved_voice_id,
                        model_version=speech.model_version or LOCAL_TTS_MODEL_VERSION,
                        speed=speed,
                        audio_bytes=speech.audio,
                        source_content_type=speech.content_type,
                        duration_seconds=speech.duration_seconds,
                        word_timings_json=[
                            {
                                "id": s.id,
                                "index": s.index,
                                "start": s.start,
                                "end": s.end,
                            }
                            for s in speech.step_timings
                        ],
                    )
                logger.info(
                    "tts_phonics_ok provider=local voice=%s steps=%d ms=%.1f session=%s request_id=%s",
                    speech.resolved_voice_id,
                    len(steps),
                    (time.perf_counter() - t0) * 1000,
                    ctx.session_id or "-",
                    get_request_id(),
                )
                return speech
            except LocalVoiceTechnicalError as local_err:
                el_voice_id = self._resolve_elevenlabs_tts_voice(ctx, voice_id)
                if el_voice_id:
                    t_el = time.perf_counter()
                    _el_region, el_expected_gender = _resolve_local_voice_region_gender(
                        voice_id,
                        explicit_gender=ctx.requested_gender,
                    )
                    req_gender = el_expected_gender
                    el_phonics_kwargs: dict[str, Any] = {
                        "steps": steps,
                        "requested_voice_id": el_voice_id,
                        "speed": speed,
                    }
                    if self._fn_accepts_kwarg(self.elevenlabs.synthesize_phonics, "expected_gender"):
                        el_phonics_kwargs["expected_gender"] = el_expected_gender
                    if self._fn_accepts_kwarg(self.elevenlabs.synthesize_phonics, "region"):
                        el_phonics_kwargs["region"] = self._voice_region(voice_id)
                    if self._fn_accepts_kwarg(
                        self.elevenlabs.synthesize_phonics, "allow_default_fallback"
                    ):
                        el_phonics_kwargs["allow_default_fallback"] = False
                    try:
                        el_phonics = await self.elevenlabs.synthesize_phonics(**el_phonics_kwargs)
                    except VoiceProviderError as el_err:
                        self._mark_elevenlabs_cooldown("tts", el_err)
                        if not self._can_fallback_unlocked_tts(ctx, local_error_code=local_err.code):
                            raise
                        logger.warning(
                            "tts_phonics_elevenlabs_fail_falling_back_to_google code=%s voice=%s session=%s request_id=%s",
                            getattr(el_err, "code", "SPEECH_UNAVAILABLE"),
                            voice_id,
                            ctx.session_id or "-",
                            get_request_id(),
                        )
                    else:
                        el_phonics = replace(el_phonics, region=self._voice_region(voice_id))
                        # NEVER store ElevenLabs fallback audio under a `local_*` voice_id.
                        logger.info(
                            "tts_phonics_ok provider=elevenlabs reason=%s voice=%s steps=%d ms=%.1f session=%s request_id=%s",
                            local_err.code,
                            el_phonics.resolved_voice_id,
                            len(steps),
                            (time.perf_counter() - t_el) * 1000,
                            ctx.session_id or "-",
                            get_request_id(),
                        )
                        return el_phonics
                if not self._can_fallback_unlocked_tts(ctx, local_error_code=local_err.code):
                    logger.warning(
                        "tts_phonics_fail provider=local reason=%s voice=%s ms=%.1f session=%s request_id=%s",
                        local_err.code,
                        voice_id,
                        (time.perf_counter() - t0) * 1000,
                        ctx.session_id or "-",
                        get_request_id(),
                    )
                    raise
                backup_voice_id, backup_reason = _map_local_voice_to_google_backup_with_reason(voice_id)
                phonics = await self.google.synthesize_phonics(
                    steps=steps, voice_id=backup_voice_id, speed=speed
                )
                logger.info(
                    "tts_phonics_ok provider=google fallback=1 reason=%s backup_reason=%s voice=%s session=- request_id=%s",
                    local_err.code,
                    backup_reason,
                    phonics.resolved_voice_id,
                    get_request_id(),
                )
                return replace(
                    phonics,
                    used_fallback_voice=True,
                    fallback_reason=backup_reason or local_err.code,
                )

        result = await self._run_tts_single_flight(sf_key, _execute)
        self._commit_session_voice_lock(pending_lock)
        return result

    async def transcribe(
        self,
        *,
        audio: bytes,
        filename: str,
        content_type: str,
        language_code: str | None = "vi",
        keyterms: list[str] | None = None,
        actor_id: UUID | None = None,
        policy: VoicePolicyContext | None = None,
    ) -> LocalTranscription:
        ctx = policy or VoicePolicyContext()
        now = time.monotonic()
        _prune_turn_cache(now)

        dedup_key: tuple[str, str, str, str] | None = None
        # Gom các lần gửi lại theo tài khoản, phiên, trang và lượt nghe. Có kết quả thì trả lại,
        # đang chấm thì cùng chờ một lần xử lý.
        if ctx.session_id and ctx.turn_id:
            dedup_key = (
                str(actor_id or "-"),
                ctx.session_id.strip()[:80],
                (ctx.page_id or "-").strip()[:80],
                ctx.turn_id.strip()[:80],
            )
            cached = _turn_results.get(dedup_key)
            if cached is not None:
                _turn_results.move_to_end(dedup_key)
                return cached[1]
            existing_fut = _turn_inflight.get(dedup_key)
            if existing_fut is not None:
                return await asyncio.shield(existing_fut)

        loop = asyncio.get_running_loop()
        fut: asyncio.Future[LocalTranscription] | None = None
        if dedup_key is not None:
            fut = loop.create_future()
            _turn_inflight[dedup_key] = fut

        try:
            result = await self._transcribe_once(
                audio=audio,
                filename=filename,
                content_type=content_type,
                language_code=language_code,
                keyterms=keyterms,
                ctx=ctx,
            )
            # Không giữ kết quả của lượt đã bị thay thế để lần đọc sau không nhận nhầm lời cũ.
            if dedup_key is not None and not getattr(result, "superseded", False):
                _turn_results[dedup_key] = (time.monotonic(), result)
            if fut is not None and not fut.done():
                fut.set_result(result)
            return result
        except BaseException as exc:
            if fut is not None and not fut.done():
                if isinstance(exc, asyncio.CancelledError):
                    fut.cancel()
                else:
                    fut.set_exception(exc)
                    _ = fut.exception()
            raise
        finally:
            if dedup_key is not None and _turn_inflight.get(dedup_key) is fut:
                _turn_inflight.pop(dedup_key, None)

    async def _transcribe_once(
        self,
        *,
        audio: bytes,
        filename: str,
        content_type: str,
        language_code: str | None,
        keyterms: list[str] | None,
        ctx: VoicePolicyContext,
    ) -> LocalTranscription:
        t0 = time.perf_counter()
        expanded_keyterms = (
            build_contrastive_vietnamese_keyterms(keyterms) or None
            if keyterms
            else None
        )
        try:
            local_kwargs: dict[str, Any] = {
                "audio": audio,
                "filename": filename,
                "content_type": content_type,
                "language_code": language_code,
                "source": ctx.source,
                "session_id": ctx.session_id,
                "turn_id": ctx.turn_id,
            }
            if expanded_keyterms is not None:
                local_kwargs["keyterms"] = expanded_keyterms
            res = await _call_local_with_busy_retry(
                lambda: self.local.transcribe(**local_kwargs)
            )
            logger.info(
                "stt_ok provider=local fallback=0 ms=%.1f session=%s page=%s turn=%s request_id=%s",
                (time.perf_counter() - t0) * 1000,
                ctx.session_id or "-",
                ctx.page_id or "-",
                ctx.turn_id or "-",
                get_request_id(),
            )
            return res
        except LocalVoiceTechnicalError as local_err:
            can_fallback = (
                ctx.provider_mode == "local_with_google_fallback"
                and ctx.allow_google_stt
                and self.google.is_stt_configured()
                and not self.google.is_stt_in_cooldown()
            )
            if self._can_use_elevenlabs_stt(ctx):
                t_el = time.perf_counter()
                try:
                    el_kwargs: dict[str, Any] = {
                        "audio": audio,
                        "filename": filename,
                        "content_type": content_type,
                        "language_code": language_code or "vi",
                        "keyterms": keyterms,
                    }
                    try:
                        el_sig = inspect.signature(self.elevenlabs.transcribe)
                        if "max_retries" in el_sig.parameters or any(
                            p.kind == inspect.Parameter.VAR_KEYWORD
                            for p in el_sig.parameters.values()
                        ):
                            el_kwargs["max_retries"] = 0
                    except (TypeError, ValueError):
                        pass
                    el_res = await self.elevenlabs.transcribe(**el_kwargs)
                except VoiceProviderError as el_err:
                    self._mark_elevenlabs_cooldown("stt", el_err)
                    if not can_fallback:
                        raise
                    logger.warning(
                        "stt_elevenlabs_fail_falling_back_to_google code=%s session=%s page=%s turn=%s request_id=%s",
                        getattr(el_err, "code", "SPEECH_UNAVAILABLE"),
                        ctx.session_id or "-",
                        ctx.page_id or "-",
                        ctx.turn_id or "-",
                        get_request_id(),
                    )
                else:
                    logger.info(
                        "stt_ok provider=elevenlabs fallback=1 reason=%s ms=%.1f session=%s page=%s turn=%s request_id=%s",
                        local_err.code,
                        (time.perf_counter() - t_el) * 1000,
                        ctx.session_id or "-",
                        ctx.page_id or "-",
                        ctx.turn_id or "-",
                        get_request_id(),
                    )
                    return LocalTranscription(
                        text=el_res.text,
                        language_code=el_res.language_code or "vi",
                        language_probability=el_res.language_probability,
                        words=el_res.words,
                        provider="elevenlabs",
                        model_version="scribe_v2",
                        fallback_used=True,
                        fallback_reason=local_err.code,
                    )
            if not can_fallback:
                logger.warning(
                    "stt_fail provider=local fallback=0 reason=%s mode=%s allow_google=%s request_id=%s",
                    local_err.code,
                    ctx.provider_mode,
                    ctx.allow_google_stt,
                    get_request_id(),
                )
                raise VoiceProviderError(
                    status_code=503, code=local_err.code
                ) from None

            t_google = time.perf_counter()
            google_res = await self.google.transcribe(
                audio=audio,
                filename=filename,
                content_type=content_type,
                language_code=language_code,
                keyterms=expanded_keyterms,
                fallback_reason=local_err.code,
            )
            logger.info(
                "stt_ok provider=google fallback=1 reason=%s ms=%.1f session=%s page=%s turn=%s request_id=%s",
                local_err.code,
                (time.perf_counter() - t_google) * 1000,
                ctx.session_id or "-",
                ctx.page_id or "-",
                ctx.turn_id or "-",
                get_request_id(),
            )
            return google_res
