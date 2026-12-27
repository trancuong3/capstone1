"""Unit tests for instant phonics synthesis speed, cache-before-semaphore, JIT warmup, and disconnect cancellation."""

from __future__ import annotations

import asyncio
import base64
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import httpx
import numpy as np
from fastapi import BackgroundTasks, HTTPException

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from app.api.routes import voice as voice_routes
from app.providers.local_voice_provider import (
    DEFAULT_LOCAL_VOICE_ID,
    LocalSynthesizedAudio,
    LocalVoiceProvider,
)
from app.schemas.voice import TextToSpeechRequest
from app.services.voice_orchestrator import VoiceOrchestrator, VoicePolicyContext
from test_voice_internet_resilience import _load_voice_worker_module


class _FakeTtsEngine:
    def __init__(self, *, sample_rate: int = 24000, sleep_s: float = 0.0) -> None:
        self.sample_rate = sample_rate
        self.sleep_s = sleep_s
        self.calls: list[dict[str, object]] = []

    def infer(
        self,
        text: str,
        *,
        voice: str = "",
        temperature: float = 0.22,
        top_k: int = 15,
        apply_watermark: bool = False,
    ) -> np.ndarray:
        self.calls.append(
            {
                "text": text,
                "voice": voice,
                "temperature": temperature,
                "top_k": top_k,
                "apply_watermark": apply_watermark,
            }
        )
        if self.sleep_s > 0:
            time.sleep(self.sleep_s)
        n = int(self.sample_rate * 0.12)
        t = np.linspace(0.0, 0.12, n, dtype=np.float32)
        return (0.15 * np.sin(2.0 * np.pi * 320.0 * t)).astype(np.float32)

    def infer_stream(self, text: str, **kwargs):
        yield self.infer(text, **kwargs)


class _FakeRequest:
    def __init__(
        self,
        *,
        accept: str | None = None,
        disconnected: bool = False,
        disconnect_after_polls: int | None = None,
    ) -> None:
        self.headers = {"accept": accept} if accept else {}
        self._disconnected = disconnected
        self._disconnect_after_polls = disconnect_after_polls
        self._polls = 0

    async def is_disconnected(self) -> bool:
        self._polls += 1
        if self._disconnect_after_polls is not None and self._polls >= self._disconnect_after_polls:
            return True
        return self._disconnected


class VoiceWorkerPhonicsSpeedTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.vw = _load_voice_worker_module()
        if self.vw.sf is not None and type(self.vw.sf).__name__ == "_PermissiveStubModule":
            self.vw.sf = None
        if self.vw.librosa is not None and type(self.vw.librosa).__name__ == "_PermissiveStubModule":
            self.vw.librosa = None
        self.vw.clear_phonics_mem_cache()
        self.vw.clear_base_wav_cache()
        self.vw._TTS_MEM_CACHE.clear()

    def tearDown(self) -> None:
        self.vw.clear_phonics_mem_cache()
        self.vw.clear_base_wav_cache()
        self.vw._TTS_MEM_CACHE.clear()

    def test_pcm_headroom_keeps_peak_ratios_instead_of_flat_topping(self) -> None:
        raw = np.array([0, .13, .78, 1.02, 1.07782, .99, -.88, -1.03779, 0], dtype=np.float32)
        original = raw.copy()
        expected = raw * (.98 / max(abs(raw)))
        for pcm in (
            self.vw.apply_speed_preserve_pitch(raw, 1.0),
            np.frombuffer(self.vw._float32_to_pcm16_bytes(raw), dtype="<i2") / 32767,
            np.frombuffer(self.vw.encode_wav_bytes(raw, 48000)[-2 * raw.size:], dtype="<i2") / 32767,
        ):
            self.assertLessEqual(np.max(np.abs(pcm)), .981)
            np.testing.assert_allclose(pcm, expected, rtol=0, atol=2 / 32767)
        np.testing.assert_array_equal(raw, original)
        for quieter in (raw * .7, raw * .0001, np.zeros_like(raw)):
            np.testing.assert_array_equal(
                self.vw.apply_speed_preserve_pitch(quieter, 1.0), quieter
            )

    def test_invalid_synth_samples_cannot_turn_into_a_burst_or_a_cache_entry(self) -> None:
        for bad in (np.nan, np.inf, -np.inf):
            raw = np.array([.2, bad, .3], dtype=np.float32)
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.vw.apply_speed_preserve_pitch(raw, 1.0)
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.vw.encode_wav_bytes(raw, 48000)

    def test_fallback_changes_duration_without_changing_pitch_or_cutting_the_tail(self) -> None:
        with patch.object(self.vw, "librosa", None):
            for rate, fundamental in ((48000, 196), (24000, 247), (16000, 135)):
                timebase = np.arange(rate, dtype=np.float64) / rate
                theta = 2 * np.pi * fundamental * timebase
                signal = (.55 * np.sin(theta) + .22 * np.sin(2 * theta)).astype(np.float32)
                # Endpoints include real speech energy. Do not pad the end with silence.
                for speed in (.70, .85, 1.15, 1.3):
                    with self.subTest(rate=rate, speed=speed):
                        audio = self.vw.apply_speed_preserve_pitch(signal, speed, rate)
                        self.assertEqual(len(audio), round(rate / speed))
                        self.assertTrue(np.all(np.isfinite(audio)))
                        spectrum = np.abs(np.fft.rfft(audio * np.hanning(len(audio))))
                        hz = np.argmax(spectrum) * rate / len(audio)
                        self.assertAlmostEqual(hz, fundamental, delta=1.5)
                        self.assertGreater(np.max(np.abs(audio[-rate // 100:])), .38)
                        self.assertLess(np.max(np.abs(np.diff(audio))), .14)

    async def test_post_tts_phonics_serves_memory_and_disk_cache_without_acquiring_semaphore(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cache_dir = Path(tmp)
            fake_engine = _FakeTtsEngine(sample_rate=24000)
            test_runtime = self.vw.VoiceRuntimeEngine()
            test_runtime.tts_engine = fake_engine
            test_runtime.tts_engine_fp32 = fake_engine
            test_runtime.tts_engine_int8 = fake_engine

            req = self.vw.PhonicsSynthesisRequest(
                steps=[
                    self.vw.PhonicsStepRequestItem(
                        id="s1", spoken_text="bờ, a, ba", pause_after_ms=300
                    ),
                    self.vw.PhonicsStepRequestItem(
                        id="s2", spoken_text="ba", pause_after_ms=300
                    ),
                ],
                voice_id="local_north_truc_ly",
                speed=1.0,
                audio_format="mp3",
            )
            http_req = _FakeRequest(accept="audio/mpeg")

            encode_calls = 0

            def _fake_encode(wav_bytes: bytes, preferred_media_type: str) -> tuple[bytes, str]:
                nonlocal encode_calls
                encode_calls += 1
                if preferred_media_type == "audio/mpeg":
                    return b"ID3-FAKE-MP3-" + wav_bytes[:16], "audio/mpeg"
                return wav_bytes, "audio/wav"

            with (
                patch.object(self.vw, "TTS_CACHE_DIR", cache_dir),
                patch.object(self.vw, "runtime", test_runtime),
                patch.object(
                    self.vw, "encode_audio_bytes_for_media_type", side_effect=_fake_encode
                ),
            ):
                # 1) Cold miss populates disk cache + _PHONICS_MEM_CACHE
                first = await self.vw.post_tts_phonics(req, http_req)
                self.assertEqual(first["media_type"], "audio/mpeg")
                self.assertEqual(len(fake_engine.calls), 2)
                self.assertEqual(encode_calls, 1)

                # Lock tts_semaphore (simulating long-running /tts/timed holding the only slot)
                await test_runtime.tts_semaphore.acquire()
                try:
                    # 2) Memory cache hit bypasses semaphore AND skips PyAV re-encoding
                    second = await asyncio.wait_for(
                        self.vw.post_tts_phonics(req, http_req),
                        timeout=0.5,
                    )
                    self.assertEqual(second["audio_base64"], first["audio_base64"])
                    self.assertEqual(second["media_type"], "audio/mpeg")
                    self.assertEqual(len(fake_engine.calls), 2)
                    self.assertEqual(encode_calls, 1)

                    # 3) Clear in-memory cache -> disk cache hit STILL bypasses locked semaphore,
                    #    transcodes once, and repopulates _PHONICS_MEM_CACHE
                    self.vw.clear_phonics_mem_cache()
                    third = await asyncio.wait_for(
                        self.vw.post_tts_phonics(req, http_req),
                        timeout=0.5,
                    )
                    self.assertEqual(third["audio_base64"], first["audio_base64"])
                    self.assertEqual(third["media_type"], "audio/mpeg")
                    self.assertEqual(len(fake_engine.calls), 2)
                    self.assertEqual(encode_calls, 2)

                    # 4) Repeat call hits newly repopulated _PHONICS_MEM_CACHE without re-encoding
                    fourth = await asyncio.wait_for(
                        self.vw.post_tts_phonics(req, http_req),
                        timeout=0.5,
                    )
                    self.assertEqual(fourth["audio_base64"], first["audio_base64"])
                    self.assertEqual(encode_calls, 2)
                finally:
                    test_runtime.tts_semaphore.release()

    def test_phonics_mem_cache_lru_is_bounded(self) -> None:
        max_n = self.vw.PHONICS_MEM_CACHE_MAX_ENTRIES
        self.assertEqual(max_n, 128)
        for i in range(max_n + 20):
            self.vw._phonics_mem_cache_put(
                f"k-{i}", "audio/wav", {"audio_base64": str(i), "duration_seconds": 1.0}
            )
        self.assertEqual(len(self.vw._PHONICS_MEM_CACHE), max_n)
        self.assertIsNone(self.vw._phonics_mem_cache_get("k-0", "audio/wav"))
        self.assertIsNotNone(self.vw._phonics_mem_cache_get(f"k-{max_n + 19}", "audio/wav"))

    async def test_post_tts_phonics_step_uses_phonics_normalization_and_skips_stt_quality_retries(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cache_dir = Path(tmp)
            fake_fp32 = _FakeTtsEngine(sample_rate=24000)
            fake_int8 = _FakeTtsEngine(sample_rate=24000)
            test_runtime = self.vw.VoiceRuntimeEngine()
            test_runtime.tts_engine = fake_fp32
            test_runtime.tts_engine_fp32 = fake_fp32
            test_runtime.tts_engine_int8 = fake_int8
            # Pretend STT is loaded so _check_tts_audio_quality WOULD run if not skipped
            test_runtime.stt_recognizer = MagicMock()

            req = self.vw.TtsSynthesisRequest(
                text="b",
                voice_id="local_north_truc_ly",
                speed=1.0,
                word_sample=False,
                phonics_step=True,
                audio_format="wav",
            )
            http_req = _FakeRequest(accept="audio/wav")

            with (
                patch.object(self.vw, "TTS_CACHE_DIR", cache_dir),
                patch.object(self.vw, "runtime", test_runtime),
                patch.object(
                    self.vw,
                    "_check_tts_audio_quality",
                    side_effect=AssertionError("STT quality check must be skipped for phonics_step"),
                ) as quality_mock,
            ):
                resp = await self.vw.post_tts(req, http_req)

            self.assertEqual(resp.status_code, 200)
            self.assertEqual(quality_mock.call_count, 0)
            # Phonics step routes to crisp fp32 engine and normalizes "b" -> "bờ."
            self.assertEqual(len(fake_fp32.calls), 1)
            self.assertEqual(len(fake_int8.calls), 0)
            spoken_arg = str(fake_fp32.calls[0]["text"])
            self.assertIn("bờ", spoken_arg.lower())
            # Stored under cache_mode="phonics_step"
            expected_key = self.vw.make_cache_key(
                voice_id="local_north_truc_ly",
                speed=1.0,
                mode="phonics_step",
                payload="b",
                precision="fp32",
            )
            self.assertIn(expected_key, self.vw._TTS_MEM_CACHE)

    def test_cancel_event_aborts_phonics_and_timed_between_steps_and_chunks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cache_dir = Path(tmp)
            preset = self.vw.VOICE_BY_ID["local_north_truc_ly"]

            # 1) Phonics cancellation between step 0 and step 1
            cancel_phonics = threading.Event()
            phonics_engine = _FakeTtsEngine(sample_rate=24000)
            orig_phonics_infer = phonics_engine.infer

            def _infer_and_cancel_phonics(*args, **kwargs):
                out = orig_phonics_infer(*args, **kwargs)
                cancel_phonics.set()
                return out

            phonics_engine.infer = _infer_and_cancel_phonics  # type: ignore[method-assign]
            steps = [
                self.vw.PhonicsStepRequestItem(id="s1", spoken_text="i, nờ, in", pause_after_ms=300),
                self.vw.PhonicsStepRequestItem(id="s2", spoken_text="nhờ, in, nhin", pause_after_ms=300),
                self.vw.PhonicsStepRequestItem(id="s3", spoken_text="nhin, huyền, nhìn", pause_after_ms=300),
            ]
            with patch.object(self.vw, "TTS_CACHE_DIR", cache_dir):
                with self.assertRaises(self.vw.TtsSynthesisCancelledError):
                    self.vw.synthesize_phonics_steps_sync(
                        phonics_engine,
                        steps,
                        preset,
                        1.0,
                        cancel_event=cancel_phonics,
                    )
            self.assertEqual(len(phonics_engine.calls), 1)

            # 2) Timed passage cancellation between chunk 0 and chunk 1
            cancel_timed = threading.Event()
            timed_engine = _FakeTtsEngine(sample_rate=24000)
            orig_timed_infer = timed_engine.infer

            def _infer_and_cancel_timed(*args, **kwargs):
                out = orig_timed_infer(*args, **kwargs)
                cancel_timed.set()
                return out

            timed_engine.infer = _infer_and_cancel_timed  # type: ignore[method-assign]
            with (
                patch.object(self.vw, "TTS_CACHE_DIR", cache_dir),
                patch.object(
                    self.vw,
                    "normalize_to_chunks_v3_with_gaps",
                    return_value=(["Câu một rất ngắn.", "Câu hai tiếp theo.", "Câu ba cuối cùng."], ["sentence", "sentence"]),
                ),
            ):
                with self.assertRaises(self.vw.TtsSynthesisCancelledError):
                    self.vw.synthesize_timed_passage_sync(
                        timed_engine,
                        "Câu một rất ngắn. Câu hai tiếp theo. Câu ba cuối cùng.",
                        preset,
                        1.0,
                        cancel_event=cancel_timed,
                    )
            self.assertEqual(len(timed_engine.calls), 1)

    async def test_post_tts_timed_disconnect_watcher_cancels_and_releases_semaphore(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cache_dir = Path(tmp)
            slow_engine = _FakeTtsEngine(sample_rate=24000, sleep_s=0.12)
            test_runtime = self.vw.VoiceRuntimeEngine()
            test_runtime.tts_engine = slow_engine
            test_runtime.tts_engine_fp32 = slow_engine
            test_runtime.tts_engine_int8 = slow_engine

            req = self.vw.TtsSynthesisRequest(
                text="Câu một. Câu hai. Câu ba. Câu bốn.",
                voice_id="local_north_truc_ly",
                speed=1.0,
            )
            # Disconnect after the watcher polls once
            http_req = _FakeRequest(disconnect_after_polls=2)

            with (
                patch.object(self.vw, "TTS_CACHE_DIR", cache_dir),
                patch.object(self.vw, "runtime", test_runtime),
                patch.object(
                    self.vw,
                    "normalize_to_chunks_v3_with_gaps",
                    return_value=(["Câu một.", "Câu hai.", "Câu ba.", "Câu bốn."], ["sentence"] * 3),
                ),
            ):
                with self.assertRaises(HTTPException) as ctx:
                    await self.vw.post_tts_timed(req, http_req)

            self.assertEqual(ctx.exception.status_code, 499)
            # Aborted early (< 4 chunks) and released semaphore cleanly
            self.assertLess(len(slow_engine.calls), 4)
            self.assertFalse(test_runtime.tts_semaphore.locked())
            self.assertEqual(test_runtime.active_tts_jobs, 0)

    async def test_post_tts_phonics_disconnect_watcher_cancels_and_releases_semaphore(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cache_dir = Path(tmp)
            slow_engine = _FakeTtsEngine(sample_rate=24000, sleep_s=0.12)
            test_runtime = self.vw.VoiceRuntimeEngine()
            test_runtime.tts_engine = slow_engine
            test_runtime.tts_engine_fp32 = slow_engine
            test_runtime.tts_engine_int8 = slow_engine

            req = self.vw.PhonicsSynthesisRequest(
                steps=[
                    self.vw.PhonicsStepRequestItem(id="s1", spoken_text="i, nờ, in", pause_after_ms=300),
                    self.vw.PhonicsStepRequestItem(id="s2", spoken_text="nhờ, in, nhin", pause_after_ms=300),
                    self.vw.PhonicsStepRequestItem(id="s3", spoken_text="nhin, huyền, nhìn", pause_after_ms=300),
                    self.vw.PhonicsStepRequestItem(id="s4", spoken_text="nhìn", pause_after_ms=300),
                ],
                voice_id="local_north_truc_ly",
                speed=1.0,
            )
            http_req = _FakeRequest(disconnect_after_polls=2)

            with (
                patch.object(self.vw, "TTS_CACHE_DIR", cache_dir),
                patch.object(self.vw, "runtime", test_runtime),
            ):
                with self.assertRaises(HTTPException) as ctx:
                    await self.vw.post_tts_phonics(req, http_req)

            self.assertEqual(ctx.exception.status_code, 499)
            self.assertLess(len(slow_engine.calls), 4)
            self.assertFalse(test_runtime.tts_semaphore.locked())
            self.assertEqual(test_runtime.active_tts_jobs, 0)

    def test_prewarm_phrases_and_load_tts_sync_warms_speed_stretch(self) -> None:
        self.assertIn("Đến lượt con đọc nhé.", self.vw._PREWARM_COACHING_PHRASES)
        for _voice_id, phrases in self.vw._PREWARM_COACHING_PHRASES_BY_VOICE:
            self.assertIn("Đến lượt con đọc nhé.", phrases)

        fake_fp32 = _FakeTtsEngine(sample_rate=24000)
        fake_int8 = _FakeTtsEngine(sample_rate=24000)

        def _fake_vieneu(*, precision: str = "fp32", **_kwargs):
            return fake_fp32 if precision == "fp32" else fake_int8

        eng = self.vw.VoiceRuntimeEngine()
        warm_calls: list[tuple[int, float]] = []

        def _spy_stretch(wav: np.ndarray, speed: float) -> np.ndarray:
            warm_calls.append((int(len(wav)), float(speed)))
            return wav

        with (
            patch.object(self.vw, "Vieneu", side_effect=_fake_vieneu),
            patch.object(self.vw, "TTS_PRECISION", "hybrid"),
            patch.object(self.vw, "apply_speed_preserve_pitch", side_effect=_spy_stretch),
        ):
            eng.load_tts_sync()

        self.assertTrue(eng._speed_stretch_warmed)
        self.assertEqual(len(warm_calls), 1)
        self.assertEqual(warm_calls[0], (int(24000 * 0.25), 0.9))


class BackendPhonicsStepForwardingTests(unittest.IsolatedAsyncioTestCase):
    async def test_text_to_speech_route_forwards_phonics_step_through_orchestrator_to_local_worker(
        self,
    ) -> None:
        # 1) Schema defaults to False and accepts True
        default_req = TextToSpeechRequest(text="ba")
        self.assertFalse(default_req.phonics_step)

        phonics_req = TextToSpeechRequest(
            text="b",
            voice_id=DEFAULT_LOCAL_VOICE_ID,
            speed=1.0,
            word_sample=False,
            phonics_step=True,
        )
        self.assertTrue(phonics_req.phonics_step)

        # 2) LocalVoiceProvider sends "phonics_step": True to /tts (and omits when False)
        provider = LocalVoiceProvider(base_url="http://127.0.0.1:8010")
        sent_bodies: list[dict[str, object]] = []

        async def _fake_post(path: str, **kwargs):
            sent_bodies.append(dict(kwargs.get("json") or {}))
            return httpx.Response(
                200,
                content=b"RIFF" + b"\x00" * 40,
                headers={
                    "content-type": "audio/wav",
                    "x-resolved-voice-id": DEFAULT_LOCAL_VOICE_ID,
                    "x-voice-region": "north",
                },
            )

        provider._post_with_retry = _fake_post  # type: ignore[method-assign]

        orchestrator = VoiceOrchestrator(local_provider=provider)
        fake_http_req = SimpleNamespace(headers={"accept": "audio/wav"})
        bg = BackgroundTasks()

        with patch.object(voice_routes, "get_voice_orchestrator", return_value=orchestrator):
            resp_phonics = await voice_routes.text_to_speech(
                payload=phonics_req,
                request=fake_http_req,  # type: ignore[arg-type]
                background_tasks=bg,
                actor_id=uuid4(),
                db=None,  # type: ignore[arg-type]
                _rate_limited=None,
            )
            resp_normal = await voice_routes.text_to_speech(
                payload=default_req,
                request=fake_http_req,  # type: ignore[arg-type]
                background_tasks=bg,
                actor_id=uuid4(),
                db=None,  # type: ignore[arg-type]
                _rate_limited=None,
            )

        self.assertEqual(resp_phonics.status_code, 200)
        self.assertEqual(resp_normal.status_code, 200)
        self.assertEqual(len(sent_bodies), 2)
        self.assertIs(sent_bodies[0].get("phonics_step"), True)
        self.assertNotIn("phonics_step", sent_bodies[1])

    async def test_voice_orchestrator_preserves_legacy_local_provider_without_phonics_step_kwarg(
        self,
    ) -> None:
        called: list[dict[str, object]] = []

        class _LegacyLocal:
            async def synthesize(
                self,
                *,
                text: str,
                voice_id: str | None = None,
                speed: float = 1.0,
                word_sample: bool = False,
            ) -> LocalSynthesizedAudio:
                called.append({"text": text, "voice_id": voice_id})
                return LocalSynthesizedAudio(
                    content=b"wav-bytes",
                    content_type="audio/wav",
                    resolved_voice_id=voice_id or DEFAULT_LOCAL_VOICE_ID,
                    region="north",
                    model_version="test-v1",
                )

        orch = VoiceOrchestrator(local_provider=_LegacyLocal())  # type: ignore[arg-type]
        audio = await orch.synthesize(
            text="b",
            requested_voice_id=DEFAULT_LOCAL_VOICE_ID,
            phonics_step=True,
            policy=VoicePolicyContext(),
        )
        self.assertEqual(audio.content, b"wav-bytes")
        self.assertEqual(len(called), 1)
