"""Keep each local TTS cache tier on the authorized page revision."""

import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx
from fastapi import HTTPException

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from app.providers.local_voice_provider import DEFAULT_LOCAL_VOICE_ID, LocalVoiceProvider
from app.services import voice_orchestrator as voice
from app.services.tts_audio_cache_service import ResolvedCacheTarget, TtsAudioCacheService
from test_voice_internet_resilience import _load_voice_worker_module
from test_voice_phonics_speed import _FakeRequest, _FakeTtsEngine


class LocalSpeechScopeTests(unittest.IsolatedAsyncioTestCase):
    async def test_authorized_revisions_partition_worker_memory_disk_and_raw_steps(self) -> None:
        # The synthetic repository grants a page, not a storage cache hit.
        service = TtsAudioCacheService.__new__(TtsAudioCacheService)
        service._end_read_tx = AsyncMock()
        service.lookup_cached_audio = AsyncMock(return_value=None)
        service.schedule_store_cached_audio = AsyncMock()
        parent, other = uuid4(), uuid4()
        book, page = uuid4(), uuid4()
        row = dict(
            owner_parent_id=parent, book_id=book, page_id=page, revision_id=uuid4(),
            visibility_scope="PARENT_PRIVATE", moderation_status="ACTIVE",
            is_deleted=False, lifecycle_status="ACTIVE", page_lifecycle_status="ACTIVE",
        )
        service.repo = SimpleNamespace(get_page_book_scope_info=AsyncMock(return_value=row))
        provider = LocalVoiceProvider(base_url="http://127.0.0.1:1")
        orchestrator = voice.VoiceOrchestrator(local_provider=provider)
        worker = _load_voice_worker_module()
        for lib in ("sf", "librosa"):
            if type(getattr(worker, lib)).__name__ == "_PermissiveStubModule":
                setattr(worker, lib, None)
        fake = _FakeTtsEngine()
        runtime = worker.VoiceRuntimeEngine()
        runtime.tts_engine = runtime.tts_engine_int8 = runtime.tts_engine_fp32 = fake
        packets = []

        async def transport(path, **kwargs):
            body = kwargs["json"]
            self.assertTrue(path.startswith("/v2/"))
            self.assertRegex(body["cache_partition"], r"^[0-9a-f]{64}$")
            path = path.removeprefix("/v2")
            packets.append(body)
            encoded = json.dumps(body)
            for identifier in (parent, other, book, page, row["revision_id"]):
                self.assertNotIn(str(identifier), encoded)
            request = _FakeRequest(accept="audio/wav")
            if path == "/tts":
                response = await worker.post_tts(worker.TtsSynthesisRequest(**body), request)
                return httpx.Response(200, content=response.body, headers=response.headers)
            if path == "/tts/timed":
                result = await worker.post_tts_timed(worker.TtsSynthesisRequest(**body), request)
            else:
                self.assertEqual(path, "/tts/phonics")
                result = await worker.post_tts_phonics(worker.PhonicsSynthesisRequest(**body), request)
            return httpx.Response(200, json=result)

        async def play(mode, actor, speed=1.0):
            # Legacy clients omit the revision. The untrusted hint must not
            # turn the private book into a shared catalog entry.
            policy = voice.VoicePolicyContext(
                actor_id=actor, book_id=book, page_id=str(page), cache_scope="CATALOG",
                audio_format="wav", accept="audio/wav",
            )
            args = dict(
                db=object(), policy=policy, requested_voice_id=DEFAULT_LOCAL_VOICE_ID, speed=speed
            )
            if mode == "timed":
                return await orchestrator.synthesize_timed(words=["Bé", "xếp", "giấy."], **args)
            if mode == "lesson":
                return await orchestrator.synthesize_phonics(
                    steps=[
                        dict(id="onset_blend", spoken_text="gi, ây, giây.", pause_after_ms=130),
                        dict(id="whole_syllable", spoken_text="giấy.", pause_after_ms=130),
                    ],
                    **args,
                )
            return await orchestrator.synthesize(
                text="giấy", word_sample=mode == "word", phonics_step=mode == "step", **args
            )

        def clear():
            worker._TTS_MEM_CACHE.clear()
            worker.clear_phonics_mem_cache()
            worker.clear_base_wav_cache()

        self.addCleanup(clear)
        with (
            tempfile.TemporaryDirectory() as cache,
            patch.object(worker, "TTS_CACHE_DIR", Path(cache)),
            patch.object(worker, "runtime", runtime),
            patch.object(worker, "normalize_to_chunks_v3_with_gaps", side_effect=lambda s, **_: ([s], [])),
            patch.object(worker, "_check_tts_audio_quality", return_value=(True, "fixture", "")),
            patch.object(provider, "_post_with_retry", side_effect=transport),
            patch.object(voice, "TtsAudioCacheService", return_value=service),
        ):
            for enabled in (True, False):
                for mode in ("word", "step", "timed", "lesson"):
                    with self.subTest(mode=mode, shared_storage=enabled), patch.object(
                        voice, "is_tts_cache_enabled", return_value=enabled
                    ):
                        clear()
                        row.update(owner_parent_id=parent, revision_id=uuid4())
                        start = len(fake.calls)
                        await play(mode, parent)
                        cold = len(fake.calls) - start
                        self.assertGreater(cold, 0)
                        await play(mode, parent)
                        self.assertEqual(len(fake.calls), start + cold)
                        self.assertEqual(packets[-2], packets[-1])
                        posts = len(packets)
                        with self.assertRaises(HTTPException) as refused:
                            await play(mode, other)
                        self.assertEqual(refused.exception.status_code, 404)
                        self.assertEqual(len(packets), posts)
                        row["revision_id"] = uuid4()
                        await play(mode, parent)
                        self.assertEqual(len(fake.calls), start + 2 * cold, "revised page reused audio")
                        row["owner_parent_id"] = other
                        await play(mode, other, speed=0.9)
                        self.assertEqual(len(fake.calls), start + 3 * cold, "shared raw audio across owners")
                        clear()
                        await play(mode, other)
                        self.assertEqual(len(fake.calls), start + 4 * cold, "shared files across owners")
                        clear()
                        await play(mode, other)
                        self.assertEqual(len(fake.calls), start + 4 * cold, "missed same-revision disk hit")
                        if enabled:
                            for lookup in service.lookup_cached_audio.await_args_list:
                                target = lookup.kwargs["target"]
                                self.assertEqual(target.scope, "PRIVATE")
                                self.assertEqual((target.book_id, target.page_id), (book, page))
                                self.assertIsNotNone(target.page_revision_id)
                        else:
                            service.lookup_cached_audio.assert_not_awaited()
                            service.schedule_store_cached_audio.assert_not_awaited()
                    service.lookup_cached_audio.reset_mock()
                    service.schedule_store_cached_audio.reset_mock()

    async def test_only_concurrent_requests_for_the_same_book_can_share_a_result(self):
        owner, first, second = uuid4(), uuid4(), uuid4()
        provider = LocalVoiceProvider(base_url="http://127.0.0.1:1")
        orchestrator = voice.VoiceOrchestrator(local_provider=provider)
        arrived = asyncio.Event()
        release = asyncio.Event()
        packets = []

        async def resolve(_db, policy, **_kwargs):
            return None, ResolvedCacheTarget("PRIVATE", owner, policy.book_id, None, None, False)

        async def transport(path, **kwargs):
            partition = kwargs["json"].get("cache_partition")
            packets.append((path, partition))
            arrived.set()
            await release.wait()
            return httpx.Response(
                200, content=str(partition).encode("ascii"), headers={"content-type": "audio/mpeg"}
            )

        async def play(book):
            return await orchestrator.synthesize(
                text="giấy", word_sample=True, db=object(),
                policy=voice.VoicePolicyContext(actor_id=owner, book_id=book),
            )

        with (
            patch.object(provider, "_post_with_retry", side_effect=transport),
            patch.object(orchestrator, "_resolve_cache_target", side_effect=resolve),
        ):
            original = asyncio.create_task(play(first))
            await asyncio.wait_for(arrived.wait(), 2)
            same = asyncio.create_task(play(first))
            other = asyncio.create_task(play(second))
            await asyncio.sleep(0)
            release.set()
            a, b, c = await asyncio.gather(original, same, other)
        self.assertEqual(len(packets), 2)
        self.assertEqual(a.content, b.content)
        self.assertNotEqual(a.content, c.content)

    async def test_old_worker_never_falls_back_to_an_unscoped_request(self):
        provider = LocalVoiceProvider(base_url="http://127.0.0.1:1")
        with patch.object(
            provider, "_post_with_retry", return_value=httpx.Response(404, json={"detail": "Not Found"})
        ) as send:
            for fn, path, args in (
                (provider.synthesize, "/tts", {"text": "giấy"}),
                (provider.synthesize_timed, "/tts/timed", {"words": ["Bé", "đọc."]}),
                (provider.synthesize_phonics, "/tts/phonics", {
                    "steps": [{"id": "whole", "spoken_text": "giấy.", "pause_after_ms": 120}]
                }),
            ):
                with self.subTest(path=path), self.assertRaises(voice.VoiceProviderError) as caught:
                    await fn(**args, voice_id=DEFAULT_LOCAL_VOICE_ID, speed=1, cache_partition="b" * 64)
                self.assertEqual(caught.exception.status_code, 503)
                self.assertEqual(send.await_count, 1)
                self.assertEqual(send.await_args.args[0], "/v2" + path)
                send.reset_mock()

    async def test_scoped_routes_keep_worker_authentication_and_require_a_valid_partition(self):
        worker = _load_voice_worker_module()
        transport = httpx.ASGITransport(app=worker.app)
        auth = {"X-ViRead-Voice-Token": "test-only"}
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            with (
                patch.object(worker, "_expected_voice_token", return_value="test-only"),
                patch.object(worker, "_ensure_capability_loaded") as load_engine,
            ):
                for route, body in (
                    ("/v2/tts", {"text": "giấy"}),
                    ("/v2/tts/timed", {"text": "Bé đọc."}),
                    ("/v2/tts/phonics", {"steps": [{"id": "whole", "spoken_text": "giấy."}]}),
                ):
                    with self.subTest(route=route):
                        denied = await client.post(route, json={**body, "cache_partition": "a" * 64})
                        self.assertEqual(denied.status_code, 401)
                        for fields in ({}, {"cache_partition": "not-a-namespace"}):
                            invalid = await client.post(route, json={**body, **fields}, headers=auth)
                            self.assertEqual(invalid.status_code, 422)
                load_engine.assert_not_awaited()
