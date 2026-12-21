"""Decode only one finished, unambiguous AI review. Never log the response."""
from __future__ import annotations

import json
from typing import Any


class ProviderSafetyHold(Exception):
    """The provider supplied a safety warning. Never retry it as an outage."""


def gemini_review_settings() -> list[dict[str, str]]:
    """Ask for the strictest adjustable filtering on every text and image request."""
    return [
        {"category": category, "threshold": "BLOCK_LOW_AND_ABOVE"}
        for category in (
            "HARM_CATEGORY_HARASSMENT", "HARM_CATEGORY_HATE_SPEECH",
            "HARM_CATEGORY_SEXUALLY_EXPLICIT", "HARM_CATEGORY_DANGEROUS_CONTENT",
        )
    ]


def _clear_ratings(item: dict[str, Any]) -> bool:
    # Some models omit these supplementary ratings. They never replace our
    # full review. If present, even an unblocked warning overrides a clean
    # answer. Check the input and the answer separately.
    ratings = item.get("safetyRatings", [])
    return isinstance(ratings, list) and all(
        isinstance(rating, dict)
        and isinstance(rating.get("category"), str)
        and rating["category"].startswith("HARM_CATEGORY_")
        and rating["category"] != "HARM_CATEGORY_UNSPECIFIED"
        and rating.get("probability") == "NEGLIGIBLE"
        and rating.get("blocked", False) is False
        for rating in ratings
    )


def _unique_fields(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("DUPLICATE_KEY")
    return fields


def review_object(value: bytes | str) -> dict[str, Any]:
    if not isinstance(value, (bytes, str)) or not value or len(value) > 512_000:
        raise ValueError("INVALID_RESPONSE")
    result = json.loads(value, object_pairs_hook=_unique_fields)
    if not isinstance(result, dict):
        raise ValueError("INVALID_OBJECT")
    return result


def finished_review(raw: bytes, *, family: str) -> str:
    """A JSON-looking prefix, a tool call or a blocked answer is not a verdict."""
    payload = review_object(raw)
    if payload.get("error"):
        raise ValueError("PROVIDER_ERROR")
    if family in {"gemini", "google"}:
        feedback = payload.get("promptFeedback", {})
        if feedback.get("blockReason") or not _clear_ratings(feedback):
            raise ProviderSafetyHold
        candidate, = payload["candidates"]
        if (
            candidate.get("finishReason") in {"SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "IMAGE_SAFETY"}
            or not _clear_ratings(candidate)
        ):
            raise ProviderSafetyHold
        if candidate.get("finishReason") != "STOP":
            raise ValueError("INCOMPLETE")
        final, = [p for p in candidate["content"]["parts"] if not p.get("thought")]
        if "functionCall" in final or "executableCode" in final:
            raise ValueError("UNEXPECTED_ACTION")
        content = final["text"]
    elif family in {"ollama", "groq"}:
        if family == "ollama":
            if payload.get("done") is not True or payload.get("done_reason") != "stop":
                raise ValueError("INCOMPLETE")
            message = payload["message"]
        else:
            choice, = payload["choices"]
            if choice.get("finish_reason") == "content_filter":
                raise ProviderSafetyHold
            if choice.get("finish_reason") != "stop":
                raise ValueError("INCOMPLETE")
            message = choice["message"]
        if message.get("refusal"):
            raise ProviderSafetyHold
        if message.get("tool_calls") or message.get("function_call"):
            raise ValueError("UNEXPECTED_ACTION")
        content = message["content"]
    else:
        raise ValueError("UNKNOWN_PROVIDER")
    if not isinstance(content, str) or not content.strip():
        raise ValueError("EMPTY_ANSWER")
    return content
