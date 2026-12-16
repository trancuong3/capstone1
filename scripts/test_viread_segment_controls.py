"""Offline alignment oracle and checks on the aggregate segmentation evidence."""
from copy import deepcopy
from itertools import product
import json
from types import SimpleNamespace
import unittest

import numpy as np

import benchmark_viread_segment_controls as lab


def oracle(ref, hyp, start, n):
    """Enumerate optimal alignments for tiny inputs without using a DP matrix."""
    best = 1 + len(ref) + len(hyp)
    aligned = set()

    def visit(i, j, mapping, cost):
        nonlocal best
        if cost > best:
            return
        if i == len(ref) and j == len(hyp):
            if cost < best:
                best = cost
                aligned.clear()
            aligned.add(tuple(mapping[start:start+2*n]))
            return
        if i < len(ref) and j < len(hyp):
            visit(i+1, j+1, mapping+[j], cost + (ref[i] != hyp[j]))
        if i < len(ref):
            visit(i+1, j, mapping+[None], cost+1)
        if j < len(hyp):
            visit(i, j+1, mapping, cost+1)

    visit(0, 0, [], 0)
    good = any(None not in mapping and tuple(range(mapping[0], mapping[0]+2*n)) == mapping
               and ref[start:start+2*n] == hyp[mapping[0]:mapping[0]+2*n] for mapping in aligned)
    return good, good and len(aligned) == 1


def fake_results(first, second, forced=1):
    def simulate(samples, prompt, methods):
        if prompt or methods != lab.METHODS:
            raise AssertionError("Book text or unselected method used")
        return {key: {"transcript": text, "forced": forced, "finals": forced+1,
                      "first_final": 1000, "calls": 0}
                for key, text in zip(methods, (first, second), strict=True)}
    return simulate


def measure(first, second, reference="bé bé đọc", forced=1):
    return lab.evaluate(fake_results(first, second, forced), np.zeros(64), lab.tokens(reference))


