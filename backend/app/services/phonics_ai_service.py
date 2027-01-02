"""Use an optional syllable selection to construct a local, source-bound spelling lesson."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
import unicodedata
import weakref
from collections import OrderedDict
from typing import Any

import httpx

from app.services.vietnamese_phonics import (
    CODA_SPOKEN,
    ONSET_SPOKEN,
    build_vietnamese_phonics_steps,
    can_read_whole_word,
    decompose_vietnamese_syllable,
    has_ambiguous_phonics_notation,
    phonics_rhyme,
)
from app.schemas.voice import (
    PhonicsAnalyzeOnsetRead,
    PhonicsAnalyzeResponse,
    PhonicsAnalyzeRhymeRead,
    PhonicsAnalyzeStepRead,
    PhonicsAnalyzeToneRead,
)
from app.services.cloud_ai_defaults import (
    DEFAULT_GEMINI_FALLBACK_MODEL,
    DEFAULT_GEMINI_PRIMARY_MODEL,
    DEFAULT_GROQ_TEXT_MODEL,
    build_gemini_model_chain,
    build_groq_model_chain,
    extract_gemini_text,
    gemini_thinking_config,
    is_model_in_cooldown,
    read_model_env,
    read_secret_env,
    record_cloud_ai_outcome,
    strip_think_tags,
)

logger = logging.getLogger("viread.phonics_ai")

_GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta"
_GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions"
_DEFAULT_GEMINI_MODEL = DEFAULT_GEMINI_PRIMARY_MODEL
_DEFAULT_GEMINI_FALLBACK_MODEL = DEFAULT_GEMINI_FALLBACK_MODEL
_DEFAULT_GROQ_MODEL = DEFAULT_GROQ_TEXT_MODEL
_CACHE_MAX_ENTRIES = 512

_TONE_LABELS: dict[str, tuple[str, str | None]] = {
    "ngang": ("thanh ngang", None),
    "sac": ("dấu sắc", "sắc"),
    "huyen": ("dấu huyền", "huyền"),
    "hoi": ("dấu hỏi", "hỏi"),
    "nga": ("dấu ngã", "ngã"),
    "nang": ("dấu nặng", "nặng"),
}

_OUTER_PUNCT_RE = re.compile(r"^[^\w]+|[^\w]+$", re.UNICODE)
_HAS_LETTER_RE = re.compile(r"[^\W\d_]", re.UNICODE)
_HAS_DIGIT_RE = re.compile(r"\d")

_SYSTEM_PROMPT = """Chọn đúng một tiếng có trong cụm từ tiếng Việt cần luyện.
Chỉ trả JSON với supported, focus_syllable, focus_syllable_index (đếm từ 0)
và tone_key (ngang, sac, huyen, hoi, nga, nang). Giữ nguyên dấu của tiếng.
Không viết bài giảng hay các bước đánh vần. Nếu chưa chắc, trả {"supported": false}."""

_RESPONSE_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "supported": {"type": "boolean"},
        "focus_syllable": {"type": "string"},
        "focus_syllable_index": {"type": "integer", "minimum": 0},
        "tone_key": {"type": "string", "enum": list(_TONE_LABELS)},
    },
    "required": ["supported"],
}

_cache: OrderedDict[tuple[str, str], PhonicsAnalyzeResponse] = OrderedDict()
_ORIGINAL_ASYNC_CLIENT = httpx.AsyncClient
_LOOP_CLIENTS: weakref.WeakKeyDictionary[
    asyncio.AbstractEventLoop, httpx.AsyncClient
] = weakref.WeakKeyDictionary()
_DEFAULT_PHONICS_CANDIDATE_TIMEOUT_SECONDS = 4.5
_DEFAULT_PHONICS_OVERALL_TIMEOUT_SECONDS = 9.0


def _get_pooled_client() -> httpx.AsyncClient | None:
    """Return a per-event-loop pooled HTTP client unless httpx.AsyncClient was patched."""
    if httpx.AsyncClient is not _ORIGINAL_ASYNC_CLIENT:
        return None
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return None
    client = _LOOP_CLIENTS.get(loop)
    if client is not None and not getattr(client, "is_closed", False):
        return client
    client = _ORIGINAL_ASYNC_CLIENT(
        trust_env=False,
        follow_redirects=False,
        limits=httpx.Limits(
            max_connections=16,
            max_keepalive_connections=8,
            keepalive_expiry=30.0,
        ),
    )
    _LOOP_CLIENTS[loop] = client
    return client


def clear_phonics_ai_cache() -> None:
    """Clear in-memory AI phonics analysis cache (used by tests)."""
    _cache.clear()



def _clean_phrase(raw: str) -> str:
    nfc = unicodedata.normalize("NFC", raw or "").strip()
    return _OUTER_PUNCT_RE.sub("", nfc).strip()


def _unsupported_response(raw_text: str, clean: str, *, can_play: bool = True) -> PhonicsAnalyzeResponse:
    return PhonicsAnalyzeResponse(
        supported=False,
        source="none",
        raw_text=raw_text,
        clean_phrase=clean,
        message="Chưa có mẫu đánh vần",
        can_play_whole_word=can_play and bool(clean) and can_read_whole_word(raw_text),
    )


def _decode_json_text(text: str) -> dict[str, Any] | None:
    cleaned = strip_think_tags(text or "")
    if not cleaned:
        return None
    try:
        parsed = json.loads(cleaned)
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


def _validate_ai_payload(
    raw_payload: dict[str, Any],
    *,
    raw_text: str,
    clean_phrase: str,
) -> PhonicsAnalyzeResponse | None:
    if raw_payload.get("supported") is False:
        return _unsupported_response(raw_text, clean_phrase)
    if raw_payload.get("supported") is not True or _clean_phrase(raw_text) != clean_phrase:
        return None
    focus = raw_payload.get("focus_syllable")
    if not isinstance(focus, str):
        return None
    focus = unicodedata.normalize("NFC", focus.strip()).lower()
    matches = list(re.finditer(r"[^\W\d_]+", clean_phrase))
    positions = [i for i, match in enumerate(matches) if match.group().lower() == focus]
    index = raw_payload.get("focus_syllable_index")
    if index is None and len(positions) == 1:
        index = positions[0]
    if type(index) is not int or index not in positions:
        return None

    # A provider may select an occurrence. It may never write text, phonemes,
    # display labels, timing or instructions for the child.
    parts = decompose_vietnamese_syllable(focus)
    if parts is None or raw_payload.get("tone_key") != parts.tone:
        return None
    steps = build_vietnamese_phonics_steps(raw_text, focus_syllable_index=index)
    if len(steps) < 2:
        return None
    rhyme, nucleus, coda, spoken = phonics_rhyme(parts)
    onset = parts.onset
    onset_length = len(onset)
    if onset in {"gi", "qu"} and (len(focus) == 2 or rhyme != parts.rhyme):
        onset_length = 1
    label, tone_spoken = _TONE_LABELS[parts.tone]
    selected = matches[index]
    highlights = {
        "rhyme_build": "rhyme",
        "onset_blend": "onset_and_rhyme",
        "tone_blend": "tone_and_syllable",
        "whole_syllable": "whole_syllable",
        "context_phrase": "context",
    }
    safe_steps = []
    for order, step in enumerate(steps):
        kind = step["id"]
        text = step["spoken_text"]
        display = text.rstrip(".").replace(", ", " · ")
        if kind == "rhyme_build":
            letters = [*nucleus, *([CODA_SPOKEN.get(coda, coda)] if coda else [])]
            display = " · ".join(letters) + " → " + spoken
        elif kind == "context_phrase":
            display = clean_phrase
        safe_steps.append(PhonicsAnalyzeStepRead(
            id=kind,
            index=order,
            kind=kind,
            display_text=display,
            spoken_text=text,
            highlight_part=highlights[kind],
            highlight_start=onset_length if kind == "rhyme_build" else 0,
            highlight_end=len(clean_phrase) if kind == "context_phrase" else len(focus),
            pause_after_ms=step["pause_after_ms"],
        ))
    return PhonicsAnalyzeResponse(
        supported=True,
        source="ai",
        raw_text=raw_text,
        clean_phrase=clean_phrase,
        syllables=[m.group() for m in matches],
        focus_syllable_index=index,
        focus_syllable=focus,
        focus_range_start=selected.start(),
        focus_range_end=selected.end(),
        onset=PhonicsAnalyzeOnsetRead(written=onset, spoken=ONSET_SPOKEN[onset]) if onset else None,
        rhyme=PhonicsAnalyzeRhymeRead(
            written=focus[onset_length:],
            untoned=rhyme,
            nucleus=nucleus,
            coda=coda,
            spoken=spoken,
        ),
        tone=PhonicsAnalyzeToneRead(key=parts.tone, label=label, spoken=tone_spoken),
        steps=safe_steps,
        message="",
        can_play_whole_word=True,
    )


def _phonics_http_error_code(status_code: int) -> str:
    if status_code in {401, 403}:
        return "PROVIDER_AUTHENTICATION"
    if status_code == 429:
        return "PROVIDER_QUOTA"
    if status_code == 404:
        return "MODEL_UNAVAILABLE"
    if status_code >= 500:
        return "PROVIDER_UNAVAILABLE"
    return "PROVIDER_REJECTED"


async def _call_gemini_phonics(
    *,
    clean_phrase: str,
    context_phrase: str | None,
    api_key: str,
    model: str,
    timeout_seconds: float,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any] | None:
    prompt_lines = [f'Từ cần phân tích đánh vần lớp 1: "{clean_phrase}"']
    if context_phrase:
        prompt_lines.append(f'Ngữ cảnh câu chứa từ: "{context_phrase}"')
    prompt_lines.append("Hãy trả về JSON đúng schema quy định.")

    generation_config: dict[str, Any] = {
        "temperature": 0.1,
        "responseMimeType": "application/json",
        "responseJsonSchema": _RESPONSE_SCHEMA,
    }
    thinking_cfg = gemini_thinking_config(model)
    if thinking_cfg is not None:
        generation_config["thinkingConfig"] = thinking_cfg

    payload = {
        "systemInstruction": {"parts": [{"text": _SYSTEM_PROMPT}]},
        "contents": [{"role": "user", "parts": [{"text": "\n".join(prompt_lines)}]}],
        "generationConfig": generation_config,
    }
    req_timeout = httpx.Timeout(timeout_seconds, connect=min(3.0, timeout_seconds))
    try:
        pooled = _get_pooled_client() if transport is None else None
        if pooled is not None:
            response = await pooled.post(
                f"{_GEMINI_API_BASE}/models/{model}:generateContent",
                headers={"x-goog-api-key": api_key},
                json=payload,
                timeout=req_timeout,
            )
            if response.status_code == 400 and thinking_cfg is not None:
                generation_config.pop("thinkingConfig", None)
                response = await pooled.post(
                    f"{_GEMINI_API_BASE}/models/{model}:generateContent",
                    headers={"x-goog-api-key": api_key},
                    json=payload,
                    timeout=req_timeout,
                )
        else:
            async with httpx.AsyncClient(
                timeout=req_timeout,
                trust_env=False,
                follow_redirects=False,
                transport=transport,
            ) as client:
                response = await client.post(
                    f"{_GEMINI_API_BASE}/models/{model}:generateContent",
                    headers={"x-goog-api-key": api_key},
                    json=payload,
                )
                if response.status_code == 400 and thinking_cfg is not None:
                    generation_config.pop("thinkingConfig", None)
                    response = await client.post(
                        f"{_GEMINI_API_BASE}/models/{model}:generateContent",
                        headers={"x-goog-api-key": api_key},
                        json=payload,
                    )
    except httpx.TimeoutException:
        logger.warning("phonics_ai_gemini_timeout model=%s", model)
        if transport is None:
            record_cloud_ai_outcome(
                "phonics_ai", "gemini", model, ok=False, error_code="PROVIDER_TIMEOUT", http_status=504
            )
        return None
    except httpx.RequestError as exc:
        logger.warning("phonics_ai_gemini_network_error model=%s type=%s", model, type(exc).__name__)
        if transport is None:
            record_cloud_ai_outcome(
                "phonics_ai", "gemini", model, ok=False, error_code="PROVIDER_NETWORK", http_status=503
            )
        return None
    if response.status_code != 200:
        err_code = _phonics_http_error_code(response.status_code)
        logger.warning(
            "phonics_ai_gemini_http_error model=%s status=%s code=%s",
            model,
            response.status_code,
            err_code,
        )
        if transport is None:
            record_cloud_ai_outcome(
                "phonics_ai",
                "gemini",
                model,
                ok=False,
                error_code=err_code,
                http_status=response.status_code,
            )
        return None
    try:
        data = response.json()
        text = extract_gemini_text(data)
    except (ValueError, KeyError, IndexError, TypeError):
        text = None
    decoded = _decode_json_text(text) if isinstance(text, str) else None
    if transport is None:
        record_cloud_ai_outcome(
            "phonics_ai",
            "gemini",
            model,
            ok=decoded is not None,
            error_code=None if decoded is not None else "INVALID_CONTENT",
            http_status=response.status_code,
        )
    if decoded is None:
        logger.warning("phonics_ai_gemini_invalid_json model=%s", model)
    return decoded


async def _call_groq_phonics(
    *,
    clean_phrase: str,
    context_phrase: str | None,
    api_key: str,
    model: str,
    timeout_seconds: float,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any] | None:
    schema_hint = json.dumps(_RESPONSE_SCHEMA, ensure_ascii=False)
    prompt_lines = [f'Từ cần phân tích đánh vần lớp 1: "{clean_phrase}"']
    if context_phrase:
        prompt_lines.append(f'Ngữ cảnh câu chứa từ: "{context_phrase}"')
    payload = {
        "model": model,
        "temperature": 0.1,
        "response_format": {"type": "json_object"},
        "messages": [
            {
                "role": "system",
                "content": f"{_SYSTEM_PROMPT}\n\nJSON schema phải tuân theo:\n{schema_hint}",
            },
            {"role": "user", "content": "\n".join(prompt_lines)},
        ],
    }
    req_timeout = httpx.Timeout(timeout_seconds, connect=min(3.0, timeout_seconds))
    try:
        pooled = _get_pooled_client() if transport is None else None
        if pooled is not None:
            response = await pooled.post(
                _GROQ_CHAT_URL,
                headers={"Authorization": f"Bearer {api_key}"},
                json=payload,
                timeout=req_timeout,
            )
        else:
            async with httpx.AsyncClient(
                timeout=req_timeout,
                trust_env=False,
                follow_redirects=False,
                transport=transport,
            ) as client:
                response = await client.post(
                    _GROQ_CHAT_URL,
                    headers={"Authorization": f"Bearer {api_key}"},
                    json=payload,
                )
    except httpx.TimeoutException:
        logger.warning("phonics_ai_groq_timeout model=%s", model)
        if transport is None:
            record_cloud_ai_outcome(
                "phonics_ai", "groq", model, ok=False, error_code="PROVIDER_TIMEOUT", http_status=504
            )
        return None
    except httpx.RequestError as exc:
        logger.warning("phonics_ai_groq_network_error model=%s type=%s", model, type(exc).__name__)
        if transport is None:
            record_cloud_ai_outcome(
                "phonics_ai", "groq", model, ok=False, error_code="PROVIDER_NETWORK", http_status=503
            )
        return None
    if response.status_code != 200:
        err_code = _phonics_http_error_code(response.status_code)
        logger.warning(
            "phonics_ai_groq_http_error model=%s status=%s code=%s",
            model,
            response.status_code,
            err_code,
        )
        if transport is None:
            record_cloud_ai_outcome(
                "phonics_ai",
                "groq",
                model,
                ok=False,
                error_code=err_code,
                http_status=response.status_code,
            )
        return None
    try:
        data = response.json()
        text = data["choices"][0]["message"]["content"]
    except (ValueError, KeyError, IndexError, TypeError):
        text = None
    decoded = _decode_json_text(text) if isinstance(text, str) else None
    if transport is None:
        record_cloud_ai_outcome(
            "phonics_ai",
            "groq",
            model,
            ok=decoded is not None,
            error_code=None if decoded is not None else "INVALID_CONTENT",
            http_status=response.status_code,
        )
    if decoded is None:
        logger.warning("phonics_ai_groq_invalid_json model=%s", model)
    return decoded


async def analyze_phonics_with_ai(
    text: str,
    *,
    context_phrase: str | None = None,
    timeout_seconds: float = _DEFAULT_PHONICS_CANDIDATE_TIMEOUT_SECONDS,
    overall_timeout_seconds: float = _DEFAULT_PHONICS_OVERALL_TIMEOUT_SECONDS,
    transport: httpx.AsyncBaseTransport | None = None,
) -> PhonicsAnalyzeResponse:
    """Analyze a word/phrase using AI to produce validated Grade-1 Vietnamese phonics."""
    raw_nfc = unicodedata.normalize("NFC", text or "").strip()
    clean = _clean_phrase(raw_nfc)
    if has_ambiguous_phonics_notation(raw_nfc):
        return _unsupported_response(raw_nfc, clean, can_play=False)
    if not clean or not _HAS_LETTER_RE.search(clean) or _HAS_DIGIT_RE.search(clean):
        return _unsupported_response(raw_nfc, clean, can_play=bool(clean))
    if not build_vietnamese_phonics_steps(raw_nfc):
        # Never infer a pronunciation from a provider's free-form response.
        return _unsupported_response(raw_nfc, clean, can_play=True)

    ctx_clean = unicodedata.normalize("NFC", context_phrase or "").strip()[:160] or None
    cache_key = (clean.lower(), (ctx_clean or "").lower())
    cached = _cache.get(cache_key)
    if cached is not None:
        _cache.move_to_end(cache_key)
        if cached.raw_text == raw_nfc:
            return cached
        # Case-insensitive reuse must not return a previous heading or its ranges.
        return _validate_ai_payload(
            {
                "supported": cached.supported,
                "focus_syllable_index": cached.focus_syllable_index,
                "focus_syllable": cached.focus_syllable,
                "tone_key": cached.tone.key if cached.tone else None,
            },
            raw_text=raw_nfc,
            clean_phrase=clean,
        ) or _unsupported_response(raw_nfc, clean, can_play=False)

    gemini_key = read_secret_env("GEMINI_API_KEY")
    gemini_model = read_model_env(
        "GEMINI_PHONICS_MODEL",
        "GEMINI_MODEL",
        "GEMINI_PRIMARY_MODEL",
        "GEMINI_OCR_PRIMARY_MODEL",
        default=_DEFAULT_GEMINI_MODEL,
    )
    gemini_fallback = read_model_env(
        "GEMINI_PHONICS_FALLBACK_MODEL",
        "GEMINI_FALLBACK_MODEL",
        "GEMINI_OCR_FALLBACK_MODEL",
        default=_DEFAULT_GEMINI_FALLBACK_MODEL,
    )
    groq_key = read_secret_env("GROQ_API_KEY")
    groq_model = read_model_env(
        "GROQ_PHONICS_MODEL",
        "GROQ_PRIMARY_MODEL",
        "GROQ_OCR_MODEL",
        default=_DEFAULT_GROQ_MODEL,
    )

    candidate_timeout = max(0.5, float(timeout_seconds))
    deadline = time.monotonic() + max(0.5, float(overall_timeout_seconds))

    raw_ai: dict[str, Any] | None = None
    # Các lần thử dùng chung thời hạn. Nếu nguồn đầu chưa trả dữ liệu, nguồn kế tiếp chỉ còn
    # phần thời gian chưa dùng.
    if gemini_key:
        gemini_chain = list(build_gemini_model_chain(gemini_model, gemini_fallback))
        if transport is None:
            non_cooled = [m for m in gemini_chain if not is_model_in_cooldown("gemini", m)]
            if non_cooled:
                gemini_chain = non_cooled
        for candidate_model in gemini_chain:
            remaining = deadline - time.monotonic()
            if remaining <= 0.2:
                logger.warning("phonics_ai_deadline_exceeded stage=gemini")
                break
            raw_ai = await _call_gemini_phonics(
                clean_phrase=clean,
                context_phrase=ctx_clean,
                api_key=gemini_key,
                model=candidate_model,
                timeout_seconds=min(candidate_timeout, remaining),
                transport=transport,
            )
            if raw_ai is not None:
                break

    if raw_ai is None and groq_key:
        groq_chain = list(build_groq_model_chain(groq_model, multimodal=False))
        if transport is None:
            non_cooled = [m for m in groq_chain if not is_model_in_cooldown("groq", m)]
            if non_cooled:
                groq_chain = non_cooled
        for candidate_model in groq_chain:
            remaining = deadline - time.monotonic()
            if remaining <= 0.2:
                logger.warning("phonics_ai_deadline_exceeded stage=groq")
                break
            raw_ai = await _call_groq_phonics(
                clean_phrase=clean,
                context_phrase=ctx_clean,
                api_key=groq_key,
                model=candidate_model,
                timeout_seconds=min(candidate_timeout, remaining),
                transport=transport,
            )
            if raw_ai is not None:
                break

    if raw_ai is None:
        return _unsupported_response(raw_nfc, clean, can_play=True)

    # Kiểm tra lại các bước với chính cụm bé đang học trước
    # khi lưu tạm. Nếu không khớp, vẫn cho nghe cách đọc.
    validated = _validate_ai_payload(raw_ai, raw_text=raw_nfc, clean_phrase=clean)
    if validated is None:
        return _unsupported_response(raw_nfc, clean, can_play=True)

    _cache[cache_key] = validated
    _cache.move_to_end(cache_key)
    while len(_cache) > _CACHE_MAX_ENTRIES:
        _cache.popitem(last=False)
    logger.info(
        "phonics_ai_analyzed supported=%s steps=%d",
        validated.supported,
        len(validated.steps),
    )
    return validated
