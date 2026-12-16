"""Regression checks for OCR page alignment on Vietnamese text."""
from __future__ import annotations

import random
import unittest
from unittest.mock import patch

from app.services import ocr_text_utils as text
from app.services.ocr_evidence import find_split_merge_candidates


def exhaustive_path(left: list[str], right: list[str]) -> list[tuple[int | None, int | None]]:
    """Small full-matrix oracle, including the production tie order."""
    m, n = len(left), len(right)
    gap = 0.45
    scores = [[0.0] * (n + 1) for _ in range(m + 1)]
    paths = [[[] for _ in range(n + 1)] for _ in range(m + 1)]
    for i in range(1, m + 1):
        scores[i][0] = i * gap
        paths[i][0] = paths[i - 1][0] + [(i - 1, None)]
    for j in range(1, n + 1):
        scores[0][j] = j * gap
        paths[0][j] = paths[0][j - 1] + [(None, j - 1)]
    for i in range(1, m + 1):
        for j in range(1, n + 1):
            options = [
                (scores[i - 1][j - 1] + text.token_alignment_cost(left[i - 1], right[j - 1]),
                 paths[i - 1][j - 1], (i - 1, j - 1)),
                (scores[i - 1][j] + gap, paths[i - 1][j], (i - 1, None)),
                (scores[i][j - 1] + gap, paths[i][j - 1], (None, j - 1)),
            ]
            chosen = options[0]
            for other in options[1:]:
                if other[0] < chosen[0] - 1e-12:
                    chosen = other
            scores[i][j] = chosen[0]
            paths[i][j] = chosen[1] + [chosen[2]]
    return paths[m][n]


class AlignmentEfficiencyTests(unittest.TestCase):
    def test_a_gap_in_the_middle_does_not_expand_the_whole_search(self):
        left = [f"tiếng{i}" for i in range(96)]
        right = left[:8] + left[9:80] + ["thêm"] + left[80:]
        with patch.object(text, "_normalized_alignment_cost",
                          wraps=text._normalized_alignment_cost) as cost:
            actual = text.align_ocr_tokens(left, right)
            self.assertLess(cost.call_count, len(left) * 6)
        self.assertEqual([(s["primary_index"], s["secondary_index"]) for s in actual],
                         exhaustive_path(left, right))

    def test_matching_blocks_never_choose_the_path_on_ambiguous_repetitions(self):
        rng = random.Random(1417)
        for case in range(24):
            left = rng.choices(["ba", "bà", "bá", "bé", "đi", "đọc"], k=36)
            right = left[:5] + left[8:28] + ["bà", "ba"] + left[28:]
            right[10] = "bả"
            with self.subTest(case=case):
                actual = text.align_ocr_tokens(left, right)
                self.assertEqual([(s["primary_index"], s["secondary_index"]) for s in actual],
                                 exhaustive_path(left, right))

    def test_identical_and_near_identical_pages_do_linear_normalization(self):
        left = ("Bé đọc sách cùng mẹ. Cò bay về tổ. " * 16).split()
        right = left.copy()
        right[26] = "tô."
        with patch.object(
            text, "normalize_alignment_token", wraps=text.normalize_alignment_token
        ) as normalize:
            steps = text.align_ocr_tokens(left, right)
            self.assertLessEqual(normalize.call_count, len(left) + len(right))
        self.assertEqual(len(steps), len(left))
        self.assertEqual(steps[26]["operation"], "substitute")
        self.assertEqual(steps[26]["primary_index"], 26)
        self.assertEqual(steps[26]["secondary_index"], 26)
        self.assertEqual([s["operation"] for s in text.align_ocr_tokens(left, left)],
                         ["match"] * len(left))

    def test_path_is_identical_to_full_search_with_repeats_gaps_and_tones(self):
        rng = random.Random(1905)
        tokens = ["ba", "bà", "ba", "bá", "bạ", "bả", "bã", "bé", "be\u0301",
                  "đi", "di", "Đi!", "về", ".", "", "cá", "đọc", "a" * 129]
        for case in range(240):
            left = rng.choices(tokens, k=rng.randrange(11))
            right = rng.choices(tokens, k=rng.randrange(11)) if case % 2 else left.copy()
            if right and case % 2 == 0:
                for _ in range(rng.randrange(5)):
                    right[rng.randrange(len(right))] = rng.choice(tokens)
            with self.subTest(case=case):
                actual = text.align_ocr_tokens(left, right)
                self.assertEqual(
                    [(s["primary_index"], s["secondary_index"]) for s in actual],
                    exhaustive_path(left, right),
                )

    def test_split_merge_preserves_all_candidates_and_source_order(self):
        left = ["BàAn", "BàAn", "đi", "về", "nhà"]
        right = ["bà", "An", "ba", "an", "bà", "An", "đivềnhà"]
        self.assertEqual(find_split_merge_candidates(left, right), [
            {"operation": "merge", "primary_indices": [0], "secondary_indices": [0, 1]},
            {"operation": "merge", "primary_indices": [0], "secondary_indices": [4, 5]},
            {"operation": "merge", "primary_indices": [1], "secondary_indices": [0, 1]},
            {"operation": "merge", "primary_indices": [1], "secondary_indices": [4, 5]},
            {"operation": "split", "primary_indices": [2, 3, 4], "secondary_indices": [6]},
        ])
        self.assertEqual(find_split_merge_candidates(left, right, max_group_size=1), [])
        self.assertEqual(find_split_merge_candidates(["đi"], ["đi", "."]), [
            {"operation": "merge", "primary_indices": [0], "secondary_indices": [0, 1]},
        ])
