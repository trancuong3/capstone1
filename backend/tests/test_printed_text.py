"""Print recognition stays independent, bounded and offline, even on a hosted worker."""
from __future__ import annotations

import hashlib
import io
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from PIL import Image, ImageChops, ImageDraw

from app.services.ocr_ai import printed_text
from scripts import prepare_review_ocr


class PrintedTextTests(unittest.TestCase):
    def setUp(self):
        with io.BytesIO() as buffer:
            photo = Image.new("RGB", (800, 1200), "white")
            exif = photo.getexif()
            exif[274] = 6
            photo.save(buffer, "JPEG", exif=exif)
            self.source = buffer.getvalue()
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.api = MagicMock()
        self.reader = self.api.return_value.__enter__.return_value
        self.reader.GetBoolVariable.return_value = False
        self.reader.GetUTF8Text.return_value = "Nắg đã lên."
        self.reader.Recognize.return_value = True
        self.reader.GetIterator.return_value.BoundingBox.return_value = (12, 16, 85, 51)
        self.reader.GetIterator.return_value.GetUTF8Text.return_value = "N"
        fake = SimpleNamespace(
            PyTessBaseAPI=self.api, OEM=SimpleNamespace(LSTM_ONLY=1), PSM=SimpleNamespace(SINGLE_BLOCK=6, SPARSE_TEXT=11),
            RIL=SimpleNamespace(WORD=3, SYMBOL=4), iterate_level=lambda iterator, level: [iterator],
        )
        # Replace only this module. Restoring the entire module dictionary
        # would also unload native dependencies imported during the test.
        if "tesserocr" in sys.modules:
            self.addCleanup(sys.modules.__setitem__, "tesserocr", sys.modules["tesserocr"])
        else:
            self.addCleanup(sys.modules.pop, "tesserocr", None)
        sys.modules["tesserocr"] = fake

    def test_offline_reader_sees_only_oriented_pixels_and_preserves_a_misprint(self):
        with patch.object(printed_text, "installed_data", return_value=self.directory):
            self.assertEqual(printed_text.read_print(self.source), "Nắg đã lên.")
            self.assertEqual(printed_text.read_print(self.source), "Nắg đã lên.")
        self.assertEqual(self.api.call_count, 2)
        self.assertEqual(self.api.call_args.kwargs["lang"], "vie")
        self.assertEqual(self.api.call_args.kwargs["variables"], {
            "load_system_dawg": "0", "load_freq_dawg": "0",
        })
        self.assertEqual(self.reader.SetImage.call_args.args[0].size, (1200, 800))
        self.assertEqual(self.reader.Recognize.call_args.args, (8000,))
        self.assertEqual(self.api.return_value.__exit__.call_count, 2)

    @staticmethod
    def _shaded_page(*, small_note: bool = False, side_note: bool = False) -> bytes:
        page = Image.linear_gradient("L").rotate(90).resize((820, 980)).point(
            lambda value: 136 + 116 * value // 255
        )
        pen = ImageDraw.Draw(page)
        for x in range(70, 263, 11):
            pen.rectangle((x, 210, x + 5, 248), fill=26)
        if small_note:
            left, top = (388, 226) if side_note else (99, 870)
            # Even faint, tiny characters are distinct from the paper.
            for x in range(left, left + 110, 6):
                pen.rectangle((x, top, x + 2, top + 8), fill=105)
        buf = io.BytesIO()
        page.save(buf, "PNG")
        return buf.getvalue()

    def test_light_is_measured_in_both_directions_before_recognition(self):
        with Image.open(io.BytesIO(self._shaded_page())) as page:
            self.assertTrue(printed_text._uneven_paper(page))
            self.assertTrue(printed_text._uneven_paper(page.transpose(Image.Transpose.TRANSPOSE)))
        for value in (55, 128, 197, 249):
            page = Image.new("L", (890, 1200), value)
            ImageDraw.Draw(page).rectangle((0, 0, 18, 1199), fill=26)
            self.assertFalse(printed_text._uneven_paper(page))

    def test_center_shadow_is_visible_even_when_every_strip_has_bright_margins(self):
        page = Image.radial_gradient("L").resize((820, 1024)).point(
            lambda value: 134 + 118 * value // 255
        ).convert("RGB")
        pen = ImageDraw.Draw(page)
        for x in range(100, 312, 14):
            pen.rectangle((x, 216, x + 5, 256), fill="#151515")
        self.assertTrue(printed_text._uneven_paper(page))
        self.assertTrue(printed_text._uneven_paper(page.transpose(Image.Transpose.TRANSPOSE)))
        # A strongly coloured illustration or a dark block with sharp edges
        # must not be mistaken for the same smooth variation in lighting.
        pen.rectangle((323, 440, 500, 630), fill="#c25826")
        self.assertFalse(printed_text._uneven_paper(page))
        block = Image.new("RGB", (800, 1024), "white")
        ImageDraw.Draw(block).rectangle((200, 256, 599, 767), fill="#999999")
        self.assertFalse(printed_text._uneven_paper(block))

    def test_shaded_print_levels_plain_paper_once_but_inspects_strokes_on_the_original(self):
        self.reader.GetIntVariable.return_value = 2
        self.reader.GetDoubleVariable.return_value = 0.34
        self.reader.GetIterator.return_value.BoundingBox.return_value = (67, 207, 280, 252)
        raw = self._shaded_page()
        with (
            patch.object(printed_text, "installed_data", return_value=self.directory),
            patch.object(printed_text, "_check_print_bounds", wraps=printed_text._check_print_bounds) as bounds,
            patch.object(printed_text, "_check_tone_strokes", wraps=printed_text._check_tone_strokes) as tones,
        ):
            self.assertEqual(printed_text.read_print(raw), "Nắg đã lên.")
        self.api.assert_called_once()
        self.assertEqual(self.api.call_args.kwargs["variables"], {
            "load_system_dawg": "0", "load_freq_dawg": "0",
            "thresholding_method": "2", "thresholding_kfactor": "0.34",
        })
        self.reader.SetSourceResolution.assert_called_once_with(300)
        self.reader.Recognize.assert_called_once_with(8000)
        with Image.open(io.BytesIO(raw)) as source:
            leveled = self.reader.SetImage.call_args.args[0]
            self.assertEqual(leveled.size, source.size)
            self.assertEqual(leveled.mode, "L")
            self.assertLess(abs(leveled.getpixel((45, 70)) - leveled.getpixel((755, 70))), 10)
            self.assertLess(leveled.getpixel((72, 229)), 65)
            for check in (bounds, tones):
                check.assert_called_once()
                self.assertEqual(check.call_args.args[1].tobytes(), source.convert("RGB").tobytes())

    def test_uneven_light_does_not_bleach_color_illustrations_or_scan_them_as_paper(self):
        with Image.open(io.BytesIO(self._shaded_page())) as source:
            page = source.convert("RGB")
        ImageDraw.Draw(page).rectangle((332, 570, 650, 840), fill="#62b86b")
        self.assertTrue(printed_text._uneven_paper(page))
        self.reader.GetIntVariable.return_value = 2
        self.reader.GetDoubleVariable.return_value = 0.34
        self.reader.GetIterator.return_value.BoundingBox.return_value = (67, 207, 280, 252)
        buf = io.BytesIO()
        page.save(buf, "PNG")
        with patch.object(printed_text, "installed_data", return_value=self.directory):
            self.assertEqual(printed_text.read_print(buf.getvalue()), "Nắg đã lên.")
        original = self.reader.SetImage.call_args.args[0]
        self.assertEqual(original.mode, "RGB")
        self.assertEqual(original.tobytes(), page.tobytes())
        self.reader.Recognize.assert_called_once_with(8000)

    def test_shading_mode_cannot_silently_fall_back_or_affect_text_free_artwork(self):
        raw = self._shaded_page()
        with patch.object(printed_text, "installed_data", return_value=self.directory):
            for method, factor in ((0, 0.34), (2, 0.15), (None, None)):
                self.reader.GetIntVariable.return_value = method
                self.reader.GetDoubleVariable.return_value = factor
                with self.assertRaises(RuntimeError):
                    printed_text.read_print(raw)
            self.reader.Recognize.assert_not_called()
            self.assertTrue(printed_text.artwork_has_print(raw))
            self.assertNotIn("thresholding_method", self.api.call_args.kwargs["variables"])
            self.reader.SetSourceResolution.assert_not_called()

    def test_unexplained_small_print_holds_a_shaded_page_even_when_the_main_sentence_matches(self):
        self.reader.GetIntVariable.return_value = 2
        self.reader.GetDoubleVariable.return_value = 0.34
        self.reader.GetIterator.return_value.BoundingBox.return_value = (67, 207, 280, 252)
        with patch.object(printed_text, "installed_data", return_value=self.directory):
            for side in (False, True):
                with self.subTest(side=side), self.assertRaises(printed_text.UnaccountedPrint):
                    printed_text.read_print(self._shaded_page(small_note=True, side_note=side))
        self.assertEqual(self.reader.Recognize.call_count, 2)

    def test_evenly_lit_pages_cannot_hide_a_faint_note_outside_recognized_words(self):
        self.reader.GetIterator.return_value.BoundingBox.return_value = (67, 207, 280, 252)
        with patch.object(printed_text, "installed_data", return_value=self.directory):
            for position in (None, (60, 42), (390, 228), (93, 864)):
                page = Image.new("L", (812, 968), 249)
                pen = ImageDraw.Draw(page)
                for x in range(70, 263, 11):
                    pen.rectangle((x, 210, x + 5, 248), fill=26)
                pen.ellipse((178, 325, 312, 459), fill=175)
                pen.line((37, 745, 773, 745), fill=82, width=4)
                if position:
                    left, top = position
                    for x in range(left, left + 90, 6):
                        pen.rectangle((x, top, x + 2, top + 9), fill=206)
                self.assertFalse(printed_text._uneven_paper(page))
                buf = io.BytesIO()
                page.save(buf, "PNG")
                with self.subTest(position=position):
                    if position:
                        with self.assertRaises(printed_text.UnaccountedPrint):
                            printed_text.read_print(buf.getvalue())
                    else:
                        self.assertEqual(printed_text.read_print(buf.getvalue()), "Nắg đã lên.")
        self.assertEqual(self.reader.Recognize.call_count, 4)
        self.reader.SetSourceResolution.assert_not_called()

    def test_unavailable_reader_distinguishes_safe_failure_categories(self):
        cases = (
            ("PRINT_READER_DEPENDENCY_UNAVAILABLE", patch.dict(sys.modules, {"tesserocr": None})),
            ("PRINT_MODEL_UNAVAILABLE", patch.object(printed_text, "installed_data", return_value=None)),
            ("PRINT_READER_INIT_FAILED", patch.object(self.api, "side_effect", RuntimeError("private path or text"))),
            ("PRINT_READER_RECOGNITION_FAILED", patch.object(self.reader.Recognize, "return_value", False)),
            ("PRINT_READER_RECOGNITION_FAILED", patch.object(self.reader.Recognize, "side_effect", RuntimeError("private path or text"))),
        )
        for code, failing in cases:
            with self.subTest(code=code), patch.object(printed_text, "installed_data", return_value=self.directory), failing:
                with self.assertRaises(Exception) as caught:
                    printed_text.read_print(self.source)
                self.assertEqual(getattr(caught.exception, "code", None), code)
                self.assertEqual(str(caught.exception), code)
            self.api.side_effect = None
            self.reader.Recognize.side_effect = None
            self.reader.Recognize.return_value = True

    def test_no_data_dictionary_enabled_and_incomplete_read_are_all_errors(self):
        with patch.object(printed_text, "installed_data", return_value=None):
            with self.assertRaises(RuntimeError):
                printed_text.read_print(self.source)
            self.api.assert_not_called()
        with patch.object(printed_text, "installed_data", return_value=self.directory):
            for setting in (True, None):
                self.reader.GetBoolVariable.return_value = setting
                with self.assertRaises(RuntimeError):
                    printed_text.read_print(self.source)
            self.reader.GetBoolVariable.return_value = False
            self.reader.Recognize.return_value = False
            with self.assertRaises(RuntimeError):
                printed_text.read_print(self.source)
        self.reader.GetUTF8Text.assert_not_called()

    @staticmethod
    def _slanted_sheet(degrees=7, *, lines=4, marked_edge=False, mixed=False):
        page = Image.new("RGB", (890, 740), "#f9f9f9")
        for row in range(lines):
            strip = Image.new("L", page.size, 0)
            draw = ImageDraw.Draw(strip)
            for x in range(165, 718, 16):
                top = 146 + 117 * row + x % 3
                draw.rectangle((x, top, x + 6, top + 30), fill=255)
            angle = -degrees if mixed and row == 0 else degrees
            page.paste("#171717", mask=strip.rotate(angle))
        if marked_edge:
            ImageDraw.Draw(page).rectangle((0, 300, 7, 352), fill="#232323")
        return page

    def test_only_consistent_lines_with_clear_margins_can_change_the_blind_read(self):
        for degrees in (-9, -4, 5, 10):
            with self.subTest(degrees=degrees):
                raster = self._slanted_sheet(degrees)
                self.assertAlmostEqual(printed_text._print_angle(raster), -degrees, delta=0.5)
        for options in (
            {"degrees": 0}, {"degrees": 1}, {"degrees": 18},
            {"marked_edge": True}, {"mixed": True}, {"lines": 2},
        ):
            with self.subTest(options=options):
                self.assertEqual(printed_text._print_angle(self._slanted_sheet(**options)), 0)

    def test_orients_once_before_reading_and_keeps_the_entire_raster_and_its_checks(self):
        page = self._slanted_sheet()
        raw = io.BytesIO()
        page.save(raw, "PNG")
        with (
            patch.object(printed_text, "installed_data", return_value=self.directory),
            patch.object(printed_text, "_check_print_bounds") as bounds,
            patch.object(printed_text, "_check_tone_strokes") as tones,
        ):
            self.assertEqual(printed_text.read_print(raw.getvalue()), "Nắg đã lên.")
            upright = self.reader.SetImage.call_args.args[0]
            self.assertGreater(upright.width, page.width)
            self.assertGreater(upright.height, page.height)
            self.assertIs(tones.call_args.args[1], upright)
            self.assertIs(bounds.call_args.args[1], upright)
            self.assertEqual(bounds.call_args.kwargs["original"].tobytes(), page.tobytes())
            self.assertAlmostEqual(bounds.call_args.kwargs["angle"], -7, delta=0.5)
            self.reader.Recognize.assert_called_once_with(8000)
            self.assertTrue(printed_text.artwork_has_print(raw.getvalue()))
            self.assertEqual(self.reader.SetImage.call_args.args[0].size, page.size)

    def test_native_unread_margin_is_checked_even_if_rotation_removed_the_faint_note(self):
        original = self._slanted_sheet(7, lines=0)
        draw = ImageDraw.Draw(original)
        for x in range(265, 384, 6):
            draw.rectangle((x, 63, x + 2, 75), fill="#c5c5c5")
        upright = Image.new("RGB", original.rotate(-7, expand=True).size, "white")
        api = sys.modules["tesserocr"]
        self.reader.GetIterator.return_value.BoundingBox.return_value = (137, 226, 654, 318)
        with self.assertRaises(printed_text.UnaccountedPrint):
            printed_text._check_print_bounds(
                self.reader, upright, api, original=original, angle=-7,
            )

    @classmethod
    def _shadow_on_tilt(cls, **options):
        page = cls._slanted_sheet(**options)
        ramp = Image.linear_gradient("L").point(lambda p: 133 + p * 122 / 255)
        return ImageChops.multiply(page, ramp.resize(page.size).convert("RGB"))

    def test_tilt_under_a_shadow_uses_one_blind_read_and_preserves_unleveled_evidence(self):
        self.reader.GetIterator.return_value.Confidence.return_value = 92.5
        self.reader.GetIntVariable.return_value = 2
        self.reader.GetDoubleVariable.return_value = 0.34
        for degrees in (-6, 9):
            with self.subTest(degrees=degrees):
                self.reader.reset_mock()
                page = self._shadow_on_tilt(degrees=degrees)
                self.assertTrue(printed_text._uneven_paper(page))
                raw = io.BytesIO()
                page.save(raw, "PNG")
                with (
                    patch.object(printed_text, "installed_data", return_value=self.directory),
                    patch.object(printed_text, "_check_print_bounds") as bounds,
                    patch.object(printed_text, "_check_tone_strokes") as tones,
                ):
                    self.assertEqual(printed_text.read_print(raw.getvalue()), "Nắg đã lên.")
                self.reader.Recognize.assert_called_once_with(8000)
                self.reader.SetSourceResolution.assert_called_once_with(300)
                self.assertAlmostEqual(bounds.call_args.kwargs["angle"], -degrees, delta=0.5)
                self.assertEqual(bounds.call_args.kwargs["original"].tobytes(), page.tobytes())
                self.assertIs(bounds.call_args.kwargs["shaded"], True)
                image = self.reader.SetImage.call_args.args[0]
                evidence = bounds.call_args.args[1]
                self.assertGreater(image.width, page.width)
                self.assertEqual((image.mode, evidence.mode), ("L", "RGB"))
                self.assertEqual(image.size, evidence.size)
                self.assertIs(tones.call_args.args[1], evidence)
                self.assertEqual(evidence.tobytes(), page.rotate(
                    bounds.call_args.kwargs["angle"], resample=Image.Resampling.BICUBIC,
                    expand=True, fillcolor="white",
                ).tobytes())

    def test_shadow_correction_never_creates_a_margin_for_ambiguous_print(self):
        self.reader.GetIntVariable.return_value = 2
        self.reader.GetDoubleVariable.return_value = 0.34
        for case in ("dark edge", "faint edge", "two lines", "mixed", "art", "tiny", "mild tilt"):
            with self.subTest(case=case):
                page = self._shadow_on_tilt(
                    lines=2 if case == "two lines" else 4, mixed=case == "mixed",
                    marked_edge=case == "dark edge",
                    degrees=3.75 if case == "mild tilt" else 7,
                )
                if case == "faint edge":
                    ImageDraw.Draw(page).line((0, 615, 4, 615), fill="#bfbfbf")
                if case == "art":
                    ImageDraw.Draw(page).rectangle((65, 60, 245, 135), fill="#9a294e")
                if case == "tiny":
                    page = page.resize((324, 270))
                raw = io.BytesIO()
                page.save(raw, "PNG")
                self.assertTrue(printed_text._uneven_paper(page))
                with (
                    patch.object(printed_text, "installed_data", return_value=self.directory),
                    patch.object(printed_text, "_check_print_bounds") as bounds,
                    patch.object(printed_text, "_check_tone_strokes"),
                ):
                    printed_text.read_print(raw.getvalue())
                self.assertEqual(bounds.call_args.kwargs["angle"], 0)
                self.assertIsNone(bounds.call_args.kwargs["original"])
                self.assertEqual(self.reader.SetImage.call_args.args[0].size, page.size)

    def test_weak_last_word_holds_before_allocating_a_second_full_size_rotation(self):
        page = self._shadow_on_tilt()
        raw = io.BytesIO()
        page.save(raw, "PNG")
        self.reader.GetIntVariable.return_value = 2
        self.reader.GetDoubleVariable.return_value = 0.34
        first = self.reader.GetIterator.return_value
        last = MagicMock()
        last.BoundingBox.return_value = (302, 181, 382, 231)
        first.Confidence.return_value = 97.3
        last.Confidence.return_value = 76.14
        rotated = []
        rotate = Image.Image.rotate

        def record(image, *args, **kwargs):
            rotated.append(image.mode)
            return rotate(image, *args, **kwargs)

        with (
            patch.object(printed_text, "installed_data", return_value=self.directory),
            patch.object(sys.modules["tesserocr"], "iterate_level", return_value=[first, last]),
            patch.object(Image.Image, "rotate", record),
            self.assertRaises(printed_text.UnaccountedPrint),
        ):
            printed_text.read_print(raw.getvalue())
        self.reader.Recognize.assert_called_once_with(8000)
        self.assertEqual(rotated, ["L"])

    def test_uncertain_words_veto_a_joint_shadow_and_angle_correction(self):
        word = self.reader.GetIterator.return_value
        for score in (76.14, 89.99, -1, None, "90", True, float("nan"), 101, float("inf")):
            with self.subTest(score=score), self.assertRaises(printed_text.UnaccountedPrint):
                word.Confidence.return_value = score
                printed_text._check_shaded_word_scores(self.reader, sys.modules["tesserocr"])
        word.Confidence.return_value = 90.0
        printed_text._check_shaded_word_scores(self.reader, sys.modules["tesserocr"])
        word.Confidence.assert_called_with(sys.modules["tesserocr"].RIL.WORD)
        with patch.object(sys.modules["tesserocr"], "iterate_level", return_value=[]):
            with self.assertRaisesRegex(RuntimeError, "NO_PRINT_LAYOUT"):
                printed_text._check_shaded_word_scores(self.reader, sys.modules["tesserocr"])

    def test_sparse_scan_of_artwork_catches_even_one_digit_or_letter(self):
        with patch.object(printed_text, "installed_data", return_value=self.directory):
            for text, found in [("", False), (" — \n_ ", False), ("Ạ", True), ("９", True), ("Bấm!", True)]:
                self.reader.GetUTF8Text.return_value = text
                self.assertIs(printed_text.artwork_has_print(self.source), found)
                self.assertEqual(self.api.call_args.kwargs["psm"], 11)
            self.reader.GetUTF8Text.return_value = None
            with self.assertRaises(RuntimeError):
                printed_text.artwork_has_print(self.source)
            self.reader.Recognize.return_value = False
            with self.assertRaises(RuntimeError):
                printed_text.artwork_has_print(self.source)

    def test_word_touching_any_edge_is_held_even_if_its_spelling_looks_right(self):
        with patch.object(printed_text, "installed_data", return_value=self.directory):
            # EXIF orientation changes the size to 1200 x 800.
            word = self.reader.GetIterator.return_value
            for bounds in [(0, 10, 60, 40), (5, 0, 60, 40), (15, 20, 1200, 70), (5, 20, 55, 800)]:
                word.BoundingBox.return_value = bounds
                with self.subTest(bounds=bounds), self.assertRaises(printed_text.ClippedPrint):
                    printed_text.read_print(self.source)
            word.BoundingBox.return_value = (1, 1, 1199, 799)
            self.assertEqual(printed_text.read_print(self.source), "Nắg đã lên.")
            word.BoundingBox.return_value = None
            with self.assertRaises(RuntimeError):
                printed_text.read_print(self.source)
            self.reader.GetIterator.return_value = None
            with self.assertRaises(RuntimeError):
                printed_text.read_print(self.source)

    @staticmethod
    def _accent(direction, *, ink=35, paper=220):
        # A detached 6px accent over a circumflex. No font file is needed.
        image = Image.new("L", (132, 96), paper)
        draw = ImageDraw.Draw(image)
        draw.line([(51, 29), (57, 23), (64, 29)], fill=ink, width=2)
        draw.ellipse((47, 33, 68, 56), outline=ink, width=3)
        if direction:
            for n in range(6):
                x = 56 + (5 - n if direction == 1 else n)
                draw.rectangle((x, 15+n, x+2, 15+n), fill=ink)
        return image

    def test_opposite_ink_direction_vetoes_a_confident_read_without_rewriting_it(self):
        symbol = self.reader.GetIterator.return_value
        symbol.BoundingBox.return_value = (47, 15, 69, 57)
        with patch.object(printed_text, "installed_data", return_value=self.directory):
            for slope, actual, mistaken in [(1, "ố", "ồ"), (-1, "ồ", "ố")]:
                image = self._accent(slope)
                buf = io.BytesIO()
                image.save(buf, "PNG")
                symbol.GetUTF8Text.return_value = mistaken
                self.reader.GetUTF8Text.return_value = "B" + mistaken
                with self.subTest(slope=slope), self.assertRaises(printed_text.UnaccountedPrint):
                    printed_text.read_print(buf.getvalue())
                symbol.GetUTF8Text.return_value = actual
                self.reader.GetUTF8Text.return_value = "B" + actual
                self.assertEqual(printed_text.read_print(buf.getvalue()), "B" + actual)
        self.assertEqual(self.reader.Recognize.call_count, 4)

    def test_unboxed_accent_above_the_cap_can_only_veto_a_contradictory_read(self):
        # A symbol box can start at the circumflex even though the word
        # includes an acute/grave stroke immediately above it.
        symbol = self.reader.GetIterator.return_value
        symbol.BoundingBox.return_value = (47, 22, 69, 57)
        with patch.object(printed_text, "installed_data", return_value=self.directory):
            for slope, actual, mistaken in [(1, "ố", "ồ"), (-1, "ồ", "ố")]:
                image = self._accent(slope)
                buf = io.BytesIO()
                image.save(buf, "PNG")
                symbol.GetUTF8Text.return_value = mistaken
                self.reader.GetUTF8Text.return_value = "B" + mistaken
                with self.subTest(slope=slope), self.assertRaises(printed_text.UnaccountedPrint):
                    printed_text.read_print(buf.getvalue())
                symbol.GetUTF8Text.return_value = actual
                self.reader.GetUTF8Text.return_value = "B" + actual
                self.assertEqual(printed_text.read_print(buf.getvalue()), "B" + actual)
        self.assertEqual(self.reader.Recognize.call_count, 4)

    def test_ink_from_a_previous_line_cannot_be_read_as_a_missing_accent(self):
        box = (47, 22, 69, 57)
        for direction in (1, -1):
            for offset in (0, 6):
                page = self._accent(direction)
                if offset:
                    page.paste(page.crop((47, 15, 69, 21)), (47, 15 - offset))
                    ImageDraw.Draw(page).rectangle((47, 15, 69, 20), fill=220)
                else:
                    # Two disconnected marks above the circumflex.
                    ImageDraw.Draw(page).rectangle((49, 8, 58, 10), fill=25)
                self.assertEqual(printed_text._detached_tone(page, box), 0)

    def test_noise_curves_touching_marks_and_low_contrast_do_not_invent_a_tone(self):
        box = (47, 15, 69, 57)
        for direction in (1, -1):
            clear = self._accent(direction)
            self.assertEqual(printed_text._tone_direction(clear, box), direction)
            faint = self._accent(direction, ink=180)
            self.assertEqual(printed_text._tone_direction(faint, box), 0)
            self.assertEqual(printed_text._tone_direction(clear, (50, 15, 58, 33)), 0)
            noisy = clear.copy()
            ImageDraw.Draw(noisy).point((49, 17), fill=35)
            self.assertEqual(printed_text._tone_direction(noisy, box), 0)
            ImageDraw.Draw(clear).rectangle((56, 20, 59, 25), fill=35)
            self.assertEqual(printed_text._tone_direction(clear, box), 0)
        self.assertEqual(printed_text._tone_direction(self._accent(0), box), 0)

    def test_wrong_weights_are_never_used_even_if_the_file_has_the_right_size(self):
        data = b"test model"
        path = self.directory / "vie.traineddata"
        with (
            patch.object(printed_text, "REVIEW_DATA", self.directory),
            patch.object(printed_text, "MODEL_BYTES", len(data)),
            patch.object(printed_text, "MODEL_SHA256", hashlib.sha256(data).hexdigest()),
        ):
            path.write_bytes(data)
            self.assertEqual(printed_text.installed_data(), self.directory)
            path.write_bytes(data[::-1])
            self.assertIsNone(printed_text.installed_data())

    def test_setup_checks_without_network_and_rejects_bad_downloads(self):
        with (
            patch.object(prepare_review_ocr, "installed_data", return_value=None),
            patch.object(prepare_review_ocr, "REVIEW_DATA", self.directory),
            patch.object(prepare_review_ocr.urllib.request, "urlopen") as download,
        ):
            with self.assertRaises(RuntimeError):
                prepare_review_ocr.main(check=True)
            download.assert_not_called()
            download.return_value.__enter__.return_value.read.return_value = b"incomplete"
            with self.assertRaises(RuntimeError):
                prepare_review_ocr.main(check=False)
            self.assertFalse((self.directory / "vie.traineddata").exists())
