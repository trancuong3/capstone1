"""Fallback must keep Vietnamese accents, dialogue and the existing review gate."""
from __future__ import annotations

import os
import unittest
from unittest.mock import Mock, patch

import cv2
import numpy as np

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "http://127.0.0.1:1")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from app.services import ocr_engine
from app.services.word_box_geometry import has_verified_geometry
from scripts.ocr_color_benchmark import _covers_text


class FallbackPageTests(unittest.TestCase):
    def test_even_print_retains_tone_pixels_and_original_word_geometry_in_one_pass(self):
        page = np.full((1000, 800), 252, np.uint8)
        for line in range(110, 880, 52):
            cv2.putText(page, "Ban nho doc sach", (80, line), cv2.FONT_HERSHEY_SIMPLEX,
                        1.1, 35, 2, cv2.LINE_AA)
        page[88:91, 405:411] = 165
        pt = Mock()
        pt.image_to_data.return_value = {
            "text": ["nắng"], "left": [100], "top": [125], "width": [200],
            "height": [50], "line_num": [1], "conf": ["98"],
        }
        encoded = cv2.imencode(".png", page)[1].tobytes()
        with (
            patch.object(ocr_engine, "_resolve_tesseract_command", return_value=None),
            patch.object(ocr_engine, "_ensure_pytesseract", return_value=(pt, None)),
        ):
            result = ocr_engine._extract_text_and_boxes_tesseract(encoded)
        pt.image_to_data.assert_called_once()
        prepared = pt.image_to_data.call_args.args[0]
        self.assertEqual(prepared.shape, (1250, 1000))
        self.assertGreater(int(prepared[111, 508]), 90)
        self.assertLess(int(prepared[111, 508]), 230)
        np.testing.assert_allclose(result["words"][0]["bbox"], [0.1, 0.1, 0.2, 0.04])
        self.assertIsNone(result["words"][0]["ocr_evidence"]["verification_source"])
        self.assertTrue(has_verified_geometry(result["metadata"]["word_box_geometry"],
                                              result["words"], 800, 1000))

    def test_enlargement_skips_shaded_empty_dense_and_large_pages(self):
        for page in (
            self._shaded_sheet(), np.full((900, 850), 255, np.uint8),
            np.tile(np.arange(256, dtype=np.uint8), (960, 3)),
            np.full((2400, 1800), 245, np.uint8),
        ):
            self.assertIsNone(ocr_engine._enlarge_even_print(page))

    def test_framed_print_detaches_touching_ink_without_erasing_a_colored_letter(self):
        page = np.full((960, 800, 3), 250, np.uint8)
        for line in range(245, 880, 52):
            cv2.putText(page, "Ban nho doc sach", (80, line), cv2.FONT_HERSHEY_SIMPLEX,
                        1.4, (35, 35, 35), 2, cv2.LINE_AA)
        page[55:180, 75:725] = (220, 164, 65)
        for x in (23, 771):
            page[25:935, x:x + 6] = (242, 175, 40)
        page[416:425, 755:775] = (32, 32, 32)
        page[431:436, 771:776] = (20, 25, 225)
        original = page.copy()
        pt = Mock()
        pt.image_to_data.return_value = {
            "text": ["êm"], "left": [810], "top": [432], "width": [63],
            "height": [54], "line_num": [1], "conf": ["95"],
        }
        with (
            patch.object(ocr_engine, "_resolve_tesseract_command", return_value=None),
            patch.object(ocr_engine, "_ensure_pytesseract", return_value=(pt, None)),
        ):
            result = ocr_engine._extract_text_and_boxes_tesseract(cv2.imencode(".png", page)[1].tobytes())
        pt.image_to_data.assert_called_once()
        prepared = pt.image_to_data.call_args.args[0]
        self.assertEqual(prepared.shape, (1080, 900))
        # Only remove the frame beside the touching letter. Keep neighboring
        # colored print and the rest of both rules out of the OCR text.
        def pixel(x, y):
            return int(prepared[round(y * 1.125), round(x * 1.125)])

        self.assertGreater(pixel(773, 411), 235)
        self.assertLess(pixel(773, 420), 65)
        self.assertLess(pixel(773, 433), 120)
        self.assertLess(pixel(773, 350), 195)
        self.assertLess(pixel(25, 411), 195)
        np.testing.assert_allclose(result["words"][0]["bbox"], [0.9, 0.4, 0.07, 0.05])
        self.assertTrue(has_verified_geometry(result["metadata"]["word_box_geometry"],
                                              result["words"], 800, 960))
        np.testing.assert_array_equal(page, original)

    def test_compressed_illustrated_print_softens_jpeg_ringing_only_in_the_ocr_copy(self):
        # A second JPEG encode turned the hook in “cửa sổ” into an acute.
        page = np.full((960, 800, 3), 250, np.uint8)
        for y in range(245, 880, 65):
            cv2.putText(page, "Ben cua so", (70, y), cv2.FONT_HERSHEY_SIMPLEX,
                        1.85, (35, 35, 35), 2, cv2.LINE_AA)
        page[55:180, 75:725] = (220, 164, 65)
        page[25:935, 23:35] = (242, 175, 40)
        initial = cv2.imdecode(cv2.imencode(".jpg", page)[1], cv2.IMREAD_COLOR)
        for quality in (75, 85, 95):
            with self.subTest(quality=quality):
                data = cv2.imencode(".jpg", initial, [cv2.IMWRITE_JPEG_QUALITY, quality])[1].tobytes()
                color = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
                gray = cv2.cvtColor(color, cv2.COLOR_BGR2GRAY)
                pt = Mock()
                pt.image_to_data.return_value = {
                    "text": ["sổ"], "left": [90], "top": [270], "width": [45],
                    "height": [54], "line_num": [1], "conf": ["92"],
                }
                with (
                    patch.object(ocr_engine, "_resolve_tesseract_command", return_value=None),
                    patch.object(ocr_engine, "_ensure_pytesseract", return_value=(pt, None)),
                ):
                    result = ocr_engine._extract_text_and_boxes_tesseract(data)
                pt.image_to_data.assert_called_once()
                prepared = pt.image_to_data.call_args.args[0]
                self.assertEqual(prepared.shape, (1080, 900))
                base = cv2.GaussianBlur(gray, (3, 3), 0.48) if quality <= 85 else gray
                expected = cv2.resize(base, None, fx=1.125, fy=1.125, interpolation=cv2.INTER_CUBIC)
                np.testing.assert_array_equal(prepared, expected)
                np.testing.assert_allclose(result["words"][0]["bbox"], [0.1, 0.25, 0.05, 0.05])

    def test_framed_small_type_keeps_extra_pixels_for_diacritics(self):
        page = np.full((960, 800, 3), 250, np.uint8)
        page[55:180, 75:725] = (220, 164, 65)
        for line in range(225, 880, 36):
            cv2.putText(page, "Ban nho doc sach", (80, line), cv2.FONT_HERSHEY_SIMPLEX,
                        0.8, (35, 35, 35), 2, cv2.LINE_AA)
        page[25:935, 771:777] = (242, 175, 40)
        gray = cv2.cvtColor(page, cv2.COLOR_BGR2GRAY)
        prepared = ocr_engine._enlarge_even_print(gray, page)
        np.testing.assert_array_equal(prepared, ocr_engine._enlarge_even_print(gray))

    def test_jpeg_filter_skips_unknown_luminance_tables_and_truncated_headers(self):
        for raw in (b"", b"\xff\xd8\xff", b"\xff\xd8\xff\xe1\x90\x00"):
            self.assertFalse(ocr_engine._coarse_jpeg_luminance(raw))
        with patch.object(ocr_engine.Image, "open") as probe:
            header = probe.return_value.__enter__.return_value
            header.quantization = {0: [20] * 64, 1: [4] * 64}
            for layers in ([], [(1, 2, 2, 1)], [(82, 1, 1, 0)]):
                header.layer = layers
                self.assertFalse(ocr_engine._coarse_jpeg_luminance(b"\xff\xd8\xff"))

    def test_a_rule_alone_does_not_rescale_large_unillustrated_print(self):
        page = np.full((960, 800, 3), 250, np.uint8)
        for line in range(95, 900, 70):
            cv2.putText(page, "Ban nho doc sach", (66, line), cv2.FONT_HERSHEY_SIMPLEX,
                        1.55, (32, 32, 32), 2, cv2.LINE_AA)
        for x in (23, 771):
            page[25:935, x:x + 6] = (242, 175, 40)
        gray = cv2.cvtColor(page, cv2.COLOR_BGR2GRAY)
        np.testing.assert_array_equal(ocr_engine._enlarge_even_print(gray, page),
                                      ocr_engine._enlarge_even_print(gray))

    def test_margin_ink_may_end_immediately_beside_either_rule(self):
        page = np.full((960, 800, 3), 250, np.uint8)
        for x in (23, 771):
            page[25:935, x:x + 6] = (242, 175, 40)
        page[400:421, 754:771] = 33
        page[500:521, 29:46] = 33
        page[600:620, 748:766] = 33
        gray = cv2.cvtColor(page, cv2.COLOR_BGR2GRAY)
        before = gray.copy()
        separated, framed = ocr_engine._separate_margin_ink(gray, page)
        self.assertTrue(framed)
        self.assertGreater(separated[410, 773], 235)
        self.assertGreater(separated[510, 25], 235)
        self.assertEqual(separated[610, 773], before[610, 773])
        np.testing.assert_array_equal(separated[:, 29:771], before[:, 29:771])
        np.testing.assert_array_equal(gray, before)

    def test_localize_lines_and_adjudicate_crops_on_original_not_filtered_pixels(self):
        image = np.full((220, 1500, 3), 250, np.uint8)
        image[5::12, 7::13] = 0
        source = image.copy()
        corrected = ocr_engine._despeckle_printed_page(image)
        self.assertFalse(np.array_equal(corrected, source))
        quad = [[28, 30], [510, 30], [510, 90], [28, 90]]
        paddle = Mock()
        paddle.ocr.return_value = [[[quad, ("Co 9 ban", 0.94)]]]
        viet = Mock()
        viet.predict.return_value = "Có 9 bạn"
        with (
            patch.dict(os.environ, {"OCR_DEBUG_BOXES_PATH": "", "VIREAD_OCR_OVERLAP_TESSERACT": "0"}),
            patch.object(ocr_engine, "_decode_image_bytes", return_value=image),
            patch.object(ocr_engine, "_despeckle_printed_page", return_value=corrected) as repair,
            patch.object(ocr_engine, "sort_reading_order_adaptive",
                         wraps=ocr_engine.sort_reading_order_adaptive) as layout,
            patch.object(ocr_engine, "_attach_tesseract_line_readings",
                         return_value={"status": "not_run", "paired_words": 0, "elapsed_ms": 0}) as check,
            patch.object(ocr_engine, "_recognize_uncertain_word_crops",
                         wraps=ocr_engine._recognize_uncertain_word_crops) as crops,
            patch.object(ocr_engine, "_adjudicate_disputed_words",
                         return_value={"considered": 0, "resolved": 0, "elapsed_ms": 0}) as review,
        ):
            result = ocr_engine._extract_text_and_boxes_dual_engine(b"image", paddle, viet)
        repair.assert_called_once()
        self.assertIs(paddle.ocr.call_args_list[0].args[0], image)
        self.assertIs(layout.call_args.kwargs["image"], corrected)
        self.assertIs(check.call_args.args[0], corrected)
        self.assertIs(crops.call_args.args[0], image)
        self.assertIs(review.call_args.args[0], image)
        np.testing.assert_array_equal(image, source)
        self.assertIn("9", result["text"])

    def test_no_second_filter_on_thick_ink_that_already_uses_a_median(self):
        page = np.full((240, 260), 245, dtype=np.uint8)
        for x in range(32, 208, 20):
            page[50:200, x:x + 3] = 25
        page[5::17, 9::19] = 0
        with (
            patch.object(ocr_engine, "_despeckle_printed_page",
                         wraps=ocr_engine._despeckle_printed_page) as repair,
            patch.object(cv2, "medianBlur", wraps=cv2.medianBlur) as median,
        ):
            ocr_engine._prepare_tesseract_fallback(page)
        repair.assert_not_called()
        median.assert_called_once()

    def test_scattered_impulses_only_change_outliers_before_page_enlargement(self):
        source = np.full((240, 360), 240, dtype=np.uint8)
        for left in range(50, 305, 30):
            source[70:140, left:left + 5] = 25
        source[48, 90:116] = 0  # fine stroke
        source[44:46, 220:222] = 0  # small dot on a vowel
        source[145:147, 51:53] = 15  # dot below the line
        source[110:113, 200:202] = 176  # faint ink
        speckled = source.copy()
        speckled[7::13, 8::17] = 0
        speckled[92, 52] = 255
        speckled[185, 95:97] = 0
        speckled[157, 56] = 125  # low-contrast isolated detail
        saved = speckled.copy()
        for color in (False, True):
            with self.subTest(color=color):
                page = cv2.cvtColor(speckled, cv2.COLOR_GRAY2BGR) if color else speckled
                if color:
                    page[165:180, 60:85] = (27, 87, 157)
                original = page.copy()
                clean = ocr_engine._despeckle_printed_page(page)
                self.assertEqual(clean.shape, page.shape)
                self.assertEqual(clean.dtype, page.dtype)
                np.testing.assert_array_equal(original, page)
                self.assertTrue(np.all(clean[7, 8] == 240))
                self.assertTrue(np.all(clean[185, 95:97] == 240))
                self.assertTrue(np.all(clean[92, 52] == 25))
                for region in (np.s_[48, 90:116], np.s_[44:46, 220:222],
                               np.s_[145:147, 51:53], np.s_[110:113, 200:202],
                               np.s_[157, 56]):
                    np.testing.assert_array_equal(clean[region], original[region])
                if color:
                    np.testing.assert_array_equal(clean[165:180, 60:85], original[165:180, 60:85])
        np.testing.assert_array_equal(saved, speckled)

    def test_strip_boundaries_keep_connected_tips_and_repair_crossing_pairs(self):
        # At width 1024, strips meet at rows 192 and 384. A single row
        # of overlap would erase the last pixel of a stroke at either seam.
        page = np.full((420, 1024), 241, dtype=np.uint8)
        page[8::13, 8::17] = 0
        for edge in (192, 384):
            page[edge - 6:edge + 6, 50:100] = 241
            page[edge - 1:edge + 2, 60] = 0
            page[edge - 2:edge + 1, 70] = 0
            page[edge - 1:edge + 1, 80] = 0
            page[edge - 5:edge + 5, 86:98] = 15
            page[edge - 1:edge + 1, 92] = 255
        for source in (page, cv2.cvtColor(page, cv2.COLOR_GRAY2BGR)):
            result = ocr_engine._despeckle_printed_page(source)
            for edge in (192, 384):
                with self.subTest(edge=edge, channels=source.ndim):
                    np.testing.assert_array_equal(
                        result[edge - 2:edge + 2, 56:75], source[edge - 2:edge + 2, 56:75]
                    )
                    self.assertTrue(np.all(result[edge - 1:edge + 1, 80] == 241))
                    self.assertTrue(np.all(result[edge - 1:edge + 1, 92] == 15))

    def test_no_impulse_repair_for_local_dots_tiny_dense_or_clean_pages(self):
        clean = np.full((240, 360), 242, dtype=np.uint8)
        clean[50:150:4, 90:200] = 20
        patch_only = clean.copy()
        patch_only[4:54:3, 2:58:3] = 0
        tiny = np.full((76, 160), 255, dtype=np.uint8)
        tiny[5::10, 4::10] = 0
        mesh = np.full_like(clean, 255)
        mesh[::3, ::3] = 0
        soft = np.full_like(clean, 225)
        soft[9::10, 8::10] = 92
        with patch.object(cv2, "medianBlur", wraps=cv2.medianBlur) as median:
            for image in (clean, patch_only, tiny, mesh, soft):
                self.assertIs(ocr_engine._despeckle_printed_page(image), image)
            median.assert_not_called()

    @staticmethod
    def _shaded_sheet(thickness=2):
        # A page lit unevenly from one edge. Keep some thin ascenders and
        # a separate, faint mark over a stroke near the centre.
        page = np.tile(np.linspace(110, 216, 1200, dtype=np.uint8), (1600, 1))
        for y in range(65, 1540, 56):
            cv2.putText(page, "Chu Viet 123 456   abc   Chu Viet 123 456",
                        (70, y), cv2.FONT_HERSHEY_SIMPLEX, 1.25, 28, thickness, cv2.LINE_AA)
        page[754:760, 561:565] = 98
        page[766:783, 561:565] = 33
        return page

    def test_shaded_book_preserves_gray_marks_without_changing_coordinate_space(self):
        page = self._shaded_sheet()
        original = page.copy()
        prepared = ocr_engine._prepare_shaded_book_photo(page)
        self.assertIsNotNone(prepared)
        self.assertEqual(prepared.shape, page.shape)
        self.assertEqual(prepared.dtype, np.uint8)
        self.assertTrue(np.array_equal(original, page))
        self.assertTrue(np.array_equal(prepared, ocr_engine._prepare_tesseract_fallback(page)))
        self.assertGreater(int(prepared[756, 563]), int(prepared[773, 563]))
        self.assertLess(int(prepared[756, 563]), int(prepared[756, 572]))
        self.assertGreater(len(np.unique(prepared)), 128)
        self.assertLess(abs(int(prepared[10, 80]) - int(prepared[10, 1120])), 24)

    def test_shaded_book_declines_small_uniform_inverted_bright_and_oversize_images(self):
        page = self._shaded_sheet()
        white = np.where(page < 90, 30, 255).astype(np.uint8)
        pages = (page[:600], page[:, :350], 255 - page, white, self._shaded_sheet(3),
                 np.full_like(page, 165), np.zeros_like(page),
                 np.tile(np.linspace(110, 216, 1200, dtype=np.uint8), (1600, 1)),
                 np.zeros((2049, 2049), dtype=np.uint8))
        for probe in pages:
            with self.subTest(shape=probe.shape, mean=int(probe.mean())):
                self.assertIsNone(ocr_engine._prepare_shaded_book_photo(probe))

    def test_short_passage_on_a_large_sheet_keeps_the_original_filter(self):
        page = self._shaded_sheet()
        background = np.linspace(110, 216, 1200, dtype=np.uint8)
        page[:480] = background
        page[1120:] = background
        self.assertIsNone(ocr_engine._prepare_shaded_book_photo(page))

    def test_shaded_book_runs_one_recognizer_and_keeps_the_raw_review_gate(self):
        encoded = cv2.imencode(".jpg", self._shaded_sheet())[1].tobytes()
        pt = Mock()
        pt.image_to_data.return_value = {
            "text": ["nghỉ"], "left": [120], "top": [160], "width": [240],
            "height": [80], "line_num": [1], "conf": ["99.0"],
        }
        with (
            patch.object(ocr_engine, "_resolve_tesseract_command", return_value=None),
            patch.object(ocr_engine, "_ensure_pytesseract", return_value=(pt, None)),
            patch.object(ocr_engine, "_normalize_text_background", side_effect=AssertionError("double preprocessing")),
        ):
            result = ocr_engine._extract_text_and_boxes_tesseract(encoded)
        pt.image_to_data.assert_called_once()
        word = result["words"][0]
        self.assertEqual(word["text"], "nghỉ")
        self.assertIsNone(word["ocr_evidence"]["calibrated_word_accuracy"])
        self.assertIsNone(word["ocr_evidence"]["verification_source"])
        np.testing.assert_allclose(word["bbox"], [0.1, 0.1, 0.2, 0.05])

    def test_faint_mark_is_not_erased_and_input_geometry_is_unchanged(self):
        image = np.full((240, 600), 240, dtype=np.uint8)
        image[100:130, 120:122] = 25
        image[95:97, 120:122] = 175
        prepared = ocr_engine._prepare_tesseract_fallback(image)
        self.assertEqual(prepared.shape, image.shape)
        self.assertEqual(prepared.dtype, np.uint8)
        self.assertLess(int(prepared[95, 121]), 225)
        self.assertGreater(int(prepared[95, 121]), 0)
        self.assertLess(int(prepared[105, 121]), 80)
        self.assertEqual(int(image[95, 121]), 175)

    def test_heavy_strokes_preserve_binary_input_and_blank_pages_stay_safe(self):
        page = np.full((200, 380), 210, dtype=np.uint8)
        page[55:120, 90:102] = 25
        page[53:61, 102:137] = 25
        prepared = ocr_engine._prepare_tesseract_fallback(page)
        self.assertEqual(set(np.unique(prepared)), {0, 255})
        for tiny in (np.zeros((1, 1), dtype=np.uint8), np.full((16, 19), 255, dtype=np.uint8)):
            self.assertEqual(ocr_engine._prepare_tesseract_fallback(tiny).shape, tiny.shape)

    def test_noise_filter_preserves_thin_strokes_and_only_runs_for_speckle(self):
        for stroke, speckle, expected in ((3, True, 1), (1, True, 0), (3, False, 0)):
            page = np.full((240, 260), 245, dtype=np.uint8)
            for x in range(32, 208, 20):
                page[90:145, x:x + stroke] = 25
            if speckle:
                page[6:46:5, 8:108:10] = 0
            with self.subTest(stroke=stroke, speckle=speckle), patch.object(
                cv2, "medianBlur", wraps=cv2.medianBlur
            ) as median:
                prepared = ocr_engine._prepare_tesseract_fallback(page)
                self.assertEqual(median.call_count, expected)
                self.assertLess(int(prepared[120, 32]), 80)
                if expected:
                    self.assertGreater(int(prepared[6, 8]), 200)

    def test_dialogue_punctuation_does_not_become_an_assessed_word(self):
        image = np.full((250, 460, 3), 255, dtype=np.uint8)
        encoded = cv2.imencode(".png", image)[1].tobytes()
        pt = Mock()
        pt.image_to_data.return_value = {
            "text": ["…", "–", "Be\u0301", "đọc", "!", "–", "Bà", "ơi!", "-"],
            "left": [12, 12, 56, 106, 180, 12, 56, 106, 158],
            "top": [4, 42, 42, 42, 42, 92, 92, 92, 92],
            "width": [10, 15, 30, 56, 3, 15, 30, 36, 12],
            "height": [5, 3, 26, 26, 19, 3, 26, 26, 4],
            "line_num": [1, 2, 2, 2, 2, 3, 3, 3, 3],
            "conf": [95] * 9,
        }
        with (
            patch.object(ocr_engine, "_resolve_tesseract_command", return_value=None),
            patch.object(ocr_engine, "_ensure_pytesseract", return_value=(pt, None)),
        ):
            result = ocr_engine._extract_text_and_boxes_tesseract(encoded)
        pt.image_to_data.assert_called_once()
        self.assertEqual(result["text"], "– Bé đọc !\n– Bà ơi!")
        words = result["words"]
        self.assertEqual([w["text"] for w in words], ["Bé", "đọc", "Bà", "ơi!"])
        self.assertEqual([w["line_index"] for w in words], [0, 0, 1, 1])
        self.assertEqual([w["word_index"] for w in words], [0, 1, 2, 3])
        self.assertEqual(ocr_engine.normalize_text_tokens(result["text"]),
                         [w["normalized_text"] for w in words])
        self.assertEqual(result["metadata"]["line_count"], 2)
        self.assertTrue(all(w["ocr_review_status"] == "needs_review" for w in words))
        self.assertTrue(all(w["ocr_evidence"]["verification_source"] is None for w in words))

    def test_fixture_generator_rejects_missing_vietnamese_glyphs(self):
        class FakeFont:
            @staticmethod
            def getmask(character: str):
                class Mask(bytes):
                    size = (8, 8)
                return Mask(b"missing" if character in {"\uffff", "Ữ"} else character.encode())

        self.assertFalse(_covers_text(FakeFont(), "BỮA SÁNG"))
        self.assertTrue(_covers_text(FakeFont(), "Bé đọc sách."))
