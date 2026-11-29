"""Comprehensive unit tests for Vietnamese TTS normalizer parity, 48 kHz loudness,
child-friendly prosody splitting, pre-normalization `/tts/timed` word alignment,
frame-level PCM streaming, multi-voice prewarm, and WS STT confidence.
"""

from __future__ import annotations

import importlib.util
import json
import math
import os
import sys
import tempfile
import time
import unicodedata
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from fastapi.testclient import TestClient

from app.services.vietnamese_tts_normalizer import (
    is_likely_vietnamese_syllable,
    normalize_vietnamese_tts_text as backend_normalize_tts,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
VOICE_WORKER_PATH = REPO_ROOT / "scripts" / "windows" / "voice_worker.py"


def _load_voice_worker_module():
    os.environ["VIREAD_VOICE_EAGER_LOAD"] = "0"
    os.environ["VIREAD_VOICE_PREWARM"] = "0"
    spec = importlib.util.spec_from_file_location("viread_voice_worker_test", VOICE_WORKER_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["viread_voice_worker_test"] = module
    spec.loader.exec_module(module)
    return module


voice_worker = _load_voice_worker_module()


class _FakeCoreEngine:
    def __init__(self, sr: int = 48000) -> None:
        self.sample_rate = sr
        self.seen_phonemes: list[str] = []
        self.seen_temps: list[tuple[float, int]] = []

    def infer(
        self,
        *,
        phonemes: str,
        speaker_emb: np.ndarray,
        ref_codes: np.ndarray | None,
        use_ref_codes: bool = True,
        temperature: float = 0.34,
        top_k: int = 15,
        frame_cap: bool = True,
        **_kw,
    ) -> np.ndarray:
        del speaker_emb, ref_codes, use_ref_codes, frame_cap
        self.seen_phonemes.append(phonemes)
        self.seen_temps.append((temperature, top_k))
        # Generate deterministic 48 kHz voiced tone + realistic 200ms trailing EOS silence
        syl_count = max(1, len(phonemes.split()))
        active_samples = int(self.sample_rate * (0.22 * syl_count))
        t = np.arange(active_samples, dtype=np.float32) / float(self.sample_rate)
        # Vary raw amplitude across calls to verify loudness normalization tightens spread!
        raw_amp = 0.05 if "?" in phonemes else (0.35 if "!" in phonemes else 0.14)
        speech = (raw_amp * np.sin(2.0 * math.pi * 210.0 * t)).astype(np.float32)
        eos_tail = np.zeros(int(self.sample_rate * 0.20), dtype=np.float32)
        return np.concatenate([speech, eos_tail])

    def infer_stream(
        self,
        *,
        phonemes: str,
        speaker_emb: np.ndarray,
        ref_codes: np.ndarray | None,
        use_ref_codes: bool = True,
        temperature: float = 0.34,
        top_k: int = 15,
        chunk_frames: int = 10,
        frame_cap: bool = True,
        **_kw,
    ):
        del speaker_emb, ref_codes, use_ref_codes, chunk_frames, frame_cap
        self.seen_phonemes.append(phonemes)
        self.seen_temps.append((temperature, top_k))
        for freq, amp in ((200.0, 0.06), (235.0, 0.26)):
            n = int(self.sample_rate * 0.16)
            t = np.arange(n, dtype=np.float32) / float(self.sample_rate)
            yield (amp * np.sin(2.0 * math.pi * freq * t)).astype(np.float32)


class _FakeVieneuEngine:
    def __init__(self, sr: int = 48000) -> None:
        self.sample_rate = sr
        self.engine = _FakeCoreEngine(sr=sr)

    def _resolve_ref(self, voice, ref_audio, denoise, use_ref_codes):
        del voice, ref_audio, denoise, use_ref_codes
        return np.ones(192, dtype=np.float32), np.zeros((4, 8), dtype=np.int64)


class VietnameseTtsNormalizerParityTests(unittest.TestCase):
    def _assert_parity(self, text: str, **kwargs) -> str:
        b_out = backend_normalize_tts(text, **kwargs)
        w_out = voice_worker.normalize_vietnamese_tts_text(text, **kwargs)
        self.assertEqual(b_out, w_out)
        self.assertEqual(b_out, unicodedata.normalize("NFC", b_out))
        return b_out

    def test_story_ellipsis_never_speaks_cho_trong_by_default(self) -> None:
        samples = [
            "Ngày xưa... có một chú rùa nhỏ.",
            "Ngày xưa … ở khu rừng xanh, thỏ trắng chạy nhanh...",
            'Mẹ mỉm cười: "... Con giỏi lắm!"',
            "Ơ... thế à?",
        ]
        for raw in samples:
            out = self._assert_parity(raw)
            self.assertNotIn("chỗ trống", out.lower())
            self.assertIn("…", out)

    def test_redact_quiz_blanks_true_expands_ellipsis_to_cho_trong(self) -> None:
        mid = self._assert_parity("Con mèo … trên sân nắng.", redact_quiz_blanks=True)
        self.assertEqual(mid, "Con mèo, chỗ trống, trên sân nắng.")

        dots = self._assert_parity("Con cò ... bay lả bay la.", redact_quiz_blanks=True)
        self.assertEqual(dots, "Con cò, chỗ trống, bay lả bay la.")

        leading = self._assert_parity("… là người mẹ hiền.", redact_quiz_blanks=True)
        self.assertEqual(leading, "Chỗ trống, là người mẹ hiền.")

    def test_preserve_line_breaks_keeps_poetry_and_title_structure(self) -> None:
        poem = (
            "BÀI 2: HẠT GẠO LÀNG TA\r\n\r\n\r\n"
            "   Hạt gạo   làng ta  \n"
            "CÓ VỊ PHÙ SA\n"
            "Của sông Kinh Thầy"
        )
        preserved = self._assert_parity(poem, preserve_line_breaks=True)
        self.assertEqual(
            preserved,
            "Bài 2: Hạt gạo làng ta\n\nHạt gạo làng ta\nCó vị phù sa\nCủa sông Kinh Thầy",
        )

        collapsed = self._assert_parity(poem, preserve_line_breaks=False)
        self.assertNotIn("\n", collapsed)
        self.assertEqual(
            collapsed,
            "Bài 2: Hạt gạo làng ta Hạt gạo làng ta có vị phù sa Của sông Kinh Thầy",
        )

    def test_acronyms_codes_ranges_phonics_and_quiz_labels(self) -> None:
        self.assertTrue(is_likely_vietnamese_syllable("TRƯỜNG"))
        self.assertFalse(is_likely_vietnamese_syllable("PDF"))
        self.assertEqual(
            self._assert_parity("Đáp án C: Tài liệu PDF năm 2024-2025 mã MTH-101."),
            "Đáp án xê, Tài liệu pê đê ép năm 2024 đến 2025 mã mờ tê hát 101.",
        )
        self.assertEqual(
            self._assert_parity("SGK của NXB ngày 02/09/1945 đạt 98,5% ở Câu 2/5."),
            "Sách giáo khoa của nhà xuất bản ngày 2 tháng 9 năm 1945 đạt 98,5 phần trăm ở Câu 2 trên 5.",
        )
        self.assertEqual(self._assert_parity("ă", for_phonics_step=True), "á")
        self.assertEqual(self._assert_parity("â", for_phonics_step=True), "ớ")
        self.assertEqual(self._assert_parity("đ", for_phonics_step=True), "đờ")


class LoudnessAndProsodyEngineTests(unittest.TestCase):
    def test_normalize_speech_loudness_unifies_rms_and_caps_peak_at_48khz(self) -> None:
        sr = 48000
        t = np.arange(sr, dtype=np.float32) / float(sr)
        base_tone = np.sin(2.0 * math.pi * 220.0 * t).astype(np.float32)
        lead_sil = np.zeros(int(sr * 0.25), dtype=np.float32)
        tail_sil = np.zeros(int(sr * 0.30), dtype=np.float32)

        # Simulate quiet voice (-31 dBFS), medium voice (-20 dBFS), loud spiky voice (-10 dBFS)
        quiet = np.concatenate([lead_sil, 0.045 * base_tone, tail_sil])
        medium = np.concatenate([lead_sil, 0.140 * base_tone, tail_sil])
        spiky = np.concatenate([lead_sil, 0.360 * base_tone, tail_sil])
        spiky[int(sr * 0.40)] = 0.99

        active_dbfs: list[float] = []
        for raw in (quiet, medium, spiky):
            out = voice_worker.normalize_speech_loudness(raw, sr=sr)
            self.assertEqual(out.dtype, np.float32)
            self.assertEqual(out.shape, raw.shape)
            self.assertLessEqual(float(np.max(np.abs(out))), 0.8901)
            rms = voice_worker._compute_active_frame_rms(out, sr=sr)
            active_dbfs.append(20.0 * math.log10(rms))

        spread_db = max(active_dbfs) - min(active_dbfs)
        self.assertLessEqual(spread_db, 1.5, f"Expected <= 1.5 dB spread, got {active_dbfs}")
        for db in active_dbfs:
            self.assertAlmostEqual(db, -18.5, delta=1.5)

        # Pure silence stays silent
        zeros = np.zeros(4800, dtype=np.float32)
        self.assertEqual(float(np.max(np.abs(voice_worker.normalize_speech_loudness(zeros, sr=sr)))), 0.0)

    def test_prosody_units_preserve_short_question_exclamation_ellipsis_and_pauses(self) -> None:
        passage = (
            "BÀI 2: CON CÒ\n"
            "- Thế à?\n"
            "- Ôi đẹp quá!\n"
            "Ngày xưa... ở làng nọ, có hai mẹ con."
        )
        units = voice_worker.split_vietnamese_prosody_units(passage, redact_quiz_blanks=False)

        # Token count invariant before normalization
        raw_tokens = voice_worker.WORD_TOKEN_RE.findall(passage)
        unit_tokens = [tok for u in units for tok in u.raw_tokens]
        self.assertEqual(unit_tokens, raw_tokens)

        # Short question & exclamation keep '?' and '!' through phonemization!
        q_unit = next(u for u in units if "Thế à" in u.spoken_text)
        e_unit = next(u for u in units if "đẹp quá" in u.spoken_text)
        el_unit = next(u for u in units if "Ngày xưa" in u.spoken_text)
        minor_unit = next(u for u in units if "làng nọ" in u.spoken_text)

        self.assertEqual(q_unit.terminal_punct, "?")
        self.assertTrue(voice_worker.phonemize_prosody_unit(q_unit).endswith("?"))
        self.assertEqual(e_unit.terminal_punct, "!")
        self.assertTrue(voice_worker.phonemize_prosody_unit(e_unit).endswith("!"))

        self.assertEqual(units[0].pause_after_kind, "minor")
        self.assertEqual(units[1].pause_after_kind, "linebreak")
        self.assertEqual(el_unit.pause_after_kind, "ellipsis")
        self.assertEqual(minor_unit.pause_after_kind, "minor")
        self.assertNotIn("chỗ trống", " ".join(u.spoken_text for u in units).lower())

        # Pedagogical pause table & gentle speed scaling
        self.assertAlmostEqual(voice_worker.compute_pedagogical_pause_seconds("minor", 1.0), 0.30)
        self.assertAlmostEqual(voice_worker.compute_pedagogical_pause_seconds("ellipsis", 1.0), 0.45)
        self.assertAlmostEqual(voice_worker.compute_pedagogical_pause_seconds("sentence", 1.0), 0.58)
        self.assertAlmostEqual(voice_worker.compute_pedagogical_pause_seconds("linebreak", 1.0), 0.78)
        self.assertAlmostEqual(
            voice_worker.compute_pedagogical_pause_seconds("linebreak", 0.90),
            round(0.78 / 0.90, 3),
        )

    def test_unpunctuated_ocr_runon_text_inserts_gentle_breath_pauses_preserving_tokens(self) -> None:
        unpunctuated = (
            "Buổi sáng bé chào mẹ chạy tới ôm cổ cô "
            "nhưng buổi chiều bé chào cô rồi sà vào lòng mẹ thật ấm áp"
        )
        units = voice_worker.split_vietnamese_prosody_units(unpunctuated, redact_quiz_blanks=False)
        self.assertGreaterEqual(len(units), 2)
        self.assertEqual(units[0].pause_after_kind, "minor")
        raw_tokens = voice_worker.WORD_TOKEN_RE.findall(unpunctuated)
        unit_tokens = [tok for u in units for tok in u.raw_tokens]
        self.assertEqual(unit_tokens, raw_tokens)


class VoiceWorkerEndpointsAndAlignmentTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._orig_cache_dir = voice_worker.TTS_CACHE_DIR
        self._orig_fp32 = voice_worker.runtime.tts_engine_fp32
        self._orig_int8 = voice_worker.runtime.tts_engine_int8
        self._orig_tts = voice_worker.runtime.tts_engine
        self._orig_stt = voice_worker.runtime.stt_recognizer

        voice_worker.TTS_CACHE_DIR = Path(self._tmp_dir.name)
        voice_worker._TTS_MEM_CACHE.clear()
        voice_worker._PREWARM_ITEMS.clear()
        voice_worker._PREWARM_PENDING_KEYS.clear()

        self.fake_tts = _FakeVieneuEngine(sr=48000)
        voice_worker.runtime.tts_engine_fp32 = self.fake_tts
        voice_worker.runtime.tts_engine_int8 = None
        voice_worker.runtime.tts_engine = self.fake_tts
        voice_worker.runtime.stt_recognizer = object()

    def tearDown(self) -> None:
        if voice_worker.runtime._prewarm_task and not voice_worker.runtime._prewarm_task.done():
            voice_worker.runtime._prewarm_task.cancel()
        voice_worker.TTS_CACHE_DIR = self._orig_cache_dir
        voice_worker.runtime.tts_engine_fp32 = self._orig_fp32
        voice_worker.runtime.tts_engine_int8 = self._orig_int8
        voice_worker.runtime.tts_engine = self._orig_tts
        voice_worker.runtime.stt_recognizer = self._orig_stt
        voice_worker._TTS_MEM_CACHE.clear()
        voice_worker._PREWARM_ITEMS.clear()
        voice_worker._PREWARM_PENDING_KEYS.clear()
        self._tmp_dir.cleanup()

    def test_tts_timed_preserves_exact_word_count_and_never_smears_across_linebreak_pauses(self) -> None:
        structured_text = (
            "1. BÀI ĐỌC NĂM 2025\n"
            "- Thế à?\n"
            "- Ôi sách PDF đẹp quá!"
        )
        surface_words = [
            "1.", "BÀI", "ĐỌC", "NĂM", "2025",
            "-", "Thế", "à?",
            "-", "Ôi", "sách", "PDF", "đẹp", "quá!",
        ]
        with TestClient(voice_worker.app) as client:
            resp = client.post(
                "/tts/timed",
                json={
                    "text": structured_text,
                    "words": surface_words,
                    "voice_id": "local_central_quang_son",
                    "speed": 0.92,
                    "redact_quiz_blanks": False,
                },
            )

        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        timed_words = data["words"]
        self.assertEqual(len(timed_words), len(surface_words))
        self.assertEqual([w["word"] for w in timed_words], surface_words)

        # Monotonicity inside [0, duration_seconds]
        dur = data["duration_seconds"]
        prev_end = 0.0
        for item in timed_words:
            self.assertGreaterEqual(item["start"], prev_end)
            self.assertGreaterEqual(item["end"], item["start"])
            self.assertLessEqual(item["end"], dur)
            prev_end = item["end"]

        # Verify line break pause (~0.78 / 0.92 = 0.848s) between "2025" (idx 4) and "-" (idx 5)
        # is preserved as a clean gap rather than smeared across!
        gap_line1_to_line2 = timed_words[5]["start"] - timed_words[4]["end"]
        self.assertGreaterEqual(gap_line1_to_line2, 0.75)

        # Verify '?' and '!' were passed directly to core engine phonemes
        self.assertTrue(any(p.endswith("?") for p in self.fake_tts.engine.seen_phonemes))
        self.assertTrue(any(p.endswith("!") for p in self.fake_tts.engine.seen_phonemes))

    def test_tts_stream_pcm_f32le_and_prewarm_contracts(self) -> None:
        with TestClient(voice_worker.app) as client:
            t0 = time.perf_counter()
            prewarm_resp = client.post(
                "/tts/prewarm",
                json={
                    "voice_id": "local_north_thien_minh",
                    "speed": 0.92,
                    "texts": ["Con cò bay lả.", "Thế à?"],
                },
            )
            prewarm_ms = (time.perf_counter() - t0) * 1000.0
            self.assertEqual(prewarm_resp.status_code, 200)
            self.assertLess(prewarm_ms, 50.0)
            pw_body = prewarm_resp.json()
            self.assertEqual(pw_body["status"], "ok")
            self.assertGreaterEqual(pw_body["queued"], 2)
            # Male voice prewarms "thầy" coaching phrases
            queued_phrases = [entry[2] for entry in voice_worker._PREWARM_ITEMS.values()]
            self.assertTrue(any("thầy" in p.lower() for p in queued_phrases))

            stream_resp = client.post(
                "/tts/stream",
                json={
                    "text": "Ôi đẹp quá!\nCon đọc giỏi lắm.",
                    "voice_id": "local_south_my_duyen",
                    "speed": 0.92,
                    "format": "pcm_f32le",
                },
            )
            self.assertEqual(stream_resp.status_code, 200)
            self.assertEqual(stream_resp.headers.get("x-sample-rate"), "48000")
            self.assertEqual(stream_resp.headers.get("x-audio-format"), "f32le")
            self.assertEqual(
                stream_resp.headers.get("x-resolved-voice-id"),
                "local_south_my_duyen",
            )
            self.assertEqual(stream_resp.headers.get("x-voice-region"), "south")
            self.assertTrue(stream_resp.headers.get("x-voice-model-version"))
            raw_pcm = stream_resp.content
            self.assertEqual(len(raw_pcm) % 4, 0)
            samples = np.frombuffer(raw_pcm, dtype="<f4")
            self.assertGreater(samples.size, 4800)
            self.assertLessEqual(float(np.max(np.abs(samples))), 0.8901)

    def test_ws_stt_confidence_and_unprompted_contract_on_stt_ws_and_stream(self) -> None:
        # 1. Unit test confidence formula on empty vs clean speech
        self.assertEqual(voice_worker.compute_stt_confidence("", [], None), 0.0)
        clean_conf = voice_worker.compute_stt_confidence(
            "con mèo trắng",
            [
                {"text": "con", "start": 0.05, "end": 0.25, "logprob": -0.08},
                {"text": "mèo", "start": 0.26, "end": 0.50, "logprob": -0.11},
                {"text": "trắng", "start": 0.52, "end": 0.82, "logprob": -0.09},
            ],
            audio_quality={"status": "OK", "rms": 0.052, "peak": 0.28, "speech_duration_ms": 770},
            noise_floor=0.0018,
        )
        self.assertGreaterEqual(clean_conf, 0.85)
        self.assertLessEqual(clean_conf, 0.98)

        # 2. WebSocket `/stt/ws` end-to-end frame contract
        def _fake_decode(samples16, *, lead_pad_s=0.2, trail_pad_s=0.24, keyterms=None):
            del samples16, lead_pad_s, trail_pad_s, keyterms
            return (
                "quả táo",
                [
                    {"text": "quả", "start": 0.04, "end": 0.28, "type": "word", "logprob": -0.09},
                    {"text": "táo", "start": 0.30, "end": 0.62, "type": "word", "logprob": -0.07},
                ],
                18.5,
            )

        sr16 = 16000
        t = np.arange(int(sr16 * 0.28), dtype=np.float32) / float(sr16)
        pcm_i16 = (0.18 * np.sin(2.0 * math.pi * 190.0 * t) * 32767.0).astype("<i2").tobytes()

        with patch.object(voice_worker, "decode_stt_window_sync", _fake_decode):
            with TestClient(voice_worker.app) as client:
                with client.websocket_connect("/stt/ws") as ws:
                    ws.send_text(
                        json.dumps(
                            {
                                "type": "start",
                                "session_id": "s_unprompted",
                                "page_id": "p_1",
                                "turn_id": "t_1",
                                "sample_rate": 16000,
                                "vad_mode": "client",
                            }
                        )
                    )
                    ready = ws.receive_json()
                    self.assertEqual(ready["type"], "ready")
                    self.assertTrue(ready["unprompted"])

                    ws.send_bytes(pcm_i16)
                    interim = ws.receive_json()
                    self.assertEqual(interim["type"], "interim")
                    self.assertTrue(interim["unprompted"])
                    self.assertGreaterEqual(interim["confidence"], 0.85)

                    ws.send_text(json.dumps({"type": "flush", "turn_id": "t_1"}))
                    final_msg = ws.receive_json()
                    self.assertEqual(final_msg["type"], "final")
                    self.assertEqual(final_msg["text"], "quả táo")
                    self.assertTrue(final_msg["unprompted"])
                    self.assertGreaterEqual(final_msg["confidence"], 0.85)
                    self.assertLessEqual(final_msg["confidence"], 0.98)

                    # Switch to prompted session with keyterms -> unprompted becomes False
                    ws.send_text(
                        json.dumps(
                            {
                                "type": "start",
                                "session_id": "s_prompted",
                                "page_id": "p_2",
                                "turn_id": "t_2",
                                "vad_mode": "client",
                                "keyterms": ["quả táo"],
                            }
                        )
                    )
                    ready2 = ws.receive_json()
                    self.assertFalse(ready2["unprompted"])
                    ws.send_text(json.dumps({"type": "stop"}))

    def test_startup_prewarm_spawns_worker_loop_and_warms_default_0_9_speed(self) -> None:
        import asyncio

        self.assertEqual(voice_worker.DEFAULT_PREWARM_SPEED, 0.9)

        async def _exercise_startup_prewarm() -> None:
            queued = voice_worker._enqueue_startup_prewarm()
            self.assertGreater(queued, 0)
            self.assertIsNotNone(voice_worker.runtime._prewarm_task)
            self.assertFalse(voice_worker.runtime._prewarm_task.done())
            deadline = time.perf_counter() + 2.5
            while voice_worker._PREWARM_ITEMS and time.perf_counter() < deadline:
                await asyncio.sleep(0.03)
            self.assertEqual(len(voice_worker._PREWARM_ITEMS), 0)
            self.assertGreater(len(voice_worker._TTS_MEM_CACHE), 0)
            voice_worker.runtime._prewarm_task.cancel()
            await asyncio.gather(voice_worker.runtime._prewarm_task, return_exceptions=True)

        asyncio.run(_exercise_startup_prewarm())


if __name__ == "__main__":
    unittest.main()
