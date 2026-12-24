"""Regression tests for Vietnamese numeric quantities in TTS input."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from app.services.vietnamese_tts_normalizer import (  # noqa: E402
    normalize_tokens_with_mapping,
    normalize_vietnamese_tts_text,
)


class TestVietnameseGroupedDecimals(unittest.TestCase):
    def test_quantities_preserve_decimal_separator(self):
        cases = {
            "Độ dài 1.234,56 mét.": (
                "Độ dài một nghìn hai trăm ba mươi tư phẩy năm mươi sáu mét."
            ),
            "Khối lượng 2.000,05 gam.": "Khối lượng hai nghìn phẩy không năm gam.",
            "Giảm 1.234,56%.": (
                "Giảm một nghìn hai trăm ba mươi tư phẩy năm mươi sáu phần trăm."
            ),
            "Có 1.234 học sinh.": "Có một nghìn hai trăm ba mươi tư học sinh.",
            "Điểm 3,5.": "Điểm ba phẩy năm.",
            "Số 1.000.001,0005.": (
                "Số một triệu không trăm linh một phẩy không không không năm."
            ),
        }
        for source, expected in cases.items():
            with self.subTest(source=source):
                self.assertEqual(normalize_vietnamese_tts_text(source), expected)

    def test_percentages_preserve_every_fractional_digit(self):
        cases = {
            "Giảm 1.234,0005%.": (
                "Giảm một nghìn hai trăm ba mươi tư phẩy không không không năm phần trăm."
            ),
            "Giảm 0,0005%.": "Giảm không phẩy không không không năm phần trăm.",
            "Tỉ lệ 0,00123%.": "Tỉ lệ không phẩy không không một hai ba phần trăm.",
            "Giảm 25%.": "Giảm hai mươi lăm phần trăm.",
        }
        for source, expected in cases.items():
            with self.subTest(source=source):
                self.assertEqual(normalize_vietnamese_tts_text(source), expected)

    def test_all_spoken_decimal_tokens_map_to_original_word(self):
        mapping = normalize_tokens_with_mapping(["Độ", "dài", "1.234,56", "mét."])
        start, end = mapping.source_to_token_span[2]
        self.assertEqual(
            mapping.normalized_tokens[start:end],
            tuple("một nghìn hai trăm ba mươi tư phẩy năm mươi sáu".split()),
        )
        self.assertTrue(
            all(index == 2 for index in mapping.token_to_source_index[start:end])
        )
        self.assertEqual(mapping.token_to_source_index[-1], 3)


if __name__ == "__main__":
    unittest.main()
