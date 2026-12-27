#Kadepham
from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
from io import BytesIO
import os
import threading
from typing import Any, Dict, List, Tuple

import cv2
import numpy as np
from PIL import Image

DescriptorCacheKey = Tuple[str, str]

DEFAULT_DESCRIPTOR_CACHE_MAX_ENTRIES = 256
MAX_CAMERA_FRAME_PIXELS = 40_000_000


# A page locator cannot certify a scan. These short-lived descriptors
# provide an additional veto when two otherwise identical prints disagree.
# Keep only geometry from the approved page, never camera pixels.
@dataclass(frozen=True, slots=True)
class _PrintMarks:
    shapes: np.ndarray
    bounds: np.ndarray


@dataclass(frozen=True, slots=True)
class PageFeatures:
    points: np.ndarray
    descriptors: np.ndarray
    marks: _PrintMarks | None

    def __iter__(self):
        # Preserve the two-value ORB interface used by existing callers.
        yield self.points
        yield self.descriptors


def _print_marks(gray: np.ndarray) -> _PrintMarks | None:
    """Describe small, detached ink strokes in normalized page coordinates."""
    height, width = gray.shape
    ink = cv2.adaptiveThreshold(
        gray, 255, cv2.ADAPTIVE_THRESH_MEAN_C, cv2.THRESH_BINARY_INV, 31, 72,
    )
    body = ink[round(height * 0.2):round(height * 0.8), round(width * 0.08):round(width * 0.92)]
    # Do not construct a large contour list for halftones or sensor noise.
    if not body.size or np.count_nonzero(body[:, 1:] != body[:, :-1]) > 32_000:
        return None
    contours, _ = cv2.findContours(body, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if len(contours) > 768:
        return None
    bounds, shapes = [], []
    for contour in contours:
        x, y, w, h = cv2.boundingRect(contour)
        bounds.append((x, y, x + w - 1, y + h - 1))
        if not (2 <= w <= 19 and 2 <= h <= 16):
            continue
        moment = cv2.moments(contour)
        area = moment["m00"]
        if not 3 <= area <= 90:
            continue
        # Normalized cross moment distinguishes opposite stroke directions.
        direction = moment["mu11"] / max(0.01, moment["mu20"] * moment["mu02"]) ** 0.5
        shapes.append((moment["m10"] / area, moment["m01"] / area, w, h, area, direction))
        if len(shapes) > 256:
            return None
    if not shapes:
        return None
    return _PrintMarks(np.asarray(shapes, np.float32), np.asarray(bounds, np.int16))


def _changed_stroke(first: _PrintMarks, second: _PrintMarks) -> bool:
    """Look for opposing accents or a missing stroke above an intact base."""
    marks = first.shapes
    diagonal = marks[
        (np.abs(marks[:, 5]) >= 0.51)
        & (marks[:, 4] >= 5) & (marks[:, 4] <= 45)
        & (marks[:, 2:4] >= 4).all(axis=1) & (marks[:, 2:4] <= 12).all(axis=1)
    ]
    if not len(diagonal):
        return False
    gaps = np.linalg.norm(diagonal[:, None, :2] - second.shapes[:, :2], axis=2)
    nearest = np.argmin(gaps, axis=1)
    other = second.shapes[nearest]
    gap = gaps[np.arange(len(diagonal)), nearest]
    opposite = (
        (diagonal[:, 5] * other[:, 5] < -0.21) & (gap < 6)
        & (np.abs(other[:, 4] - diagonal[:, 4]) < np.maximum(5, diagonal[:, 4] * 0.7))
    )
    if opposite.any():
        return True
    # A blurred mark can merge into the letter. Only veto if there is a
    # wider base nearby and no ink component spans the old stroke centre.
    lost = (
        (gap > 5.5) & (gap < 14) & (np.abs(other[:, 5]) < 0.35)
        & (other[:, 4] > diagonal[:, 4] * 0.9) & (other[:, 2] >= diagonal[:, 2])
        & (other[:, 1] > diagonal[:, 1] + 0.6)
    )
    left, top, right, bottom = second.bounds.T
    for x, y in diagonal[lost, :2]:
        if not ((left <= x + 1) & (top <= y + 1) & (right >= x - 1) & (bottom >= y - 1)).any():
            return True
    return False


def _conflicting_print(
    gray: np.ndarray, model: np.ndarray, library: PageFeatures, size: tuple[int, int],
) -> bool:
    reference = library.marks
    if reference is None:
        return False
    # Rectify only the single winner after the geometric and ambiguity gates.
    captured = _print_marks(cv2.warpPerspective(gray, model, size, borderValue=255))
    return captured is not None and (
        _changed_stroke(reference, captured) or _changed_stroke(captured, reference)
    )


def valid_page_dimensions(width: int, height: int) -> bool:
    """Bound single-page inputs before decoding pixels or allocating an ORB pyramid."""
    return (
        min(width, height) > 0
        and max(width, height) <= min(width, height) * 4
        and width * height <= MAX_CAMERA_FRAME_PIXELS
    )


def _page_gray(data: bytes, *, framing: bool = False) -> np.ndarray | None:
    """Use the same bounded coordinates for the camera and the library."""
    if not data:
        return None
    try:
        with Image.open(BytesIO(data)) as header:
            if not valid_page_dimensions(*header.size):
                return None
            mode = cv2.IMREAD_GRAYSCALE
            if header.format == "JPEG" and min(header.size) >= 3200:
                mode = cv2.IMREAD_REDUCED_GRAYSCALE_4
            elif header.format == "JPEG" and min(header.size) >= 1600:
                mode = cv2.IMREAD_REDUCED_GRAYSCALE_2
        gray = cv2.imdecode(np.frombuffer(data, np.uint8), mode)
    except (OSError, ValueError, cv2.error, Image.DecompressionBombError):
        return None
    if gray is None or gray.ndim != 2 or not valid_page_dimensions(*gray.shape):
        return None
    height, width = gray.shape
    if min(height, width) < 2:
        return None
    if framing and width <= 800 and height <= 1600:
        return gray
    if height <= 2 * width:
        target = (800, 800 * height // width)
    else:
        target = (1600 * width // height, 1600)
    if target == (width, height):
        return gray
    return cv2.resize(gray, target, interpolation=cv2.INTER_AREA if framing else cv2.INTER_LINEAR)


def _in_page_body(points: np.ndarray) -> np.ndarray:
    return (
        (points[:, 0] >= 0.08) & (points[:, 0] <= 0.92)
        & (points[:, 1] >= 0.20) & (points[:, 1] <= 0.80)
    )


def _page_support(
    source: np.ndarray, destination: np.ndarray, db_size: tuple[int, int],
) -> tuple[int, np.ndarray] | None:
    """Require one coherent page body, not repeated decorations in the margins."""
    # At least half of the ratio-filtered pairs must fit the same plane.
    # Even at this floor, 192 samples of four points leave ample headroom
    # for RANSAC. An unrelated page used to consume up to 2,000 iterations.
    model, mask = cv2.findHomography(source, destination, cv2.RANSAC, 5.0, maxIters=192)
    if model is None or mask is None or not np.isfinite(model).all():
        return None
    inside = mask.ravel().astype(bool)
    if np.count_nonzero(inside) * 2 < len(source):
        return None
    # Re-evaluate the final fitted transform. Several scales of a repeated
    # letter can vote for the same location. Give that location one vote.
    predicted = cv2.perspectiveTransform(source, model)
    inside &= np.linalg.norm(predicted - destination, axis=2).ravel() <= 5.0
    if np.count_nonzero(inside) * 2 < len(source):
        return None
    size = np.asarray(db_size, dtype=np.float32)
    points = destination[:, 0] / size
    body = _in_page_body(points)
    votes = points[inside & body]
    if len(votes) < 12 or len(votes) * 5 < np.count_nonzero(body):
        return None
    distinct = np.unique(np.rint(votes * 100).astype(np.int32), axis=0)
    if len(distinct) < 12:
        return None
    # A single line or one repeated logo must not identify the edition.
    if np.any(np.ptp(distinct, axis=0) < 20):
        return None
    return len(distinct), model


def _covers_printed_bands(
    model: np.ndarray, camera: tuple[np.ndarray, np.ndarray], library: PageFeatures, db_size: tuple[int, int],
) -> bool:
    """Veto a substituted paragraph even when the rest of the page agrees."""
    reference, descriptors = library
    normalized = reference / np.asarray(db_size, dtype=np.float32)
    body = _in_page_body(normalized)

    def strips(points: np.ndarray) -> np.ndarray:
        # Overlap adjacent bands in both directions. An unchanged left
        # column must not supply all the votes for a replaced right column.
        rows = np.histogram(points[:, 1], bins=16, range=(0.2, 0.8))[0]
        columns = np.histogram(points[:, 0], bins=16, range=(0.08, 0.92))[0]
        return np.concatenate((rows[:-1] + rows[1:], columns[:-1] + columns[1:]))

    expected = strips(normalized[body])
    dense = expected >= 40
    if not dense.any():
        return True
    # The ratio test discards repeated letters even on the right page.
    # For the winning page only, compare nearby ORB descriptors at the
    # projected location. Retain no image and bound the temporary arrays.
    points, captured = camera
    mapped = cv2.perspectiveTransform(points.reshape(-1, 1, 2), model)[:, 0]
    aligned = np.zeros(len(reference), dtype=bool)
    indices = np.flatnonzero(body)
    for start in range(0, len(indices), 32):
        selected = indices[start:start + 32]
        dx = reference[selected, None, 0] - mapped[:, 0]
        dy = reference[selected, None, 1] - mapped[:, 1]
        row, col = np.nonzero(dx * dx + dy * dy <= 36)
        if len(row):
            xor = np.bitwise_xor(descriptors[selected[row]], captured[col])
            distance = np.unpackbits(xor, axis=1).sum(axis=1)
            aligned[selected[row[distance <= 54]]] = True
    return bool(np.all(strips(normalized[aligned])[dense] * 10 >= expected[dense]))


def _resolve_cache_max_entries() -> int:
    raw = (os.getenv("VIREAD_MATCH_PAGE_CACHE_SIZE") or "").strip()
    if raw:
        try:
            return max(16, min(2048, int(raw)))
        except ValueError:
            pass
    return DEFAULT_DESCRIPTOR_CACHE_MAX_ENTRIES


class ViReadPageMatcher:
    def __init__(self, *, max_cache_entries: int | None = None) -> None:
        self._thread_local = threading.local()
        self._cache_lock = threading.Lock()
        self._cache_max_entries = (
            max_cache_entries
            if max_cache_entries is not None
            else _resolve_cache_max_entries()
        )
        self._descriptor_cache: OrderedDict[DescriptorCacheKey, PageFeatures] = OrderedDict()
        self._size_cache: Dict[DescriptorCacheKey, Tuple[int, int]] = {}
        self._cache_hits = 0
        self._cache_misses = 0
        # Retain attributes for any caller/test that inspects matcher.orb / matcher.bf.
        self.orb = cv2.ORB_create(nfeatures=1000)
        self.bf = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=False)

    def _get_thread_detectors(self):
        orb = getattr(self._thread_local, "orb", None)
        bf = getattr(self._thread_local, "bf", None)
        if orb is None or bf is None:
            orb = cv2.ORB_create(nfeatures=1000)
            bf = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=False)
            self._thread_local.orb = orb
            self._thread_local.bf = bf
        return orb, bf

    def clear_descriptor_cache(self) -> None:
        with self._cache_lock:
            self._descriptor_cache.clear()
            self._size_cache.clear()
            self._cache_hits = 0
            self._cache_misses = 0

    def cache_stats(self) -> Dict[str, int]:
        with self._cache_lock:
            return {
                "size": len(self._descriptor_cache),
                "max_entries": self._cache_max_entries,
                "hits": self._cache_hits,
                "misses": self._cache_misses,
            }

    def get_cached_features(self, cache_key: DescriptorCacheKey) -> PageFeatures | None:
        with self._cache_lock:
            entry = self._descriptor_cache.get(cache_key)
            if entry is not None:
                self._descriptor_cache.move_to_end(cache_key)
                self._cache_hits += 1
                return entry
            self._cache_misses += 1
            return None

    def get_cached_size(self, cache_key: DescriptorCacheKey) -> Tuple[int, int] | None:
        with self._cache_lock:
            return self._size_cache.get(cache_key)

    def _store_cached_features(
        self,
        cache_key: DescriptorCacheKey,
        features: PageFeatures,
        resized_size: Tuple[int, int] | None = None,
    ) -> None:
        with self._cache_lock:
            self._descriptor_cache[cache_key] = features
            if resized_size is not None:
                self._size_cache[cache_key] = resized_size
            self._descriptor_cache.move_to_end(cache_key)
            while len(self._descriptor_cache) > self._cache_max_entries:
                evicted_key, _ = self._descriptor_cache.popitem(last=False)
                self._size_cache.pop(evicted_key, None)

    def _extract_features_with_size(
        self, image_bytes: bytes
    ) -> Tuple[PageFeatures, Tuple[int, int]] | None:
        db_resized = _page_gray(image_bytes)
        if db_resized is None:
            return None

        target_h, target_w = db_resized.shape
        orb, _ = self._get_thread_detectors()
        kp_db, des_db = orb.detectAndCompute(db_resized, None)
        if des_db is None or len(kp_db) < 15:
            return None
        pts = np.array([kp.pt for kp in kp_db], dtype=np.float32)
        return PageFeatures(pts, np.ascontiguousarray(des_db), _print_marks(db_resized)), (target_w, target_h)

    def extract_features(self, image_bytes: bytes) -> PageFeatures | None:
        """Cache ORB descriptors and at most 12 KiB of additional stroke geometry."""
        extracted = self._extract_features_with_size(image_bytes)
        if extracted is None:
            return None
        return extracted[0]

    def compute_and_cache_features(
        self, cache_key: DescriptorCacheKey, image_bytes: bytes
    ) -> PageFeatures | None:
        extracted = self._extract_features_with_size(image_bytes)
        if extracted is None:
            return None
        features, resized_size = extracted
        self._store_cached_features(cache_key, features, resized_size)
        return features

    def check_framing(self, image_bytes: bytes) -> Dict[str, Any]:
        """
        Kiểm tra sách đã đặt đúng vào khung trung tâm chưa, đủ sáng và không bị mờ (rung tay).
        """
        invalid_response = {
            "framing_valid": False,
            "status_code": "INVALID_IMAGE",
            "message": "Không đọc được hình ảnh từ camera. Bé thử lại nhé!",
        }
        gray = _page_gray(image_bytes, framing=True)
        if gray is None:
            return invalid_response
        h, w = gray.shape

        # 1. Kiểm tra ánh sáng
        brightness = float(np.mean(gray))
        if brightness < 45.0:
            return {
                "framing_valid": False,
                "status_code": "TOO_DARK",
                "message": "Hơi tối rồi, bé bật thêm đèn hoặc đặt sách nơi sáng hơn nhé!",
            }

        # 2. Kiểm tra độ nét (chống rung tay khi đặt sách)
        blur_score = float(cv2.Laplacian(gray, cv2.CV_64F).var())
        if blur_score < 45.0:
            return {
                "framing_valid": False,
                "status_code": "TOO_BLURRY",
                "message": "Hình hơi mờ, bé giữ yên trang sách trong khung 1 giây nhé!",
            }

        # 3. Kiểm tra vùng khung đặt sách (ROI 70% ở trung tâm khung hình)
        roi_y1, roi_y2 = int(h * 0.15), int(h * 0.85)
        roi_x1, roi_x2 = int(w * 0.15), int(w * 0.85)
        roi = gray[roi_y1:roi_y2, roi_x1:roi_x2]
        if roi.size == 0:
            return invalid_response

        edges = cv2.Canny(roi, 50, 150)
        edge_density = float(np.count_nonzero(edges)) / float(roi.size)

        if edge_density < 0.012:
            return {
                "framing_valid": False,
                "status_code": "OUT_OF_FRAME",
                "message": "Chưa thấy trang sách trong khung. Bé đặt sách nằm gọn vào khung viền nhé!",
            }

        return {
            "framing_valid": True,
            "status_code": "FRAME_OK",
            "message": "Sách đã vào đúng khung! Đang nhận diện trang sách...",
        }

    def match_page(
        self, camera_bytes: bytes, candidate_pages: List[Dict[str, Any]]
    ) -> Dict[str, Any]:
        """
        Đối chiếu ảnh từ camera với tất cả các trang của cuốn sách đã chọn bằng ORB + Homography.
        Hỗ trợ sẵn `features` đã cache (tránh giải mã/tải lại ảnh) và giữ tương thích với `image_bytes`.
        """
        cam_resized = _page_gray(camera_bytes)
        if cam_resized is None:
            return {"matched": False, "confidence": 0.0}

        cam_rh, target_w = cam_resized.shape
        orb, bf = self._get_thread_detectors()
        kp_cam, des_cam = orb.detectAndCompute(cam_resized, None)

        if des_cam is None or len(kp_cam) < 15:
            return {"matched": False, "confidence": 0.0}

        cam_pts = np.array([kp.pt for kp in kp_cam], dtype=np.float32)

        best_page = None
        best_support = second_support = 0
        best_homography: np.ndarray | None = None
        best_db_size: Tuple[int, int] | None = None
        best_features: PageFeatures | None = None

        for page in candidate_pages:
            features = page.get("features")
            db_size = page.get("db_resized_size")
            cache_key = page.get("cache_key")
            valid_cache_key = isinstance(cache_key, tuple) and len(cache_key) == 2

            if features is None:
                if valid_cache_key:
                    features = self.get_cached_features(cache_key)
                    if db_size is None:
                        db_size = self.get_cached_size(cache_key)
                if features is None:
                    raw_bytes = page.get("image_bytes")
                    if not raw_bytes:
                        continue
                    extracted = self._extract_features_with_size(raw_bytes)
                    if extracted is not None:
                        features, db_size = extracted
                        if valid_cache_key:
                            self._store_cached_features(cache_key, features, db_size)
            elif db_size is None and valid_cache_key:
                db_size = self.get_cached_size(cache_key)

            if features is None:
                continue

            if not (
                isinstance(db_size, tuple)
                and len(db_size) == 2
                and isinstance(db_size[0], int) and 0 < db_size[0] <= 800
                and isinstance(db_size[1], int) and 0 < db_size[1] <= 1600
            ):
                # An evicted entry has no reliable coordinate system.
                continue

            pts_db, des_db = features
            if des_db is None or len(pts_db) < 15:
                continue

            matches = bf.knnMatch(des_cam, des_db, k=2)
            good_matches = []
            for pair in matches:
                if len(pair) == 2:
                    m, n = pair
                    if m.distance < 0.75 * n.distance:
                        good_matches.append(m)

            if len(good_matches) < 12:
                continue
            good_matches.sort(key=lambda m: m.distance)
            src_pts = cam_pts[[m.queryIdx for m in good_matches]].reshape(-1, 1, 2)
            dst_pts = pts_db[[m.trainIdx for m in good_matches]].reshape(-1, 1, 2)
            result = _page_support(src_pts, dst_pts, db_size)
            if result is None:
                continue
            support, homography = result
            if support > best_support:
                second_support, best_support = best_support, support
                best_page, best_homography, best_db_size = page, homography, db_size
                best_features = features
            else:
                second_support = max(second_support, support)

        # Never choose by cache or SQL order when two pages are plausible.
        if (best_page is not None and best_features is not None
                and best_homography is not None and best_db_size is not None
                and 5 * second_support < 4 * best_support
                and project_page_lines_to_camera(
                    best_homography, cam_size=(target_w, cam_rh), db_size=best_db_size, words=[],
                )["page_quad"] is not None
                and _covers_printed_bands(best_homography, (cam_pts, des_cam), best_features, best_db_size)
                and isinstance(best_features, PageFeatures)
                and not _conflicting_print(cam_resized, best_homography, best_features, best_db_size)):
            return {
                "matched": True,
                "confidence": min(1.0, round(best_support / 40.0, 2)),
                "page": best_page,
                "homography_cam_to_db": best_homography,
                "cam_resized_size": (target_w, cam_rh),
                "db_resized_size": best_db_size,
            }

        return {"matched": False, "confidence": 0.0}


def _signed_quad_area(pts: np.ndarray) -> float:
    """Signed shoelace area in image coordinates (clockwise (0,0)->(1,0)->(1,1)->(0,1) > 0)."""
    x = pts[:, 0]
    y = pts[:, 1]
    return 0.5 * float(np.sum(x * np.roll(y, -1) - np.roll(x, -1) * y))


def _project_norm_quad(
    h_inv: np.ndarray,
    corners: list[tuple[float, float]],
    *,
    min_coord: float,
    max_coord: float,
    min_area: float,
    max_area: float,
) -> list[tuple[float, float]] | None:
    homog = np.array([[c[0], c[1], 1.0] for c in corners], dtype=np.float64).T
    projected_h = h_inv @ homog
    denom = projected_h[2, :]
    if not np.all(np.isfinite(projected_h)) or np.any(denom <= 1e-4):
        return None

    pts = (projected_h[:2, :] / denom).T.astype(np.float64)
    if not np.all(np.isfinite(pts)):
        return None
    if np.any(pts < min_coord) or np.any(pts > max_coord):
        return None

    signed_area = _signed_quad_area(pts)
    if signed_area <= 0.0:
        return None

    quad_i32 = np.round(pts * 10000.0).astype(np.int32).reshape(-1, 1, 2)
    if not bool(cv2.isContourConvex(quad_i32)):
        return None

    area = float(cv2.contourArea(pts.astype(np.float32).reshape(-1, 1, 2)))
    if not (min_area <= area <= max_area):
        return None

    return [(round(float(px), 5), round(float(py), 5)) for px, py in pts]


def project_page_lines_to_camera(
    homography_cam_to_db: np.ndarray | None,
    *,
    cam_size: Tuple[int, int] | None,
    db_size: Tuple[int, int] | None,
    words: List[Dict[str, Any]],
) -> Dict[str, Any]:
    """Project verified page line boxes into normalized [0..1] camera space via H_norm^{-1}."""
    empty: Dict[str, Any] = {
        "homography_matrix": None,
        "page_quad": None,
        "spotlight_lines": [],
    }
    if (
        homography_cam_to_db is None
        or not isinstance(homography_cam_to_db, np.ndarray)
        or homography_cam_to_db.shape != (3, 3)
        or cam_size is None
        or db_size is None
    ):
        return empty

    cam_w, cam_h = int(cam_size[0]), int(cam_size[1])
    db_w, db_h = int(db_size[0]), int(db_size[1])
    if cam_w <= 0 or cam_h <= 0 or db_w <= 0 or db_h <= 0:
        return empty

    h_mat = homography_cam_to_db.astype(np.float64)
    if not np.all(np.isfinite(h_mat)):
        return empty

    s_cam = np.array(
        [[float(cam_w), 0.0, 0.0], [0.0, float(cam_h), 0.0], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    s_db_inv = np.array(
        [[1.0 / float(db_w), 0.0, 0.0], [0.0, 1.0 / float(db_h), 0.0], [0.0, 0.0, 1.0]],
        dtype=np.float64,
    )
    h_norm = s_db_inv @ h_mat @ s_cam
    if not np.all(np.isfinite(h_norm)) or abs(float(h_norm[2, 2])) <= 1e-8:
        return empty

    h_norm = h_norm / float(h_norm[2, 2])
    det_h = float(np.linalg.det(h_norm))
    if not np.isfinite(det_h) or det_h < 1e-4 or det_h > 1e4:
        return empty

    try:
        cond_h = float(np.linalg.cond(h_norm))
        if not np.isfinite(cond_h) or cond_h >= 1e5:
            return empty
        h_inv = np.linalg.inv(h_norm)
    except np.linalg.LinAlgError:
        return empty

    if not np.all(np.isfinite(h_inv)) or abs(float(h_inv[2, 2])) <= 1e-8:
        return empty
    h_inv = h_inv / float(h_inv[2, 2])

    page_quad = _project_norm_quad(
        h_inv,
        [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)],
        min_coord=-0.75,
        max_coord=1.75,
        min_area=1e-4,
        max_area=4.0,
    )
    if page_quad is None:
        return empty

    by_line: Dict[int, List[Dict[str, Any]]] = {}
    for w in words:
        line_idx = max(0, int(w.get("line_index", 0) or 0))
        by_line.setdefault(line_idx, []).append(w)

    spotlight_lines: List[Dict[str, Any]] = []
    for line_idx in sorted(by_line.keys()):
        line_words = sorted(
            by_line[line_idx], key=lambda item: int(item.get("word_index", 0) or 0)
        )
        xs0: List[float] = []
        ys0: List[float] = []
        xs1: List[float] = []
        ys1: List[float] = []
        tokens: List[str] = []
        for item in line_words:
            bbox = item.get("bbox")
            if not isinstance(bbox, (list, tuple)) or len(bbox) != 4:
                continue
            bx, by, bw, bh = (float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3]))
            if (
                not (np.isfinite(bx) and np.isfinite(by) and np.isfinite(bw) and np.isfinite(bh))
                or bw <= 0.0
                or bh <= 0.0
                or bx < -0.05
                or by < -0.05
                or bx + bw > 1.05
                or by + bh > 1.05
            ):
                continue
            xs0.append(max(0.0, min(1.0, bx)))
            ys0.append(max(0.0, min(1.0, by)))
            xs1.append(max(0.0, min(1.0, bx + bw)))
            ys1.append(max(0.0, min(1.0, by + bh)))
            tok = str(item.get("text") or "").strip()
            if tok:
                tokens.append(tok)

        if not xs0 or not tokens:
            continue
        x0, y0, x1, y1 = min(xs0), min(ys0), max(xs1), max(ys1)
        if x1 - x0 <= 1e-4 or y1 - y0 <= 1e-4:
            continue

        quad = _project_norm_quad(
            h_inv,
            [(x0, y0), (x1, y0), (x1, y1), (x0, y1)],
            min_coord=-0.5,
            max_coord=1.5,
            min_area=1e-6,
            max_area=1.0,
        )
        if quad is None:
            continue
        spotlight_lines.append(
            {
                "line_index": line_idx,
                "text": " ".join(tokens),
                "word_count": len(tokens),
                "points": quad,
            }
        )

    return {
        "homography_matrix": [round(float(v), 6) for v in h_inv.reshape(-1)],
        "page_quad": page_quad,
        "spotlight_lines": spotlight_lines,
    }


vision_page_matcher = ViReadPageMatcher()
