"""Synthetic agreement checks. No ViMD access, models, microphone or web services."""
from __future__ import annotations

from itertools import product
import unittest
from unittest.mock import patch

import benchmark_viread_agreement as lab


def trial(text, beam, greedy):
    b, g = lab.tokens(beam), lab.tokens(greedy)
    mask = lab.disagreement(b, g)
    counts = lab.score(lab.tokens(text), b, g, mask)
    lab.validate(counts)
    return counts


def brute_force(a, b):
    """Exhaustive independent alignment oracle for short repeated sequences."""
    best = 1 + len(a) + len(b)
    all_pairs = []
    all_gaps = []

    def visit(i, j, pairs, gaps, cost):
        nonlocal best
        if cost > best:
            return
        if i == len(a) and j == len(b):
            if cost < best:
                all_pairs.clear()
                all_gaps.clear()
                best = cost
            all_pairs.append(pairs)
            all_gaps.append(gaps)
            return
        if i < len(a) and j < len(b):
            visit(i + 1, j + 1, pairs + [j], gaps, cost + (a[i] != b[j]))
        if i < len(a):
            visit(i + 1, j, pairs + [None], gaps, cost + 1)
        if j < len(b):
            visit(i, j + 1, pairs, gaps | {i}, cost + 1)

    visit(0, 0, [], set(), 0)
    flags = set()
    for i in range(len(a)):
        ids = {mapping[i] for mapping in all_pairs}
        if len(ids) != 1 or None in ids or a[i] != b[next(iter(ids))]:
            flags.add(i)
    return flags, set().union(*all_gaps)


