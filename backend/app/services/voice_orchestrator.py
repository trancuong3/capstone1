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
import logging
import os
import time
from collections import OrderedDict
from dataclasses import dataclass, replace
from typing import Any, Literal
from uuid import UUID

from app.providers.elevenlabs_voice_provider import VoiceProviderError
from app.providers.google_voice_provider import GoogleCloudVoiceProvider
from app.providers.local_voice_provider import (
    DEFAULT_LOCAL_VOICE_ID,
    STATIC_LOCAL_VOICES,
    LocalPhonicsSpeech,
    LocalSynthesizedAudio,
    LocalTimedSpeech,
    LocalTranscription,
    LocalVoiceProvider,
    LocalVoiceTechnicalError,
    resolve_local_stt_mode,
    resolve_local_tts_precision,
)

logger = logging.getLogger("viread.voice_orchestrator")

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


_TURN_CACHE_MAX = 512
_TURN_CACHE_TTL_SECONDS = 120.0
_turn_results: "OrderedDict[tuple[str, str, str, str], tuple[float, LocalTranscription]]" = (
    OrderedDict()
)
_turn_inflight: dict[tuple[str, str, str, str], asyncio.Future[LocalTranscription]] = {}


def clear_voice_orchestrator_caches() -> None:
    _turn_results.clear()
    _turn_inflight.clear()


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


def _map_local_voice_to_google_backup(voice_id: str) -> str:
    region = "north"
    gender = "female"
    for item in STATIC_LOCAL_VOICES:
        if item.get("voice_id") == voice_id:
            region = str(item.get("region") or "north")
            gender = str(item.get("gender") or "female")
            break
    else:
        lower = voice_id.lower()
        if "south" in lower or "nam" in lower:
            region = "south"
        elif "central" in lower or "trung" in lower:
            region = "central"
        if any(
            marker in lower
            for marker in ("thien_minh", "quang_son", "thai_son", "_male")
        ):
            gender = "male"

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


