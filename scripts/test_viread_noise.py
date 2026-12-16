"""Offline research tests. No networks, models, downloads or audio devices."""
from copy import deepcopy
import json
from pathlib import Path
import tempfile
import unittest

import numpy as np

from analyze_viread_denoisers import (
    bootstrap, choose, CONDITIONS, load_split, metrics, PLAN, summarize, validate, VARIANTS,
)
from benchmark_viread_speech import tokens
from compare_viread_denoisers import count_errors, mix, no_tone, rms, variants
from viread_noise.alternatives import wiener
from viread_noise.compare_activity import active90


def plan():
    p = json.loads(PLAN.read_text("utf-8"))
    p["test"]["cases"] = 2
    return p


def rows(engine="base"):
    p = plan()
    base = engine == "base"
    run = {"engine": engine, "version": p["experiment"], "split": "test",
           "worker": p["worker_sha256"], "blend": not base}
    return [
        {"run": dict(run), "case": i, "condition": name, "samples": 32000,
         "snr": None if k == 0 else (0 if (i + k) % 2 else 10),
         "results": {key: count_errors(["bé", "đọc"], ["bé", "đọc"]) for key in (("full",) if base else VARIANTS)}}
        for i in range(2) for k, name in enumerate(CONDITIONS)
    ]


