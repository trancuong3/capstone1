"""Geometry regression tests for conservative VietOCR V2 line deskew."""

from __future__ import annotations

import unittest

import cv2
import numpy as np

from app.services.viread_vietocr_v2_preprocessing import _deskew


def _synthetic_line() -> np.ndarray:
    # Draw distinct simulated glyph stems and detached accent marks, so the
    # test is independent of fonts, image libraries, or copyrighted material.
    image = np.full((144, 700, 3), 255, dtype=np.uint8)
    for x in range(80, 610, 23):
        cv2.rectangle(image, (x, 62), (x + 9, 87), (0, 0, 0), -1)
        cv2.circle(image, (x + 4, 54), 2, (0, 0, 0), -1)
    return image


def _rotate(image: np.ndarray, degrees: float) -> np.ndarray:
    height, width = image.shape[:2]
    matrix = cv2.getRotationMatrix2D((width / 2, height / 2), degrees, 1)
    return cv2.warpAffine(image, matrix, (width, height), borderValue=(255, 255, 255))


def _independent_line_angle(image: np.ndarray) -> float:
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    points = np.column_stack(np.where(gray < 128))[:, ::-1]
    _, vectors = np.linalg.eigh(np.cov(points.T))
    angle = float(np.degrees(np.arctan2(vectors[1, -1], vectors[0, -1])))
    return (angle + 90.0) % 180.0 - 90.0


class VietOcrV2DeskewTests(unittest.TestCase):
    def test_small_rotations_in_both_directions_become_horizontal(self) -> None:
        source = _synthetic_line()
        for angle in (-8, -5, -3, 3, 5, 8):
            with self.subTest(angle=angle):
                rotated = _rotate(source, angle)
                self.assertGreater(abs(_independent_line_angle(rotated)), 2)
                result = _deskew(rotated)
                self.assertLess(abs(_independent_line_angle(result)), 0.5)
                self.assertEqual(result.shape[1], rotated.shape[1])
                self.assertGreaterEqual(result.shape[0], rotated.shape[0])

    def test_upright_blank_dark_and_excessively_tilted_images_stay_unchanged(self) -> None:
        source = _synthetic_line()
        for image in (
            source,
            np.full_like(source, 255),
            np.zeros_like(source),
            _rotate(source, 16),
            cv2.rotate(source, cv2.ROTATE_90_CLOCKWISE),
            _rotate(cv2.rotate(source, cv2.ROTATE_90_CLOCKWISE), 5),
        ):
            with self.subTest(shape=image.shape):
                np.testing.assert_array_equal(_deskew(image), image)


if __name__ == "__main__":
    unittest.main()