class VoiceOrchestrator:
    def __init__(
        self,
        *,
        local_provider: LocalVoiceProvider | None = None,
        google_provider: GoogleCloudVoiceProvider | None = None,
    ) -> None:
        self.local = local_provider or LocalVoiceProvider()
        self.google = google_provider or GoogleCloudVoiceProvider()

    async def get_status(self) -> dict[str, Any]:
        local_health = await self.local.get_health()
        return {
            "default_mode": "local_only",
            "default_voice_id": DEFAULT_LOCAL_VOICE_ID,
            "local": {
                "available": bool(local_health.get("available")),
                "stt_ready": bool(local_health.get("stt_ready")),
                "tts_ready": bool(local_health.get("tts_ready")),
                "stt_model_version": local_health.get("stt_model_version"),
                "stt_mode": local_health.get("stt_mode") or resolve_local_stt_mode(),
                "tts_model_version": local_health.get("tts_model_version"),
                "tts_precision": local_health.get("tts_precision")
                or resolve_local_tts_precision(),
                "active_voices": local_health.get("active_voices")
                or [v["voice_id"] for v in STATIC_LOCAL_VOICES],
            },
            "google": {
                "stt_configured": self.google.is_stt_configured(),
                "tts_configured": self.google.is_tts_configured(),
                "stt_cooldown": self.google.is_stt_in_cooldown(),
                "tts_cooldown": self.google.is_tts_in_cooldown(),
            },
        }

    async def probe_tts(self) -> tuple[str, str]:
        """Probe Local-First TTS readiness (with Google backup awareness) without spending quota."""
        local_health = await self.local.get_health()
        if bool(local_health.get("available")) and bool(local_health.get("tts_ready")):
            voices = local_health.get("active_voices") or STATIC_LOCAL_VOICES
            precision = local_health.get("tts_precision") or resolve_local_tts_precision()
            return (
                "HEALTHY",
                f"Local TTS cục bộ sẵn sàng ({len(voices)} giọng, {precision}).",
            )
        if self.google.is_tts_configured() and not self.google.is_tts_in_cooldown():
            return (
                "DEGRADED",
                "Local TTS cục bộ chưa sẵn sàng; Google Cloud TTS dự phòng khả dụng.",
            )
        return (
            "UNAVAILABLE",
            "Local TTS cục bộ chưa sẵn sàng và không có dự phòng Google TTS.",
        )

    async def probe_stt(self) -> tuple[str, str]:
        """Probe Local-First STT readiness (with Google backup awareness) without spending quota."""
        local_health = await self.local.get_health()
        if bool(local_health.get("available")) and bool(local_health.get("stt_ready")):
            stt_mode = local_health.get("stt_mode") or resolve_local_stt_mode()
            return (
                "HEALTHY",
                f"Local STT cục bộ sẵn sàng (chế độ {stt_mode}).",
            )
        if self.google.is_stt_configured() and not self.google.is_stt_in_cooldown():
            return (
                "DEGRADED",
                "Local STT cục bộ chưa sẵn sàng; Google Cloud STT dự phòng khả dụng.",
            )
        return (
            "UNAVAILABLE",
            "Local STT cục bộ chưa sẵn sàng và không có dự phòng Google STT.",
        )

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

    def _can_fallback_unlocked_tts(self, policy: VoicePolicyContext) -> bool:
        return (
            not policy.session_id
            and policy.provider_mode == "local_with_google_fallback"
            and policy.allow_google_tts
            and self.google.is_tts_configured()
            and not self.google.is_tts_in_cooldown()
        )

    async def synthesize(
        self,
        *,
        text: str,
        requested_voice_id: str | None = None,
        speed: float = 1.0,
        word_sample: bool = False,
        redact_quiz_blanks: bool = False,
        policy: VoicePolicyContext | None = None,
    ) -> LocalSynthesizedAudio:
        ctx = policy or VoicePolicyContext()
        voice_id = (requested_voice_id or "").strip() or DEFAULT_LOCAL_VOICE_ID
        t0 = time.perf_counter()

        if voice_id.startswith("google_"):
            self._validate_google_tts_allowed(ctx)
            audio = await self.google.synthesize(
                text=text, voice_id=voice_id, speed=speed,
                redact_quiz_blanks=redact_quiz_blanks,
            )
            logger.info(
                "tts_ok provider=google voice=%s ms=%.1f session=%s",
                audio.resolved_voice_id,
                (time.perf_counter() - t0) * 1000,
                ctx.session_id or "-",
            )
            return audio

        try:
            audio = await self.local.synthesize(
                text=text,
                voice_id=voice_id,
                speed=speed,
                word_sample=word_sample,
                redact_quiz_blanks=redact_quiz_blanks,
            )
            logger.info(
                "tts_ok provider=local voice=%s ms=%.1f session=%s",
                audio.resolved_voice_id,
                (time.perf_counter() - t0) * 1000,
                ctx.session_id or "-",
            )
            return audio
        except LocalVoiceTechnicalError as local_err:
            if not self._can_fallback_unlocked_tts(ctx):
                raise
            backup_voice_id = _map_local_voice_to_google_backup(voice_id)
            t_google = time.perf_counter()
            audio = await self.google.synthesize(
                text=text, voice_id=backup_voice_id, speed=speed,
                redact_quiz_blanks=redact_quiz_blanks,
            )
            fallback_audio = replace(audio, used_fallback_voice=True)
            logger.info(
                "tts_ok provider=google fallback=1 reason=%s voice=%s ms=%.1f session=-",
                local_err.code,
                fallback_audio.resolved_voice_id,
                (time.perf_counter() - t_google) * 1000,
            )
            return fallback_audio

    async def synthesize_timed(
        self,
        *,
        words: list[str],
        requested_voice_id: str | None = None,
        speed: float = 1.0,
        structured_text: str | None = None,
        redact_quiz_blanks: bool = False,
        policy: VoicePolicyContext | None = None,
    ) -> LocalTimedSpeech:
        ctx = policy or VoicePolicyContext()
        voice_id = (requested_voice_id or "").strip() or DEFAULT_LOCAL_VOICE_ID

        if voice_id.startswith("google_"):
            self._validate_google_tts_allowed(ctx)
            return await self.google.synthesize_timed(
                words=words,
                voice_id=voice_id,
                speed=speed,
                structured_text=structured_text,
                redact_quiz_blanks=redact_quiz_blanks,
            )

        try:
            return await self.local.synthesize_timed(
                words=words, voice_id=voice_id, speed=speed,
                structured_text=structured_text,
                redact_quiz_blanks=redact_quiz_blanks,
            )
        except LocalVoiceTechnicalError as local_err:
            if not self._can_fallback_unlocked_tts(ctx):
                raise
            backup_voice_id = _map_local_voice_to_google_backup(voice_id)
            timed = await self.google.synthesize_timed(
                words=words,
                voice_id=backup_voice_id,
                speed=speed,
                structured_text=structured_text,
                redact_quiz_blanks=redact_quiz_blanks,
            )
            logger.info(
                "tts_timed_ok provider=google fallback=1 reason=%s voice=%s session=-",
                local_err.code,
                timed.resolved_voice_id,
            )
            return replace(timed, used_fallback_voice=True)

    async def prewarm(
        self,
        *,
        requested_voice_id: str | None = None,
        speed: float = 0.9,
        texts: list[str] | None = None,
    ) -> dict[str, Any]:
        return await self.local.prewarm(
            voice_id=requested_voice_id,
            speed=speed,
            texts=texts,
        )

    async def stream_pcm(
        self,
        *,
        text: str,
        requested_voice_id: str | None = None,
        speed: float = 1.0,
        word_sample: bool = False,
        redact_quiz_blanks: bool = False,
    ) -> Any:
        voice_id = (requested_voice_id or "").strip() or DEFAULT_LOCAL_VOICE_ID
        if voice_id.startswith("google_"):
            raise VoiceProviderError(
                status_code=501, code="PCM_STREAM_LOCAL_ONLY"
            )
        return await self.local.stream_pcm(
            text=text,
            voice_id=voice_id,
            speed=speed,
            word_sample=word_sample,
            redact_quiz_blanks=redact_quiz_blanks,
        )

    async def synthesize_phonics(
        self,
        *,
        steps: list[dict[str, Any]],
        requested_voice_id: str | None = None,
        speed: float = 1.0,
        policy: VoicePolicyContext | None = None,
    ) -> LocalPhonicsSpeech:
        ctx = policy or VoicePolicyContext()
        voice_id = (requested_voice_id or "").strip() or DEFAULT_LOCAL_VOICE_ID

        if voice_id.startswith("google_"):
            self._validate_google_tts_allowed(ctx)
            return await self.google.synthesize_phonics(
                steps=steps, voice_id=voice_id, speed=speed
            )

        try:
            return await self.local.synthesize_phonics(
                steps=steps, voice_id=voice_id, speed=speed
            )
        except LocalVoiceTechnicalError as local_err:
            if not self._can_fallback_unlocked_tts(ctx):
                raise
            backup_voice_id = _map_local_voice_to_google_backup(voice_id)
            phonics = await self.google.synthesize_phonics(
                steps=steps, voice_id=backup_voice_id, speed=speed
            )
            logger.info(
                "tts_phonics_ok provider=google fallback=1 reason=%s voice=%s session=-",
                local_err.code,
                phonics.resolved_voice_id,
            )
            return replace(phonics, used_fallback_voice=True)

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
            if dedup_key is not None:
                _turn_results[dedup_key] = (time.monotonic(), result)
            if fut is not None and not fut.done():
                fut.set_result(result)
            return result
        except Exception as exc:
            if fut is not None and not fut.done():
                fut.set_exception(exc)
                _ = fut.exception()
            raise
        finally:
            if dedup_key is not None:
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
        try:
            res = await self.local.transcribe(
                audio=audio,
                filename=filename,
                content_type=content_type,
                language_code=language_code,
                keyterms=keyterms,
                source=ctx.source,
                session_id=ctx.session_id,
                turn_id=ctx.turn_id,
            )
            logger.info(
                "stt_ok provider=local fallback=0 ms=%.1f session=%s page=%s turn=%s",
                (time.perf_counter() - t0) * 1000,
                ctx.session_id or "-",
                ctx.page_id or "-",
                ctx.turn_id or "-",
            )
            return res
        except LocalVoiceTechnicalError as local_err:
            is_rolling_interim = (ctx.source or "").strip() == "local_live_interim"
            can_fallback = (
                not is_rolling_interim
                and ctx.provider_mode == "local_with_google_fallback"
                and ctx.allow_google_stt
                and self.google.is_stt_configured()
                and not self.google.is_stt_in_cooldown()
            )
            if not can_fallback:
                logger.warning(
                    "stt_fail provider=local fallback=0 reason=%s mode=%s allow_google=%s",
                    local_err.code,
                    ctx.provider_mode,
                    ctx.allow_google_stt,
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
                keyterms=keyterms,
                fallback_reason=local_err.code,
            )
            logger.info(
                "stt_ok provider=google fallback=1 reason=%s ms=%.1f session=%s page=%s turn=%s",
                local_err.code,
                (time.perf_counter() - t_google) * 1000,
                ctx.session_id or "-",
                ctx.page_id or "-",
                ctx.turn_id or "-",
            )
            return google_res


    async def aclose(self) -> None:
        """Release underlying HTTP pools and background recovery tasks."""
        await self.local.aclose()


