"""Mocked boundaries and orchestration tests for cloud-to-local OCR fallback."""
import asyncio
import json
import logging
import os
import tempfile
import unittest
from io import BytesIO, StringIO
from dotenv.main import DotEnv
from pathlib import Path
from unittest.mock import patch

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

import httpx
from PIL import Image

from app.database import config as database_config
from app.services.admin_ocr_chunking import ChunkingConfig, chunk_ocr_text
from app.services.admin_ocr_local import LocalOcrConfig
from app.services.ocr_ai.config import OcrCorrectionConfig
from app.services.ocr_ai.exceptions import (
    OcrConfigurationError,
    OcrOrchestrationError,
    OcrProviderError,
)
from app.services.ocr_ai.gemini_provider import GeminiOcrProvider
from app.services.ocr_ai.groq_provider import GroqOcrProvider
from app.services.ocr_ai.ollama_provider import OllamaOcrProvider
from app.services.ocr_ai.orchestrator import OcrCorrectionOrchestrator
from app.services.ocr_ai.prompts import chunk_prompt
from app.services.ocr_ai.schemas import ChunkCorrectionResult
from app.services.ocr_ai.validators import validate_chunk_result
from app.services.ocr_engine import normalize_word


def _image() -> bytes:
    output = BytesIO()
    Image.new("RGB", (500, 300), "white").save(output, format="PNG")
    return output.getvalue()


def _boxes(count: int) -> list[tuple[float, float, float, float]]:
    return [(0.08 + index * 0.2, 0.15, 0.12, 0.08) for index in range(count)]


def _config(*, max_words: int = 10) -> OcrCorrectionConfig:
    return OcrCorrectionConfig(
        local=LocalOcrConfig(
            timeout_seconds=2,
            total_timeout_seconds=10,
            chunking=ChunkingConfig(
                max_bytes=100,
                max_words=max_words,
                max_chunks=10,
                context_bytes=20,
                max_document_bytes=1000,
            ),
        ),
        total_timeout_seconds=10,
    )


class _Provider:
    def __init__(self, name, calls, result=None, error=None, result_by_chunk=None):
        self.name = name
        self.family = "google" if name.startswith("gemini") else name
        self._calls = calls
        self._result = result
        self._error = error
        self._result_by_chunk = result_by_chunk

    async def correct_chunk(self, *, chunk, image_bytes, image_mime_type):
        self._calls.append(
            (
                self.name,
                chunk.chunk_id,
                image_mime_type,
                bool(image_bytes),
                tuple(token.text for token in chunk.tokens),
                chunk.target_text,
            )
        )
        if self._error is not None:
            raise self._error
        if self._result_by_chunk is not None:
            return self._result_by_chunk(chunk)
        return self._result or ChunkCorrectionResult(
            chunk.chunk_id,
            tuple(token.text for token in chunk.tokens),
            (),
        )


class OcrCorrectionConfigTests(unittest.TestCase):
    def _provider_chain(self, values):
        with (
            patch.dict(os.environ, values, clear=True),
            patch("app.services.ocr_ai.orchestrator.log_diagnostic"),
        ):
            config = OcrCorrectionConfig.from_environment()
            providers = OcrCorrectionOrchestrator(config).providers
        return [provider.name for provider in providers]

    def test_runtime_provider_chain_configuration_matrix(self):
        cases = (
            (
                {
                    "OCR_CLOUD_CORRECTION_ENABLED": "false",
                    "GEMINI_API_KEY": "gemini-test-key",
                    "GROQ_API_KEY": "groq-test-key",
                },
                ["ollama_qwen3_vl"],
            ),
            ({"OCR_CLOUD_CORRECTION_ENABLED": "true"}, ["ollama_qwen3_vl"]),
            (
                {
                    "OCR_CLOUD_CORRECTION_ENABLED": "true",
                    "GEMINI_API_KEY": "gemini-test-key",
                },
                ["gemini_3_5", "gemini_3_1", "ollama_qwen3_vl"],
            ),
            (
                {
                    "OCR_CLOUD_CORRECTION_ENABLED": "true",
                    "GROQ_API_KEY": "groq-test-key",
                },
                ["groq_qwen", "ollama_qwen3_vl"],
            ),
            (
                {
                    "OCR_CLOUD_CORRECTION_ENABLED": "true",
                    "GEMINI_API_KEY": "gemini-test-key",
                    "GROQ_API_KEY": "groq-test-key",
                },
                ["gemini_3_5", "gemini_3_1", "groq_qwen", "ollama_qwen3_vl"],
            ),
            (
                {
                    "GEMINI_API_KEY": "gemini-test-key",
                    "GROQ_API_KEY": "groq-test-key",
                },
                ["ollama_qwen3_vl"],
            ),
            (
                {
                    "OCR_CLOUD_CORRECTION_ENABLED": "true",
                    "GEMINI_API_KEY": "  \t",
                    "GROQ_API_KEY": "   ",
                },
                ["ollama_qwen3_vl"],
            ),
        )
        for values, expected in cases:
            with self.subTest(values=tuple(values)):
                self.assertEqual(self._provider_chain(values), expected)

    def test_invalid_cloud_flag_is_rejected(self):
        with patch.dict(
            os.environ, {"OCR_CLOUD_CORRECTION_ENABLED": "sometimes"}, clear=True
        ):
            with self.assertRaises(OcrConfigurationError):
                OcrCorrectionConfig.from_environment()

    def test_process_environment_overrides_dotenv_and_dotenv_values_load(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parent) as temporary_directory:
            root = Path(temporary_directory)
            backend_root = root / "backend"
            repository_root = root / "repository"
            workspace_root = root / "workspace"
            backend_root.mkdir()
            repository_root.mkdir()
            workspace_root.mkdir()
            # Exercise the real dotenv parser over explicit synthetic streams.
            # No .env file is created or read, including in isolated CI runs.
            fixtures = {
                backend_root / ".env": 'OCR_CLOUD_CORRECTION_ENABLED="true"\n',
                repository_root / ".env": 'GEMINI_API_KEY="dotenv-gemini"\nOCR_CLOUD_CORRECTION_ENABLED="false"\n',
                workspace_root / ".env": 'GROQ_API_KEY="dotenv-groq"\n',
            }
            def fixture_values(path):
                return DotEnv(dotenv_path=None, stream=StringIO(fixtures[path])).dict()
            with (
                patch.object(database_config, "BACKEND_ROOT", backend_root),
                patch.object(database_config, "REPOSITORY_ROOT", repository_root),
                patch.object(database_config, "WORKSPACE_ROOT", workspace_root),
                patch.object(Path, "is_file", lambda path: path in fixtures),
                patch.object(database_config, "dotenv_values", side_effect=fixture_values),
                patch.dict(os.environ, {}, clear=True),
            ):
                database_config._load_missing_dotenv_values()
                config = OcrCorrectionConfig.from_environment()
                self.assertTrue(config.cloud_enabled)
                self.assertTrue(config.gemini_enabled)
                self.assertTrue(config.groq_enabled)
                self.assertEqual(
                    [
                        provider.name
                        for provider in OcrCorrectionOrchestrator(config).providers
                    ],
                    ["gemini_3_5", "gemini_3_1", "groq_qwen", "ollama_qwen3_vl"],
                )

        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parent) as temporary_directory:
            backend_root = Path(temporary_directory) / "backend"
            backend_root.mkdir()
            fixtures = {backend_root / ".env": 'OCR_CLOUD_CORRECTION_ENABLED="true"\n'}
            with (
                patch.object(database_config, "BACKEND_ROOT", backend_root),
                patch.object(database_config, "REPOSITORY_ROOT", backend_root.parent / "none"),
                patch.object(database_config, "WORKSPACE_ROOT", backend_root.parent / "missing"),
                patch.object(Path, "is_file", lambda path: path in fixtures),
                patch.object(database_config, "dotenv_values", side_effect=fixture_values),
                patch.dict(
                    os.environ, {"OCR_CLOUD_CORRECTION_ENABLED": "false"}, clear=True
                ),
            ):
                database_config._load_missing_dotenv_values()
                self.assertFalse(OcrCorrectionConfig.from_environment().cloud_enabled)

    def test_configuration_is_read_again_after_environment_changes(self):
        with patch.dict(
            os.environ, {"OCR_CLOUD_CORRECTION_ENABLED": "false"}, clear=True
        ):
            before_restart = OcrCorrectionConfig.from_environment()
        with patch.dict(
            os.environ,
            {
                "OCR_CLOUD_CORRECTION_ENABLED": "true",
                "GEMINI_API_KEY": "gemini-test-key",
            },
            clear=True,
        ):
            after_restart = OcrCorrectionConfig.from_environment()
        self.assertFalse(before_restart.cloud_enabled)
        self.assertTrue(after_restart.gemini_enabled)
        self.assertNotIn("gemini-test-key", repr(after_restart))

    def test_cloud_is_optional_and_local_is_never_disabled_by_missing_keys(self):
        with patch.dict(
            os.environ,
            {
                "OCR_CLOUD_CORRECTION_ENABLED": "true",
                "GEMINI_API_KEY": "",
                "GROQ_API_KEY": "",
            },
            clear=False,
        ):
            config = OcrCorrectionConfig.from_environment()
        with self.assertLogs("app.services.ocr_ai.orchestrator", level=logging.WARNING) as logs:
            orchestrator = OcrCorrectionOrchestrator(config)
        self.assertFalse(config.gemini_enabled)
        self.assertFalse(config.groq_enabled)
        self.assertNotIn("GEMINI_API_KEY", repr(config))
        self.assertEqual(
            [provider.name for provider in orchestrator.providers],
            ["ollama_qwen3_vl"],
        )
        self.assertIn("MISSING_CREDENTIAL", "\n".join(logs.output))

    def test_cloud_flags_keys_models_and_timeouts_are_validated(self):
        with patch.dict(
            os.environ,
            {
                "OCR_CLOUD_CORRECTION_ENABLED": "true",
                "GEMINI_API_KEY": "new-gemini-secret",
                "GROQ_API_KEY": "new-groq-secret",
                "GEMINI_OCR_PRIMARY_MODEL": "gemini-3.5-flash-lite",
                "GEMINI_OCR_FALLBACK_MODEL": "gemini-3.1-flash-lite",
                "GROQ_OCR_MODEL": "qwen/qwen3.8-27b",
            },
            clear=False,
        ):
            config = OcrCorrectionConfig.from_environment()
        self.assertTrue(config.gemini_enabled)
        self.assertTrue(config.groq_enabled)
        self.assertNotIn("new-gemini-secret", repr(config))
        self.assertEqual(
            [provider.name for provider in OcrCorrectionOrchestrator(config).providers],
            ["gemini_3_5", "gemini_3_1", "groq_qwen", "ollama_qwen3_vl"],
        )
        with patch.dict(
            os.environ,
            {
                "GEMINI_OCR_PRIMARY_MODEL": "gemini-custom-preview-2",
                "GEMINI_OCR_FALLBACK_MODEL": "gemini-2.5-flash-lite",
                "GROQ_OCR_MODEL": "qwen/qwen-2.5-vl-72b-instruct",
            },
            clear=False,
        ):
            configured_models = OcrCorrectionConfig.from_environment()
        self.assertEqual(
            (
                configured_models.gemini_primary_model,
                configured_models.gemini_fallback_model,
                configured_models.groq_model,
            ),
            (
                "gemini-custom-preview-2",
                "gemini-2.5-flash-lite",
                "qwen/qwen-2.5-vl-72b-instruct",
            ),
        )
        with patch.dict(
            os.environ,
            {"GEMINI_OCR_PRIMARY_MODEL": "not a valid model id"},
            clear=False,
        ):
            with self.assertRaises(OcrConfigurationError):
                OcrCorrectionConfig.from_environment()
        with patch.dict(os.environ, {"OCR_CLOUD_TIMEOUT_SECONDS": "0"}, clear=False):
            with self.assertRaises(OcrConfigurationError):
                OcrCorrectionConfig.from_environment()

    def test_empty_env_model_defaults_match_ai_capability_router(self):
        with patch.dict(os.environ, {}, clear=True):
            config = OcrCorrectionConfig.from_environment()
        self.assertEqual(config.gemini_primary_model, "gemini-3.1-flash-lite")
        self.assertEqual(config.gemini_fallback_model, "gemini-3.5-flash-lite")
        self.assertEqual(config.groq_model, "qwen/qwen3.8-27b")