class AgreementTests(unittest.TestCase):
    def test_agreed_but_wrong_is_not_safe(self):
        c = trial("bé đi học", "bé đi hộc", "bé đi hộc")
        self.assertEqual(c["flagged_emitted"], 0)
        self.assertEqual(c["stable_wrong"], 1)
        self.assertEqual(c["stable_shared_substitutions"], 1)
        self.assertEqual(c["identical_with_errors"], 1)
        self.assertEqual(c["unflagged_total_errors"], 1)

    def test_equal_wer_can_have_opposite_detection(self):
        common = trial("a b c", "a x c", "a x c")
        apart = trial("a b c", "a x c", "a b x")
        for c in (common, apart):
            self.assertEqual((c["beam_errors"], c["greedy_errors"]), (1, 1))
        self.assertEqual(common["flagged_wrong"], 0)
        self.assertEqual(apart["flagged_wrong"], 1)
        self.assertEqual(apart["flagged_correct"], 1)

    def test_shared_deletion_is_invisible(self):
        c = trial("bé đọc sách", "bé sách", "bé sách")
        self.assertEqual(c["same_reference_deletions"], 1)
        self.assertEqual(c["unflagged_missing_tokens"], 1)
        self.assertEqual(c["unflagged_total_errors"], 1)
        self.assertEqual(c["stable_wrong"], 0)

    def test_both_empty_retains_all_missed_speech(self):
        c = trial("ngày mai", "", "")
        self.assertEqual(c["both_empty_clips"], 1)
        self.assertEqual(c["unflagged_total_errors"], 2)
        self.assertIsNone(lab.ratio(c["stable_wrong"], c["stable_emitted"]))

    def test_only_beam_misses_a_word_flag_its_boundary(self):
        c = trial("bé đọc sách", "bé sách", "bé đọc sách")
        self.assertEqual(c["flagged_missing_tokens"], 1)
        self.assertEqual(c["flagged_gaps_with_deletions"], 1)
        self.assertEqual(c["flagged_emitted"], 0)
        self.assertEqual(c["unflagged_total_errors"], 0)

    def test_both_insert_same_word(self):
        c = trial("bé đọc", "bé đang đọc", "bé đang đọc")
        self.assertEqual(c["stable_wrong"], 1)
        self.assertEqual(c["shared_substitutions"], 0)
        self.assertEqual(c["beam_wrong_emitted"], 1)

    def test_repeated_word_order_is_uncertain(self):
        mask = lab.disagreement(["bé", "bé", "đọc"], ["bé", "đọc"])
        self.assertEqual(mask.flagged, {0, 1})
        self.assertEqual(mask.ambiguous, {0, 1})
        self.assertEqual(len(mask.simple_flags), 1)
        c = trial("bé đọc", "bé bé đọc", "bé đọc")
        self.assertEqual((c["flagged_correct"], c["flagged_wrong"]), (1, 1))

    def test_unambiguous_repetition_and_changed_tone(self):
        c = trial("mẹ mẹ ơi", "mẹ mẹ ơi", "mẹ mẹ ơi")
        self.assertEqual(c["stable_emitted"], 3)
        self.assertEqual(c["ambiguous_emitted"], 0)
        c = trial("bé hỏi", "bé hỏi", "bé hõi")
        self.assertEqual(c["flagged_correct"], 1)
        c = trial("mả hoà", "mã hòa", "mã hòa")
        self.assertEqual(c["stable_tone_changes"], 1)
        self.assertEqual(c["same_reference_tone_changes"], 1)
        self.assertEqual(c["stable_wrong"], 2)

    def test_no_reference_can_change_decision(self):
        a, b = ["mẹ", "ơi"], ["mẹ", "à"]
        mask = lab.disagreement(a, b)
        ca, cb = lab.score(a, a, b, mask), lab.score(b, a, b, mask)
        self.assertEqual(ca["flagged_emitted"], cb["flagged_emitted"])
        self.assertEqual((ca["flagged_wrong"], cb["flagged_wrong"]), (0, 1))

    def test_all_short_alignments_agree_with_independent_brute_force(self):
        possible = [list(x) for size in range(4) for x in product(["bé", "đọc"], repeat=size)]
        for beam, greedy in product(possible, repeat=2):
            expected, gaps = brute_force(beam, greedy)
            actual = lab.disagreement(beam, greedy)
            self.assertEqual(actual.flagged, expected)
            self.assertEqual(actual.gaps, gaps)

    def test_reject_bad_accounting_and_empty_reference(self):
        c = trial("đọc sách", "đọc sách", "đọc")
        c["flagged_emitted"] += 1
        with self.assertRaises(ValueError):
            lab.validate(c)
        with self.assertRaises(ValueError):
            trial("", "đọc", "đọc")

    def test_cluster_bootstrap_preserves_paired_counts(self):
        items = [lab.regional.Selection(i, 0, 0, i, "North", i // 3, "synthetic") for i in range(6)]
        rows = {i: {"counts": trial("a b", "a x", "a x" if i < 3 else "a b")} for i in range(6)}
        with patch.object(lab, "DRAWS", 250):
            report = lab.summarize(items, rows, 11)
        self.assertEqual(report["provinces"], 2)
        self.assertEqual(report["rates"]["emitted_error_detection_pct"], 50.0)
        self.assertEqual(report["ci95"]["emitted_error_detection_pct"], [0.0, 100.0])
        self.assertIsNone(report["rates"]["same_deletions_among_beam_deletions_pct"])

    def test_exact_waveform_shared_and_reference_not_sent_to_decoders(self):
        class FakeAudio:
            writeable = True
            flags = None

            def __init__(self):
                self.flags = self

        output = FakeAudio()
        seen, called = [], []
        ref = "chữ đích"
        item = lab.regional.Selection(0, 0, 0, 0, "North", 11, ref)

        def recognize(model, wave):
            self.assertIs(wave, output)
            self.assertFalse(wave.flags.writeable)
            seen.append(model)
            return ["nghe"]

        def prepare(_):
            called.append(True)
            return output

        expected = lab.regional.errors(lab.tokens(ref), ["nghe"])
        baseline = {"methods": {"original": expected}, "samples": 40}
        with patch.object(lab.regional, "mono", return_value=[0] * 40), patch.object(lab, "decode", recognize):
            result = lab.evaluate(item, "greedy", {"beam": "b", "greedy": "g"}, prepare, baseline)
        self.assertEqual(called, [True])
        self.assertEqual(seen, ["g", "b"])
        self.assertNotIn(ref, str(result))
        self.assertNotIn("nghe", str(result))

    def test_timing_pairs_each_clip_before_quantiles(self):
        def row(a, b, first):
            times = {name: {"wall_ms": ms, "python_cpu_ms": ms}
                     for name, ms in zip(("worker", "alignment", "beam", "greedy"), (1, 0, a, b))}
            return {"times": times, "samples": lab.RATE, "first": first}

        result = lab.timing({0: row(10, 90, "beam"), 1: row(90, 10, "greedy")})
        self.assertEqual(result["steps"]["both_and_one_worker"]["wall_ms"]["p95"], 101)


if __name__ == "__main__":
    unittest.main()
