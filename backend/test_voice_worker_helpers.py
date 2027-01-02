"""Unit tests for scripts/windows/voice_worker.py STT helpers."""

from __future__ import annotations

import math
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import numpy as np

from test_voice_internet_resilience import _load_voice_worker_module


class VoiceWorkerHelpersTests(unittest.TestCase):
    def setUp(self) -> None:
        self.vw = _load_voice_worker_module()

    def test_overlap_uses_the_first_uncommitted_word_not_its_array_index(self):
        committed = [
            {"text": "đậu", "start": 1.12, "end": 1.32},
            {"text": "trên", "start": 1.32, "end": 1.37},
        ]
        incoming = [
            {"text": "đậu", "start": 0.00, "end": 0.16},
            {"text": "trên", "start": 0.16, "end": 0.40},
            {"text": "cành", "start": 0.40, "end": 0.60},
        ]
        words = self.vw._merge_window_words(committed, incoming, 1.12, 1.37)
        self.assertEqual([word["text"] for word in words], ["đậu", "trên", "cành"])

    def test_same_word_spoken_again_after_a_short_gap_is_not_an_overlap(self):
        committed = [{"text": "thực", "start": 0.51, "end": 0.98}]
        incoming = [{"text": "thực", "start": 0.02, "end": 0.47}]
        words = self.vw._merge_window_words(committed, incoming, 1.0, 0.98)
        self.assertEqual([word["text"] for word in words], ["thực", "thực"])

    def test_two_same_words_survive_a_small_overlap_after_the_first_was_aligned(self):
        # Both decodes heard "thực thực". The second window placed the
        # boundary 23 ms earlier than the first one.
        committed = [{"text": "thực", "start": 0.0, "end": 0.24}]
        incoming = [
            {"text": "thực", "start": 0.0, "end": 0.12},
            {"text": "thực", "start": 0.12, "end": 0.30},
        ]
        words = self.vw._merge_window_words(committed, incoming, 0.09675, 0.24)
        self.assertEqual([word["text"] for word in words], ["thực", "thực"])
        self.assertEqual(words[1]["start"], words[0]["end"])
        self.assertEqual(words[1]["end"], 0.397)
        self.assertEqual(incoming[1]["start"], 0.12)

    def test_small_overlap_without_a_matching_boundary_is_still_a_duplicate(self):
        committed = [{"text": "thực", "start": 0.0, "end": 0.24}]
        for prefix in ([], [{"text": "đọc", "start": 0.0, "end": 0.12}],
                       [{"text": "thực", "start": 0.0, "end": 0.06}]):
            with self.subTest(prefix=prefix):
                words = self.vw._merge_window_words(
                    committed, [*prefix, {"text": "thực", "start": 0.12, "end": 0.3}],
                    0.09675, 0.24,
                )
                self.assertEqual(words, committed)

    def test_slow_turn_does_not_commit_a_word_still_in_the_next_window_twice(self):
        # The previous slice has two stable words. A long pause leaves
        # just one provisional word in the part that will be heard again.
        sr = self.vw._WS_TARGET_SR
        prefix = [
            {"text": "bé", "start": 0.10, "end": 0.42},
            {"text": "đọc", "start": 0.45, "end": 0.94},
        ]
        advance = self.vw._advance_bounded_window(
            seg_total_samples=int(2.55 * sr),
            window_origin_sample=int(0.70 * sr),
            committed_words=prefix,
            window_words=[{"text": "sách", "start": 1.0, "end": 1.32}],
            last_committed_end_s=0.94,
        )
        self.assertTrue(advance.sparse_cut)
        committed, origin, last_end = advance.words, advance.origin, advance.last_end
        self.assertGreater(origin, 0.70 * sr)
        for spoken in ("sách", "sáng"):
            with self.subTest(final=spoken):
                heard = self.vw._merge_window_words(
                    committed,
                    [{"text": spoken, "start": 1.70 - origin / sr, "end": 2.02 - origin / sr}],
                    origin / sr,
                    last_end,
                )
                self.assertEqual([w["text"] for w in heard], ["bé", "đọc", spoken])
        self.assertEqual(last_end, committed[-1]["end"])

    def test_slow_turn_keeps_a_word_that_will_be_cut_and_allows_a_real_repeat(self):
        sr = self.vw._WS_TARGET_SR
        advance = self.vw._advance_bounded_window(
            seg_total_samples=int(2.0 * sr),
            window_origin_sample=0,
            committed_words=[],
            window_words=[
                {"text": "xanh", "start": 0.21, "end": 0.71},
                {"text": "xanh", "start": 1.24, "end": 1.60},
            ],
            last_committed_end_s=0.0,
        )
        self.assertTrue(advance.sparse_cut)
        stable, origin, last_end = advance.words, advance.origin, advance.last_end
        self.assertLessEqual(int(2.0 * sr) - origin, self.vw._WS_MAX_ACTIVE_WINDOW_SAMPLES)
        self.assertEqual([w["text"] for w in stable], ["xanh"])
        self.assertEqual(last_end, 0.71)
        repeated = self.vw._merge_window_words(
            stable,
            [{"text": "xanh", "start": 1.24 - origin / sr, "end": 1.60 - origin / sr}],
            origin / sr,
            last_end,
        )
        self.assertEqual([w["text"] for w in repeated], ["xanh", "xanh"])

    def test_sparse_interims_keep_the_window_bounded_without_inventing_a_word(self):
        sr = self.vw._WS_TARGET_SR
        advance = self.vw._advance_bounded_window(
            seg_total_samples=sr * 3,
            window_origin_sample=0,
            committed_words=[],
            window_words=[],
            last_committed_end_s=0.0,
        )
        self.assertTrue(advance.sparse_cut)
        stable, origin, last_end = advance.words, advance.origin, advance.last_end
        self.assertEqual((stable, last_end), ([], 0.0))
        self.assertLessEqual(3 * sr - origin, self.vw._WS_MAX_ACTIVE_WINDOW_SAMPLES)

    def test_final_keeps_undecided_audio_after_an_empty_or_sparse_preview(self):
        sr = self.vw._WS_TARGET_SR
        for last_end in (0.0, 0.78):
            with self.subTest(last_end=last_end):
                session = self.vw._WsSttSession()
                session.in_speech = True
                session.seg_total_samples = 3 * sr
                session.seg_chunks = [np.linspace(0, 0.18, 3 * sr, dtype=np.float32)]
                session.window_origin_sample = int(1.65 * sr)
                if last_end:
                    session.committed_words = [{"text": "bé", "start": 0.45, "end": last_end}]
                    session.last_committed_end_s = last_end
                with patch.object(self.vw, "_is_stationary_noise_16k", return_value=False):
                    session.enqueue_flush(carry_tail=False)
                job = session.pending_flushes[0]
                expected_origin = max(0, int(last_end * sr) - self.vw._WS_ACOUSTIC_OVERLAP_SAMPLES)
                self.assertEqual(job.window_origin_sample, expected_origin)
                self.assertEqual(job.audio_window.size, 3 * sr - expected_origin)
                self.assertEqual(job.last_committed_end_s, last_end)

    def test_sparse_final_anchor_keeps_a_stable_prefix_and_resets_for_the_next_turn(self):
        sr = self.vw._WS_TARGET_SR
        session = self.vw._WsSttSession()
        session.seg_chunks = [np.ones(4 * sr, dtype=np.float32)]
        session.committed_words = [
            {"text": "mẹ", "start": 0.05, "end": 0.42},
            {"text": "bế", "start": 0.48, "end": 0.91},
            {"text": "bế", "start": 1.20, "end": 1.55},
        ]
        session.last_committed_end_s = 1.55
        session.window_origin_sample = int(2.4 * sr)
        session.final_prefix_size = 2
        _, origin, final_words, last_end = session._snapshot_window(final=True)
        self.assertEqual(origin, int(0.91 * sr) - self.vw._WS_ACOUSTIC_OVERLAP_SAMPLES)
        self.assertEqual([w["text"] for w in final_words], ["mẹ", "bế"])
        self.assertEqual(last_end, 0.91)
        self.assertEqual(len(session._snapshot_window()[2]), 3)
        session.reset_segment()
        self.assertIsNone(session.final_prefix_size)
        self.assertEqual(session.committed_words, [])

    def test_slow_websocket_turn_revises_the_last_preview_without_repeating_it(self):
        from unittest.mock import AsyncMock
        from fastapi.testclient import TestClient

        sr = self.vw._WS_TARGET_SR
        # Audio positions determine the decoder's candidates. The first
        # preview advances the stable prefix, the second sees one new word,
        # and the final result corrects it. No model or microphone required.
        def decode(samples, **kw):
            final = kw["trail_pad_s"] > 0.15
            initial = samples[0] < 0.02
            if initial:
                candidates = [("bé", 0.10, 0.42), ("đọc", 0.45, 0.94),
                              ("sá", 1.06, 1.30), ("chờ", 1.31, 1.50)]
            else:
                offset = round(float(samples[0]) * 10, 3)
                candidates = [("sáng" if final else "sách", 1.70 - offset, 2.02 - offset)]
            words = [{"text": t, "start": a, "end": b} for t, a, b in candidates]
            return " ".join(w["text"] for w in words), words, 0.1

        audio = np.rint(np.arange(int(2.55 * sr)) * (32768.0 / (sr * 10))).astype("<i2")
        with (
            patch.object(self.vw, "_ensure_capability_loaded", new=AsyncMock()),
            patch.object(self.vw, "_expected_voice_token", return_value="fixture"),
            patch.object(self.vw, "_is_stationary_noise_16k", return_value=False),
            patch.object(self.vw, "decode_stt_window_sync", side_effect=decode),
            TestClient(self.vw.app).websocket_connect(
                "/stt/stream", headers={"X-ViRead-Voice-Token": "fixture"}
            ) as ws,
        ):
            ws.send_json({"type": "start", "session_id": "slow", "page_id": "p",
                          "turn_id": "turn", "vad_mode": "client", "sample_rate": sr})
            self.assertEqual(ws.receive_json()["type"], "ready")
            # The first packet initializes the VAD segment. The next
            # packet crosses the first preview threshold.
            ws.send_bytes(audio[:320].tobytes())
            ws.send_bytes(audio[320:int(1.55 * sr)].tobytes())
            self.assertEqual(ws.receive_json()["type"], "interim")
            ws.send_bytes(audio[int(1.55 * sr):].tobytes())
            preview = ws.receive_json()
            self.assertEqual(preview["text"], "bé đọc sách")
            ws.send_json({"type": "flush", "turn_id": "turn"})
            result = ws.receive_json()
            ws.send_json({"type": "stop"})
        self.assertEqual((result["type"], result["turn_id"]), ("final", "turn"))
        self.assertEqual(result["text"], "bé đọc sáng")
        self.assertEqual(len(result["words"]), 3)

    def test_sparse_preview_cannot_freeze_a_repetition_the_final_decode_did_not_hear(self):
        from threading import Event
        from unittest.mock import AsyncMock
        from fastapi.testclient import TestClient

        sr = self.vw._WS_TARGET_SR
        previewed = Event()
        final_starts = []

        def decode(samples, **kw):
            if kw["trail_pad_s"] < 0.15:
                # The interim decoder split one syllable into two identical
                # tokens. No rule may collapse equal tokens in the final text.
                spans = [("mẹ", 0.02, 0.18), ("mẹ", 0.18, 0.40)]
                previewed.set()
            else:
                start = round(float(samples[0]) * 10, 3)
                final_starts.append(start)
                spans = [(word, a - start, b - start) for word, a, b in (
                    ("mẹ", 0.05, 0.40), ("bế", 0.77, 1.05), ("bé", 1.29, 1.56)
                ) if a >= start and b <= start + samples.size / sr]
            words = [{"text": text, "start": a, "end": b} for text, a, b in spans]
            return " ".join(w["text"] for w in words), words, 0.1

        audio = np.rint(np.arange(int(1.92 * sr)) * (32768.0 / (sr * 10))).astype("<i2")
        with (
            patch.object(self.vw, "_ensure_capability_loaded", new=AsyncMock()),
            patch.object(self.vw, "_expected_voice_token", return_value="fixture"),
            patch.object(self.vw, "_is_stationary_noise_16k", return_value=False),
            patch.object(self.vw, "decode_stt_window_sync", side_effect=decode),
            TestClient(self.vw.app).websocket_connect(
                "/stt/stream", headers={"X-ViRead-Voice-Token": "fixture"}
            ) as ws,
        ):
            ws.send_json({"type": "start", "session_id": "s", "page_id": "p",
                          "turn_id": "r", "vad_mode": "client", "sample_rate": sr})
            self.assertEqual(ws.receive_json()["type"], "ready")
            ws.send_bytes(audio[:320].tobytes())
            ws.send_bytes(audio[320:].tobytes())
            self.assertTrue(previewed.wait(5))
            self.assertEqual(ws.receive_json()["text"], "mẹ mẹ")
            ws.send_json({"type": "flush", "turn_id": "r"})
            result = ws.receive_json()
            ws.send_json({"type": "stop"})
        self.assertEqual(result["text"], "mẹ bế bé")
        self.assertEqual(final_starts[0], 0.0)

    def test_final_burst_redecodes_the_last_word_before_a_quiet_tail(self):
        # A naive last slice would start after the last spoken word.
        self._assert_final_burst(
            [("đậu", 0.32, 0.64), ("trên", 0.74, 1.08),
             ("cành", 1.24, 1.52), ("cây", 1.66, 1.82)], 2.82,
        )

    def test_final_burst_preserves_the_last_word_before_an_internal_pause(self):
        # The first window has heard both words completely. The next
        # window starts in silence and cannot recover the second one.
        self._assert_final_burst(
            [("cùng", 0.12, 0.32), ("mẹ", 0.42, 0.64),
             ("con", 1.84, 2.03), ("suối", 2.19, 2.50)], 3.28,
        )

    def test_explicit_repetition_survives_silence_between_sentences(self):
        self._assert_final_burst(
            [("bé", 0.16, 0.33), ("đọc", 0.47, 0.72),
             ("đọc", 1.91, 2.10), ("sách", 2.26, 2.51)], 3.42,
        )

    def test_overlap_is_preserved_for_a_short_pause_or_faint_onset(self):
        end = self.vw._WS_MAX_ACTIVE_WINDOW_SAMPLES
        samples = np.zeros(end + 8000, dtype=np.float32)
        self.assertTrue(self.vw._has_quiet_slice_boundary(samples, end))
        self.assertFalse(self.vw._has_quiet_slice_boundary(samples[:end + 2000], end))
        samples[end + 10] = -0.002
        self.assertFalse(self.vw._has_quiet_slice_boundary(samples, end))
        samples[end + 10] = 0
        samples[end - 40] = 0.002
        self.assertFalse(self.vw._has_quiet_slice_boundary(samples, end))

    def test_long_gap_does_not_replay_the_end_of_a_finished_syllable(self):
        # A fixed one-second step would start inside "thực" even though
        # the current slice ends in a long pause before the next sentence.
        self._assert_final_burst(
            [("thực", 0.08, 0.39), ("thực", 0.88, 1.28),
             ("con", 2.48, 2.69), ("suối", 2.88, 3.16)], 4.15,
            check_pause=True,
        )

    def test_early_timestamp_cannot_create_a_fourth_instance_of_a_repeated_word(self):
        # The first decode puts the second word too early. There is no
        # sustained silence at the next cut and that word is audible again.
        self._assert_final_burst(
            [("thực", 0.14, 0.38), ("thực", 0.85, 1.10), ("thực", 1.76, 2.0)],
            2.30, early_timestamp=True,
        )

    def _assert_final_burst(self, spans, seconds, *, check_pause=False, early_timestamp=False):
        # The decoder reports a word only if given its audio.
        sr = 16_000
        starts = []
        audio = np.zeros(int(sr * seconds), dtype="<i2")
        for i, (_, start, end) in enumerate(spans, 1):
            audio[int(start * sr):int(end * sr)] = i * 1024
        sizes = []

        def decode(samples, *, lead_pad_s, **kwargs):
            if lead_pad_s == 0.12:  # Interim previews never decide the score.
                return "", [], 0.0
            sizes.append(samples.size)
            starts.append(float(samples[0]))
            words = []
            for i, (text, _, _) in enumerate(spans, 1):
                found = np.flatnonzero(samples == i / 32.0)
                if found.size >= 0.10 * sr:
                    words.append({"text": text, "start": found[0].item() / sr,
                                  "end": (found[-1].item() + 1) / sr})
            if early_timestamp and len(sizes) == 1:
                words[-1].update(start=0.30, end=0.48)
            return " ".join(w["text"] for w in words), words, 0.1

        result = self._run_final_burst(audio, decode)
        self.assertEqual(result["text"], " ".join(text for text, _, _ in spans))
        if check_pause:
            self.assertEqual(starts[1], 0.0, "second slice should start in the pause")
        self.assertLessEqual(max(sizes), self.vw._WS_MAX_ACTIVE_WINDOW_SAMPLES)
        # Advance by at least one second until the end-aligned window.
        self.assertLessEqual(len(sizes), math.ceil(audio.size / sr))
        self.assertEqual(sizes[-1], self.vw._WS_MAX_ACTIVE_WINDOW_SAMPLES)

    def _run_final_burst(self, audio, decode):
        from unittest.mock import AsyncMock
        from fastapi.testclient import TestClient

        sr = 16_000
        with (
            patch.object(self.vw, "_ensure_capability_loaded", new=AsyncMock()),
            patch.object(self.vw, "_expected_voice_token", return_value="fixture"),
            patch.object(self.vw, "decode_stt_window_sync", side_effect=decode),
            TestClient(self.vw.app).websocket_connect(
                "/stt/stream", headers={"X-ViRead-Voice-Token": "fixture"}
            ) as ws,
        ):
            ws.send_json({"type": "start", "session_id": "s", "page_id": "p",
                          "turn_id": "r", "vad_mode": "client", "sample_rate": sr})
            self.assertEqual(ws.receive_json()["type"], "ready")
            ws.send_bytes(audio.tobytes())
            ws.send_json({"type": "flush", "turn_id": "r"})
            result = ws.receive_json()
            while result["type"] == "interim":
                result = ws.receive_json()
            ws.send_json({"type": "stop"})
        self.assertEqual((result["type"], result["turn_id"]), ("final", "r"))
        return result

    def test_final_slice_can_separate_two_syllables_after_a_sparse_decode(self):
        # The end-aligned slice contains all of the earlier word and its
        # onset. Don't freeze the boundary from the shorter context.
        sr = 16_000
        for case, final, expected in [
            ("single", [("đọc", 0.22, 0.43)], "đọc"),
            ("repeat", [("đọc", 0.22, 0.33), ("đọc", 0.38, 0.60)], "đọc đọc"),
            ("different", [("đọc", 0.22, 0.33), ("sách", 0.38, 0.60)], "đọc sách"),
        ]:
            with self.subTest(case=case):
                audio = np.zeros(int(2.24 * sr), dtype="<i2")
                audio[int(0.76 * sr):int(0.97 * sr)] = 1024
                if len(final) > 1:
                    audio[int(1.84 * sr):int(2.03 * sr)] = 2048
                windows = iter([[("đọc", 0.76, 0.97)], final])

                def decode(samples, *, lead_pad_s, **kwargs):
                    if lead_pad_s == 0.12:
                        return "", [], 0.0
                    words = [{"text": t, "start": a, "end": b} for t, a, b in next(windows)]
                    return " ".join(w["text"] for w in words), words, 0.1

                result = self._run_final_burst(audio, decode)
                self.assertEqual(result["text"], expected)

    def test_both_final_windows_agree_on_the_last_pair_despite_timestamp_drift(self):
        # The final slice starts at 0.60s. It also hears "cùng mẹ" but
        # puts the midpoint of "mẹ" before the first slice's boundary.
        first = [
            {"text": "học", "start": 0.90, "end": 1.20},
            {"text": "cùng", "start": 1.20, "end": 1.46},
            {"text": "mẹ", "start": 1.46, "end": 1.54},
        ]
        aligned = [
            {"text": "cùng", "start": 0.58, "end": 0.78},
            {"text": "mẹ", "start": 0.78, "end": 0.89},
        ]
        sr = 16_000
        audio = np.zeros(int(2.30 * sr), dtype="<i2")
        audio[1000:5000] = 1024
        audio[14500:24700] = 2048
        for case, second, expected in [
            ("agree", aligned, "học cùng mẹ"),
            ("changed word", [aligned[0], {**aligned[1], "text": "bà"}], "học cùng"),
            ("different anchor", [{**aligned[0], "text": "đọc"}, aligned[1]], "học cùng"),
            ("no repeated evidence", aligned[:1], "học cùng"),
            ("too early", [aligned[0], {**aligned[1], "end": 0.84}], "học cùng"),
        ]:
            with self.subTest(case=case):
                windows = iter([first, second])

                def decode(samples, *, lead_pad_s, **kwargs):
                    if lead_pad_s == 0.12:
                        return "", [], 0.0
                    words = next(windows)
                    return " ".join(w["text"] for w in words), words, 0.1

                result = self._run_final_burst(audio, decode)
                self.assertEqual(result["text"], expected)
                self.assertEqual(len(result["words"]), len(expected.split()))

    @staticmethod
    def _steady_noise():
        t = np.arange(32000, dtype=np.float64) / 16000
        white = np.random.default_rng(1703).normal(0, 0.04, t.size)
        for samples in (white, 0.07 * np.sin(2 * np.pi * 440 * t)):
            # Match the 16-bit PCM and quiet hangover sent by a recording client.
            pcm = np.rint(samples * 32767).astype(np.int16).astype(np.float32) / 32768
            yield np.pad(pcm, (173, 2816))

    def test_stationary_noise_never_reaches_recognizer_even_if_client_reports_speech(self):
        for clip in self._steady_noise():
            recognizer = MagicMock()
            recognizer.create_stream.side_effect = AssertionError("unexpected decode")
            with patch.object(self.vw.runtime, "stt_recognizer", recognizer):
                text, words, _ = self.vw.decode_stt_window_sync(clip, voiced_duration_ms=2000)
            self.assertEqual((text, words), ("", []))
            recognizer.create_stream.assert_not_called()

    def test_noise_flush_clears_early_guesses_but_keeps_the_turn_ack(self):
        for clip in self._steady_noise():
            session = self.vw._WsSttSession()
            session.vad_mode = "client"
            for n in range(0, clip.size, 1024):
                session.push_pcm16k(clip[n:n + 1024])
            session.committed_words = [{"text": "tôi", "start": 0.2, "end": 0.6}]
            session.window_origin_sample = 16000
            session.enqueue_flush(carry_tail=False, turn_id_override="noise-1")
            self.assertEqual(len(session.pending_flushes), 1)
            job = session.pending_flushes[0]
            self.assertEqual(job.turn_id, "noise-1")
            self.assertEqual(job.committed_words, [])
            self.assertEqual(job.audio_window.size, 0)
            self.assertEqual(job.audio_quality["speech_duration_ms"], 0)
            self.assertEqual(job.audio_quality["status"], "AUDIO_TOO_SHORT")

    def test_tone_previews_stay_empty_until_speech_arrives_in_the_same_turn(self):
        from unittest.mock import AsyncMock
        from fastapi.testclient import TestClient

        sr = 16000
        time = np.arange(10240) / sr
        tone = np.rint(2100 * np.sin(2 * np.pi * 440 * time)).astype("<i2")
        phase = 2 * np.pi * 190 * time[:5120]
        vowel = np.rint(250 * (np.sin(phase) + 0.3 * np.sin(2 * phase))).astype("<i2")
        recognizer = MagicMock()
        recognizer.create_stream.return_value.result = SimpleNamespace(
            text="bé", tokens=["▁bé"], timestamps=[0.70],
        )
        with (
            patch.object(self.vw, "_ensure_capability_loaded", new=AsyncMock()),
            patch.object(self.vw, "_expected_voice_token", return_value="fixture"),
            patch.object(self.vw.runtime, "stt_recognizer", recognizer),
            TestClient(self.vw.app).websocket_connect(
                "/stt/stream", headers={"X-ViRead-Voice-Token": "fixture"}
            ) as ws,
        ):
            ws.send_json({"type": "start", "session_id": "s", "page_id": "p",
                          "turn_id": "r", "vad_mode": "client", "sample_rate": sr})
            self.assertEqual(ws.receive_json()["type"], "ready")
            for part in np.split(tone, 2):
                for chunk in np.split(part, 5):
                    ws.send_bytes(chunk.tobytes())
                preview = ws.receive_json()
                self.assertEqual((preview["type"], preview["text"], preview["words"]),
                                 ("interim", "", []))
            recognizer.create_stream.assert_not_called()
            ws.send_bytes(vowel.tobytes())
            self.assertEqual(ws.receive_json()["text"], "bé")
            ws.send_json({"type": "flush", "turn_id": "r"})
            final = ws.receive_json()
            self.assertEqual((final["type"], final["turn_id"], final["text"]), ("final", "r", "bé"))
            ws.send_json({"type": "stop"})

    def test_http_live_interim_rejects_an_unfinished_tone_without_erasing_a_short_final(self):
        from contextlib import closing
        from unittest.mock import AsyncMock
        from fastapi.testclient import TestClient

        time = np.arange(5120) / 16000
        tone = np.rint(2100 * np.sin(2 * np.pi * 190 * time)).astype(np.float32) / 32768
        recognizer = MagicMock()
        recognizer.create_stream.return_value.result = SimpleNamespace(
            text="ừ", tokens=["▁ừ"], timestamps=[0.12],
        )
        with (
            patch.object(self.vw, "_ensure_capability_loaded", new=AsyncMock()),
            patch.object(self.vw, "_expected_voice_token", return_value="fixture"),
            patch.object(self.vw.runtime, "stt_recognizer", recognizer),
            patch.object(self.vw, "decode_audio_bytes_to_16k_mono", return_value=(tone, 0.32)),
            closing(TestClient(self.vw.app, headers={"X-ViRead-Voice-Token": "fixture"})) as client,
        ):
            for source, expected in (("local_live_interim", ""), ("final", "ừ")):
                response = client.post("/stt", files={"audio_file": ("part.wav", b"fixture", "audio/wav")},
                                       data={"language": "vi", "source": source})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()["text"], expected)
            self.assertEqual(recognizer.create_stream.call_count, 1)

    def test_stationary_filter_preserves_short_and_mixed_recordings(self):
        t = np.arange(32000) / 16000
        carrier = 0.03 * np.sin(2 * np.pi * 190 * t)
        mixed = carrier + 0.01 * np.sin(2 * np.pi * 380 * t)
        for clip in (carrier[:4800], mixed, mixed * 0.08, carrier * np.linspace(0.1, 1, t.size)):
            self.assertFalse(self.vw._is_stationary_noise_16k(clip.astype(np.float32)))
        for clip in self._steady_noise():
            clip[15000:19000] += mixed[:4000].astype(np.float32)
            self.assertFalse(self.vw._is_stationary_noise_16k(clip))

    def test_short_noise_with_both_quiet_edges_does_not_produce_a_word(self):
        for ms in (160, 400, 640):
            t = np.arange(ms * 16) / 16000
            for hz in (50, 60, 440, 1000):
                short = np.rint(2500 * np.sin(2 * np.pi * hz * t)).astype(np.float32) / 32768
                bounded = np.pad(short, (2880, 3520))
                with self.subTest(ms=ms, hz=hz):
                    self.assertTrue(self.vw._is_stationary_noise_16k(bounded))
                    self.assertFalse(self.vw._is_stationary_noise_16k(bounded[2880:]))
                    self.assertFalse(self.vw._is_stationary_noise_16k(bounded[:-3520]))
        hiss = np.random.default_rng(29).normal(0, 0.03, 6400).astype(np.float32)
        self.assertTrue(self.vw._is_stationary_noise_16k(np.pad(hiss, (2880, 3520))))

    def test_short_noise_gate_preserves_mixed_pitch_and_a_weak_final_onset(self):
        t = np.arange(6400) / 16000
        phase = 2 * np.pi * 160 * t
        tone = 0.05 * np.sin(phase)
        vowel = 0.005 * (0.8 * np.sin(phase) + 0.2 * np.sin(phase * 2))
        changing = 0.05 * np.sin(phase + 2 * np.pi * t ** 2 * 15)
        tail = np.concatenate((tone[:-320], vowel[-320:]))
        for x in (vowel, changing, tail, tone[:800], tone * np.linspace(0.1, 1, t.size)):
            bounded = np.pad(x.astype(np.float32), (2880, 3520))
            self.assertFalse(self.vw._is_stationary_noise_16k(bounded))

    def test_stationary_filter_keeps_even_sustained_low_harmonics(self):
        t = np.arange(32000, dtype=np.float64) / 16000
        for hz in (125, 200, 300):
            phase = 2 * np.pi * hz * t
            vowel = 0.8 * np.sin(phase) + 0.2 * np.sin(2 * phase)
            for volume in (0.005, 0.08):
                with self.subTest(hz=hz, volume=volume):
                    pcm = np.rint(vowel * volume * 32767).astype(np.float32) / 32768
                    self.assertFalse(self.vw._is_stationary_noise_16k(pcm))

    def test_ensure_bpe_vocab_exports_from_bpe_model_when_sentencepiece_available(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            model_dir = Path(tmp)
            # Without bpe.model -> returns None
            self.assertIsNone(self.vw._ensure_bpe_vocab(model_dir))

            (model_dir / "bpe.model").write_bytes(b"fake-sp-model")

            class _FakeSP:
                def load(self, path: str) -> None:
                    self.loaded = path

                def get_piece_size(self) -> int:
                    return 3

                def id_to_piece(self, idx: int) -> str:
                    return ["<unk>", "▁có", "▁cò"][idx]

                def get_score(self, idx: int) -> float:
                    return [0.0, -1.5, -2.0][idx]

            fake_spm = types.ModuleType("sentencepiece")
            fake_spm.SentencePieceProcessor = _FakeSP  # type: ignore[attr-defined]
            with patch.dict(sys.modules, {"sentencepiece": fake_spm}):
                vocab_path = self.vw._ensure_bpe_vocab(model_dir)

            self.assertIsNotNone(vocab_path)
            assert vocab_path is not None
            self.assertTrue(vocab_path.is_file())
            content = vocab_path.read_text(encoding="utf-8")
            self.assertIn("▁có\t-1.5\n", content)
            self.assertIn("▁cò\t-2.0\n", content)
            # Reuses existing bpe.vocab even without sentencepiece
            with patch.dict(sys.modules, {"sentencepiece": None}):
                reused = self.vw._ensure_bpe_vocab(model_dir)
            self.assertEqual(reused, vocab_path)

    def test_load_models_sync_configures_bpe_hotwords_when_vocab_exists(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            model_dir = Path(tmp)
            (model_dir / "encoder.int8.onnx").write_bytes(b"enc")
            (model_dir / "decoder.onnx").write_bytes(b"dec")
            (model_dir / "joiner.int8.onnx").write_bytes(b"joi")
            (model_dir / "tokens.txt").write_text("a 0\n", encoding="utf-8")
            (model_dir / "bpe.vocab").write_text("▁có\t-1.0\n", encoding="utf-8")

            engine = self.vw.VoiceRuntimeEngine()
            engine.tts_engine = MagicMock()
            engine.tts_engine_fp32 = MagicMock()
            engine.tts_engine_int8 = MagicMock()
            captured_kwargs: dict = {}

            def _fake_from_transducer(**kwargs):
                captured_kwargs.update(kwargs)
                return MagicMock()

            fake_sherpa = SimpleNamespace(
                OfflineRecognizer=SimpleNamespace(from_transducer=_fake_from_transducer)
            )
            with (
                patch.object(self.vw, "SHERPA_MODEL_DIR", model_dir),
                patch.object(self.vw, "sherpa_onnx", fake_sherpa),
                patch.object(self.vw, "TTS_PRECISION", "none"),
            ):
                engine.load_models_sync()

            self.assertTrue(engine.stt_bpe_vocab_active)
            self.assertEqual(captured_kwargs["modeling_unit"], "bpe")
            self.assertEqual(captured_kwargs["bpe_vocab"], str(model_dir / "bpe.vocab"))
            self.assertEqual(captured_kwargs["hotwords_score"], 1.2)
            self.assertEqual(captured_kwargs["blank_penalty"], 0.0)

    def test_decode_stt_window_passes_hotwords_with_safe_fallback_and_extracts_logprobs(self) -> None:
        sr = 16000
        t = np.linspace(0, 0.35, int(sr * 0.35), dtype=np.float32)
        clip = (0.12 * np.sin(2 * np.pi * 260 * t)).astype(np.float32)

        class _FakeStream:
            def __init__(self) -> None:
                self.result = SimpleNamespace(
                    text="có",
                    tokens=["▁c", "ó"],
                    timestamps=[0.1, 0.2],
                    ys_log_probs=[-0.12, -0.18],
                )

            def accept_waveform(self, _sr: int, _samples: np.ndarray) -> None:
                pass

        seen_hotwords: list[str | None] = []

        class _HotwordRec:
            def create_stream(self, **kwargs):
                seen_hotwords.append(kwargs.get("hotwords"))
                return _FakeStream()

            def decode_stream(self, _stream) -> None:
                pass

        with (
            patch.object(self.vw.runtime, "stt_recognizer", _HotwordRec()),
            patch.object(self.vw.runtime, "stt_bpe_vocab_active", True),
        ):
            txt, words, _ = self.vw.decode_stt_window_sync(
                clip, keyterms='["có", "cò", "cỏ"]'
            )

        self.assertEqual(txt, "có")
        self.assertEqual(seen_hotwords[-1], "có/cò/cỏ")
        self.assertEqual(len(words), 1)
        self.assertAlmostEqual(words[0]["logprob"], -0.30, places=3)

        # Safe fallback to create_stream() when recognizer does not support hotwords kwarg
        fallback_calls = 0

        class _NoHotwordRec:
            def create_stream(self):
                nonlocal fallback_calls
                fallback_calls += 1
                return _FakeStream()

            def decode_stream(self, _stream) -> None:
                pass

        with (
            patch.object(self.vw.runtime, "stt_recognizer", _NoHotwordRec()),
            patch.object(self.vw.runtime, "stt_bpe_vocab_active", True),
        ):
            txt2, words2, _ = self.vw.decode_stt_window_sync(clip, keyterms=["có"])

        self.assertEqual(txt2, "có")
        self.assertEqual(fallback_calls, 1)
        self.assertIsNotNone(words2[0]["logprob"])

    def test_preprocess_audio_for_stt_trims_dead_air_uses_p90_tanh_and_avoids_double_amp(self) -> None:
        sr = 16000
        # 1) Dead air > 350ms (0.80s lead + 0.30s soft speech + 0.80s trail) + 1 tap spike
        lead = np.zeros(int(sr * 0.80), dtype=np.float32)
        t = np.linspace(0, 0.30, int(sr * 0.30), dtype=np.float32)
        soft_speech = (0.012 * np.sin(2 * np.pi * 260 * t)).astype(np.float32)
        trail = np.zeros(int(sr * 0.80), dtype=np.float32)
        clip = np.concatenate([lead, soft_speech, trail])
        # Single tap at sample 100 inside lead region? Put tap at start of speech so it's in voiced frames
        clip[int(sr * 0.80) + 10] = 0.99

        processed = self.vw.preprocess_audio_for_stt(clip)
        # Trimmed from 1.90s down to ~0.18s + 0.30s + 0.22s = ~0.70s
        self.assertLess(processed.size / sr, 0.85)
        self.assertGreater(processed.size / sr, 0.55)
        # Soft-limited by np.tanh below 0.96
        self.assertLessEqual(float(np.max(np.abs(processed))), 0.96)
        # Quiet speech still amplified despite 0.99 tap (not locked at gain=1.0)
        voiced_mid = processed[int(sr * 0.22) : int(sr * 0.42)]
        mid_rms = float(np.sqrt(np.mean(voiced_mid * voiced_mid)))
        self.assertGreater(mid_rms, 0.04)

        # 2) Clip already >= 0.065 RMS is NOT double-amplified
        t_loud = np.linspace(0, 0.30, int(sr * 0.30), dtype=np.float32)
        loud_clip = (0.14 * np.sin(2 * np.pi * 260 * t_loud)).astype(np.float32)
        loud_rms_before = float(np.sqrt(np.mean(loud_clip * loud_clip)))
        loud_after = self.vw.preprocess_audio_for_stt(loud_clip)
        loud_rms_after = float(np.sqrt(np.mean(loud_after * loud_after)))
        self.assertAlmostEqual(loud_rms_after, loud_rms_before, delta=0.015)

    def test_build_stt_words_handles_missing_ys_log_probs(self) -> None:
        words = self.vw.build_stt_words_from_sherpa(
            ["▁m", "ột"],
            [0.1, 0.2],
            0.5,
            ys_log_probs=None,
        )
        self.assertEqual(len(words), 1)
        self.assertEqual(words[0]["text"], "một")
        self.assertIsNone(words[0]["logprob"])

    def test_worker_fast_path_magic_hints_nonblocking_tts_check_and_split_loading(self) -> None:
        import asyncio
        from unittest.mock import AsyncMock

        # 1. Queue wait strictly below backend 5.0s loopback read timeout & widened WS interim step
        self.assertLessEqual(self.vw.STT_QUEUE_WAIT_SECONDS, 3.5)
        self.assertEqual(self.vw._WS_INTERIM_STEP_SAMPLES, int(16000 * 0.28))

        # 2. Magic-byte hints prioritize webm before None auto-probe & skip doomed sf.read()
        webm_bytes = b"\x1a\x45\xdf\xa3" + b"\x00" * 32
        hints = self.vw._guess_av_format_hints(webm_bytes, filename="clip.webm", content_type="audio/webm")
        self.assertEqual(hints[0], "webm")
        self.assertEqual(hints[-1], None)

        with (
            patch.object(self.vw.sf, "read", side_effect=AssertionError("sf.read must be skipped for WebM")),
            patch.object(self.vw.av, "open", side_effect=RuntimeError("mock av stop")) as mock_av_open,
        ):
            with self.assertRaises(RuntimeError):
                self.vw.decode_audio_bytes_to_16k_mono(
                    webm_bytes, filename="clip.webm", content_type="audio/webm"
                )
        self.assertEqual(mock_av_open.call_args_list[0].kwargs.get("format"), "webm")

        # 3. TTS quality self-check skips immediately without blocking when STT is active
        sr = 16000
        clip = np.full(1600, 0.1, dtype=np.float32)
        with (
            patch.object(self.vw.runtime, "stt_recognizer", MagicMock()),
            patch.object(self.vw.runtime, "active_stt_jobs", 1),
            patch.object(self.vw, "decode_stt_window_sync", side_effect=AssertionError("must skip")),
        ):
            ok, reason, stt = self.vw._check_tts_audio_quality(
                clip, sr, "con mèo", is_short_word=True
            )
        self.assertTrue(ok)
        self.assertEqual(reason, "stt_busy_skipped")
        self.assertEqual(stt, "")

        # 4. ensure_stt_loaded loads ONLY STT (not heavy TTS) and still honors patched ensure_loaded
        eng = self.vw.VoiceRuntimeEngine()
        stt_loads = 0
        tts_loads = 0

        def _fake_load_stt() -> None:
            nonlocal stt_loads
            stt_loads += 1
            eng.stt_recognizer = MagicMock()

        def _fake_load_tts() -> None:
            nonlocal tts_loads
            tts_loads += 1
            eng.tts_engine = MagicMock()

        with (
            patch.object(eng, "load_stt_sync", side_effect=_fake_load_stt),
            patch.object(eng, "load_tts_sync", side_effect=_fake_load_tts),
        ):
            asyncio.run(eng.ensure_stt_loaded())
        self.assertEqual(stt_loads, 1)
        self.assertEqual(tts_loads, 0)

        eng2 = self.vw.VoiceRuntimeEngine()
        patched_ensure = AsyncMock()
        with patch.object(eng2, "ensure_loaded", new=patched_ensure):
            asyncio.run(eng2.ensure_stt_loaded())
        patched_ensure.assert_awaited_once()

    def test_tts_quality_check_timeout_does_not_leak_stt_semaphore(self) -> None:
        import asyncio
        import threading
        import time

        loop = asyncio.new_event_loop()
        ready = threading.Event()

        def _run_loop() -> None:
            asyncio.set_event_loop(loop)
            ready.set()
            loop.run_forever()

        thread = threading.Thread(target=_run_loop, daemon=True)
        thread.start()
        ready.wait(timeout=2.0)

        try:
            sem_holder: dict[str, asyncio.Semaphore] = {}

            async def _init_sem() -> None:
                sem_holder["sem"] = asyncio.Semaphore(2)

            asyncio.run_coroutine_threadsafe(_init_sem(), loop).result(timeout=2.0)
            sem = sem_holder["sem"]

            # Block the event loop briefly (>0.1s) so fut.result(timeout=0.1) times out
            # before _try_acquire_idle_stt runs, then let it execute and verify 0 leaked permits.
            def _stall_loop() -> None:
                time.sleep(0.18)

            loop.call_soon_threadsafe(_stall_loop)

            clip = np.full(1600, 0.1, dtype=np.float32)
            with (
                patch.object(self.vw.runtime, "stt_recognizer", MagicMock()),
                patch.object(self.vw.runtime, "active_stt_jobs", 0),
                patch.object(self.vw.runtime, "stt_semaphore", sem),
                patch.object(
                    self.vw,
                    "decode_stt_window_sync",
                    side_effect=AssertionError("must not decode after timeout"),
                ),
            ):
                ok, reason, stt = self.vw._check_tts_audio_quality(
                    clip, 16000, "con mèo", is_short_word=True, event_loop=loop
                )

            self.assertTrue(ok)
            self.assertEqual(reason, "stt_busy_skipped")
            self.assertEqual(stt, "")

            # Drain the event loop and confirm both STT semaphore permits remain available
            async def _verify_two_permits() -> int:
                await asyncio.sleep(0.05)
                await asyncio.wait_for(sem.acquire(), timeout=0.5)
                await asyncio.wait_for(sem.acquire(), timeout=0.5)
                sem.release()
                sem.release()
                return 2

            permits = asyncio.run_coroutine_threadsafe(
                _verify_two_permits(), loop
            ).result(timeout=2.0)
            self.assertEqual(permits, 2)
        finally:
            loop.call_soon_threadsafe(loop.stop)
            thread.join(timeout=2.0)
            loop.close()


if __name__ == "__main__":
    unittest.main()