class ProviderHttpErrorClassificationTests(unittest.TestCase):
    def test_gemini_http_statuses_and_shared_credential_disablement(self):
        provider = GeminiOcrProvider(
            name="gemini_3_5",
            model="gemini-3.5-flash-lite",
            api_key="test-key",
            timeout_seconds=2,
        )
        cases = {
            400: ("PROVIDER_REJECTED", False),
            401: ("PROVIDER_AUTHENTICATION", True),
            403: ("PROVIDER_AUTHENTICATION", True),
            404: ("MODEL_UNAVAILABLE", False),
            429: ("PROVIDER_QUOTA", True),
            500: ("PROVIDER_UNAVAILABLE", True),
            503: ("PROVIDER_UNAVAILABLE", True),
        }
        for status_code, (code, disables_family) in cases.items():
            with self.subTest(status_code=status_code):
                error = provider._http_error(status_code)
                self.assertEqual(error.code, code)
                self.assertEqual(error.disables_family, disables_family)

    def test_groq_http_statuses_disable_only_invalid_credentials(self):
        provider = GroqOcrProvider(
            model="qwen/qwen3.8-27b",
            api_key="test-key",
            timeout_seconds=2,
        )
        cases = {
            400: ("PROVIDER_REJECTED", False),
            401: ("PROVIDER_AUTHENTICATION", True),
            403: ("PROVIDER_AUTHENTICATION", True),
            404: ("MODEL_UNAVAILABLE", False),
            429: ("PROVIDER_QUOTA", True),
            500: ("PROVIDER_UNAVAILABLE", True),
            503: ("PROVIDER_UNAVAILABLE", True),
        }
        for status_code, (code, disables_family) in cases.items():
            with self.subTest(status_code=status_code):
                error = provider._http_error(
                    httpx.Response(
                        status_code,
                        headers={"x-request-id": "req_test-123"},
                        json={
                            "error": {
                                "type": "invalid_request_error",
                                "code": "schema_rejected",
                                "message": "must never be logged",
                            }
                        },
                    )
                )
                self.assertEqual(error.code, code)
                self.assertEqual(error.disables_family, disables_family)
                self.assertEqual(error.upstream_status_code, status_code)
                self.assertEqual(error.upstream_error_type, "invalid_request_error")
                self.assertEqual(error.upstream_error_code, "schema_rejected")
                self.assertEqual(error.upstream_request_id, "req_test-123")


