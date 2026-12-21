"""Private Storyweaver generation, bounded model failover and independent text review."""
from __future__ import annotations

from dataclasses import replace
import json
import logging
import os
from typing import Any

import httpx
from fastapi import HTTPException

from app.services.ai_capability_router import (
    AiCapability,
    AiCapabilityRouter,
    AiErrorKind,
    AiProviderCallError,
    AiRoutingError,
    ProviderSpec,
    build_default_provider_registry,
    classify_http_error,
    get_shared_ai_circuit_breaker,
)
from app.services.cloud_ai_defaults import extract_gemini_text, gemini_thinking_config, strip_think_tags
from app.services.ocr_ai.child_safety import ChildSafetyError, ChildSafetyOrchestrator
from app.services.ocr_ai.config import OcrCorrectionConfig
from app.services.ocr_ai.exceptions import OcrConfigurationError
from app.services.storyweaver_content import (
    StoryBrief,
    StoryQualityError,
    UnsafeStoryError,
    story_prompts,
    validate_story,
)

logger = logging.getLogger(__name__)


def storyweaver_config(*, writing: bool = True) -> OcrCorrectionConfig:
    """Scope an explicit writing opt-in to this request, never to OCR or other private books."""
    override = os.getenv("VIREAD_STORYWEAVER_ALLOW_CLOUD_AI", "").strip().lower()
    try:
        if override:
            config = OcrCorrectionConfig.from_environment()
            if override in {"true", "yes", "on", "1"}:
                config = replace(config, cloud_enabled=True)
            else:
                config = config.local_only_copy()
        else:
            config = OcrCorrectionConfig.from_environment_for_private_book()
    except OcrConfigurationError:
        raise HTTPException(status_code=503, detail="STORYWEAVER_UNAVAILABLE") from None
    return replace(config, total_timeout_seconds=14, cloud_timeout_seconds=7) if writing else config


def _story_router(config: OcrCorrectionConfig, *, isolated: bool) -> AiCapabilityRouter:
    # The general registry's cloud switch controls OCR. Only the private copy above
    # can enable a provider for this service, including the safety pass.
    models = {
        "gemini_primary": (config.gemini_enabled, config.gemini_primary_model),
        "gemini_fallback": (config.gemini_enabled, config.gemini_fallback_model),
        "groq_qwen": (config.groq_enabled, config.groq_model),
        "ollama_local": (config.local_enabled, config.local.model),
    }
    providers = [
        replace(spec, enabled=models[spec.provider_id][0], model_id=models[spec.provider_id][1])
        for spec in build_default_provider_registry(env=os.environ)
        if spec.provider_id in models
    ]
    return AiCapabilityRouter(
        providers=providers,
        circuit_breaker=None if isolated else get_shared_ai_circuit_breaker(),
    )


def _request_data(
    provider: ProviderSpec,
    config: OcrCorrectionConfig,
    system: str,
    user: str,
    brief: StoryBrief,
) -> tuple[str, dict[str, str], dict[str, Any]]:
    if brief.style_mode == "DUET_DIALOGUE":
        fields = ["cau_ke", "loi_1", "loi_2"]
        item: dict[str, Any] = {
            "type": "object", "required": fields,
            "properties": {key: {"type": "string"} for key in fields},
        }
    else:
        minimum, maximum = (4, 4) if brief.style_mode == "POEM" else (2, 5)
        item = {
            "type": "array", "minItems": minimum, "maxItems": maximum,
            "items": {"type": "string"},
        }
    schema = {
        "type": "object",
        "required": ["synopsis", "title", "pages"],
        "properties": {
            "synopsis": {"type": "string"},
            "title": {"type": "string"},
            "pages": {"type": "array", "items": item, "minItems": brief.page_count, "maxItems": brief.page_count},
        },
    }
    if provider.family == "google":
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{provider.model_id}:generateContent"
        options: dict[str, Any] = {
            "temperature": 0.9, "maxOutputTokens": 2200, "responseMimeType": "application/json",
            "responseJsonSchema": schema,
        }
        if thinking := gemini_thinking_config(provider.model_id):
            options["thinkingConfig"] = thinking
        return url, {"x-goog-api-key": config.gemini_api_key or ""}, {
            "systemInstruction": {"parts": [{"text": system}]},
            "contents": [{"role": "user", "parts": [{"text": user}]}],
            "generationConfig": options,
        }
    messages = [{"role": "system", "content": system}, {"role": "user", "content": user}]
    if provider.family == "groq":
        return "https://api.groq.com/openai/v1/chat/completions", {
            "Authorization": f"Bearer {config.groq_api_key}",
        }, {
            "model": provider.model_id, "messages": messages, "temperature": 0.85,
            "response_format": {"type": "json_object"}, "max_completion_tokens": 2400,
        }
    # LocalOcrConfig strictly validates a loopback HTTP endpoint.
    return config.local.base_url + "/api/chat", {}, {
        "model": config.local.model, "stream": False, "think": False, "format": schema,
        "messages": messages, "keep_alive": config.local.keep_alive,
        "options": {**config.local.build_ollama_options(num_predict=1600), "temperature": 0.85},
    }


