"""Offline checks for the one-word timeout study. No model or network required."""
from collections import Counter
from hashlib import sha256
import json
import subprocess
import unittest
from unittest.mock import patch

import numpy as np

import benchmark_viread_quiet_retry as lab


def timeout(status="LOW_VOLUME", *, hypothesis="", prepared=True, **changes):
    event = {"onset": False, "onset30": False, "onset120": False, "status": status,
             "active": False, "clipped": False, "speechMs": 0, "blocked": False, "prepared": prepared}
    if prepared:
        event["tokens"] = len(hypothesis.split())
        if event["tokens"] == 1:
            event["single"] = sha256(hypothesis.encode()).hexdigest()
    return {**event, **changes}


class QuietRetryTests(unittest.TestCase):
    def setUp(self):
        self.silence = np.zeros(lab.N, dtype="<f4")
        self.positive = lab.Case("clean_target", self.silence, "thực")
        self.negative = lab.Case("other_voice_only", self.silence)

    def test_wav_reference_is_used_only_after_inference(self):
        data = timeout(hypothesis="thực")
        a = lab.score(self.positive, data)
        b = lab.score(self.negative, data)
        self.assertEqual((a["low_exact"], a["low_off_target"]), (1, 0))
        self.assertEqual((b["low_one_of_two"], b["low_nonempty"]), (1, 1))
        self.assertEqual((a["low_worker"], b["low_worker"]), (1, 1))
        lab.validate(a, True)
        lab.validate(b, False)
        self.assertNotIn("single", json.dumps(a))
        self.assertNotIn("thực", json.dumps(a, ensure_ascii=False))

    def test_different_tone_or_additional_words_do_not_pass(self):
        for hypothesis in ("thức", "thực sự", "thực thực"):
            c = lab.score(self.positive, timeout(hypothesis=hypothesis))
            self.assertEqual((c["low_exact"], c["low_off_target"]), (0, 1))
            lab.validate(c, True)

    def test_observed_onsets_never_get_a_new_attempt(self):
        event = {"onset": True, "onset30": False, "onset120": True}
        c = lab.score(self.positive, event)
        self.assertEqual((c["discarded"], c["low_worker"], c["different_onset_30fps"]), (0, 0, 1))
        with self.assertRaises(ValueError):
            lab.score(self.positive, {**event, "tokens": 1})

    def test_recovery_is_a_strict_subset_even_when_broad_returns_text(self):
        for changes in ({"status": "BACKGROUND_NOISE"}, {"speechMs": 1},
                        {"clipped": True}, {"active": True}):
            c = lab.score(self.negative, timeout(hypothesis="khác", **changes))
            self.assertEqual((c["broad_nonempty"], c["low_eligible"]), (1, 0))
            lab.validate(c, False)

    def test_preparation_rejection_is_not_a_worker_call(self):
        c = lab.score(self.positive, timeout(prepared=False))
        self.assertEqual((c["low_eligible"], c["low_worker"], c["low_exact"]), (1, 0, 0))
        with self.assertRaises(ValueError):
            lab.score(self.negative, timeout(blocked=True))
        with self.assertRaises(ValueError):
            lab.score(self.negative, timeout(hypothesis="a b", single="invalid"))

    def test_inconsistent_report_rejected(self):
        for c in (Counter(clips=1), Counter(clips=1, discarded=1, low_worker=1),
                  Counter(clips=1, discarded=1, low_eligible=1)):
            with self.assertRaises(ValueError):
                lab.validate(c, True)

    def test_no_reference_in_wire_protocol_and_invalid_samples_rejected(self):
        packet = lab.packet(self.silence)
        self.assertEqual(len(packet), 4 * 4 * lab.N)
        self.assertEqual(set(packet), {0})
        for x in (self.silence[:-1], np.full(lab.N, np.nan), np.ones(lab.N)):
            with self.assertRaises(ValueError):
                lab.packet(x)

    def test_same_noise_prefix_at_both_snrs_and_correct_interval_energy(self):
        x = np.sin(np.arange(10000) * 0.1)
        bed = np.sin(np.arange(lab.N) * 0.019)
        clean = lab.place(x, 0.001)
        first = lab.place(x, 0.001, bed, 0) - clean
        second = lab.place(x, 0.001, bed, 10) - clean
        np.testing.assert_allclose(first, second * np.sqrt(10), atol=1e-9)
        region = slice(lab.START, lab.START + len(x))
        snr = 10 * np.log10(np.mean(clean[region] ** 2) / np.mean(second[region] ** 2))
        self.assertAlmostEqual(float(snr), 10.0, places=4)

    def test_full_design_counts_with_synthetic_sources(self):
        fake = np.sin(np.arange(213 * lab.RATE, dtype="float32") * 0.01)
        with (patch.object(lab, "demand", return_value=fake),
              patch.object(lab, "teacher_clips", return_value=[("", "", [], fake)] * 16)):
            counts = Counter(c.group for c in lab.cases())
        self.assertEqual(counts, lab.COUNTS)
        self.assertEqual(sum(counts.values()), 389)

    def test_speaker_replay_is_a_negative_even_when_the_word_matches(self):
        case = lab.Case("speaker_only", self.silence, playback="thực")
        for response, expected in (("thực", 1), ("thức", 0), ("thực sự", 0)):
            c = lab.score(case, timeout(hypothesis=response))
            self.assertEqual(c["low_playback_exact"], expected)
            self.assertEqual(c["low_exact"], 0)
            lab.validate(c, False)

    def test_simulated_replay_is_not_the_original_waveform(self):
        for _, x in lab.fixtures():
            output = lab.speaker_path(x)
            self.assertEqual(len(output), len(x) + 304)
            self.assertFalse(np.allclose(output[:len(x)], x))

    def test_real_javascript_silence_loud_and_steady_hum_paths(self):
        t = np.arange(lab.N) / lab.RATE
        loud = lab.place(np.sin(np.arange(10000) * 0.11), 0.03)
        hum = np.asarray(0.001 * np.sin(2 * np.pi * 50 * t), dtype="<f4")
        packets = b"".join(lab.packet(x) for x in (self.silence, loud, hum))
        result = subprocess.run(["node", str(lab.JS)], input=packets, capture_output=True,
                                check=True, timeout=20)
        ready, silent, active, steady = map(json.loads, result.stdout.splitlines())
        self.assertEqual(ready["protocol"], 1)
        self.assertTrue(silent["blocked"])
        self.assertEqual(silent["status"], "SILENCE")
        self.assertTrue(active["onset"])
        self.assertEqual(steady["status"], "LOW_VOLUME")
        self.assertFalse(steady["prepared"])
        self.assertNotIn("tokens", steady)

    def test_truncated_wire_packet_is_rejected(self):
        result = subprocess.run(["node", str(lab.JS)], input=b"x", capture_output=True, timeout=20)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b"Truncated input", result.stderr)


if __name__ == "__main__":
    unittest.main()
