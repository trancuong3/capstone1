"""Fingerprints bind full content, while text hashes ignore timing only."""
from copy import deepcopy
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock
import unicodedata
from uuid import uuid4

from app.services.karaoke_processing_review import clear_review, content_fingerprint, fingerprint, lyrics_hashes, reviewed_current
from app.services.karaoke_processing_service import KaraokeProcessingService
from test_karaoke_syllables import lyrics_v2


class ProcessingFingerprintTests(unittest.TestCase):
    def test_canonical_json_ignores_key_order_and_unicode_composition(self):
        self.assertEqual(fingerprint({"b": 1, "a": "Bé"}),
                         fingerprint({"a": unicodedata.normalize("NFD", "Bé"), "b": 1}))
        with self.assertRaises(ValueError):
            fingerprint({"x": float("nan")})

    def test_full_snapshot_detects_timing_but_text_hash_does_not(self):
        original = lyrics_v2()
        changed = deepcopy(original)
        changed["lines"][0]["syllables"][0]["end_ms"] = 190
        text, full = lyrics_hashes(original)
        changed_text, changed_full = lyrics_hashes(changed)
        self.assertEqual(text, changed_text)
        self.assertNotEqual(full, changed_full)
        changed["lines"][0]["syllables"].reverse()
        self.assertNotEqual(text, lyrics_hashes(changed)[0])

    def test_review_requires_same_content_and_mutation_clears_stamp(self):
        version = SimpleNamespace(id=uuid4(), title="Bé hát", author="", min_grade=1,
            max_grade=5, source_note="own", usage_note="test", audio_sha256="a" * 64,
            cover_path=None, lyrics=lyrics_v2(), origin_job_id=uuid4(), reference_audio_sha256=None,
            reviewed_content_sha256=None, reviewed_at=None)
        version.reviewed_content_sha256 = content_fingerprint(version)
        version.reviewed_at = "test-time"
        self.assertTrue(reviewed_current(version))
        version.title = "Đã sửa"
        self.assertFalse(reviewed_current(version))
        clear_review(version)
        self.assertIsNone(version.reviewed_content_sha256)
        self.assertIsNone(version.reviewed_at)
        self.assertEqual(version.review_acknowledged_flag_ids, [])


class WorkerApplyTests(unittest.IsolatedAsyncioTestCase):
    async def test_simple_completion_applies_only_to_current_draft_and_live_lease(self):
        lyrics = lyrics_v2()
        text_hash, snapshot_hash = lyrics_hashes(lyrics)
        for condition in ("current", "edited", "lost lease", "advanced"):
            with self.subTest(condition=condition):
                draft = SimpleNamespace(
                    id=uuid4(), state="DRAFT", lyrics=lyrics, audio_sha256="a" * 64,
                    title="Bé hát", source_note="Thư viện", usage_note="Giáo dục",
                )
                state = SimpleNamespace(song=SimpleNamespace(revision=4), draft=draft)
                job = SimpleNamespace(
                    id=uuid4(), song_id=uuid4(), lease_token=uuid4(), draft_version_id=draft.id,
                    base_revision=3 if condition == "edited" else 4, lyrics_text_sha256=text_hash, input_lyrics=lyrics,
                    lyrics_snapshot_sha256=snapshot_hash, base_audio_sha256=draft.audio_sha256,
                    base_reference_sha256=None, provenance={"simple_auto_apply": condition != "advanced"},
                )
                result = SimpleNamespace(status="NEEDS_REVIEW", values={
                    "result_audio_path": "backing.mp3", "result_audio_sha256": "b" * 64,
                    "result_audio_size_bytes": 512, "result_duration_ms": 6000,
                    "result_lyrics": lyrics, "provenance": {"quality_calibrated": False},
                })

                async def finish(job_id, token, *, status, result):
                    job.status = status
                    for key, value in result.items():
                        setattr(job, key, value)
                    return True

                async def bump(song, revision):
                    self.assertEqual(song.revision, revision)
                    song.revision += 1

                repo = SimpleNamespace(
                    songs=SimpleNamespace(state=AsyncMock(return_value=state), bump=AsyncMock(side_effect=bump)),
                    locked_running=AsyncMock(return_value=None if condition == "lost lease" else job),
                    stale=Mock(), finish=AsyncMock(side_effect=finish),
                )
                service = KaraokeProcessingService(repo, storage=object(), config=object())
                finished = await service.finish_worker_result(job, result)
                self.assertEqual(finished, condition in {"current", "advanced"})
                self.assertEqual(repo.stale.call_count, int(condition == "edited"))
                self.assertEqual(repo.songs.bump.await_count, int(condition == "current"))
                if condition == "current":
                    self.assertEqual(job.status, "APPLIED")
                    self.assertEqual(draft.audio_sha256, result.values["result_audio_sha256"])
                    self.assertTrue(draft.requires_processing_review)
                    self.assertIsNone(draft.reviewed_at)
                else:
                    self.assertEqual(draft.audio_sha256, "a" * 64)


if __name__ == "__main__":
    unittest.main()