def _decode_story(response: httpx.Response, provider: ProviderSpec) -> object:
    if response.status_code != 200:
        raise classify_http_error(
            provider_id=provider.provider_id, status_code=response.status_code,
            body_text=response.text[:512], retry_after_header=response.headers.get("retry-after"),
        )
    try:
        data = response.json()
        if provider.family == "google":
            block = (data.get("promptFeedback") or {}).get("blockReason")
            finish = (data.get("candidates") or [{}])[0].get("finishReason")
            if block or finish in {"SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "RECITATION"}:
                raise UnsafeStoryError()
            text = extract_gemini_text(data)
        elif provider.family == "groq":
            if data["choices"][0].get("finish_reason") == "content_filter":
                raise UnsafeStoryError()
            text = data["choices"][0]["message"]["content"]
        else:
            text = data["message"]["content"]
        if not isinstance(text, str):
            raise TypeError()
        return json.loads(strip_think_tags(text))
    except (json.JSONDecodeError, IndexError, TypeError, KeyError, AttributeError):
        raise StoryQualityError("Trả duy nhất JSON hợp lệ gồm title và pages.") from None


async def generate_story(
    brief: StoryBrief,
    *,
    config: OcrCorrectionConfig,
    previous_pages: list[str] | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
) -> tuple[str, list[str]]:
    router = _story_router(config, isolated=transport is not None)
    feedback = None
    async with httpx.AsyncClient(transport=transport, trust_env=False, follow_redirects=False) as client:

        async def write(provider: ProviderSpec, timeout: float) -> tuple[str, list[str]]:
            nonlocal feedback
            # Allow one corrective pass even when only one model is available.
            # The router caps both calls together and bounds the entire operation.
            for attempt in range(2):
                system, user = story_prompts(brief, rewrite=bool(previous_pages), feedback=feedback)
                url, headers, payload = _request_data(provider, config, system, user, brief)
                response = await client.post(url, headers=headers, json=payload, timeout=timeout)
                try:
                    return validate_story(_decode_story(response, provider), brief, previous_pages)
                except UnsafeStoryError:
                    raise AiProviderCallError(
                        provider_id=provider.provider_id, kind=AiErrorKind.UNSAFE_OUTPUT
                    ) from None
                except StoryQualityError as exc:
                    feedback = str(exc)
                    if attempt:
                        break
            raise AiProviderCallError(provider_id=provider.provider_id, kind=AiErrorKind.INVALID_OUTPUT)

        try:
            result = await router.route_and_execute(
                AiCapability.STRUCTURED_JSON, write, allow_cloud=config.cloud_enabled,
                total_budget_seconds=36, fail_closed_on_unsafe=True,
            )
        except AiRoutingError as exc:
            logger.info("Storyweaver generation rejected (%s, %d attempts)", exc.kind.value, len(exc.attempts))
            if exc.kind == AiErrorKind.UNSAFE_OUTPUT:
                raise HTTPException(status_code=422, detail="CHILD_SAFETY_REJECTED") from None
            if feedback:
                raise HTTPException(status_code=422, detail="STORYWEAVER_QUALITY_REJECTED") from None
            raise HTTPException(status_code=503, detail="STORYWEAVER_UNAVAILABLE") from None

    title, pages = result.value
    # Review exactly what the family will see, including any parent-chosen title.
    # Never send a local-only story or its practice history to a cloud reviewer.
    safety_config = config if result.family != "ollama" else config.local_only_copy()
    try:
        review = await ChildSafetyOrchestrator(safety_config, transport=transport).analyze(
            "\n".join([title, *pages])
        )
    except (ChildSafetyError, OcrConfigurationError, httpx.HTTPError, TimeoutError):
        raise HTTPException(status_code=503, detail="STORYWEAVER_REVIEW_UNAVAILABLE") from None
    if not review.get("all_chunks_completed"):
        raise HTTPException(status_code=503, detail="STORYWEAVER_REVIEW_UNAVAILABLE")
    if review.get("suitability") != "SUITABLE" or review.get("findings"):
        raise HTTPException(status_code=422, detail="CHILD_SAFETY_REJECTED")
    return title, pages