class CloudProviderBoundaryTests(unittest.IsolatedAsyncioTestCase):
    @patch.dict(os.environ, {"VIREAD_BOOK_IMAGE_REVIEW_ENABLED": "false"})
    async def test_book_proofreading_sends_only_text_even_on_local_schema_retry(self):
        seen = []

        async def handler(request):
            body = json.loads(request.content)
            payload = json.dumps(body, ensure_ascii=False)
            self.assertIn("ngay xua.", payload)
            self.assertIn("chính tả", payload)
            for image_field in ("SOURCE PAGE IMAGE", "data:image", "inline_data", "image_url", '"images"'):
                self.assertNotIn(image_field, payload)
            seen.append(request.url.host)
            result = json.dumps({"chunk_id": 0, "corrected_words": ["ngày", "xưa."],
                                 "uncertain_word_indices": []}, ensure_ascii=False)
            if "contents" in body:
                return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": result}]}}]})
            if "response_format" in body:
                return httpx.Response(200, json={"choices": [{"message": {"content": result}}]})
            if body["format"] != "json":
                return httpx.Response(422)
            return httpx.Response(200, json={"message": {"content": result}, "done_reason": "stop"})

        transport = httpx.MockTransport(handler)
        cfg = _config()
        for provider in (
            GeminiOcrProvider(name="gemini_3_5", model="gemini-3.5-flash-lite", api_key="fixture",
                              timeout_seconds=2, transport=transport),
            GroqOcrProvider(model="qwen/qwen3.8-27b", api_key="fixture", timeout_seconds=2, transport=transport),
            OllamaOcrProvider(cfg.local, transport=transport),
        ):
            with self.subTest(model=provider.model), patch(
                "app.services.ocr_ai.orchestrator._prepare_source_image",
                side_effect=AssertionError("no need to prepare an image for a spelling check"),
            ):
                result = await OcrCorrectionOrchestrator(cfg, providers=[provider]).correct(
                    "ngay xua.", None, _boxes(2),
                )
                self.assertEqual(result, "ngày xưa.")
            await provider.aclose()
        self.assertEqual(len(seen), 4)

    async def test_gemini_sends_image_text_schema_and_model_without_key_in_url(self):
        plan = chunk_ocr_text("ngay xua.", _config().local.chunking)
        seen = []

        async def handler(request):
            seen.append(request)
            body = json.loads(request.content)
            self.assertEqual(request.headers["x-goog-api-key"], "fresh-key")
            self.assertNotIn("fresh-key", str(request.url))
            self.assertEqual(
                request.url.path,
                "/v1beta/models/gemini-3.5-flash-lite:generateContent",
            )
            self.assertEqual(body["generationConfig"]["responseMimeType"], "application/json")
            self.assertEqual(
                body["generationConfig"]["responseJsonSchema"]["required"],
                ["chunk_id", "corrected_words", "uncertain_word_indices"],
            )
            self.assertIn("inline_data", body["contents"][0]["parts"][1])
            result = {
                "chunk_id": 0,
                "corrected_words": ["ngày", "xưa."],
                "uncertain_word_indices": [],
            }
            return httpx.Response(
                200,
                json={"candidates": [{"content": {"parts": [{"text": json.dumps(result)}]}}]},
            )

        provider = GeminiOcrProvider(
            name="gemini_3_5",
            model="gemini-3.5-flash-lite",
            api_key="fresh-key",
            timeout_seconds=2,
            transport=httpx.MockTransport(handler),
        )
        result = await provider.correct_chunk(
            chunk=plan.chunks[0], image_bytes=_image(), image_mime_type="image/jpeg"
        )
        self.assertEqual(result.corrected_words, ("ngày", "xưa."))
        self.assertIn("gemini-3.5-flash-lite", str(seen[0].url))

    async def test_groq_sends_data_image_and_rejects_invalid_json(self):
        plan = chunk_ocr_text("ngay xua.", _config().local.chunking)

        async def handler(request):
            body = json.loads(request.content)
            self.assertEqual(body["model"], "qwen/qwen3.8-27b")
            self.assertTrue(
                body["messages"][1]["content"][1]["image_url"]["url"].startswith(
                    "data:image/jpeg;base64,"
                )
            )
            return httpx.Response(
                200,
                json={"choices": [{"message": {"content": "{not-json"}}]},
            )

        provider = GroqOcrProvider(
            model="qwen/qwen3.8-27b",
            api_key="fresh-key",
            timeout_seconds=2,
            transport=httpx.MockTransport(handler),
        )
        with self.assertRaises(OcrProviderError) as caught:
            await provider.correct_chunk(
                chunk=plan.chunks[0], image_bytes=_image(), image_mime_type="image/jpeg"
            )
        self.assertEqual(caught.exception.code, "INVALID_JSON")

    async def test_groq_accepts_multimodal_structured_response(self):
        plan = chunk_ocr_text("ngay xua.", _config().local.chunking)

        async def handler(request):
            body = json.loads(request.content)
            self.assertEqual(
                str(request.url), "https://api.groq.com/openai/v1/chat/completions"
            )
            self.assertEqual(request.headers["Authorization"], "Bearer fresh-key")
            self.assertEqual(body["model"], "qwen/qwen3.8-27b")
            self.assertEqual(body["response_format"], {"type": "json_object"})
            self.assertIn("text", body["messages"][1]["content"][0])
            self.assertIn(
                '"corrected_words" must contain exactly 2 strings',
                body["messages"][1]["content"][0]["text"],
            )
            self.assertTrue(
                body["messages"][1]["content"][1]["image_url"]["url"].startswith(
                    "data:image/jpeg;base64,"
                )
            )
            result = {
                "chunk_id": 0,
                "corrected_words": ["ngày", "xưa."],
                "uncertain_word_indices": [],
            }
            return httpx.Response(
                200,
                json={"choices": [{"message": {"content": json.dumps(result)}}]},
            )

        provider = GroqOcrProvider(
            model="qwen/qwen3.8-27b",
            api_key="fresh-key",
            timeout_seconds=2,
            transport=httpx.MockTransport(handler),
        )
        result = await provider.correct_chunk(
            chunk=plan.chunks[0], image_bytes=_image(), image_mime_type="image/jpeg"
        )
        self.assertEqual(result.corrected_words, ("ngày", "xưa."))

    async def test_cloud_provider_timeout_and_network_errors_are_classified(self):
        plan = chunk_ocr_text("ngay", _config().local.chunking)
        factories = (
            lambda transport: GeminiOcrProvider(
                name="gemini_3_5",
                model="gemini-3.5-flash-lite",
                api_key="fresh-key",
                timeout_seconds=2,
                transport=transport,
            ),
            lambda transport: GroqOcrProvider(
                model="qwen/qwen3.8-27b",
                api_key="fresh-key",
                timeout_seconds=2,
                transport=transport,
            ),
        )
        for factory in factories:
            for provider_error, expected_code in (
                (httpx.ConnectTimeout("timeout"), "PROVIDER_TIMEOUT"),
                (httpx.ConnectError("network"), "PROVIDER_NETWORK"),
            ):
                async def handler(_request, error=provider_error):
                    raise error

                provider = factory(httpx.MockTransport(handler))
                with self.subTest(
                    provider=provider.name, error=expected_code
                ), self.assertRaises(OcrProviderError) as caught:
                    await provider.correct_chunk(
                        chunk=plan.chunks[0],
                        image_bytes=_image(),
                        image_mime_type="image/jpeg",
                    )
                self.assertEqual(caught.exception.code, expected_code)


class OllamaProviderBoundaryTests(unittest.IsolatedAsyncioTestCase):
    async def test_disables_thinking_and_only_accepts_final_content(self):
        plan = chunk_ocr_text("ngay xua.", _config().local.chunking)
        seen = []

        async def handler(request):
            payload = json.loads(request.content)
            seen.append(payload)
            self.assertEqual(
                str(request.url), "http://127.0.0.1:11434/api/chat"
            )
            self.assertEqual(payload["model"], "qwen3-vl:4b-instruct-q4_K_M")
            self.assertEqual(len(payload["messages"][0]["images"]), 1)
            self.assertTrue(payload["messages"][0]["images"][0])
            result = {
                "chunk_id": plan.chunks[0].chunk_id,
                "corrected_words": [token.text for token in plan.chunks[0].tokens],
                "uncertain_word_indices": [],
            }
            return httpx.Response(
                200,
                json={
                    "message": {
                        "content": json.dumps(result, ensure_ascii=False),
                        "thinking": "intermediate reasoning is ignored",
                    },
                    "done_reason": "stop",
                },
            )

        provider = OllamaOcrProvider(
            _config().local, transport=httpx.MockTransport(handler)
        )
        result = await provider.correct_chunk(
            chunk=plan.chunks[0], image_bytes=_image(), image_mime_type="image/jpeg"
        )
        self.assertIs(seen[0]["think"], False)
        self.assertEqual(result.corrected_words, tuple(token.text for token in plan.chunks[0].tokens))

    async def test_rejects_answer_returned_only_in_thinking_field(self):
        plan = chunk_ocr_text("ngay xua.", _config().local.chunking)
        result = {
            "chunk_id": plan.chunks[0].chunk_id,
            "corrected_words": [token.text for token in plan.chunks[0].tokens],
            "uncertain_word_indices": [],
        }

        async def handler(_request):
            return httpx.Response(
                200,
                json={
                    "message": {
                        "content": "",
                        "thinking": json.dumps(result, ensure_ascii=False),
                    },
                    "done_reason": "stop",
                },
            )

        provider = OllamaOcrProvider(
            _config().local, transport=httpx.MockTransport(handler)
        )
        with self.assertRaises(OcrProviderError) as caught:
            await provider.correct_chunk(
                chunk=plan.chunks[0], image_bytes=_image(), image_mime_type="image/jpeg"
            )
        self.assertEqual(caught.exception.code, "EMPTY_CONTENT")


