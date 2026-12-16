"""Verify published measurements and the offline OCR demo without loading ML models."""
from __future__ import annotations

import base64
from hashlib import sha256
import json
import math
from pathlib import Path
import statistics
import struct
import unittest

ROOT = Path(__file__).resolve().parents[1]
DOCS = ROOT / "docs/research/viread-reading-lab"
FIXTURES = ROOT / "backend/tests/fixtures/ocr"


def read(name: str):
    return json.loads((DOCS / name).read_text("utf-8"))


class PublishedOcrReports(unittest.TestCase):
    def test_recompute_timings_from_the_two_passes_for_each_distinct_fixture(self):
        report = read("ocr-overlap-comparison.json")
        rows = report["pairs"]
        summary = report["summary"]
        images = {sha256(path.read_bytes()).hexdigest() for path in FIXTURES.glob("*/*.png")}
        self.assertEqual(len(images), len(rows))
        self.assertEqual({item["image_sha256"] for item in rows}, images)
        self.assertEqual(summary["pages"], len(rows))
        self.assertEqual(summary["reference_characters"], sum(r["chars"] for r in rows))
        for i, row in enumerate(rows):
            self.assertEqual(row["candidate_first"], bool(i % 2))
            self.assertTrue(row["same_output"] and row["overlapped"])
            self.assertEqual(row["candidate_errors"], row["serial_errors"])
            for arm in ("serial", "candidate"):
                times = row[arm + "_ms"]
                self.assertEqual(len(times), 2)
                self.assertTrue(all(x > 0 and math.isfinite(x) for x in times))
        for arm in ("serial", "candidate"):
            values = sorted(statistics.mean(r[arm + "_ms"]) for r in rows)
            self.assertEqual(summary[arm]["median_ms"], round(statistics.median(values), 2))
            self.assertEqual(summary[arm]["p95_ms"], round(values[math.ceil(.95 * len(rows)) - 1], 2))
            self.assertEqual(summary[arm]["total_ms"], round(sum(values), 2))
            self.assertEqual(summary[arm]["char_errors"], sum(r[arm + "_errors"] for r in rows))
        ratio = summary["candidate"]["total_ms"] / summary["serial"]["total_ms"]
        self.assertEqual(summary["total_saving_percent"], round(100 * (1 - ratio), 2))

    def test_offline_example_and_held_out_number_counts(self):
        results = read("ocr-number-controls.json")
        conditions = results["conditions"]
        for group, fresh in (("original_layouts", False), ("new_layouts", True)):
            rows = [r for key, r in conditions.items() if key.startswith("new_") == fresh]
            for field in ("pages", "reference_numbers", "predicted_numbers", "pages_retaining_numbers",
                          "pages_with_exact_numbers", "quote_fragment_warnings",
                          "warnings_centered_on_reference_numbers"):
                self.assertEqual(results[group][field], sum(r[field] for r in rows), field)
        fresh = results["new_layouts"]
        self.assertEqual(fresh["pages_retaining_numbers"], fresh["pages"])
        extra = fresh["predicted_numbers"] - fresh["reference_numbers"]
        demo = (DOCS / "trinh-bay/Co-that-la-37.html").read_text("utf-8")
        self.assertIn(f'{fresh["pages"]} trang mới', demo)
        self.assertIn(f'{fresh["reference_numbers"]} số gốc', demo)
        self.assertIn(f'thêm {extra} cụm số', demo)
        warned = fresh["quote_fragment_warnings"]
        self.assertIn(f'cảnh báo được {warned} và còn sót {extra - warned}', demo)
        examples, _ = json.JSONDecoder().raw_decode(demo.split("const examples = ", 1)[1].lstrip())
        self.assertEqual(set(examples), {"quote", "real"})
        for key, item in examples.items():
            encoded = item["src"].removeprefix("data:image/png;base64,")
            image = base64.b64decode(encoded, validate=True)
            self.assertEqual(sha256(image).hexdigest(), item["sha256"])
            self.assertEqual(struct.unpack(">II", image[16:24]), (item["width"], 301))
            x, y, w, h = item["box"]
            self.assertTrue(0 <= x < x+w <= 1 and 0 <= y < y+h <= 1)
            if key == "quote":
                self.assertEqual(image, (FIXTURES / "punctuation/vi_punctuation_03.png").read_bytes())
                self.assertTrue(item["tess"].endswith("”"))
            else:
                self.assertEqual(item["tess"], "37")
                self.assertEqual(item["paddle"], "37")

    def test_preview_queries_payloads_and_sample_counts(self):
        report = read("text-preview-comparison.json")
        self.assertEqual(len(report["comparisons"]), 6)
        for item in report["comparisons"]:
            for name, reads in (("before", 4), ("after", 1), ("after_recheck", 1)):
                self.assertEqual(item[name]["selects"], reads)
                self.check_times(item[name])
        covers = report["cover"]["measurements"]
        self.assertEqual([item["book_pages"] for item in covers], [1, 24, 120])
        for item in covers:
            self.assertEqual((item["text_pages"], item["selects"]), (1, 1))
            self.check_times(item)

    def test_cover_frames_use_visible_words_and_preserve_counterbalanced_samples(self):
        browser = read("text-preview-comparison.json")["browser"]
        expected = [False, True, True, False, True, False, False, True]
        for label, runs in [("dom_only", browser["dom_only"]),
                            *[(k, v) for k, v in browser["frames"].items() if k != "engine"]]:
            self.assertEqual([case["project"] for case in runs], ["desktop", "mobile"])
            for case in runs:
                self.assertEqual(case["delayMs"], 350)
                samples = case["results"]
                self.assertEqual([x["direct"] for x in samples], expected)
                for x in samples:
                    self.assertEqual(x["requests"], 1 if x["direct"] else 3)
                    self.assertGreaterEqual(x["ms"], case["delayMs"])
                    if label == "dom_only":
                        self.assertNotIn("wordFrameMs", x)
                        continue
                    self.assertGreaterEqual(x["wordFrameMs"], x["ms"])
                    if x["direct"]:
                        self.assertGreater(x["waitFrameMs"], 0)
                        self.assertLess(x["waitFrameMs"], x["wordFrameMs"])
                    else:
                        self.assertNotIn("waitFrameMs", x)
                if label != "dom_only":
                    before, after, wait = {
                        ("background_tests", "desktop"): (1691.5, 462.5, 65.5),
                        ("background_tests", "mobile"): (1636.5, 457, 54),
                        ("recheck", "desktop"): (1580, 450.5, 58.5),
                        ("recheck", "mobile"): (1612, 442.5, 49.5),
                    }[label, case["project"]]
                    self.assertEqual(statistics.median(x["wordFrameMs"] for x in samples if not x["direct"]), before)
                    self.assertEqual(statistics.median(x["wordFrameMs"] for x in samples if x["direct"]), after)
                    self.assertEqual(statistics.median(x["waitFrameMs"] for x in samples if x["direct"]), wait)

    def test_shelf_wait_and_first_word_medians_exclude_warmups(self):
        cost = read("text-preview-comparison.json")["browser"]["shelf_rendering"]
        cases = cost["conditions"]
        self.assertEqual(set(cases), {
            "before_three_covers", "before_full_shelf", "isolated_dialog_trial", "isolated_dialog_final",
        })
        for key, trial in [*cases.items(), *(("normal", item) for item in cost["normal_cpu_final"])]:
            self.assertEqual(trial["cpuRate"], 1 if key == "normal" else 4)
            self.assertEqual(trial["covers"], 3 if key in ("before_three_covers", "normal") else 9)
            self.assertEqual(trial["delayMs"], 350)
            self.assertEqual(len(trial["warmup"]), 2)
            rows = trial["results"]
            self.assertEqual([x["direct"] for x in rows], [False, True, True, False, True, False, False, True])
            for row in rows:
                self.assertEqual(row["requests"], 1 if row["direct"] else 3)
                self.assertGreaterEqual(row["wordFrameMs"], row["ms"])
                if row["direct"]:
                    self.assertTrue(0 < row["waitFrameMs"] < row["wordFrameMs"])
            for direct, field, name in [(True, "waitFrameMs", "wait"), (True, "wordFrameMs", "direct"),
                                        (False, "wordFrameMs", "via_details")]:
                median = statistics.median(x[field] for x in rows if x["direct"] == direct)
                self.assertEqual(median, trial["median_ms"][name])

    def check_times(self, item):
        values = item["samples_ms"]
        self.assertEqual(len(values), 12)
        self.assertAlmostEqual(item["median_ms"], statistics.median(values), delta=.00051)
        self.assertEqual(item["p95_ms"], max(values))


if __name__ == "__main__":
    unittest.main()