_DEFAULT_ORCHESTRATORS: dict[tuple[str, str], VoiceOrchestrator] = {}


def clear_default_voice_orchestrators() -> None:
    """Reset pooled VoiceOrchestrator instances (used by tests)."""
    _DEFAULT_ORCHESTRATORS.clear()


async def close_default_voice_orchestrators() -> None:
    """Close and clear all pooled VoiceOrchestrator instances cleanly on shutdown."""
    orchestrators = list(_DEFAULT_ORCHESTRATORS.values())
    _DEFAULT_ORCHESTRATORS.clear()
    for orchestrator in orchestrators:
        try:
            await orchestrator.aclose()
        except Exception:
            pass


def get_voice_orchestrator() -> VoiceOrchestrator:
    worker_url = (
        os.getenv("VIREAD_LOCAL_VOICE_WORKER_URL") or "http://127.0.0.1:8010"
    ).strip().rstrip("/") or "http://127.0.0.1:8010"
    worker_token = (os.getenv("VIREAD_LOCAL_VOICE_WORKER_TOKEN") or "").strip()
    key = (worker_url, worker_token)
    cached = _DEFAULT_ORCHESTRATORS.get(key)
    if cached is None:
        cached = VoiceOrchestrator()
        _DEFAULT_ORCHESTRATORS[key] = cached
    return cached