class OcrFallbackOrchestratorTests(unittest.IsolatedAsyncioTestCase):
    async def test_standalone_punctuation_is_preserved_without_a_word_box(self):
        calls = []
        result = await OcrCorrectionOrchestrator(
            _config(), providers=[_Provider("gemini_3_5", calls)]
        ).correct(
            "Bé — đi",
            _image(),
            _boxes(2),
            word_normalizer=normalize_word,
        )

        self.assertEqual(result, "Bé — đi")
        self.assertEqual(calls[0][4], ("Bé", "đi"))

    async def test_provider_start_and_success_diagnostics_describe_real_call(self):
        calls = []
        provider = _Provider("gemini_3_5", calls)
        provider.model = "gemini-3.5-flash-lite"
        with self.assertLogs(
            "app.services.ocr_ai.orchestrator", level=logging.INFO
        ) as logs:
            await OcrCorrectionOrchestrator(
                _config(), providers=[provider]
            ).correct("ngay", _image(), _boxes(1))

        events = [
            json.loads(line.split("readalong_diagnostic ", 1)[1])
            for line in logs.output
        ]
        self.assertEqual(
            [event["event"] for event in events],
            ["ocr_provider_started", "ocr_provider_succeeded"],
        )
        self.assertEqual(events[0]["provider"], "gemini_3_5")
        self.assertEqual(events[0]["model"], "gemini-3.5-flash-lite")
        self.assertEqual(events[0]["chunk_id"], 0)
        self.assertEqual(events[1]["provider"], "gemini_3_5")
        self.assertGreaterEqual(events[1]["elapsed_ms"], 0)
        self.assertNotIn("ngay", "\n".join(logs.output))

    async def test_primary_success_including_unchanged_words_does_not_fallback(self):
        calls = []
        providers = [_Provider("gemini_3_5", calls), _Provider("groq_qwen", calls)]
        result = await OcrCorrectionOrchestrator(
            _config(), providers=providers
        ).correct("ngay xua.", _image(), _boxes(2))
        self.assertEqual(result, "ngay xua.")
        self.assertEqual([entry[0] for entry in calls], ["gemini_3_5"])

    async def test_timeout_falls_to_groq_then_stops(self):
        calls = []
        providers = [
            _Provider(
                "gemini_3_5",
                calls,
                error=OcrProviderError(
                    provider="gemini_3_5", code="PROVIDER_TIMEOUT", status_code=504
                ),
            ),
            _Provider("groq_qwen", calls),
            _Provider("gemini_3_1", calls),
        ]
        result = await OcrCorrectionOrchestrator(
            _config(), providers=providers
        ).correct("ngay xua.", _image(), _boxes(2))
        self.assertEqual(result, "ngay xua.")
        self.assertEqual([entry[0] for entry in calls], ["gemini_3_5", "groq_qwen"])

    async def test_gemini_models_fail_in_order_before_groq(self):
        calls = []
        providers = [
            _Provider(
                "gemini_3_5",
                calls,
                error=OcrProviderError(provider="gemini_3_5", code="PROVIDER_TIMEOUT"),
            ),
            _Provider(
                "gemini_3_1",
                calls,
                error=OcrProviderError(provider="gemini_3_1", code="PROVIDER_QUOTA"),
            ),
            _Provider("groq_qwen", calls),
            _Provider("ollama_qwen3_vl", calls),
        ]
        result = await OcrCorrectionOrchestrator(
            _config(), providers=providers
        ).correct("ngay xua.", _image(), _boxes(2))
        self.assertEqual(result, "ngay xua.")
        self.assertEqual(
            [entry[0] for entry in calls], ["gemini_3_5", "gemini_3_1", "groq_qwen"]
        )

    async def test_all_cloud_failures_advance_to_ollama_last(self):
        calls = []
        providers = [
            _Provider(
                "gemini_3_5",
                calls,
                error=OcrProviderError(provider="gemini_3_5", code="PROVIDER_TIMEOUT"),
            ),
            _Provider(
                "groq_qwen",
                calls,
                error=OcrProviderError(provider="groq_qwen", code="PROVIDER_TIMEOUT"),
            ),
            _Provider(
                "gemini_3_1",
                calls,
                error=OcrProviderError(provider="gemini_3_1", code="PROVIDER_TIMEOUT"),
            ),
            _Provider("ollama_qwen3_vl", calls),
        ]
        result = await OcrCorrectionOrchestrator(
            _config(), providers=providers
        ).correct("ngay xua.", _image(), _boxes(2))
        self.assertEqual(result, "ngay xua.")
        self.assertEqual(
            [entry[0] for entry in calls],
            ["gemini_3_5", "groq_qwen", "gemini_3_1", "ollama_qwen3_vl"],
        )

    async def test_disabled_cloud_flag_calls_only_ollama_even_with_keys(self):
        calls = []
        local_provider = _Provider("ollama_qwen3_vl", calls)
        with (
            patch.dict(
                os.environ,
                {
                    "OCR_CLOUD_CORRECTION_ENABLED": "false",
                    "GEMINI_API_KEY": "gemini-test-key",
                    "GROQ_API_KEY": "groq-test-key",
                },
                clear=True,
            ),
            patch(
                "app.services.ocr_ai.orchestrator.GeminiOcrProvider",
                side_effect=AssertionError("cloud provider must not be built"),
            ),
            patch(
                "app.services.ocr_ai.orchestrator.GroqOcrProvider",
                side_effect=AssertionError("cloud provider must not be built"),
            ),
            patch(
                "app.services.ocr_ai.orchestrator.OllamaOcrProvider",
                return_value=local_provider,
            ),
            patch("app.services.ocr_ai.orchestrator.log_diagnostic"),
        ):
            config = OcrCorrectionConfig.from_environment()
            orchestrator = OcrCorrectionOrchestrator(config)
            result = await orchestrator.correct("ngay xua.", _image(), _boxes(2))
        self.assertEqual(result, "ngay xua.")
        self.assertEqual([provider.name for provider in orchestrator.providers], ["ollama_qwen3_vl"])
        self.assertEqual([entry[0] for entry in calls], ["ollama_qwen3_vl"])

    async def test_uncertain_word_falls_forward_and_keeps_confirmed_word(self):
        calls = []
        providers = [
            _Provider(
                "gemini_3_5",
                calls,
                result=ChunkCorrectionResult(0, ("ngày", "xua"), (1,)),
            ),
            _Provider(
                "groq_qwen",
                calls,
                result=ChunkCorrectionResult(0, ("ngay", "xưa"), ()),
            ),
            _Provider("gemini_3_1", calls),
        ]
        with self.assertLogs("app.services.ocr_ai.orchestrator", level=logging.WARNING) as logs:
            result = await OcrCorrectionOrchestrator(
                _config(), providers=providers
            ).correct("ngay xua", _image(), _boxes(2))
        self.assertEqual(result, "ngày xưa")
        self.assertEqual([entry[0] for entry in calls], ["gemini_3_5", "groq_qwen"])
        self.assertEqual(calls[1][4], ("ngày", "xua"))
        self.assertEqual(calls[1][5], "ngày xua")
        self.assertIn("UNCERTAIN_TOKENS", "\n".join(logs.output))
        self.assertNotIn("ngay xua", "\n".join(logs.output))

    async def test_all_cloud_providers_uncertain_preserves_original_without_ollama(self):
        calls = []
        partial = ChunkCorrectionResult(0, ("ngay",), (0,))
        providers = [
            _Provider(name, calls, result=partial)
            for name in ("gemini_3_5", "groq_qwen", "gemini_3_1", "ollama_qwen3_vl")
        ]
        with self.assertLogs("app.services.ocr_ai.orchestrator", level=logging.WARNING) as logs:
            result = await OcrCorrectionOrchestrator(
                _config(), providers=providers
            ).correct("ngay", _image(), _boxes(1))
        self.assertEqual(result, "ngay")
        self.assertEqual(
            [entry[0] for entry in calls],
            ["gemini_3_5", "groq_qwen", "gemini_3_1"],
        )
        output = "\n".join(logs.output)
        self.assertIn("ocr_uncertain_tokens_preserved", output)
        self.assertIn('"uncertain_count":1', output)
        self.assertNotIn('"text"', output)

    async def test_unexpected_provider_error_falls_back_without_logging_exception_text(self):
        calls = []
        providers = [
            _Provider("gemini_3_5", calls, error=RuntimeError("secret payload must not leak")),
            _Provider("groq_qwen", calls),
        ]
        with self.assertLogs("app.services.ocr_ai.orchestrator", level=logging.ERROR) as logs:
            result = await OcrCorrectionOrchestrator(
                _config(), providers=providers
            ).correct("ngay xua.", _image(), _boxes(2))
        self.assertEqual(result, "ngay xua.")
        self.assertEqual([entry[0] for entry in calls], ["gemini_3_5", "groq_qwen"])
        self.assertNotIn("secret payload", "\n".join(logs.output))

    async def test_google_auth_error_skips_later_gemini_but_reaches_ollama(self):
        calls = []
        providers = [
            _Provider(
                "gemini_3_5",
                calls,
                error=OcrProviderError(
                    provider="gemini_3_5",
                    code="PROVIDER_AUTHENTICATION",
                    disables_family=True,
                ),
            ),
            _Provider(
                "groq_qwen",
                calls,
                error=OcrProviderError(provider="groq_qwen", code="PROVIDER_TIMEOUT"),
            ),
            _Provider("gemini_3_1", calls),
            _Provider("ollama_qwen3_vl", calls),
        ]
        result = await OcrCorrectionOrchestrator(
            _config(), providers=providers
        ).correct("ngay xua.", _image(), _boxes(2))
        self.assertEqual(result, "ngay xua.")
        self.assertEqual(
            [entry[0] for entry in calls],
            ["gemini_3_5", "groq_qwen", "ollama_qwen3_vl"],
        )

    async def test_groq_auth_error_disables_groq_and_advances_to_gemini_fallback(self):
        calls = []
        providers = [
            _Provider("gemini_3_5", calls, error=OcrProviderError(
                provider="gemini_3_5", code="PROVIDER_TIMEOUT"
            )),
            _Provider("groq_qwen", calls, error=OcrProviderError(
                provider="groq_qwen", code="PROVIDER_AUTHENTICATION", disables_family=True
            )),
            _Provider("gemini_3_1", calls),
            _Provider("ollama_qwen3_vl", calls),
        ]
        result = await OcrCorrectionOrchestrator(
            _config(), providers=providers
        ).correct("ngay xua.", _image(), _boxes(2))
        self.assertEqual(result, "ngay xua.")
        self.assertEqual(
            [entry[0] for entry in calls],
            ["gemini_3_5", "groq_qwen", "gemini_3_1"],
        )

    async def test_fallback_is_independent_for_each_chunk_and_failure_is_fail_closed(self):
        calls = []

        def primary_result(chunk):
            if chunk.chunk_id == 0:
                raise AssertionError("primary should fail through provider error")
            return ChunkCorrectionResult(
                chunk.chunk_id, tuple(token.text for token in chunk.tokens), ()
            )

        class FirstChunkFailure(_Provider):
            async def correct_chunk(self, *, chunk, image_bytes, image_mime_type):
                self._calls.append((self.name, chunk.chunk_id, image_mime_type, bool(image_bytes)))
                if chunk.chunk_id == 0:
                    raise OcrProviderError(provider=self.name, code="INVALID_RESPONSE")
                return primary_result(chunk)

        providers = [FirstChunkFailure("gemini_3_5", calls), _Provider("groq_qwen", calls)]
        result = await OcrCorrectionOrchestrator(
            _config(max_words=1), providers=providers
        ).correct("một hai", _image(), _boxes(2))
        self.assertEqual(result, "một hai")
        self.assertEqual(
            [(entry[0], entry[1]) for entry in calls],
            [("gemini_3_5", 0), ("groq_qwen", 0), ("gemini_3_5", 1)],
        )

        failures = [
            _Provider(
                "gemini_3_5",
                [],
                error=OcrProviderError(provider="gemini_3_5", code="INVALID_RESPONSE"),
            ),
            _Provider(
                "ollama_qwen3_vl",
                [],
                error=OcrProviderError(provider="ollama_qwen3_vl", code="PROVIDER_NETWORK"),
            ),
        ]
        with self.assertRaises(OcrOrchestrationError):
            await OcrCorrectionOrchestrator(
                _config(), providers=failures
            ).correct("ngay", _image(), _boxes(1))


