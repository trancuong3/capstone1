"""Decode only one finished, unambiguous AI review. Never log the response."""
from __future__ import annotations

import json
from typing import Any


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
        candidate, = payload["candidates"]
        feedback = payload.get("promptFeedback", {})
        if (
            candidate.get("finishReason") != "STOP" or feedback.get("blockReason")
            or any(r.get("blocked") for obj in (feedback, candidate)
                   for r in obj.get("safetyRatings", []))
        ):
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
            if choice.get("finish_reason") != "stop":
                raise ValueError("INCOMPLETE")
            message = choice["message"]
        if message.get("tool_calls") or message.get("function_call") or message.get("refusal"):
            raise ValueError("UNEXPECTED_ACTION")
        content = message["content"]
    else:
        raise ValueError("UNKNOWN_PROVIDER")
    if not isinstance(content, str) or not content.strip():
        raise ValueError("EMPTY_ANSWER")
    return content
