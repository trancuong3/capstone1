"""The client may select a word, never a source, prompt or storage object."""
from __future__ import annotations

import unicodedata
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator


class WordIllustrationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    child_id: UUID
    word: str = Field(min_length=1, max_length=80)

    @field_validator("word")
    @classmethod
    def normalized_word(cls, value: str) -> str:
        text = unicodedata.normalize("NFC", value)
        if any(c != " " and c != "-" and not (c.isalpha() and "LATIN" in unicodedata.name(c, ""))
               for c in text):
            raise ValueError("Invalid practice word")
        parts = text.lower().replace("-", " ").split()
        if not 1 <= len(parts) <= 6:
            raise ValueError("Invalid practice word")
        return " ".join(parts)


class WordIllustrationResponse(BaseModel):
    status: Literal["ready", "pending", "unavailable"]
    image_data_url: str | None = None
    retry_after_seconds: int | None = None