class OcrStructuredValidationTests(unittest.TestCase):
    def setUp(self):
        self.chunk = chunk_ocr_text(
            "‘ngay,’ xua-tu",
            _config().local.chunking,
        ).chunks[0]

    def test_unchanged_and_uncertain_tokens_are_valid(self):
        result = validate_chunk_result(
            {
                "chunk_id": self.chunk.chunk_id,
                "corrected_words": ["‘ngay,’", "xua-tu"],
                "uncertain_word_indices": [0, 1],
            },
            chunk=self.chunk,
            provider="test",
        )
        self.assertEqual(result.corrected_words, ("‘ngay,’", "xua-tu"))

    def test_preserves_source_boundary_punctuation_when_model_changes_it(self):
        result = validate_chunk_result(
            {
                "chunk_id": self.chunk.chunk_id,
                "corrected_words": ["“ngày.”", "xua-tu"],
                "uncertain_word_indices": [],
            },
            chunk=self.chunk,
            provider="test",
        )
        self.assertEqual(result.corrected_words, ("‘ngày,’", "xua-tu"))

    def test_uncertain_word_change_is_kept_as_original(self):
        result = validate_chunk_result(
            {
                "chunk_id": self.chunk.chunk_id,
                "corrected_words": ["‘ngày,’", "xua-tu"],
                "uncertain_word_indices": [0],
            },
            chunk=self.chunk,
            provider="test",
        )
        self.assertEqual(result.corrected_words, ("‘ngay,’", "xua-tu"))
        self.assertEqual(result.uncertain_word_indices, (0,))

    def test_internal_punctuation_drift_keeps_source_token_and_marks_uncertain(self):
        result = validate_chunk_result(
            {
                "chunk_id": self.chunk.chunk_id,
                "corrected_words": ["‘ngay,’", "xuatu"],
                "uncertain_word_indices": [],
            },
            chunk=self.chunk,
            provider="test",
        )
        self.assertEqual(result.corrected_words, ("‘ngay,’", "xua-tu"))
        self.assertEqual(result.uncertain_word_indices, (1,))

    def test_suspected_reorder_preserves_original_words_and_marks_uncertain(self):
        reordered_chunk = chunk_ocr_text(
            "ngay xua", _config().local.chunking
        ).chunks[0]
        reordered = {
            "chunk_id": reordered_chunk.chunk_id,
            "corrected_words": ["xua", "ngay"],
            "uncertain_word_indices": [],
        }
        result = validate_chunk_result(reordered, chunk=reordered_chunk, provider="test")
        self.assertEqual(result.corrected_words, ("ngay", "xua"))
        self.assertEqual(result.uncertain_word_indices, (0, 1))

        duplicate_source_word = {
            "chunk_id": reordered_chunk.chunk_id,
            "corrected_words": ["xua", "xua"],
            "uncertain_word_indices": [],
        }
        result = validate_chunk_result(
            duplicate_source_word, chunk=reordered_chunk, provider="test"
        )
        self.assertEqual(result.corrected_words, ("ngay", "xua"))
        self.assertEqual(result.uncertain_word_indices, (0,))

    def test_rejects_split(self):
        cases = [(["‘ngay moi,’", "xua-tu"], [])]
        for corrected, uncertain in cases:
            with self.subTest(corrected=corrected), self.assertRaises(OcrProviderError):
                validate_chunk_result(
                    {
                        "chunk_id": self.chunk.chunk_id,
                        "corrected_words": corrected,
                        "uncertain_word_indices": uncertain,
                    },
                    chunk=self.chunk,
                    provider="test",
                )

    def test_rejects_token_count_mismatch(self):
        with self.assertRaises(OcrProviderError):
            validate_chunk_result(
                {
                    "chunk_id": self.chunk.chunk_id,
                    "corrected_words": ["ngày"],
                    "uncertain_word_indices": [],
                },
                chunk=self.chunk,
                provider="test",
            )

    def test_repeated_word_vietnamese_diacritic_fix_is_accepted_while_exact_swap_is_rejected(self):
        repeated_chunk = chunk_ocr_text(
            "một con mèo và mot con chó di đi", _config().local.chunking
        ).chunks[0]
        result = validate_chunk_result(
            {
                "chunk_id": repeated_chunk.chunk_id,
                "corrected_words": ["một", "con", "mèo", "và", "một", "con", "chó", "đi", "đi"],
                "uncertain_word_indices": [],
            },
            chunk=repeated_chunk,
            provider="test",
        )
        self.assertEqual(
            result.corrected_words,
            ("một", "con", "mèo", "và", "một", "con", "chó", "đi", "đi"),
        )
        self.assertEqual(result.uncertain_word_indices, ())

        swap_chunk = chunk_ocr_text("ngay ngày", _config().local.chunking).chunks[0]
        swapped = validate_chunk_result(
            {
                "chunk_id": swap_chunk.chunk_id,
                "corrected_words": ["ngày", "ngay"],
                "uncertain_word_indices": [],
            },
            chunk=swap_chunk,
            provider="test",
        )
        self.assertEqual(swapped.corrected_words, ("ngay", "ngày"))
        self.assertEqual(swapped.uncertain_word_indices, (0, 1))

    def test_chunk_prompt_uses_zero_based_local_indices_for_later_chunks(self):
        plan = chunk_ocr_text(
            "một hai ba bốn năm sáu",
            _config(max_words=2).local.chunking,
        )
        self.assertGreaterEqual(len(plan.chunks), 2)
        second_chunk = plan.chunks[1]
        prompt = chunk_prompt(second_chunk)
        words_json = prompt.split("SOURCE WORDS JSON (only these words may be returned, in this order):\n", 1)[1]
        words = json.loads(words_json)
        self.assertEqual([item["index"] for item in words], list(range(second_chunk.expected_word_count)))


