
from __future__ import annotations

import unittest
from app.services.text_alignment import align_text, summarize_alignment


class TextAlignmentTests(unittest.TestCase):
    def test_text_alignment_matching_and_distance(self):
        book_text = "Hôm nay em đi học. Em gặp cô giáo."
        transcript = "Hôm nay em đi đi học. Em gặp cô giáo."

        result = align_text(book_text, transcript)
        self.assertIn("distance", result)
        self.assertIn("alignment", result)
        self.assertGreater(len(result["alignment"]), 0)
        self.assertEqual(result["alignment"][0]["status"], "MATCH")

    def test_hesitation_requires_matching_transcript_tokens(self):
        aligned = align_text("Bé đi học.", "Bé đi học.")["alignment"]
        for words in (
            [
                {"text": "Bé", "start": 0, "end": 0.5},
                {"text": "lạ", "start": 3, "end": 3.5},
                {"text": "học", "start": 3.6, "end": 4},
            ],
            [
                {"text": "Bé", "start": 0, "end": 0.5},
                {"text": "học", "start": 3, "end": 3.5},
            ],
            [
                {"text": "Bé", "start": 0, "end": 0.5},
                {"text": "đi", "start": 3, "end": 2.9},
                {"text": "học", "start": 3.6, "end": 4},
            ],
        ):
            with self.subTest(words=words):
                summary = summarize_alignment(aligned, words=words)
                self.assertEqual(summary["hesitations"], [])
                self.assertIsNone(summary["hesitation_seconds"])
                self.assertEqual(summary["substitutions"], [])

    def test_valid_grouped_and_punctuation_timestamps_keep_real_hesitation(self):
        aligned = align_text("Chiếc ô-tô đỏ.", "Chiếc ô-tô đỏ.")["alignment"]
        words = [
            {"text": "Chiếc", "start": 0, "end": 0.3},
            {"text": "ô-tô", "start": 0.4, "end": 0.9},
            {"text": "...", "start": 1, "end": 1.1},
            {"text": "đỏ", "start": 3.5, "end": 3.9},
        ]
        result = summarize_alignment(aligned, words=words)
        self.assertEqual(result["hesitation_seconds"], 2.6)
        self.assertEqual(result["hesitations"][0]["before_book_index"], 3)
        self.assertEqual(result["hesitations"][0]["after_book_index"], 2)

    def test_matching_timestamps_without_pause_report_zero_not_unknown(self):
        aligned = align_text("Bé đi.", "Bé đi.")["alignment"]
        words = [
            {"text": "Bé", "start": 0, "end": 0.3},
            {"text": "đi", "start": 0.4, "end": 0.9},
        ]
        result = summarize_alignment(aligned, words=words)
        self.assertEqual(result["hesitation_seconds"], 0)
        self.assertEqual(result["hesitations"], [])

    def test_valid_repeated_tokens_remain_anchored_and_sentence_pause_is_excluded(self):
        reference = "Bé đi. Bé học."
        aligned = align_text(reference, "Bé đi đi Bé học.")["alignment"]
        words = [
            {"text": "Bé", "start": 0, "end": 0.3},
            {"text": "đi", "start": 0.4, "end": 0.9},
            {"text": "đi", "start": 1, "end": 1.3},
            {"text": "Bé", "start": 4, "end": 4.3},
            {"text": "học", "start": 7, "end": 7.4},
        ]
        # Timings may arrive out of order; chronological token evidence is valid.
        result = summarize_alignment(
            aligned, words=list(reversed(words)), reference_text=reference
        )
        self.assertEqual(result["repeated_count"], 1)
        self.assertEqual(result["repeated_book_indices"], [1])
        self.assertEqual(result["hesitation_seconds"], 2.7)
        self.assertEqual(
            [item["before_book_index"] for item in result["hesitations"]], [3]
        )


if __name__ == "__main__":
    unittest.main()
