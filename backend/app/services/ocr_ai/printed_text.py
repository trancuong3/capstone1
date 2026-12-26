"""A local, dictionary-free reading of the original raster, independent of the LLM.

The output is veto-only. It must never replace the OCR candidate or override
a negative content, spelling or image assessment. No network or temporary files.
"""
from __future__ import annotations

import hashlib
import io
import math
import os
import statistics
import threading
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageOps

MODEL_COMMIT = "87416418657359cb625c412a48b6e1d6d41c29bd"
MODEL_SHA256 = "79df64caf7bcfb2a27df5042ecb6121e196eada34da774956995747636d5bfa1"
MODEL_BYTES = 531275
PRINT_READER = "vie-lstm-nodict-paper-tone-angle-shadow-9"
# Both readers check the original margins. V8 never combined shadow
# leveling with rotation, so its complete existing proofs remain valid.
# Never infer compatibility from a prefix or accept the old v7 reader.
VERIFIED_PRINT_READERS = (PRINT_READER, "vie-lstm-nodict-paper-tone-angle-8")
ARTWORK_READER = "vie-lstm-nodict-sparse-1"
BACKEND = Path(__file__).resolve().parents[3]
REVIEW_DATA = BACKEND / "tessdata" / "review"
_NATIVE_SLOT = threading.Lock()


class PrintReaderUnavailable(RuntimeError):
    """A fixed operational reason; never expose native exception text."""

    _CODES = frozenset({
        "PRINT_READER_BUSY",
        "PRINT_READER_DEPENDENCY_UNAVAILABLE",
        "PRINT_MODEL_UNAVAILABLE",
        "PRINT_READER_INIT_FAILED",
        "PRINT_READER_RECOGNITION_FAILED",
    })

    def __init__(self, code: str) -> None:
        self.code = code if isinstance(code, str) and code in self._CODES else "PRINT_READER_UNAVAILABLE"
        super().__init__(self.code)


class ClippedPrint(ValueError):
    """A detected word touches the image boundary and may be incomplete."""


class UnaccountedPrint(ValueError):
    """Visible strokes omitted from or contradicting the literal reading."""


_RISING = frozenset("ấếốắẤẾỐẮáéóíýúớứÁÉÓÍÝÚỚỨ")
_FALLING = frozenset("ầềồằẦỀỒẰàèòìỳùờừÀÈÒÌỲÙỜỪ")
_CAP_TONES = frozenset("ấếốắẤẾỐẮầềồằẦỀỒẰ")