class OcrProviderHardeningTests(unittest.IsolatedAsyncioTestCase):
    async def test_gemini_http_errors_preserve_upstream_status_code(self):
        chunk = chunk_ocr_text("ngay xua.", _config().local.chunking).chunks[0]
        for status_code, expected_code in (
            (401, "PROVIDER_AUTHENTICATION"),
            (429, "PROVIDER_QUOTA"),
            (404, "MODEL_UNAVAILABLE"),
            (503, "PROVIDER_UNAVAILABLE"),
            (400, "PROVIDER_REJECTED"),
        ):
            with self.subTest(status_code=status_code):
                transport = httpx.MockTransport(
                    lambda _req, code=status_code: httpx.Response(code, json={"error": {"message": "raw detail"}})
                )
                provider = GeminiOcrProvider(
                    name="gemini_3_5",
                    model="gemini-test",
                    api_key="test-key",
                    timeout_seconds=5,
                    transport=transport,
                )
                with self.assertRaises(OcrProviderError) as caught:
                    await provider.correct_chunk(
                        chunk=chunk, image_bytes=_image(), image_mime_type="image/jpeg"
                    )
                self.assertEqual(caught.exception.code, expected_code)
                self.assertEqual(caught.exception.upstream_status_code, status_code)

    async def test_ollama_provider_retries_with_json_mode_on_schema_400_or_422(self):
        chunk = chunk_ocr_text("ngay xua.", _config().local.chunking).chunks[0]
        for reject_status in (400, 422):
            with self.subTest(reject_status=reject_status):
                requests_seen = []

                async def handler(request: httpx.Request):
                    payload = json.loads(request.content)
                    requests_seen.append(payload)
                    if len(requests_seen) == 1:
                        return httpx.Response(reject_status, json={"error": "schema unsupported"})
                    return httpx.Response(
                        200,
                        json={
                            "message": {
                                "content": json.dumps(
                                    {
                                        "chunk_id": chunk.chunk_id,
                                        "corrected_words": ["ngày", "xưa."],
                                        "uncertain_word_indices": [],
                                    },
                                    ensure_ascii=False,
                                )
                            }
                        },
                    )

                provider = OllamaOcrProvider(
                    _config().local,
                    transport=httpx.MockTransport(handler),
                )
                result = await provider.correct_chunk(
                    chunk=chunk, image_bytes=_image(), image_mime_type="image/jpeg"
                )
                self.assertEqual(result.corrected_words, ("ngày", "xưa."))
                self.assertEqual(len(requests_seen), 2)
                self.assertIsInstance(requests_seen[0]["format"], dict)
                self.assertEqual(requests_seen[1]["format"], "json")
                self.assertIs(requests_seen[1]["think"], False)
                self.assertIn("corrected_words", requests_seen[1]["messages"][0]["content"])

    async def test_slow_cloud_providers_do_not_starve_local_ollama_fallback(self):
        calls = []
        events = []

        class SlowCloudProvider:
            def __init__(self, name: str, family: str):
                self.name = name
                self.family = family
                self.model = f"{name}-model"

            async def correct_chunk(self, *, chunk, image_bytes, image_mime_type):
                calls.append(self.name)
                await asyncio.sleep(5.0)
                return ChunkCorrectionResult(chunk.chunk_id, tuple(t.text for t in chunk.tokens), ())

        class FastOllamaProvider:
            name = "ollama_qwen3_vl"
            family = "ollama"
            model = "qwen3-vl:4b-instruct-q4_K_M"

            async def correct_chunk(self, *, chunk, image_bytes, image_mime_type):
                calls.append(self.name)
                return ChunkCorrectionResult(chunk.chunk_id, ("ngày", "xưa."), ())

        cfg = OcrCorrectionConfig(
            cloud_timeout_seconds=5,
            total_timeout_seconds=1,
            local=LocalOcrConfig(
                timeout_seconds=1,
                total_timeout_seconds=1,
                chunking=ChunkingConfig(
                    max_bytes=100, max_words=10, max_chunks=10,
                    context_bytes=20, max_document_bytes=1000,
                ),
            ),
        )
        result = await OcrCorrectionOrchestrator(
            cfg,
            providers=[
                SlowCloudProvider("gemini_3_5", "google"),
                SlowCloudProvider("groq_qwen", "groq"),
                FastOllamaProvider(),
            ],
        ).correct(
            "ngay xua.",
            _image(),
            _boxes(2),
            on_provider_event=events.append,
        )
        self.assertEqual(result, "ngày xưa.")
        self.assertEqual(calls, ["gemini_3_5", "groq_qwen", "ollama_qwen3_vl"])
        self.assertTrue(
            any(e["provider"] == "gemini_3_5" and e["error_code"] == "PROVIDER_TIMEOUT" for e in events)
        )
        self.assertTrue(
            any(e["provider"] == "ollama_qwen3_vl" and e["status"] == "succeeded" for e in events)
        )


