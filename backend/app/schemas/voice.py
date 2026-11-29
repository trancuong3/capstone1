"""Public request and response contracts for the voice endpoints."""

from __future__ import annotations

import unicodedata
from typing import Literal

from pydantic import BaseModel, Field, field_validator

VoiceProviderMode = Literal["local_only", "local_with_google_fallback"]


def _validate_safe_id(value: str | None, *, max_len: int = 100) -> str | None:
    if value is None:
        return None
    normalized = value.strip()
    if (
        not normalized
        or len(normalized) > max_len
        or not normalized.replace("-", "").replace("_", "").isalnum()
    ):
        raise ValueError("identifier is invalid")
    return normalized


class TextToSpeechRequest(BaseModel):
    """A short piece of text synthesized with a locked voice."""

    text: str = Field(min_length=1, max_length=2_500)
    voice_id: str | None = Field(default=None, min_length=1, max_length=100)
    speed: float = Field(default=1.0, ge=0.7, le=1.2, allow_inf_nan=False)
    word_sample: bool = False
    redact_quiz_blanks: bool = False
    provider_mode: VoiceProviderMode = "local_only"
    allow_google_tts: bool = False
    session_id: str | None = Field(default=None, max_length=80)

    @field_validator("text")
    @classmethod
    def normalize_text(cls, value: str) -> str:
        # Normalize \r\n / \r -> \n first, then NFC, preserve \n for structured text
        cleaned = value.replace("\r\n", "\n").replace("\r", "\n")
        normalized = unicodedata.normalize("NFC", cleaned).strip()
        if not normalized:
            raise ValueError("text must not be blank")
        return normalized

    @field_validator("voice_id")
    @classmethod
    def normalize_voice_id(cls, value: str | None) -> str | None:
        return _validate_safe_id(value, max_len=100)

    @field_validator("session_id")
    @classmethod
    def normalize_session_id(cls, value: str | None) -> str | None:
        return _validate_safe_id(value, max_len=80)


class PhonicsStepInput(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    spoken_text: str = Field(min_length=1, max_length=240)
    pause_after_ms: int = Field(default=420, ge=80, le=2000)

    @field_validator("id")
    @classmethod
    def normalize_step_id(cls, value: str) -> str:
        validated = _validate_safe_id(value, max_len=64)
        if not validated:
            raise ValueError("step id is invalid")
        return validated

    @field_validator("spoken_text")
    @classmethod
    def normalize_spoken_text(cls, value: str) -> str:
        normalized = unicodedata.normalize("NFC", value).strip()
        if not normalized:
            raise ValueError("spoken_text must not be blank")
        return normalized


class PhonicsSpeechRequest(BaseModel):
    steps: list[PhonicsStepInput] = Field(min_length=1, max_length=12)
    voice_id: str | None = Field(default=None, min_length=1, max_length=100)
    speed: float = Field(default=1.0, ge=0.7, le=1.2, allow_inf_nan=False)
    provider_mode: VoiceProviderMode = "local_only"
    allow_google_tts: bool = False
    session_id: str | None = Field(default=None, max_length=80)

    @field_validator("voice_id")
    @classmethod
    def normalize_voice_id(cls, value: str | None) -> str | None:
        return _validate_safe_id(value, max_len=100)

    @field_validator("session_id")
    @classmethod
    def normalize_session_id(cls, value: str | None) -> str | None:
        return _validate_safe_id(value, max_len=80)


class PhonicsStepTimingRead(BaseModel):
    id: str
    index: int = Field(ge=0)
    start: float = Field(ge=0, allow_inf_nan=False)
    end: float = Field(ge=0, allow_inf_nan=False)


class PhonicsSpeechRead(BaseModel):
    audio_base64: str
    content_type: str
    duration_seconds: float = Field(gt=0, allow_inf_nan=False)
    step_timings: list[PhonicsStepTimingRead]
    provider: str = "local"
    resolved_voice_id: str
    region: str = "north"
    model_version: str


class VoicePrewarmRequest(BaseModel):
    """Pre-warm the local TTS cache for a given voice."""

    voice_id: str | None = Field(default=None, max_length=100)
    speed: float = Field(default=0.9, ge=0.7, le=1.2, allow_inf_nan=False)
    texts: list[str] = Field(default_factory=list, max_length=16)

    @field_validator("voice_id")
    @classmethod
    def normalize_voice_id(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        return _validate_safe_id(value, max_len=100)

    @field_validator("texts")
    @classmethod
    def normalize_texts(cls, value: list[str]) -> list[str]:
        cleaned: list[str] = []
        for item in value[:16]:
            if not isinstance(item, str):
                continue
            norm = unicodedata.normalize("NFC", item.replace("\r\n", "\n").replace("\r", "\n")).strip()
            if norm:
                cleaned.append(norm[:1200])
        return cleaned


class SpeechWord(BaseModel):
    text: str
    start: float = Field(ge=0)
    end: float = Field(ge=0)
    logprob: float | None = None


class SpeechToTextResponse(BaseModel):
    """The safe, provider-neutral part of a transcription result."""

    text: str
    language_code: str | None = None
    language_probability: float | None = None
    words: list[SpeechWord] | None = None