def _tone_direction(page: Image.Image, box: tuple[int, int, int, int]) -> int:
    """Return +1 for an isolated acute stroke, -1 for grave, or 0 to abstain.

    Inspect the top of the symbol in the original raster, not the LSTM's
    confidence. Require one unbroken diagonal with a gap before the letter
    or circumflex. The same direction must survive three contrast levels.
    """
    x, y, right, bottom = box
    w, h = right - x, bottom - y
    if not (10 <= w <= 200 and 24 <= h <= 245 and 0.19 * h < w < 1.25 * h):
        return 0
    patch = page.crop((x, y, right, y + h * 3 // 10)).convert("L")
    low, high = patch.getextrema()
    if high - low < 65:
        return 0
    pixels = patch.tobytes()

    def direction(cut: int) -> int:
        centers: list[float] = []
        leftmost, rightmost = w, 0
        for row in range(patch.height):
            ink = [i for i, value in enumerate(pixels[row * w:(row + 1) * w]) if value < cut]
            if not ink:
                if centers:
                    break
                if row > 1:
                    return 0
                continue
            left, last = ink[0], ink[-1]
            if (left == 0 or last == w - 1 or last - left + 1 != len(ink)
                    or len(ink) > max(4, h * 0.19)):
                return 0
            center = (left + last) / 2
            if centers and abs(centers[-1] - center) > 2:
                return 0
            centers.append(center)
            leftmost = min(leftmost, left)
            rightmost = max(rightmost, last)
        else:
            return 0  # No separating gap.
        n = len(centers)
        if n < 4 or not 0.067 * h <= n <= 0.235 * h:
            return 0
        if not (0.7 * n <= rightmost - leftmost + 1 <= 2 * n
                and 0.17 * w <= sum(centers) / n <= 0.83 * w):
            return 0
        delta = centers[0] - centers[-1]
        if not max(2, 0.35 * (n - 1)) <= abs(delta) <= 1.55 * (n - 1):
            return 0
        if any((b - a) * delta > 0 for a, b in zip(centers, centers[1:])):
            return 0  # Reversal, e.g. a hook or a curved embellishment.
        return 1 if delta > 0 else -1

    result = direction(low + 36 * (high - low) // 100)
    if result and all(direction(low + p * (high - low) // 100) == result for p in (50, 63)):
        return result
    return 0


def _detached_tone(page: Image.Image, box: tuple[int, int, int, int]) -> int:
    """Find an isolated tone omitted by a symbol box starting at the cap."""
    x, y, right, bottom = box
    w, h = right - x, bottom - y
    if not (10 <= w <= 200 and 22 <= h <= 245):
        return 0
    top = max(0, y - int(h * 0.43))
    if y - top < 8:
        return 0
    strip = page.crop((x, top, right, y + 1)).convert("L")
    low, high = strip.getextrema()
    if high - low < 65:
        return 0
    pixels = strip.tobytes()
    rows = [i for i in range(y - top) if min(pixels[i * w:(i + 1) * w]) < (low + high) // 2]
    # A clipped mark, several components or a wide gap to the cap could
    # belong to the previous line. Apply the same three-contrast check.
    if len(rows) < 4 or rows[0] < 2 or rows[-1] - rows[0] + 1 != len(rows):
        return 0
    if not 1 <= y - top - rows[-1] - 1 <= max(2, h * 0.12):
        return 0
    return _tone_direction(page, (x, top + rows[0], right, bottom))


def _check_tone_strokes(reader, page: Image.Image, native) -> None:
    # A veto only. An absent or joined mark cannot confirm a word. The two
    # independent readings and full spelling check remain mandatory.
    iterator = reader.GetIterator()
    if iterator is None:
        raise RuntimeError("NO_PRINT_LAYOUT")
    level = native.RIL.SYMBOL
    for symbol in native.iterate_level(iterator, level):
        letter = symbol.GetUTF8Text(level)
        if letter not in _RISING and letter not in _FALLING:
            continue
        bounds = symbol.BoundingBox(level)
        if not bounds:
            raise RuntimeError("MISSING_PRINT_BOUNDS")
        observed = _tone_direction(page, bounds)
        if not observed and letter in _CAP_TONES:
            observed = _detached_tone(page, bounds)
        if observed and observed != (1 if letter in _RISING else -1):
            raise UnaccountedPrint("CHECK_DETAIL_TEXT")


def _uneven_paper(page: Image.Image) -> bool:
    """Select the threshold once, from the original light levels, before OCR."""
    grid = page.resize((16, 16), Image.Resampling.BOX).convert("L")
    for view in (grid, grid.transpose(Image.Transpose.TRANSPOSE)):
        pixels = view.tobytes()
        # The brighter quarter of each strip is a proxy for paper, not ink.
        # Ignore the two extremes on each side so a book edge alone cannot
        # switch modes. Uniformly dim, blank and well-lit pages stay unchanged.
        light = sorted(sorted(pixels[i:i + 16])[12] for i in range(0, 256, 16))
        if light[2] >= 110 and light[13] >= 208 and light[13] - light[2] >= 48:
            return True
    # A shadow in the middle of the sheet leaves bright margins in every
    # strip. Compare the upper quartile of 16 local paper patches too.
    # Require several intermediate patches to exclude sharp printed blocks.
    pixels = grid.tobytes()
    levels = sorted(
        sorted(pixels[(y + i) * 16 + x + j] for i in range(4) for j in range(4))[12]
        for y in range(0, 16, 4) for x in range(0, 16, 4)
    )
    dark, bright = levels[1], levels[-2]
    return (
        dark >= 110 and bright >= 208 and bright - dark >= 48
        and sum(dark + 12 <= value <= bright - 12 for value in levels) >= 3
        and not _colored_paper(page)
    )


def _colored_paper(page: Image.Image) -> bool:
    import numpy as np

    if page.mode == "L":
        return False
    colors = np.asarray(page.resize((64, 64), Image.Resampling.BOX).convert("RGB"))
    return bool(np.count_nonzero(np.ptp(colors, axis=2) > 48) > 0.01 * 64 * 64)


def _level_plain_paper(page: Image.Image) -> Image.Image:
    """Normalize the light falling on paper before the single blind read.

    A painted area is not a shadow. Leave visibly colored pages unchanged.
    This copy never goes to the safety models, margin or tone checks.
    """
    import numpy as np

    if _colored_paper(page):
        return page

    import cv2

    # Close thin dark strokes at quarter scale. Smooth the resulting paper
    # estimate, then apply its gain at full resolution, keeping every mark
    # and box in the original coordinate system. Bound gain near the spine.
    gray = np.asarray(page.convert("L"))
    small = cv2.resize(
        gray, (max(1, page.width // 4), max(1, page.height // 4)),
        interpolation=cv2.INTER_AREA,
    )
    width = max(5, min(11, (min(page.size) // 168) | 1))
    paper = cv2.morphologyEx(small, cv2.MORPH_CLOSE, np.ones((width, width), np.uint8))
    paper = cv2.blur(paper, (width, width))
    light = cv2.resize(paper, page.size, interpolation=cv2.INTER_LINEAR)
    return Image.fromarray(cv2.divide(gray, np.maximum(light, 90), scale=247))


def _check_unread_strokes(edges: Image.Image, *, shaded: bool) -> None:
    """Veto faint notes that either binarization method can hide in a margin.

    Count separated vertical strokes, not pixels or recognized characters.
    Small adjacent bins avoid combining unrelated edges across a wide page.
    No geometry or pixels leave this native reading.
    """
    import numpy as np

    ink = np.asarray(edges) >= 16
    starts = ink[:, 1:] & ~ink[:, :-1]
    window, required = 5, 3
    if not shaded:
        # A curved illustration can leave a dotted JPEG fringe on light
        # paper. Look for strokes that continue above and below the row,
        # allowing one pixel of slant either way. Preserve the original
        # shadow check where faint strokes often have discontinuities.
        neighbors = ink.copy()
        neighbors[:, 1:] |= ink[:, :-1]
        neighbors[:, :-1] |= ink[:, 1:]
        starts = starts[1:-1] & neighbors[:-2, 1:] & neighbors[2:, 1:]
        window, required = 4, 2
    bins = np.add.reduceat(starts, np.arange(0, starts.shape[1], 128), axis=1, dtype=np.uint16)
    if bins.shape[1] > 1:
        bins = bins[:, 1:] + bins[:, :-1]
    rows = np.lib.stride_tricks.sliding_window_view(bins >= 6, window, axis=0)
    if np.any(np.count_nonzero(rows, axis=2) >= required):
        raise UnaccountedPrint("CHECK_DETAIL_TEXT")


def _print_angle(page: Image.Image) -> float:
    """Choose one orientation from the pixels before the blind read.

    Limit this adjustment to several agreeing lines on plain, evenly lit
    paper. A cut letter at the original border must never acquire a new
    white margin that makes it look complete.
    """
    w, h = page.size
    if min(w, h) < 360 or max(w, h) > 3 * min(w, h):
        return 0
    for box in ((0, 0, 5, h), (w - 5, 0, w, h), (0, 0, w, 5), (0, h - 5, w, h)):
        low, high = page.crop(box).convert("L").getextrema()
        if low < 202 or high - low > 27:
            return 0
    if _colored_paper(page):
        return 0

    import cv2
    import numpy as np

    gray = page.convert("L")
    gray.thumbnail((900, 900), Image.Resampling.BOX)
    ink = cv2.threshold(np.asarray(gray), 175, 255, cv2.THRESH_BINARY_INV)[1]
    if not 0.003 <= cv2.countNonZero(ink) / ink.size < 0.19:
        return 0
    bridge = cv2.getStructuringElement(cv2.MORPH_RECT, (max(11, gray.width // 25), 3))
    strips, _ = cv2.findContours(cv2.dilate(ink, bridge), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    angles = []
    for strip in strips:
        _, (width, height), angle = cv2.minAreaRect(strip)
        short, long = sorted((width, height))
        if short < 7 or long < max(0.24 * gray.width, 4.5 * short):
            continue
        angles.append(angle - 90 if width < height else angle)
    if len(angles) < 3:
        return 0
    angle = statistics.median(angles)
    if not 2.65 <= abs(angle) <= 11 or any(abs(a - angle) > 1.35 for a in angles):
        return 0
    return angle


def _shaded_print_angle(source: Image.Image, leveled: Image.Image) -> float:
    """Check the native border before looking for lines on the leveled copy."""
    if source is leveled:  # Color artwork was deliberately left alone.
        return 0
    w, h = source.size
    if min(w, h) < 360 or max(w, h) > 3 * min(w, h):
        return 0
    import numpy as np

    # A gradual shadow can reach an edge. A sharp change there could be
    # clipped ink that would disappear during leveling or interpolation.
    for box in ((0, 0, 5, h), (w - 5, 0, w, h), (0, 0, w, 5), (0, h - 5, w, h)):
        border = np.asarray(source.crop(box).convert("L"), dtype=np.int16)
        if border.min() < 105 or any(np.abs(np.diff(border, axis=i)).max() > 12 for i in (0, 1)):
            return 0
    # Near-horizontal shaded lines are already handled by the original
    # adaptive threshold. Avoid a second resampling of their fine accents.
    angle = _print_angle(leveled)
    return angle if abs(angle) >= 4.5 else 0


def _check_shaded_word_scores(reader, native) -> None:
    """Veto an uncertain combined correction before copying the RGB evidence."""
    iterator = reader.GetIterator()
    if iterator is None:
        raise RuntimeError("NO_PRINT_LAYOUT")
    level = native.RIL.WORD
    seen = False
    for word in native.iterate_level(iterator, level):
        # The wrong Vietnamese tone can score highly at symbol level
        # despite a weak word. A high score never approves a page.
        score = word.Confidence(level)
        if type(score) not in (float, int) or not 90 <= score <= 100:
            raise UnaccountedPrint("CHECK_DETAIL_TEXT")
        seen = True
    if not seen:
        raise RuntimeError("NO_PRINT_LAYOUT")


def _print_edges(page: Image.Image) -> Image.Image:
    with page.convert("L") as gray:
        edges = ImageChops.difference(gray, ImageChops.offset(gray, 2, 0))
    edges.paste(0, (0, 0, 2, edges.height))
    return edges


def _check_print_bounds(
    reader, page: Image.Image, native, *, shaded: bool = False,
    original: Image.Image | None = None, angle: float = 0,
) -> None:
    # A cropped first letter can still have very high recognition confidence.
    # Inspect the word boxes from this exact pass, without copying word images.
    level = native.RIL.WORD
    iterator = reader.GetIterator()
    if iterator is None:
        raise RuntimeError("NO_PRINT_LAYOUT")
    edges = _print_edges(page)
    # Interpolation can soften a small note. Map each actual word back to
    # the untouched raster and require both margins to be free of print.
    source_edges = _print_edges(original) if original is not None else None
    source_draw = ImageDraw.Draw(source_edges) if source_edges is not None else None
    c, s = math.cos(math.radians(angle)), math.sin(math.radians(angle))
    seen = False
    for word in native.iterate_level(iterator, level):
        bounds = word.BoundingBox(level)
        if not bounds:
            raise RuntimeError("MISSING_PRINT_BOUNDS")
        left, top, right, bottom = bounds
        if not (0 < left < right < page.width and 0 < top < bottom < page.height):
            raise ClippedPrint("CHECK_FRAMING")
        # Cover this word and its antialiasing fringe only. Do not
        # suppress a note elsewhere on the same line.
        frame = (
            max(0, left - 3), max(0, top - 3),
            min(page.width, right + 5), min(page.height, bottom + 3),
        )
        edges.paste(0, frame)
        if original is not None and source_draw is not None:
            l, t, r, b = frame
            corners = []
            for x, y in ((l, t), (r, t), (r, b), (l, b)):
                dx, dy = x - page.width / 2, y - page.height / 2
                corners.append((
                    round(original.width / 2 + c * dx - s * dy),
                    round(original.height / 2 + s * dx + c * dy),
                ))
            source_draw.polygon(corners, fill=0)
        seen = True
    if not seen:
        raise RuntimeError("NO_PRINT_LAYOUT")
    _check_unread_strokes(edges, shaded=shaded)
    if source_edges is not None:
        _check_unread_strokes(source_edges, shaded=shaded)


def installed_data() -> Path | None:
    """Only use the pinned Vietnamese weights, including on developer machines."""
    locations = [REVIEW_DATA, BACKEND / "tessdata"]
    if prefix := os.getenv("TESSDATA_PREFIX"):
        locations.extend([Path(prefix), Path(prefix) / "tessdata"])
    if os.name == "nt":
        locations.append(Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Tesseract-OCR/tessdata")
    else:
        locations.extend([Path("/usr/share/tesseract-ocr/5/tessdata"), Path("/usr/share/tessdata")])
    for directory in locations:
        path = directory / "vie.traineddata"
        try:
            if path.stat().st_size == MODEL_BYTES and hashlib.sha256(path.read_bytes()).hexdigest() == MODEL_SHA256:
                return directory
        except OSError:
            continue
    return None


def read_print(data: bytes) -> str:
    """Run after page validation, off the event loop. Never pass the expected text."""
    return _recognize(data, sparse=False)


def artwork_has_print(data: bytes) -> bool:
    """A second veto for apparently text-free pictures, including small labels.

    A line in a drawing can be emitted as a dash. Any letter or number, even
    a single one, contradicts an assertion that no writing was found.
    """
    result = _recognize(data, sparse=True)
    return any(char.isalnum() for char in result)


def _recognize(data: bytes, *, sparse: bool) -> str:
    # A new instance per image prevents recognition state crossing families.
    # Bound native memory on small web workers, even if a coroutine is cancelled.
    if not _NATIVE_SLOT.acquire(timeout=12):
        raise PrintReaderUnavailable("PRINT_READER_BUSY")
    try:
        try:
            import tesserocr
        except (ImportError, OSError):
            raise PrintReaderUnavailable("PRINT_READER_DEPENDENCY_UNAVAILABLE") from None

        directory = installed_data()
        if not directory:
            raise PrintReaderUnavailable("PRINT_MODEL_UNAVAILABLE")
        with Image.open(io.BytesIO(data)) as image:
            if getattr(image, "n_frames", 1) != 1 or image.width * image.height > 25_000_000:
                raise ValueError("INVALID_PRINT_SOURCE")
            image.thumbnail((2400, 2400), Image.Resampling.LANCZOS)
            page = ImageOps.exif_transpose(image).convert("RGB")
        shaded = not sparse and _uneven_paper(page)
        prepared = _level_plain_paper(page) if shaded else page
        angle = 0
        if not sparse:
            angle = _shaded_print_angle(page, prepared) if shaded else _print_angle(page)
        original = page if angle else None
        if angle:
            prepared = prepared.rotate(
                angle, resample=Image.Resampling.BICUBIC, expand=True,
                fillcolor=247 if shaded else (255, 255, 255),
            )
        settings = {"load_system_dawg": "0", "load_freq_dawg": "0"}
        if shaded:
            settings.update(thresholding_method="2", thresholding_kfactor="0.34")
        phase = "PRINT_READER_INIT_FAILED"
        try:
            with tesserocr.PyTessBaseAPI(
                path=directory.as_posix() + "/", lang="vie", oem=tesserocr.OEM.LSTM_ONLY,
                psm=tesserocr.PSM.SPARSE_TEXT if sparse else tesserocr.PSM.SINGLE_BLOCK,
                variables=settings,
            ) as reader:
                if any(reader.GetBoolVariable(k) is not False for k in ("load_system_dawg", "load_freq_dawg")):
                    raise PrintReaderUnavailable("PRINT_READER_INIT_FAILED")
                reader.SetImage(prepared)
                if shaded:
                    if (reader.GetIntVariable("thresholding_method") != 2
                            or reader.GetDoubleVariable("thresholding_kfactor") != 0.34):
                        raise PrintReaderUnavailable("PRINT_READER_INIT_FAILED")
                    # Tesseract derives its Sauvola window from the source DPI.
                    # Use a stable scale even when the phone removes the EXIF tag.
                    reader.SetSourceResolution(300)
                phase = "PRINT_READER_RECOGNITION_FAILED"
                if not reader.Recognize(8000):
                    raise PrintReaderUnavailable("PRINT_READER_RECOGNITION_FAILED")
                text = reader.GetUTF8Text()
                if not isinstance(text, str):
                    raise PrintReaderUnavailable("PRINT_READER_RECOGNITION_FAILED")
                if not sparse and text.strip():
                    if angle and shaded:
                        _check_shaded_word_scores(reader, tesserocr)
                        # Inspect the unnormalized RGB evidence in the same
                        # coordinates. Keep the native margin check too.
                        page = page.rotate(
                            angle, resample=Image.Resampling.BICUBIC, expand=True, fillcolor=(255, 255, 255),
                        )
                    elif angle:
                        page = prepared
                    _check_print_bounds(reader, page, tesserocr, shaded=shaded, original=original, angle=angle)
                    if not (_RISING.isdisjoint(text) and _FALLING.isdisjoint(text)):
                        _check_tone_strokes(reader, page, tesserocr)
                return text
        except (ClippedPrint, UnaccountedPrint, PrintReaderUnavailable):
            raise
        except Exception:
            raise PrintReaderUnavailable(phase) from None
    finally:
        _NATIVE_SLOT.release()
