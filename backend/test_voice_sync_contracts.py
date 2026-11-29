"""Unit tests for prosody structured TTS, redact_quiz_blanks, prewarm, and PCM streaming."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import struct
import unittest
from unittest.mock import AsyncMock, patch
from uuid import UUID

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.deps import get_current_parent_id
from app.api.routes import voice as voice_routes
from app.api.routes import voice_studio as voice_studio_routes
from app.providers.google_voice_provider import GoogleCloudVoiceProvider
from app.providers.local_voice_provider import LocalVoiceProvider
from app.schemas.voice import TextToSpeechRequest, VoicePrewarmRequest
from app.schemas.voice_studio import TimedSpeechRequest
from app.services.voice_orchestrator import VoiceOrchestrator

ACTOR_ID = UUID("11111111-1111-4111-8111-111111111111")


def _tiny_wav_bytes() -> bytes:
    pcm = struct.pack("<4h", 0, 1200, -1200, 0)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + len(pcm),
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        48000,
        96000,
        2,
        16,
        b"data",
        len(pcm),
    )
    return header + pcm


def _make_voice_app(orchestrator: VoiceOrchestrator) -> TestClient:
    app = FastAPI()
    app.include_router(voice_routes.router, prefix="/voice")
    app.include_router(voice_studio_routes.router, prefix="/voice")
    app.dependency_overrides[get_current_parent_id] = lambda: ACTOR_ID
    return TestClient(app)


class TestVoiceSyncContracts(unittest.TestCase):
    def test_schemas_preserve_structured_line_breaks_and_redact_flag(self):
        tts_req = TextToSpeechRequest(
            text="  BÀI THƠ NHỎ\r\nCon cò bay lả\r\nBay la...  ",
            redact_quiz_blanks=True,
        )
        self.assertEqual(tts_req.text, "BÀI THƠ NHỎ\nCon cò bay lả\nBay la...")
        self.assertTrue(tts_req.redact_quiz_blanks)

        default_req = TextToSpeechRequest(text="Chuyện kể rằng...")
        self.assertFalse(default_req.redact_quiz_blanks)

        timed_req = TimedSpeechRequest(
            words=["Thế", "à?", "Ôi", "đẹp", "quá!"],
            structured_text="  Thế à?\r\nÔi đẹp quá!  ",
            redact_quiz_blanks=True,
        )
        self.assertEqual(timed_req.structured_text, "Thế à?\nÔi đẹp quá!")
        self.assertTrue(timed_req.redact_quiz_blanks)

        prewarm_req = VoicePrewarmRequest(
            voice_id="  local_central_quang_son  ",
            speed=0.92,
            texts=["  Thầy khen con!  ", ""],
        )
        self.assertEqual(prewarm_req.voice_id, "local_central_quang_son")
        self.assertEqual(prewarm_req.texts, ["Thầy khen con!"])

    def test_local_tts_and_timed_forward_structured_text_and_redact_quiz_blanks(self):
        captured: list[tuple[str, dict]] = []
        wav = _tiny_wav_bytes()

        def handler(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content.decode("utf-8"))
            captured.append((request.url.path, body))
            if request.url.path == "/tts":
                return httpx.Response(
                    200,
                    content=wav,
                    headers={
                        "content-type": "audio/wav",
                        "x-resolved-voice-id": body["voice_id"],
                        "x-voice-region": "central",
                        "x-voice-model-version": "vieneu-v3-turbo-onnx-fp32-3.8.5",
                    },
                )
            if request.url.path == "/tts/timed":
                return httpx.Response(
                    200,
                    json={
                        "audio_base64": base64.b64encode(wav).decode("ascii"),
                        "media_type": "audio/wav",
                        "duration_seconds": 1.2,
                        "words": [
                            {"start": 0.0, "end": 0.4},
                            {"start": 0.6, "end": 1.1},
                        ],
                        "voice_id": body["voice_id"],
                        "region": "north",
                        "model_version": "vieneu-v3-turbo-onnx-fp32-3.8.5",
                    },
                )
            raise AssertionError(f"Unexpected path {request.url.path}")

        local = LocalVoiceProvider(base_url="http://127.0.0.1:8010")
        local._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        local._client_loop = None
        orchestrator = VoiceOrchestrator(local_provider=local)

        with patch.object(voice_routes, "get_voice_orchestrator", return_value=orchestrator), patch.object(
            voice_studio_routes, "get_voice_orchestrator", return_value=orchestrator
        ):
            with _make_voice_app(orchestrator) as client:
                r1 = client.post(
                    "/voice/text-to-speech",
                    json={
                        "text": "Điền vào ... chỗ thiếu\nCâu 2",
                        "voice_id": "local_central_quang_son",
                        "redact_quiz_blanks": True,
                    },
                )
                self.assertEqual(r1.status_code, 200)
                self.assertEqual(r1.headers["x-voice-gender"], "male")

                r2 = client.post(
                    "/voice/text-to-speech/timed",
                    json={
                        "words": ["Thế", "à?"],
                        "structured_text": "Thế\nà?",
                        "voice_id": "local_north_truc_ly",
                        "redact_quiz_blanks": False,
                    },
                )
                self.assertEqual(r2.status_code, 200)

        asyncio.run(local.aclose())
        self.assertEqual(captured[0][0], "/tts")
        self.assertEqual(captured[0][1]["text"], "Điền vào ... chỗ thiếu\nCâu 2")
        self.assertTrue(captured[0][1]["redact_quiz_blanks"])

        self.assertEqual(captured[1][0], "/tts/timed")
        self.assertEqual(captured[1][1]["text"], "Thế\nà?")
        self.assertEqual(captured[1][1]["words"], ["Thế", "à?"])
        self.assertFalse(captured[1][1]["redact_quiz_blanks"])

    def test_prewarm_and_pcm_stream_endpoints_and_offline_degradation(self):
        pcm_chunk_1 = struct.pack("<2f", 0.1, -0.1)
        pcm_chunk_2 = struct.pack("<2f", 0.2, -0.2)

        def online_handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/tts/prewarm":
                body = json.loads(request.content.decode("utf-8"))
                return httpx.Response(
                    200,
                    json={"status": "ok", "queued": len(body.get("texts") or []) + 2},
                )
            if request.url.path == "/tts/stream":
                body = json.loads(request.content.decode("utf-8"))
                self.assertEqual(body["format"], "pcm_f32le")
                self.assertFalse(body["redact_quiz_blanks"])
                return httpx.Response(
                    200,
                    content=pcm_chunk_1 + pcm_chunk_2,
                    headers={
                        "x-sample-rate": "48000",
                        "x-audio-format": "f32le",
                        "x-resolved-voice-id": "local_south_thai_son",
                        "x-voice-region": "south",
                        "x-voice-model-version": "vieneu-v3-turbo-onnx-fp32-3.8.5",
                    },
                )
            raise AssertionError(f"Unexpected path {request.url.path}")

        local_online = LocalVoiceProvider(base_url="http://127.0.0.1:8010")
        local_online._client = httpx.AsyncClient(
            transport=httpx.MockTransport(online_handler)
        )
        orch_online = VoiceOrchestrator(local_provider=local_online)

        with patch.object(voice_routes, "get_voice_orchestrator", return_value=orch_online):
            with _make_voice_app(orch_online) as client:
                prewarm_ok = client.post(
                    "/voice/prewarm",
                    json={
                        "voice_id": "local_south_thai_son",
                        "speed": 0.92,
                        "texts": ["Xin chào bé!"],
                    },
                )
                self.assertEqual(prewarm_ok.status_code, 200)
                self.assertEqual(prewarm_ok.json(), {"status": "ok", "queued": 3})

                stream_ok = client.post(
                    "/voice/text-to-speech/pcm-stream",
                    json={
                        "text": "Chào các em học sinh!",
                        "voice_id": "local_south_thai_son",
                        "speed": 0.95,
                    },
                )
                self.assertEqual(stream_ok.status_code, 200)
                self.assertEqual(stream_ok.content, pcm_chunk_1 + pcm_chunk_2)
                self.assertEqual(stream_ok.headers["cache-control"], "no-store")
                self.assertEqual(stream_ok.headers["x-sample-rate"], "48000")
                self.assertEqual(stream_ok.headers["x-audio-format"], "f32le")
                self.assertEqual(stream_ok.headers["x-voice-provider"], "local")
                self.assertEqual(
                    stream_ok.headers["x-resolved-voice-id"], "local_south_thai_son"
                )
                self.assertEqual(stream_ok.headers["x-voice-region"], "south")
                self.assertEqual(stream_ok.headers["x-voice-gender"], "male")
                self.assertIn("vieneu", stream_ok.headers["x-voice-model-version"])

        asyncio.run(local_online.aclose())

        # Offline worker: prewarm degrades safely to {"status": "skipped", "queued": 0}
        def offline_handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("worker offline", request=request)

        local_offline = LocalVoiceProvider(base_url="http://127.0.0.1:8010")
        local_offline._client = httpx.AsyncClient(
            transport=httpx.MockTransport(offline_handler)
        )
        orch_offline = VoiceOrchestrator(local_provider=local_offline)

        with patch.object(voice_routes, "get_voice_orchestrator", return_value=orch_offline):
            with _make_voice_app(orch_offline) as client:
                prewarm_skip = client.post(
                    "/voice/prewarm",
                    json={"voice_id": "local_north_truc_ly"},
                )
                self.assertEqual(prewarm_skip.status_code, 200)
                self.assertEqual(prewarm_skip.json(), {"status": "skipped", "queued": 0})

        asyncio.run(local_offline.aclose())

    def test_google_provider_passes_redact_quiz_blanks_and_preserve_line_breaks_with_typeerror_guard(self):
        wav = _tiny_wav_bytes()
        google = GoogleCloudVoiceProvider(tts_api_key="fake-key")
        called_kwargs: list[dict] = []

        def fake_normalizer(text: str, **kwargs) -> str:
            called_kwargs.append(kwargs)
            return text

        def google_http(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                json={"audioContent": base64.b64encode(wav).decode("ascii")},
            )

        real_async_client = httpx.AsyncClient
        with patch(
            "app.providers.google_voice_provider.normalize_vietnamese_tts_text",
            side_effect=fake_normalizer,
        ), patch(
            "app.providers.google_voice_provider.httpx.AsyncClient",
            side_effect=lambda **kw: real_async_client(
                transport=httpx.MockTransport(google_http)
            ),
        ):
            asyncio.run(
                google.synthesize(
                    text="Câu 1\nĐiền ...",
                    voice_id="google_vi_vn_neural2_d",
                    speed=1.0,
                    redact_quiz_blanks=True,
                )
            )

        self.assertEqual(len(called_kwargs), 1)
        self.assertTrue(called_kwargs[0].get("redact_quiz_blanks"))
        self.assertTrue(called_kwargs[0].get("preserve_line_breaks"))

    def test_voice_studio_list_voices_direct_call_unwraps_query_defaults(self):
        orch = AsyncMock()
        orch.list_voices = AsyncMock(
            return_value={
                "voices": [],
                "default_voice_id": "local_north_truc_ly",
                "local_worker_ready": True,
                "google_tts_available": False,
            }
        )
        with patch.object(voice_studio_routes, "get_voice_orchestrator", return_value=orch):
            res = asyncio.run(voice_studio_routes.list_voices(_actor_id=ACTOR_ID))
        self.assertEqual(res.default_voice_id, "local_north_truc_ly")
        policy = orch.list_voices.await_args.kwargs["policy"]
        self.assertEqual(policy.provider_mode, "local_only")
        self.assertFalse(policy.allow_google_tts)


if __name__ == "__main__":
    unittest.main()
