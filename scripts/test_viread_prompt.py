"""Synthetic checks for the unprompted transcription audit. No data access."""
import unittest
import unicodedata

import numpy as np

from benchmark_viread_prompt import normalize, paired_noise, rms, score, selection


def item(checksum, duration, changed, speaker="one"):
    return {
        "split": "test", "verification_level": "verified", "review_status": "accepted",
        "speaker_id": speaker, "duration": str(duration), "checksum_sha256": checksum,
        "text": "Bé mở" if changed else "Bé mơ", "prompt_text": "Bé mơ.",
        "text_normalized": "bé mở" if changed else "bé mơ",
        "prompt_text_normalized": "bé mơ",
        "reference_source": "human_corrected" if changed else "prompt_confirmed",
    }


class PromptAuditTests(unittest.TestCase):
    def test_unicode_and_marks_are_not_confused(self):
        self.assertEqual(normalize(unicodedata.normalize("NFD", "“BÉ” – mở, mơ… mỡ!")),
                         ["bé", "mở", "mơ", "mỡ"])
        for missing in ("None", None, "nan", "     "):
            self.assertEqual(normalize(missing), [])

    def test_stable_duration_control_and_no_reuse_or_speaker_switch(self):
        rows = [item("c", 10, True), item("b", 10, True), item("p", 9.95, False),
                item("n", 10.05, False), item("m", 10, False, "another")]
        for order in (rows, rows[::-1]):
            self.assertEqual([(x["checksum_sha256"], y["checksum_sha256"])
                              for x, y in selection(order)], [("b", "n"), ("c", "p")])
        with self.assertRaises(ValueError):
            selection(rows[:3])
        with self.assertRaises(ValueError):
            selection([dict(rows[0], text_normalized="bé mơ"), rows[3]])

    def test_shared_start_for_different_duration_and_levels(self):
        rng = np.random.default_rng(801)
        ambient = rng.normal(0, 0.1, 10000).astype("float32")
        x, y = (rng.normal(0, 0.025, size).astype("float32") for size in (1100, 1217))
        a, b = paired_noise((x, y), ambient, 0)
        for out, signal in [(a, x), (b, y)]:
            self.assertEqual(len(out), len(signal))
            self.assertAlmostEqual(rms(out - signal), rms(signal), places=6)
        np.testing.assert_allclose(np.corrcoef(a - x, (b - y)[:len(x)])[0, 1], 1., atol=1e-6)
        self.assertTrue(np.array_equal(a, paired_noise((y, x), ambient, 0)[1]))
        self.assertFalse(np.array_equal(a, paired_noise((x, y), ambient, 1)[0]))
        self.assertLessEqual(float(abs(paired_noise((x * 30, y), ambient, 0)[0]).max()), 0.950001)
        with self.assertRaises(ValueError):
            paired_noise((x, y), ambient[:500], 0)
        with self.assertRaises(ValueError):
            paired_noise((x, y), np.zeros_like(ambient), 0)

    def test_prompt_match_can_be_a_reference_error(self):
        reference, prompt = ["bé", "mở"], ["bé", "mơ"]
        hidden = score(reference, prompt, prompt)
        self.assertEqual(hidden["tone_substitutions"], 1)
        self.assertEqual(hidden["different_and_prompt_exact"], 1)
        self.assertEqual(hidden["reference_exact"], 0)
        self.assertEqual(score(reference, reference, reference)["different_and_prompt_exact"], 0)
        self.assertEqual(score(reference, prompt, reference)["closer_to_reference"], 1)
        self.assertEqual(score(reference, prompt, [])["empty"], 1)
        self.assertEqual(score(reference, prompt, [])["deletions"], 2)


if __name__ == "__main__":
    unittest.main()