class OcrAiRuntimeAndCircuitBreakerTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        from app.services.ocr_ai.runtime import reset_ocr_ai_runtime

        reset_ocr_ai_runtime()

    def tearDown(self) -> None:
        from app.services.ocr_ai.runtime import reset_ocr_ai_runtime

        reset_ocr_ai_runtime()

    async def test_shared_circuit_breaker_respects_retry_after_and_recovers_after_half_open(self):
        from app.services.ai_capability_router import CircuitBreakerRegistry, CircuitState
        from app.services.ocr_ai.child_safety import ChildSafetyOrchestrator
        from app.services.ocr_ai.runtime import parse_retry_after_seconds

        self.assertEqual(parse_retry_after_seconds("45"), 45.0)
        self.assertIsNone(parse_retry_after_seconds("0"))
        self.assertIsNone(parse_retry_after_seconds(None))

        now = [1000.0]
        cb = CircuitBreakerRegistry(clock=lambda: now[0], base_cooldown_seconds=10.0)
        cfg = OcrCorrectionConfig(
            cloud_enabled=True,
            gemini_api_key="g-key",
            groq_api_key="q-key",
            local_enabled=False,
            local=LocalOcrConfig(
                chunking=ChunkingConfig(
                    max_bytes=100,
                    max_words=10,
                    max_chunks=10,
                    context_bytes=20,
                    max_document_bytes=1000,
                )
            ),
        )
        ocr_google_calls = 0
        ocr_groq_calls = 0

        def ocr_handler(request: httpx.Request) -> httpx.Response:
            nonlocal ocr_google_calls, ocr_groq_calls
            payload = json.dumps(
                {
                    "chunk_id": 0,
                    "corrected_words": ["Mèo", "con"],
                    "uncertain_word_indices": [],
                }
            )
            if "generativelanguage.googleapis.com" in str(request.url):
                ocr_google_calls += 1
                if now[0] < 1045.0:
                    return httpx.Response(
                        429,
                        headers={"Retry-After": "45"},
                        json={"error": {"message": "rate limited"}},
                    )
                return httpx.Response(
                    200,
                    json={"candidates": [{"content": {"parts": [{"text": payload}]}}]},
                )
            ocr_groq_calls += 1
            return httpx.Response(
                200,
                json={"choices": [{"message": {"content": payload}}]},
            )

        transport = httpx.MockTransport(ocr_handler)

        def make_providers():
            return [
                GeminiOcrProvider(
                    name="gemini_3_5",
                    model=cfg.gemini_primary_model,
                    api_key="g-key",
                    timeout_seconds=5,
                    transport=transport,
                ),
                GeminiOcrProvider(
                    name="gemini_3_1",
                    model=cfg.gemini_fallback_model,
                    api_key="g-key",
                    timeout_seconds=5,
                    transport=transport,
                ),
                GroqOcrProvider(
                    model=cfg.groq_model,
                    api_key="q-key",
                    timeout_seconds=5,
                    transport=transport,
                ),
            ]

        # Request 1: Gemini hits 429 Retry-After: 45 -> trips quota_group:gemini_free_shared -> Groq succeeds.
        res1 = await OcrCorrectionOrchestrator(
            cfg, providers=make_providers(), circuit_breaker=cb
        ).correct("Meo con", _image(), _boxes(2))
        self.assertEqual(res1, "Mèo con")
        self.assertEqual(ocr_google_calls, 1)
        self.assertEqual(ocr_groq_calls, 1)
        self.assertEqual(cb.get_state("quota_group:gemini_free_shared"), CircuitState.OPEN)

        # Request 2 at +20s: both OcrCorrectionOrchestrator & ChildSafetyOrchestrator skip Google with 0 HTTP calls.
        now[0] = 1020.0
        res2 = await OcrCorrectionOrchestrator(
            cfg, providers=make_providers(), circuit_breaker=cb
        ).correct("Meo con", _image(), _boxes(2))
        self.assertEqual(res2, "Mèo con")
        self.assertEqual(ocr_google_calls, 1)
        self.assertEqual(ocr_groq_calls, 2)

        safety_google_calls = 0
        safety_groq_calls = 0

        def safety_handler(request: httpx.Request) -> httpx.Response:
            nonlocal safety_google_calls, safety_groq_calls
            if "generativelanguage.googleapis.com" in str(request.url):
                safety_google_calls += 1
                return httpx.Response(500)
            safety_groq_calls += 1
            return httpx.Response(
                200,
                json={
                    "choices": [
                        {
                            "finish_reason": "stop",
                            "message": {
                                "content": json.dumps({"suitability": "SUITABLE", "findings": []})
                            }
                        }
                    ]
                },
            )

        safety_res = await ChildSafetyOrchestrator(
            cfg,
            transport=httpx.MockTransport(safety_handler),
            circuit_breaker=cb,
        ).analyze("Mèo con ngoan.")
        self.assertEqual(safety_res["suitability"], "SUITABLE")
        self.assertEqual(safety_google_calls, 0)
        self.assertEqual(safety_groq_calls, 1)

        # Request 3 at +46s: HALF_OPEN probe succeeds on Gemini -> circuit closes.
        now[0] = 1046.0
        res3 = await OcrCorrectionOrchestrator(
            cfg, providers=make_providers(), circuit_breaker=cb
        ).correct("Meo con", _image(), _boxes(2))
        self.assertEqual(res3, "Mèo con")
        self.assertEqual(ocr_google_calls, 2)
        self.assertEqual(cb.get_state("quota_group:gemini_free_shared"), CircuitState.CLOSED)

    async def test_auth_failure_skips_subsequent_requests_and_half_open_probe_releases_on_invalid_json(self):
        from app.services.ai_capability_router import CircuitBreakerRegistry, CircuitState
        from app.services.ocr_inference_job_service import _is_transient_post_ocr_error

        now = [2000.0]
        cb = CircuitBreakerRegistry(
            clock=lambda: now[0], base_cooldown_seconds=10.0, auth_cooldown_seconds=3600.0
        )
        cfg = OcrCorrectionConfig(
            cloud_enabled=True,
            gemini_api_key="bad-key",
            groq_api_key=None,
            local_enabled=False,
            local=LocalOcrConfig(
                chunking=ChunkingConfig(
                    max_bytes=100,
                    max_words=10,
                    max_chunks=10,
                    context_bytes=20,
                    max_document_bytes=1000,
                )
            ),
        )
        calls = 0

        def handler(_req: httpx.Request) -> httpx.Response:
            nonlocal calls
            calls += 1
            if calls == 1:
                return httpx.Response(403, json={"error": "forbidden"})
            return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": "{bad"}]}}]})

        transport = httpx.MockTransport(handler)

        def make_providers():
            return [
                GeminiOcrProvider(
                    name="gemini_3_5",
                    model=cfg.gemini_primary_model,
                    api_key="bad-key",
                    timeout_seconds=5,
                    transport=transport,
                )
            ]

        with self.assertRaises(OcrOrchestrationError) as first_err:
            await OcrCorrectionOrchestrator(
                cfg, providers=make_providers(), circuit_breaker=cb
            ).correct("Meo con", _image(), _boxes(2))
        self.assertEqual(first_err.exception.code, "ALL_PROVIDERS_FAILED")
        self.assertEqual(calls, 1)

        # Next request is immediately skipped with 0 HTTP calls and is NOT treated as transient retry.
        with self.assertRaises(OcrOrchestrationError) as second_err:
            await OcrCorrectionOrchestrator(
                cfg, providers=make_providers(), circuit_breaker=cb
            ).correct("Meo con", _image(), _boxes(2))
        self.assertEqual(second_err.exception.code, "ALL_PROVIDERS_SKIPPED")
        self.assertEqual(calls, 1)
        self.assertFalse(_is_transient_post_ocr_error(second_err.exception))
        self.assertFalse(
            _is_transient_post_ocr_error(
                OcrProviderError(provider="gemini_3_5", code="PROVIDER_AUTHENTICATION", status_code=502)
            )
        )

        # Advance past auth cooldown -> HALF_OPEN probe fails with INVALID_RESPONSE (non-circuit-tripping).
        # Probe lock must be released so the very next attempt can also probe rather than getting stuck.
        now[0] += 3601.0
        with self.assertRaises(OcrOrchestrationError):
            await OcrCorrectionOrchestrator(
                cfg, providers=make_providers(), circuit_breaker=cb
            ).correct("Meo con", _image(), _boxes(2))
        self.assertEqual(calls, 2)
        self.assertEqual(cb.get_state("provider:gemini_primary"), CircuitState.HALF_OPEN)
        allowed, _state = cb.allow_request("provider:gemini_primary")
        self.assertTrue(allowed)
        cb.release_half_open_probe("provider:gemini_primary")

    async def test_shared_http_client_is_reused_when_transport_is_none_and_closed_on_shutdown(self):
        from app.services.ocr_ai.runtime import (
            aclose_ocr_ai_http_clients,
            get_shared_ocr_ai_http_client,
        )

        gemini_a = GeminiOcrProvider(
            name="gemini_3_5", model="gemini-2.5-flash-lite", api_key="k", timeout_seconds=5
        )
        gemini_b = GeminiOcrProvider(
            name="gemini_3_1", model="gemini-2.5-flash", api_key="k", timeout_seconds=5
        )
        groq_a = GroqOcrProvider(model="llama-3.3-70b-versatile", api_key="q", timeout_seconds=5)

        c1 = gemini_a._get_client()
        c2 = gemini_b._get_client()
        c3 = groq_a._get_client()
        shared = get_shared_ocr_ai_http_client()
        self.assertIs(c1, shared)
        self.assertIs(c2, shared)
        self.assertIs(c3, shared)
        self.assertFalse(shared.is_closed)

        # Provider.aclose() must NOT close the shared pooled client.
        await gemini_a.aclose()
        self.assertFalse(shared.is_closed)

        await aclose_ocr_ai_http_clients()
        self.assertTrue(shared.is_closed)
        fresh = get_shared_ocr_ai_http_client()
        self.assertIsNot(fresh, shared)
        await aclose_ocr_ai_http_clients()

    async def test_fallback_sibling_503_does_not_disable_healthy_primary_gemini_on_next_chunk(self):
        """Regression for ALL_PROVIDERS_SKIPPED on multi-chunk parent book pages:
        Chunk 0: gemini_3_5 succeeds with uncertain tokens, gemini_3_1 returns 503
        (disables_family=True), groq_qwen returns 429 (PROVIDER_QUOTA).
        Chunks 1..3 MUST still run on healthy gemini_3_5 instead of raising ALL_PROVIDERS_SKIPPED.
        """
        from app.services.ai_capability_router import CircuitBreakerRegistry

        now = [5000.0]
        cb = CircuitBreakerRegistry(clock=lambda: now[0], base_cooldown_seconds=30.0)
        cfg = OcrCorrectionConfig(
            cloud_enabled=True,
            gemini_api_key="g-key",
            groq_api_key="q-key",
            local_enabled=False,
            local=LocalOcrConfig(
                chunking=ChunkingConfig(
                    max_bytes=100,
                    max_words=2,
                    max_chunks=10,
                    context_bytes=20,
                    max_document_bytes=1000,
                )
            ),
        )
        calls: list[tuple[str, int]] = []

        class _SiblingAwareProvider:
            def __init__(self, name: str, family: str):
                self.name = name
                self.family = family
                self.model = name

            async def correct_chunk(self, *, chunk, image_bytes, image_mime_type):
                calls.append((self.name, chunk.chunk_id))
                if self.name == "gemini_3_5":
                    # Chunk 0 has one uncertain token, triggering fallback checks.
                    uncertain = (0,) if chunk.chunk_id == 0 else ()
                    return ChunkCorrectionResult(
                        chunk.chunk_id,
                        tuple(t.text for t in chunk.tokens),
                        uncertain,
                    )
                if self.name == "gemini_3_1":
                    raise OcrProviderError(
                        provider=self.name,
                        code="PROVIDER_UNAVAILABLE",
                        status_code=503,
                        upstream_status_code=503,
                        disables_family=True,
                    )
                raise OcrProviderError(
                    provider=self.name,
                    code="PROVIDER_QUOTA",
                    status_code=503,
                    upstream_status_code=429,
                    disables_family=True,
                )

        providers = [
            _SiblingAwareProvider("gemini_3_5", "google"),
            _SiblingAwareProvider("gemini_3_1", "google"),
            _SiblingAwareProvider("groq_qwen", "groq"),
        ]
        result = await OcrCorrectionOrchestrator(
            cfg, providers=providers, circuit_breaker=cb
        ).correct("một hai ba bốn năm sáu", _image(), _boxes(6))
        self.assertEqual(result, "một hai ba bốn năm sáu")
        # Chunk 0 tries gemini_3_5 -> gemini_3_1 (503) -> groq_qwen (429);
        # Chunks 1 & 2 MUST succeed on gemini_3_5 without touching gemini_3_1 or groq_qwen again.
        self.assertEqual(
            calls,
            [
                ("gemini_3_5", 0),
                ("gemini_3_1", 0),
                ("groq_qwen", 0),
                ("gemini_3_5", 1),
                ("gemini_3_5", 2),
            ],
        )

    async def test_limit_zero_isolates_provider_without_tripping_quota_group(self):
        from app.services.ai_capability_router import CircuitBreakerRegistry, CircuitState

        now = [6000.0]
        cb = CircuitBreakerRegistry(clock=lambda: now[0], base_cooldown_seconds=30.0)
        cfg = OcrCorrectionConfig(
            cloud_enabled=True,
            gemini_api_key="g-key",
            groq_api_key="q-key",
            local_enabled=False,
            local=LocalOcrConfig(
                chunking=ChunkingConfig(
                    max_bytes=100,
                    max_words=10,
                    max_chunks=10,
                    context_bytes=20,
                    max_document_bytes=1000,
                )
            ),
        )
        calls: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            url = str(request.url)
            if cfg.gemini_primary_model in url:
                calls.append("gemini_primary")
                return httpx.Response(
                    429,
                    json={"error": {"message": "Quota exceeded for free_tier_requests, limit: 0"}},
                )
            if cfg.gemini_fallback_model in url:
                calls.append("gemini_fallback")
                payload = json.dumps(
                    {
                        "chunk_id": 0,
                        "corrected_words": ["Mèo", "con"],
                        "uncertain_word_indices": [],
                    }
                )
                return httpx.Response(
                    200,
                    json={"candidates": [{"content": {"parts": [{"text": payload}]}}]},
                )
            calls.append("unexpected")
            return httpx.Response(500)

        transport = httpx.MockTransport(handler)
        providers = [
            GeminiOcrProvider(
                name="gemini_3_5",
                model=cfg.gemini_primary_model,
                api_key="g-key",
                timeout_seconds=5,
                transport=transport,
            ),
            GeminiOcrProvider(
                name="gemini_3_1",
                model=cfg.gemini_fallback_model,
                api_key="g-key",
                timeout_seconds=5,
                transport=transport,
            ),
            GroqOcrProvider(
                model=cfg.groq_model,
                api_key="q-key",
                timeout_seconds=5,
                transport=transport,
            ),
        ]
        result = await OcrCorrectionOrchestrator(
            cfg, providers=providers, circuit_breaker=cb
        ).correct("Meo con", _image(), _boxes(2))
        self.assertEqual(result, "Mèo con")
        self.assertEqual(calls, ["gemini_primary", "gemini_fallback"])
        self.assertEqual(cb.get_state("provider:gemini_primary"), CircuitState.OPEN)
        self.assertGreater(cb.remaining_cooldown_seconds("provider:gemini_primary"), 20000.0)
        self.assertEqual(cb.get_state("quota_group:gemini_free_shared"), CircuitState.CLOSED)

    async def test_budget_exhausted_does_not_trip_circuit_breaker(self):
        from app.services.ai_capability_router import CircuitBreakerRegistry, CircuitState

        now = [7000.0]
        cb = CircuitBreakerRegistry(
            clock=lambda: now[0],
            base_cooldown_seconds=30.0,
            transient_failure_threshold=1,
        )
        cfg = OcrCorrectionConfig(
            cloud_enabled=True,
            gemini_api_key="g-key",
            groq_api_key=None,
            local_enabled=True,
            cloud_timeout_seconds=5,
            total_timeout_seconds=10,
            local=LocalOcrConfig(
                timeout_seconds=10,
                total_timeout_seconds=10,
                chunking=ChunkingConfig(
                    max_bytes=100,
                    max_words=10,
                    max_chunks=10,
                    context_bytes=20,
                    max_document_bytes=1000,
                ),
            ),
        )
        events: list[dict[str, object]] = []
        calls: list[str] = []

        class _NeverCalledCloud:
            name = "gemini_3_5"
            family = "google"
            model = "gemini-test"

            async def correct_chunk(self, *, chunk, image_bytes, image_mime_type):
                calls.append(self.name)
                raise AssertionError("Provider must not be invoked when cloud_timeout <= 0")

        class _LocalOk:
            name = "ollama_qwen3_vl"
            family = "ollama"
            model = "qwen3-vl:4b-instruct-q4_K_M"

            async def correct_chunk(self, *, chunk, image_bytes, image_mime_type):
                calls.append(self.name)
                return ChunkCorrectionResult(chunk.chunk_id, ("Mèo", "con"), ())

        orch = OcrCorrectionOrchestrator(
            cfg, providers=[_NeverCalledCloud(), _LocalOk()], circuit_breaker=cb
        )
        with patch.object(
            orch,
            "_cloud_attempt_timeout",
            side_effect=lambda *, provider, **_kw: None if orch._is_local_provider(provider) else 0.0,
        ):
            result = await orch.correct(
                "Meo con",
                _image(),
                _boxes(2),
                on_provider_event=events.append,
            )
        self.assertEqual(result, "Mèo con")
        self.assertEqual(calls, ["ollama_qwen3_vl"])
        self.assertTrue(
            any(e["provider"] == "gemini_3_5" and e["error_code"] == "BUDGET_EXHAUSTED" for e in events)
        )
        self.assertEqual(cb.get_state("provider:gemini_primary"), CircuitState.CLOSED)
        self.assertEqual(cb.remaining_cooldown_seconds("provider:gemini_primary"), 0.0)

    async def test_chunk0_primary_503_still_tries_sibling_fallback(self):
        from app.services.ai_capability_router import CircuitBreakerRegistry

        cb = CircuitBreakerRegistry(base_cooldown_seconds=30.0)
        cfg = OcrCorrectionConfig(
            cloud_enabled=True,
            gemini_api_key="g-key",
            groq_api_key="q-key",
            local_enabled=False,
            local=LocalOcrConfig(
                chunking=ChunkingConfig(
                    max_bytes=100,
                    max_words=2,
                    max_chunks=10,
                    context_bytes=20,
                    max_document_bytes=1000,
                )
            ),
        )
        calls: list[tuple[str, int]] = []

        class _Chunk0FailPrimary:
            def __init__(self, name: str, family: str):
                self.name = name
                self.family = family
                self.model = name

            async def correct_chunk(self, *, chunk, image_bytes, image_mime_type):
                calls.append((self.name, chunk.chunk_id))
                if self.name == "gemini_3_5":
                    raise OcrProviderError(
                        provider=self.name,
                        code="PROVIDER_UNAVAILABLE",
                        status_code=503,
                        upstream_status_code=503,
                        disables_family=True,
                    )
                return ChunkCorrectionResult(
                    chunk.chunk_id, tuple(t.text for t in chunk.tokens), ()
                )

        providers = [
            _Chunk0FailPrimary("gemini_3_5", "google"),
            _Chunk0FailPrimary("gemini_3_1", "google"),
            _Chunk0FailPrimary("groq_qwen", "groq"),
        ]
        result = await OcrCorrectionOrchestrator(
            cfg, providers=providers, circuit_breaker=cb
        ).correct("một hai ba bốn", _image(), _boxes(4))
        self.assertEqual(result, "một hai ba bốn")
        self.assertEqual(
            calls,
            [
                ("gemini_3_5", 0),
                ("gemini_3_1", 0),
                ("gemini_3_1", 1),
            ],
        )

    def test_two_strike_transient_circuit_breaker_and_cooldown_helpers(self):
        from app.services.ai_capability_router import (
            AiErrorKind,
            CircuitBreakerRegistry,
            CircuitState,
        )

        now = [8000.0]
        cb = CircuitBreakerRegistry(
            clock=lambda: now[0],
            base_cooldown_seconds=30.0,
            max_cooldown_seconds=300.0,
        )

        # 1st transient 503/NETWORK_ERROR stays CLOSED (2-strike threshold)
        c1 = cb.record_failure(
            "provider:gemini_primary",
            kind=AiErrorKind.NETWORK_ERROR,
            http_status=503,
        )
        self.assertEqual(c1, 0.0)
        self.assertEqual(cb.get_state("provider:gemini_primary"), CircuitState.CLOSED)
        self.assertEqual(cb.remaining_cooldown_seconds("provider:gemini_primary"), 0.0)

        # 2nd consecutive transient failure opens circuit for 30s
        c2 = cb.record_failure(
            "provider:gemini_primary",
            kind=AiErrorKind.TIMEOUT,
            http_status=504,
        )
        self.assertEqual(c2, 30.0)
        self.assertEqual(cb.get_state("provider:gemini_primary"), CircuitState.OPEN)
        self.assertAlmostEqual(cb.remaining_cooldown_seconds("provider:gemini_primary"), 30.0)
        self.assertAlmostEqual(cb.max_cloud_cooldown_seconds(), 30.0)

        # Local provider cooldown and 6h limit:0 cooldown do not inflate max_cloud_cooldown_seconds
        cb.record_failure("provider:ollama_local", kind=AiErrorKind.RATE_LIMIT, retry_after_seconds=120.0)
        cb.record_failure("provider:gemini_alias", kind=AiErrorKind.QUOTA_EXHAUSTED, limit_zero=True)
        self.assertAlmostEqual(cb.max_cloud_cooldown_seconds(), 30.0)

        # 1-strike immediate open for AUTH_FAILURE, PERMISSION_FAILURE, QUOTA_EXHAUSTED, RATE_LIMIT, UNSUPPORTED_CAPABILITY
        for key, kind in (
            ("provider:auth_test", AiErrorKind.AUTH_FAILURE),
            ("provider:perm_test", AiErrorKind.PERMISSION_FAILURE),
            ("provider:quota_test", AiErrorKind.QUOTA_EXHAUSTED),
            ("provider:rate_test", AiErrorKind.RATE_LIMIT),
            ("provider:unsup_test", AiErrorKind.UNSUPPORTED_CAPABILITY),
        ):
            cooldown = cb.record_failure(key, kind=kind)
            self.assertGreater(cooldown, 0.0)
            self.assertEqual(cb.get_state(key), CircuitState.OPEN)

        now[0] += 10.0
        self.assertAlmostEqual(cb.remaining_cooldown_seconds("provider:gemini_primary"), 20.0)
        now[0] += 25.0
        self.assertEqual(cb.remaining_cooldown_seconds("provider:gemini_primary"), 0.0)
        self.assertEqual(cb.get_state("provider:gemini_primary"), CircuitState.HALF_OPEN)


if __name__ == "__main__":
    unittest.main()