class NoiseAccounting(unittest.TestCase):
    def test_normalization_preserves_shape_and_tone(self):
        self.assertEqual(tokens("MÂY, MâY! đọc"), ["mây", "mây", "đọc"])
        self.assertEqual(no_tone("nghĩ"), no_tone("nghỉ"))
        self.assertNotEqual(no_tone("ế"), no_tone("é"))
        self.assertNotEqual(no_tone("đỏ"), no_tone("dò"))
        result = count_errors(tokens("Bé nghỉ học."), tokens("Bé nghĩ"))
        self.assertEqual([result[k] for k in ("tokens", "errors", "del", "ins", "tone_only_sub")],
                         [3, 2, 1, 0, 1])
        self.assertEqual(count_errors(["bé"], ["bé", "bé"])["ins"], 1)
        self.assertEqual(count_errors(["thực"], ["thức"])["tone_only_sub"], 1)
        self.assertEqual(count_errors(["thực"], ["thúc"])["tone_only_sub"], 0)

    def test_never_mixes_unpaired_or_partial_rows(self):
        good = rows()
        validate(good, "base", "test", plan())
        with self.assertRaises(ValueError):
            validate(good[:-1], "base", "test", plan())
        with self.assertRaises(ValueError):
            validate(good + [good[0]], "base", "test", plan())
        for key, value in (("case", False), ("snr", 0), ("samples", 31999), ("condition", "elsewhere")):
            data = deepcopy(good)
            data[0][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                validate(data, "base", "test", plan())
        for key, value in (("tokens", 0), ("del", 1), ("ins", -1), ("errors", 3), ("chars", True)):
            data = deepcopy(good)
            data[0]["results"]["full"][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                validate(data, "base", "test", plan())
        other = rows("gtcrn")
        del other[0]["results"]["mix50"]
        with self.assertRaises(ValueError):
            validate(other, "gtcrn", "test", plan())
        with tempfile.TemporaryDirectory() as tmp:
            for key, name in (("base", "test-base"), ("gtcrn", "test-gtcrn-blend")):
                dataset = rows(key)
                if key == "gtcrn":
                    for row in dataset:
                        row["samples"] += 1
                (Path(tmp) / (name + ".jsonl")).write_text(
                    "\n".join(map(json.dumps, dataset)), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Unpaired"):
                load_split(Path(tmp), "test", plan(), ["base", "gtcrn"])

    def test_dev_breaks_equal_totals_before_test_is_considered(self):
        table, _ = validate(rows("gtcrn"), "gtcrn", "test", plan())
        self.assertEqual(choose(table), "mix50")
        table[0, "clean"]["results"]["mix50"]["errors"] = 1
        self.assertEqual(choose(table), "mix25")
        table[0, "clean"]["results"]["mix25"]["errors"] = 1
        self.assertEqual(choose(table), "full")
        table[0, "NRIVER"]["results"]["full"]["errors"] = 1
        self.assertEqual(choose(table), "full")

    def test_paired_prompt_interval_and_denominator(self):
        config = plan()["bootstrap"]
        result = bootstrap([(-2, 100), (-2, 100)], config)
        self.assertEqual(result["paired_prompt_ci95_pp"], [-2, -2])
        self.assertEqual(result["delta_pp"], -2)
        self.assertEqual(bootstrap([(1, 2), (0, 98)], config)["delta_pp"], 1)
        with self.assertRaises(ValueError):
            bootstrap([], config)
        with self.assertRaises(ValueError):
            bootstrap([(1, 2)], {**config, "confidence": .5})
        a, _ = validate(rows(), "base", "test", plan())
        b, _ = validate(rows("gtcrn"), "gtcrn", "test", plan())
        a[0, "clean"]["results"]["full"]["errors"] = 1
        b[0, "NRIVER"]["results"]["mix50"]["errors"] = 1
        result = summarize(b, "mix50", a, config)
        self.assertEqual(result["overall"]["tokens"], 24)
        self.assertEqual(result["groups"]["noisy"]["tokens"], 20)
        self.assertEqual(result["vs_base"]["clips_better"], 1)
        self.assertEqual(result["vs_base"]["clips_worse"], 1)
        self.assertEqual(result["vs_base"]["prompts_equal"], 2)
        with self.assertRaises(ValueError):
            metrics([])


class AcousticControls(unittest.TestCase):
    def test_mix_uses_exact_requested_level_and_disjoint_ranges(self):
        t = np.arange(1600) / 16000
        x = (0.02 * np.sin(2 * np.pi * 320 * t)).astype("float32")
        hum = np.tile(np.sin(2 * np.pi * 50 * t), 9).astype("float32")
        for db in (0, 10):
            y = mix(x, hum, db, "repeat", "test")
            self.assertAlmostEqual(20 * np.log10(rms(x) / rms(y-x)), db, places=4)
            self.assertTrue(np.array_equal(y, mix(x, hum, db, "repeat", "test")))
        hum[:len(hum)//3] = 0
        self.assertTrue(np.array_equal(x, mix(x, hum, 0, "repeat", "dev")))
        self.assertFalse(np.array_equal(x, mix(x, hum, 0, "repeat", "test")))
        self.assertIs(mix(x, None, None, "", "dev"), x)

    def test_blending_does_not_recover_missing_frames_or_clip(self):
        x = np.arange(-10, 11, dtype="float32") / 10
        nothing = np.zeros_like(x)
        options = dict(variants(nothing, x, True))
        self.assertTrue(np.allclose(options["mix25"], x/4))
        self.assertTrue(np.allclose(options["mix50"], x/2))
        for _, value in variants(x, x, True):
            self.assertTrue(np.isfinite(value).all())
            self.assertEqual(value.shape, x.shape)
        self.assertLessEqual(float(np.max(np.abs(dict(variants(x, x, True))["mix25"]))), .980001)
        for x in (np.zeros(2000,dtype="float32"), np.ones(32,dtype="float32")):
            np.testing.assert_array_equal(wiener(x), x)

    def test_vad_counts_real_samples_and_resets_after_quiet(self):
        self.assertFalse(active90([True]*3, 512, 1439))
        self.assertTrue(active90([True]*3, 512, 1440))
        self.assertFalse(active90([True]*2+[False]*10+[True], 512, 13*512))
        self.assertTrue(active90([True]*2+[False]*9+[True], 512, 12*512))
        self.assertFalse(active90([False]*12,320,3840))


if __name__ == "__main__":
    unittest.main()
