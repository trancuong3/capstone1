"""A grant to play one revision does not grant a cache hit from another."""

import os
import unittest
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from app.providers.local_voice_provider import DEFAULT_LOCAL_VOICE_ID, LOCAL_TTS_MODEL_VERSION
from app.repositories.tts_audio_cache_repository import TtsAudioCacheRepository
from app.services import tts_audio_cache_service as cache


class ReviewedAudioBoundaryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.db = SimpleNamespace(commit=AsyncMock(), rollback=AsyncMock())
        self.service = cache.TtsAudioCacheService(None)
        self.service.db = self.db
        self.repo = TtsAudioCacheRepository(self.db)
        self.service.repo = self.repo
        self.service._end_read_tx = AsyncMock()
        self.repo.record_hit = AsyncMock()
        self.repo.record_miss = AsyncMock()
        self.repo.get_best_active_entries = AsyncMock()
        self.enterContext(patch.object(cache, "is_tts_cache_enabled", return_value=True))
        self.enterContext(patch.object(cache, "get_tts_cache_daily_egress_limit_bytes", return_value=0))
        self.download = self.enterContext(patch.object(cache, "download_object", return_value=b"RIFF" + bytes(512)))

    @staticmethod
    def target(private):
        return cache.ResolvedCacheTarget(
            scope="PRIVATE" if private else "CATALOG",
            owner_parent_id=uuid4() if private else None,
            book_id=uuid4(),
            page_id=uuid4(),
            page_revision_id=uuid4(),
            can_store_on_miss=True,
        )

    def entry(self, target, text):
        digest = cache.canonical_tts_sha256(text)
        bucket, path = self.service.build_storage_location(
            target=target, content_sha256=digest, voice_id=DEFAULT_LOCAL_VOICE_ID,
            speed=1.0, audio_format="audio/wav", model_version=LOCAL_TTS_MODEL_VERSION,
        )
        return SimpleNamespace(
            Id=uuid4(), Scope=target.scope, OwnerParentId=target.owner_parent_id,
            BookId=target.book_id, PageId=target.page_id, PageRevisionId=target.page_revision_id,
            NormalizedText=text, ContentSha256=digest, StorageBucket=bucket, StoragePath=path,
            VoiceId=DEFAULT_LOCAL_VOICE_ID, Speed=1., ModelVersion=LOCAL_TTS_MODEL_VERSION,
            ByteSize=516, AudioFormat="audio/wav", DurationSeconds=.4, WordTimingsJson=None,
        )

    async def fetch(self, target, text):
        return await self.service.lookup_cached_audio(
            target=target, normalized_text=text, voice_id=DEFAULT_LOCAL_VOICE_ID,
            model_version=LOCAL_TTS_MODEL_VERSION, speed=1.0, allow_speed_fallback=False,
        )

    async def test_revision_and_page_own_different_objects_before_database_commit(self):
        for private in (True, False):
            target = self.target(private)
            a, b, c = (
                self.entry(row, "giấy").StoragePath
                for row in (
                    target,
                    replace(target, page_revision_id=uuid4()),
                    replace(target, page_id=uuid4()),
                )
            )
            with self.subTest(scope=target.scope):
                self.assertEqual(len({a, b, c}), 3)

    async def test_wrong_scope_never_downloads_audio_even_for_an_identical_phonics_lesson(self):
        for private in (True, False):
            target = self.target(private)
            book = replace(target, page_id=None, page_revision_id=None)
            wrong = {
                "revision": replace(target, page_revision_id=uuid4()),
                "page": replace(target, page_id=uuid4()),
                "book": replace(target, book_id=uuid4()),
                "book-only": book,
                "scope-only": replace(book, book_id=None, can_store_on_miss=False),
            }
            if private:
                wrong["owner"] = replace(target, owner_parent_id=uuid4())
            for text in ("giấy", 'phonics:[{"id":"word","spoken_text":"giấy.","pause_after_ms":240}]'):
                original = self.entry(target, text)
                self.repo.get_best_active_entries.return_value = [original]
                self.assertIsNotNone(await self.fetch(target, text))
                for dimension, other in wrong.items():
                    with self.subTest(scope=target.scope, text=text, changed=dimension):
                        self.download.reset_mock()
                        self.assertIsNone(await self.fetch(other, text))
                        self.download.assert_not_called()

    async def test_book_only_request_never_reuses_another_books_audio(self):
        for private in (True, False):
            original = replace(self.target(private), page_id=None, page_revision_id=None)
            self.repo.get_best_active_entries.return_value = [self.entry(original, "giấy")]
            self.assertIsNotNone(await self.fetch(original, "giấy"))
            self.download.reset_mock()
            self.assertIsNone(await self.fetch(replace(original, book_id=uuid4()), "giấy"))
            self.download.assert_not_called()

    async def test_fast_positive_and_negative_lookups_never_cross_books(self):
        self.db.bind = object()
        self.enterContext(patch.object(cache, "_ORIGINAL_DOWNLOAD_OBJECT", self.download))
        self.enterContext(patch.object(cache, "is_local_storage_enabled", return_value=True))
        self.addCleanup(cache.clear_tts_cache_runtime_metrics)
        cache.clear_tts_cache_runtime_metrics()
        first = replace(self.target(False), page_id=None, page_revision_id=None)
        second = replace(first, book_id=uuid4())
        third = replace(first, book_id=uuid4())
        t = "giấy"
        self.repo.get_best_active_entries.side_effect = [[self.entry(first, t)], [], [self.entry(third, t)]]

        async def play(target):
            return await self.service.lookup_cached_audio(
                target=target, normalized_text=t, voice_id=DEFAULT_LOCAL_VOICE_ID,
                model_version=LOCAL_TTS_MODEL_VERSION, background_tasks=Mock(),
            )

        initial = await play(first)
        self.assertIsNotNone(initial)
        self.assertEqual((await play(first)).storage_path, initial.storage_path)
        self.assertIsNone(await play(second))
        self.assertIsNone(await play(second))
        last = await play(third)
        self.assertIsNotNone(last)
        self.assertNotEqual(initial.storage_path, last.storage_path)
        self.assertEqual(self.repo.get_best_active_entries.await_count, 3)
        self.assertEqual(self.download.call_count, 2)

    async def test_replacing_the_object_clears_old_page_identity_and_timing_metadata(self):
        target = self.target(True)
        data = self.entry(target, "giấy")
        data.WordTimingsJson = [{"start": 0, "end": .4}]
        self.db.scalar = AsyncMock(return_value=data)
        self.db.flush = AsyncMock()
        params = dict(
            scope=data.Scope, owner_parent_id=data.OwnerParentId, book_id=data.BookId,
            page_id=data.PageId, page_revision_id=data.PageRevisionId, content_sha256=data.ContentSha256,
            normalized_text=data.NormalizedText, voice_id=data.VoiceId, model_version=data.ModelVersion,
            speed=data.Speed, audio_format=data.AudioFormat, storage_bucket=data.StorageBucket,
            storage_path=data.StoragePath, byte_size=data.ByteSize, duration_seconds=None, word_timings_json=None,
        )
        same, stale = await self.repo.upsert_active_entry(**params)
        self.assertEqual(same.DurationSeconds, .4)
        self.assertTrue(same.WordTimingsJson)
        self.assertFalse(stale)
        old_object = (data.StorageBucket, data.StoragePath)
        params.update(page_id=None, page_revision_id=None, storage_path="another-object.wav")
        entry, stale = await self.repo.upsert_active_entry(**params)
        self.assertIsNone(entry.PageId)
        self.assertIsNone(entry.PageRevisionId)
        self.assertIsNone(entry.DurationSeconds)
        self.assertIsNone(entry.WordTimingsJson)
        self.assertEqual(stale, [old_object])

    async def test_full_lesson_must_match_current_revision_before_preferred_entry_is_chosen(self):
        text = 'phonics:[{"id":"word","spoken_text":"giấy.","pause_after_ms":240}]'
        current = self.target(False)
        old = self.entry(replace(current, page_revision_id=uuid4()), text)
        wanted = self.entry(current, text)
        self.repo.get_best_active_entries.return_value = [old, wanted]
        self.assertIsNotNone(await self.fetch(current, text))
        self.download.assert_called_once_with(wanted.StoragePath, bucket_name=wanted.StorageBucket)
