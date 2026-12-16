"""Offline protocol checks using synthetic values only, with no ViMD records."""
from __future__ import annotations

import io
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import benchmark_viread_regions as lab
import numpy as np
import soundfile as sf


def label(speaker, province=11, region="North"):
    return {"province_code": province, "region": region, "speakerID": speaker, "text": "test"}


def edits(ref, hypothesis):
    return lab.errors(lab.tokens(ref), lab.tokens(hypothesis))


def pair(ref="ma mà", a="ma ma", b="ma mà"):
    return {"samples": 16000, "methods": dict(zip(lab.METHODS, [edits(ref, a), edits(ref, b)]))}


def synthetic_test():
    provinces = sorted(lab.UPLAND) + list(range(100, 149))
    regions = ["North"] * 25 + ["Central"] * 19 + ["South"] * 19
    rows = [label(f"private-code-{i}-{k}", p, region)
            for i, (p, region) in enumerate(zip(provinces, regions, strict=True)) for k in range(3)]
    for row in rows:
        row["text"] = "private-marker"
    return lab.select([(0, 0, rows)])


class ProtocolTests(unittest.TestCase):
    def test_pick_distinct_speakers_once_and_prioritize_smaller_group(self):
        rows = [(0, 0, [label("a"), label("b"), label("c")]),
                (0, 1, [label("b"), label("b"), label("d")])]
        selected = lab.select(rows)
        self.assertEqual([x.index for x in selected], [0, 3, 5])
        self.assertFalse(any(hasattr(x, "speakerID") for x in selected))

    def test_refuse_duplicate_labels_and_inconsistent_metadata(self):
        with self.assertRaises(ValueError):
            lab.select([(0, 0, [label("a"), label("b"), label("a")])])
        with self.assertRaises(ValueError):
            lab.select([(0, 0, [label("a"), label("b"), label("c", region="South")])])
        with self.assertRaises(ValueError):
            lab.select([(0, 0, [label("a"), label("b"), label("c", region="unknown")])])

    def test_canonical_equivalence_and_case(self):
        self.assertEqual(edits("Gió, ở nhà.", "Gio\u0301 ở nhà")["errors"], 0)

    def test_tone_only_preserves_letters_and_vowel_qualities(self):
        e = edits("ma mả đỗ mơ bán", "má mã dỗ mô bắn")
        self.assertEqual(e["errors"], 5)
        self.assertEqual(e["changed_tone"], 2)
        self.assertEqual(e["hoi_nga"], 1)

    def test_moving_same_tone_is_not_changing_tone(self):
        e = edits("hòa thuỷ", "hoà thủy")
        self.assertEqual(e["changed_tone"], 0)
        self.assertEqual(e["position_only"], 2)
        self.assertEqual(e["tone_only_sub"], 2)

    def test_silence_retains_full_denominator(self):
        e = edits("Mẹ đang đọc", "")
        self.assertEqual((e["errors"], e["del"], e["tokens"], e["changed_tone"]), (3, 3, 3, 0))

    def test_pair_rejects_missing_method_inconsistent_counts_and_different_refs(self):
        for kind in ("method", "tone", "reference", "negative"):
            row = pair()
            result = row["methods"][lab.METHODS[0]]
            if kind == "method":
                row["methods"].pop(lab.METHODS[-1])
            elif kind == "tone":
                result["changed_tone"] += 1
            elif kind == "reference":
                result["chars"] += 1
            else:
                result["ins"] = -1
            with self.subTest(kind=kind), self.assertRaises(ValueError):
                lab.validate_pair(row)

    def test_report_only_contains_aggregates_and_paired_intervals(self):
        items = synthetic_test()
        pairs = {x.index: pair() for x in items}
        with patch.object(lab, "profile", return_value={}), patch.object(lab, "BOOTSTRAP_DRAWS", 50):
            summary = lab.report(items, pairs)
            with self.assertRaises(ValueError):
                lab.report(items, dict(list(pairs.items())[:-1]))
        groups = summary["groups"]
        self.assertEqual(groups["North"]["speakers_and_clips"], 75)
        self.assertEqual(groups["North_upland_2024"]["speakers_and_clips"], 42)
        self.assertEqual(groups["North_other_2024"]["speakers_and_clips"], 33)
        self.assertEqual(groups["all"]["original"]["tokens"], 378)
        self.assertEqual(groups["all"]["filter_minus_original"]["token_error_ci95_pp"], [-50, -50])
        self.assertEqual(groups["all"]["filter_minus_original"]["clips_fewer_errors"], 189)
        serialized = json.dumps(summary)
        for token in ("private-marker", "private-code-", "input_sha256", '"index"', '"reference"'):
            self.assertNotIn(token, serialized)

    def test_token_weighted_rates_and_paired_province_resampling(self):
        items = synthetic_test()[:6]
        pairs = {x.index: pair("a", "a", "") if x.index < 3
                 else pair("b c d", "", "b c d") for x in items}
        with patch.object(lab, "BOOTSTRAP_DRAWS", 250):
            group, values = lab.summarize(items, pairs, 11)
        self.assertEqual(group["original"]["token_error_pct"], 75.0)
        self.assertEqual(group["original"]["equal_speaker_token_error_pct"], 50.0)
        self.assertEqual(group["filter_minus_original"]["token_error_pp"], -50.0)
        # With two whole province clusters, only three paired outcomes are possible.
        self.assertEqual(set(values[:, 1] - values[:, 0]), {-100, -50, 100})

    @unittest.skipUnless(importlib.util.find_spec("pyarrow"), "Requires the private PyArrow reader")
    def test_snappy_decode_matches_reference_for_literals_and_overlapping_copies(self):
        import pyarrow as pa
        random = np.random.default_rng(24).integers(0, 256, 100_000, dtype=np.uint8).tobytes()
        for raw in [b"a" * 150_000, b"xyz" * 40_000, random + b"test" * 45_000]:
            encoded = pa.Codec("snappy").compress(raw, asbytes=True)
            for step in (13, 512, 16_384):
                with self.subTest(length=len(raw), step=step):
                    chunks = (encoded[i:i+step] for i in range(0, len(encoded), step))
                    self.assertEqual(b"".join(lab.snappy_prefix(chunks)), raw)
            with self.assertRaises(ValueError):
                b"".join(lab.snappy_prefix([encoded[:-1]]))

    def test_reject_unexpected_index_or_nonlocal_snappy_copy(self):
        with self.assertRaises(ValueError):
            lab.check_index(b"bad metadata")
        with self.assertRaises(ValueError):
            list(lab.snappy_prefix([b"\x04\x01\x03"]))

    @unittest.skipUnless(importlib.util.find_spec("pyarrow"), "Requires the private PyArrow reader")
    def test_dictionary_index_rejects_swapped_row_mapping_in_both_encodings(self):
        import pyarrow as pa
        for count in (44, 45, 100):
            if count == 100:
                header = bytes.fromhex("150015c80115ce012c15c8011510150615061c3600000000")
                levels, width, size = bytes.fromhex("03000000c80102071b"), 7, 91
            else:
                code = bytes([count * 2])
                header = bytes.fromhex("15001558155c2c15") + code + bytes.fromhex("1510150615061c3600000000")
                levels = bytes.fromhex("02000000") + code + bytes.fromhex("02060d")
                width, size = 6, 36
            ids = list(range(count))
            for swap in (False, True):
                if swap:
                    ids[1], ids[2] = ids[2], ids[1]
                packed = sum(value << (i * width) for i, value in enumerate(ids)).to_bytes(size, "little")
                page = header + pa.Codec("snappy").compress(levels + packed, asbytes=True)
                if swap:
                    with self.assertRaises(ValueError):
                        lab.check_index(page, count)
                else:
                    lab.check_index(page, count)

    def test_stop_reading_dictionary_at_last_selected_item(self):
        def wav(n):
            f = io.BytesIO()
            sf.write(f, np.zeros(n, dtype=np.float32), 16000, format="WAV")
            return f.getvalue()

        files = [wav(n) for n in (100, 200, 300)]
        raw = b"".join(len(x).to_bytes(4, "little") + x for x in files)

        def blocks():
            yield raw[:7]
            yield raw[7:]
            self.fail("Read beyond the selected WAV")

        self.assertEqual(list(lab.selected_wavs(blocks(), {0, 2})), [(0, files[0]), (2, files[2])])
        with self.assertRaises(ValueError):
            list(lab.selected_wavs([raw[:-3]], {2}))

    def test_metadata_misses_and_budget_limits_do_not_initiate_download(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(lab, "STORE", Path(folder)), \
                patch.object(lab, "urlopen") as request:
            with self.assertRaises(FileNotFoundError):
                lab.Metadata(0, False).load(0, 100)
            with self.assertRaises(ValueError):
                lab.piece(0, 0, lab.BLOCK + 1)
            with self.assertRaises(RuntimeError):
                lab.fetch("https://example.invalid", lab.LIMIT + 1)
            request.assert_not_called()

    def test_longer_transport_keeps_the_production_worker_unchanged(self):
        short = np.sin(np.arange(lab.RATE) * 0.05).astype(np.float32) * 0.07
        with lab.WorkerInput() as basic, lab.WholeClipWorker() as extended:
            np.testing.assert_array_equal(basic(short), extended(short))
            self.assertGreater(len(extended(np.tile(short, 31))), lab.RATE * 30)


if __name__ == "__main__":
    unittest.main()
