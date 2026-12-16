"""Synthetic, offline checks for the soft-word VAD follow-up."""
from collections import Counter
import json
import unittest
from unittest.mock import patch

import numpy as np

import benchmark_viread_quiet_vad as lab


def gates(active=True):
    return {name: active or name == "no_second_gate" for name in lab.METHODS}


class FakeDetector:
    def __init__(self, probs):
        self.probs = probs

    def probabilities(self, _):
        return self.probs


class QuietVadTests(unittest.TestCase):
    def test_published_cross_check_uses_same_baseline_and_models(self):
        source = json.loads(lab.REPORT.read_text("utf-8"))
        report = json.loads(lab.REPORT.with_name("speech-quiet-vad.json").read_text("utf-8"))
        lab.validate(report["groups"], source["groups"])
        self.assertEqual(report["design"]["takes"], source["takes"])
        self.assertEqual(report["sources"]["silero"], lab.vad.DIGEST)
        self.assertEqual(report["sources"]["earshot"], lab.ear.BINARY_HASH)
        self.assertEqual(report["design"]["primary_candidate"], "silero_0.5")
        for group in report["groups"].values():
            for metric, value in group["silero_0.5"].items():
                self.assertLessEqual(value, group["silero_0.2"][metric])

    def test_intersection_never_activates_an_observed_or_blocked_retry(self):
        for event in ({"observed": 1}, {"discarded": 1, "timeout_invalid_audio": 1}):
            for row in lab.combine(event, gates()).values():
                self.assertEqual(row["detector_active"], 1)
                self.assertEqual(row["worker"], 0)
                self.assertEqual(row["eligible"], 0)

    def test_preserves_playback_counterexample_without_claiming_a_child_match(self):
        scores = Counter(low_eligible=1, low_worker=1, low_nonempty=1, low_one_token=1,
                         low_one_of_two=1, low_playback_exact=1)
        result = lab.combine(scores, gates())
        for counters in result.values():
            self.assertEqual(counters["playback_exact"], 1)
            self.assertEqual(counters["exact"], 0)

    def test_rejection_removes_correct_matches_too(self):
        scores = dict(low_eligible=1, low_worker=1, low_nonempty=1, low_one_token=1, low_exact=1)
        result = lab.combine(scores, gates(False))
        self.assertEqual(result["no_second_gate"]["exact"], 1)
        for name in lab.METHODS[1:]:
            self.assertEqual(result[name]["exact"], 0)
            self.assertEqual(result[name]["worker"], 0)

    def test_missing_frames_or_invalid_probability_stop_the_study(self):
        audio = np.zeros(1536)
        for silero, ear in (([1, 1], [1]*6), ([0, 1, np.nan], [1]*6),
                            ([1]*3, [1]*5), ([1]*3, [2]*6)):
            with self.assertRaises(ValueError):
                lab.decide(audio, FakeDetector(silero), ear)

    def test_90ms_ignores_final_padding_and_checks_thresholds_independently(self):
        with patch.object(lab.vad, "webrtc_frames", return_value=[True]*5):
            for length in (1439, 1440):
                result = lab.decide(np.zeros(length), FakeDetector([0.3]*3), [0.5]*6)
                self.assertIs(result["silero_0.5"], False)
                for name in ("silero_0.2", "earshot_0.5", "webrtc_2", "webrtc_3"):
                    self.assertEqual(result[name], length >= 1440, name)

    def test_invalid_gates_or_result_accounting_are_rejected(self):
        with self.assertRaises(ValueError):
            lab.combine({}, {**gates(), "silero_0.2": False})
        with self.assertRaises(ValueError):
            lab.combine({"low_exact": 1}, gates())
        with self.assertRaises(ValueError):
            lab.combine({"low_eligible": True}, gates())
        with self.assertRaises(ValueError):
            lab.validate({}, {})

    def test_aggregate_must_match_ungated_counts(self):
        initial = lab.combine({}, gates())
        all_groups = {
            k: {name: Counter({col: n*v for col, v in values.items()}) for name, values in initial.items()}
            for k, n in lab.quiet.COUNTS.items()
        }
        original = {k: {} for k in all_groups}
        lab.validate(all_groups, original)
        original["clean_target"]["low_eligible"] = 1
        with self.assertRaises(ValueError):
            lab.validate(all_groups, original)


if __name__ == "__main__":
    unittest.main()