class RepetitionTests(unittest.TestCase):
    def test_all_short_binary_sequences_against_exhaustive_oracle(self):
        variants = [list(seq) for n in range(5) for seq in product("ab", repeat=n)]
        comparisons = 0
        for ref in variants:
            spans = lab.repeated_spans(ref)
            for hyp in variants:
                actual = lab.retained(ref, hyp, spans)
                for i, n in spans:
                    comparisons += 1
                    self.assertEqual(actual[i, n], oracle(ref, hyp, i, n), (ref, hyp, i, n))
        self.assertGreater(comparisons, 500)

    def test_repeated_phrases_are_exact_and_consecutive(self):
        ref = lab.tokens("Cô và em cô và em.")
        span = lab.repeated_spans(ref)
        self.assertEqual(span, [(0, 3)])
        self.assertEqual(lab.retained(ref, ref, span)[0, 3], (True, True))
        for hyp in ("cô và em và cô và em", "cô và em cờ và em", "cô và em"):
            self.assertEqual(lab.retained(ref, lab.tokens(hyp), span)[0, 3], (False, False))

    def test_ambiguous_recovery_is_not_counted_as_unique(self):
        row = measure("bé bé đọc", "bé bé bé đọc")
        lab.check_row(row)
        r = row["repetitions"]["1"]
        self.assertEqual((r["windows"], r["lost_possible"], r["lost_unique"]), (1, 0, 1))
        self.assertEqual((r["short_possible"], r["short_unique"]), (1, 0))

    def test_no_reference_leak_or_change_without_forced_flush(self):
        row = measure("mẹ mẹ ơi", "mẹ mẹ ơi", "mẹ mẹ ơi", forced=0)
        lab.check_row(row)
        self.assertEqual(row["changed"], 0)
        self.assertNotIn("mẹ", json.dumps(row, ensure_ascii=False))
        with self.assertRaises(ValueError):
            measure("bé bé đọc", "bé đọc", forced=0)
        with self.assertRaises(ValueError):
            lab.evaluate(fake_results("a", "a"), np.array([np.nan]), ["a"])
        with self.assertRaises(ValueError):
            lab.evaluate(fake_results("a", "a"), np.zeros(12), [])

    def test_invalid_repetition_metrics_and_mismatched_pairs(self):
        row = measure("bé đọc", "bé bé đọc")
        lab.check_row(row)
        self.assertEqual(row["repetitions"]["1"]["gained_unique"], 1)
        corrupt = deepcopy(row)
        corrupt["repetitions"]["1"]["lost_unique"] = 1
        with self.assertRaises(ValueError):
            lab.check_row(corrupt)
        corrupt = deepcopy(row)
        corrupt["metrics"]["short"]["tokens"] += 1
        with self.assertRaises(ValueError):
            lab.check_row(corrupt)
        row["transcript"] = "never persist source text"
        with self.assertRaises(ValueError):
            lab.check_row(row)

    def test_cluster_interval_stays_paired_and_stratified(self):
        items = [SimpleNamespace(index=i, province=i//3, region=("North" if i < 3 else "South"))
                 for i in range(6)]
        rows = {i: measure("bé đọc", "bé bé đọc") if i < 3 else measure("bé bé đọc", "bé đọc")
                for i in range(6)}
        result = lab.summarize(items, rows, 123)
        self.assertEqual(result["delta_pp"], 0)
        self.assertEqual(result["cluster_ci95_pp"], [0, 0])
        self.assertEqual(result["dispatch_and_pairs"]["better"], 3)
        self.assertEqual(result["dispatch_and_pairs"]["worse"], 3)
        with self.assertRaises(ValueError):
            lab.summarize([], {}, 123)


class LockedReportTests(unittest.TestCase):
    def test_regional_completeness_and_consistent_repeat_events(self):
        trial = json.loads((lab.DOCS / "speech-segment-controls.json").read_text("utf-8"))
        regional = json.loads((lab.DOCS / "speech-regions.json").read_text("utf-8"))
        self.assertEqual(trial["protocol"]["source_revision"], regional["protocol"]["revision"])
        self.assertEqual(trial["protocol"]["overlap_ms"], {"original": 320, "short": 160})
        for flag in ("interims", "book_context", "denoiser"):
            self.assertFalse(trial["protocol"][flag])
        for name, group in trial["groups"].items():
            original = regional["groups"][name]
            self.assertEqual(group["clips"], original["speakers_and_clips"])
            events = group["dispatch_and_pairs"]
            self.assertEqual(sum(events[k] for k in ("better", "equal", "worse")), group["clips"])
            self.assertLessEqual(events["changed"], events["clips_with_forced_cut"])
            for counts in group["metrics"].values():
                self.assertEqual(counts["tokens"], original["original"]["tokens"])
                self.assertEqual(counts["errors"], counts["ins"] + counts["del"] + counts["sub"])
                self.assertEqual(counts["tone_only_sub"], counts["position_only"] + counts["changed_tone"])
            totals = group["metrics"]
            delta = totals["short"]["errors"] - totals["original"]["errors"]
            self.assertEqual(group["delta_pp"], round(100*delta/totals["original"]["tokens"], 4))
        for n, counts in trial["reference_repetitions"].items():
            self.assertGreaterEqual(counts["windows"], counts["clips_with_repeat"])
            for level in ("possible", "unique"):
                self.assertEqual(counts["original_"+level] + counts["gained_"+level],
                                 counts["short_"+level] + counts["lost_"+level], n)
        self.assertEqual(trial["isolated_word_controls"]["changed"], 0)
        self.assertEqual(trial["isolated_word_controls"]["clips"], 16)

    def test_fleurs_selection_and_completeness(self):
        def load(name):
            return json.loads((lab.DOCS / name).read_text("utf-8"))
        plan = load("segment-selection.json")
        dev, test = (load("speech-segments-" + name + ".json") for name in ("dev", "test"))
        self.assertIs(plan["locked_before_validation"], True)
        self.assertEqual(dev["design"]["sha256"], test["design"]["sha256"])
        self.assertFalse(dev["design"]["interims_and_book_reconciliation"])
        self.assertTrue(test["design"]["interims_and_book_reconciliation"])
        chosen = plan["development"]["selected"]
        eligible = {m: report["all"]["errors"] for m, report in dev["methods"].items()
                    if m != "whole" and report["all"]["later_first_final"] == 0
                    and report["all"]["missing_first_final"] == 0}
        self.assertEqual(chosen, min(eligible, key=eligible.get))
        self.assertEqual(eligible[chosen], plan["development"]["selected_edits"])
        self.assertEqual(plan["validation"]["only_methods"], list(lab.METHODS))
        self.assertEqual(set(test["methods"]), {"whole", *lab.METHODS})
        for stage, report in (("development", dev), ("validation", test)):
            choice = plan[stage]
            spec = report["design"]
            self.assertEqual(spec["split_offset_count"], list(lab.replay.SETS[stage]))
            self.assertEqual(spec["set"], stage)
            self.assertFalse(spec["whole_clip_filter"])
            self.assertEqual(spec["orig_carry_ms"], plan["development"]["original_overlap_ms"])
            self.assertEqual(spec["short_carry_ms"], plan["development"]["overlap_ms"])
            for m, record in report["methods"].items():
                totals = record["all"]
                self.assertEqual(totals["clips"], choice["unique_prompts"] * choice["mixes_per_prompt"])
                for field in lab.replay.FIELDS:
                    by_room = sum(record["groups"][k][field] for k in ("clean", *spec["noise"]))
                    by_snr = sum(record["groups"][k][field] for k in ("clean", "0dB", "10dB"))
                    self.assertEqual((totals[field], totals[field]), (by_room, by_snr))
                delta = record["vs_original"]
                base = report["methods"]["original"]["all"]
                self.assertEqual(delta["delta_errors"], totals["errors"] - base["errors"])
                self.assertEqual(delta["delta_pp"], round(100 * delta["delta_errors"] / base["tokens"], 4))
                self.assertEqual(sum(delta["prompts_"+k] for k in ("better", "worse", "equal")),
                                 choice["unique_prompts"])
                if stage == "validation" and m != "whole":
                    for event in ("first_final", "first_preview"):
                        self.assertEqual(sum(totals[k+"_"+event] for k in ("same", "earlier", "later", "missing")),
                                         totals["clips"])


if __name__ == "__main__":
    unittest.main()
