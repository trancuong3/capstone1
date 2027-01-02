"""Camera lookup must identify one page, never approve the captured photograph."""
from __future__ import annotations

import hashlib
from datetime import datetime, timezone
from io import BytesIO
import unittest
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import cv2
import numpy as np
from fastapi import HTTPException, UploadFile
from PIL import Image

from app.api.routes import reading
from app.services.vision_page_matcher import ViReadPageMatcher


def _sheet(seed: int | None, *, frame_only: bool = False) -> np.ndarray:
    paper = np.full((1120, 800), 246, np.uint8)
    cv2.rectangle(paper, (32, 40), (768, 1080), 40, 4)
    cv2.putText(paper, "VIREAD - LOP MOT", (65, 135), 0, 1.65, 25, 4)
    for x in range(85, 730, 38):
        cv2.circle(paper, (x, 195), 11, 30, 3)
    cv2.putText(paper, "CUNG EM DOC SACH", (79, 1020), 0, 1.45, 25, 3)
    if frame_only:
        return paper
    rng = np.random.default_rng(seed)
    for y in range(292, 880, 88):
        line = " ".join(rng.choice(["Nang", "May", "Hoa", "Sen", "Lan", "Hoc", "Mua", "Me"], size=6))
        cv2.putText(paper, line, (78, y), 0, 1.16, 26, 2, cv2.LINE_AA)
    return paper


def _photo(paper: np.ndarray, *, tilted: bool = False) -> bytes:
    if tilted:
        transform = cv2.getPerspectiveTransform(
            np.float32([[0, 0], [800, 0], [800, 1120], [0, 1120]]),
            np.float32([[52, 106], [754, 61], [777, 1021], [76, 1058]]),
        )
        paper = cv2.warpPerspective(paper, transform, (800, 1120), borderValue=197)
    ok, data = cv2.imencode(".jpg", paper, [cv2.IMWRITE_JPEG_QUALITY, 88])
    assert ok
    return data.tobytes()


def _columns(left: int, right: int) -> np.ndarray:
    paper = _sheet(None, frame_only=True)
    for x, seed in ((78, left), (423, right)):
        rng = np.random.default_rng(seed)
        for y in range(292, 880, 88):
            line = " ".join(rng.choice(["Nang", "May", "Hoa", "Sen", "Lan", "Hoc", "Mua", "Me"], size=3))
            cv2.putText(paper, line, (x, y), 0, 1.08, 26, 2, cv2.LINE_AA)
    return paper


class PageIdentityTests(unittest.TestCase):
    def setUp(self):
        self.matcher = ViReadPageMatcher()
        self.library = [
            {"id": seed, "image_bytes": _photo(_sheet(seed)), "cache_key": (str(seed), "rev-A")}
            for seed in [41, 42, 43]
        ]

    def test_find_print_inside_repeated_layout_in_either_order(self):
        photo = _photo(_sheet(42), tilted=True)
        for pages in (self.library, self.library[::-1]):
            match = self.matcher.match_page(photo, pages)
            self.assertTrue(match["matched"])
            self.assertEqual(match["page"]["id"], 42)

    def test_a_new_page_must_not_match_just_the_header_or_shared_words(self):
        for paper in (_sheet(None, frame_only=True), _sheet(44), _sheet(45)):
            for tilted in (False, True):
                with self.subTest(tilted=tilted):
                    result = self.matcher.match_page(_photo(paper, tilted=tilted), self.library)
                    self.assertFalse(result["matched"])
                    self.assertNotIn("page", result)

    def test_a_second_plausible_edition_is_never_a_first_wins_tie(self):
        photo = _photo(_sheet(41), tilted=True)
        twin = {**self.library[0], "id": 59, "cache_key": ("59", "rev-B")}
        for pages in ([self.library[0], twin], [twin, self.library[0]]):
            result = self.matcher.match_page(photo, pages)
            self.assertFalse(result["matched"])
            self.assertNotIn("homography_cam_to_db", result)

    def test_local_tone_disagreement_vetoes_even_a_single_cached_edition(self):
        # Draw a circumflex and detached tone stroke so the fixture needs
        # no platform font. The rest of the printed sheet is identical.
        def marked(direction: int) -> np.ndarray:
            paper = _sheet(41)
            cv2.polylines(paper, [np.int32([[202, 435], [207, 431], [212, 435]])], False, 20, 2)
            if direction:
                cv2.line(paper, (210 - 3 * direction, 421), (210 + 3 * direction, 426), 20, 2)
            return paper

        for original, other in ((1, -1), (1, 0), (0, 1)):
            self.matcher.clear_descriptor_cache()
            key = ("41", str(original))
            source = _photo(marked(original))
            for tilted in (False, True):
                with self.subTest(original=original, other=other, tilted=tilted):
                    candidate = {"cache_key": key}
                    if not tilted:
                        candidate["image_bytes"] = source
                    shot = _photo(marked(other), tilted=tilted)
                    self.assertFalse(self.matcher.match_page(shot, [candidate])["matched"])
                    same = _photo(marked(original), tilted=tilted)
                    self.assertTrue(self.matcher.match_page(same, [candidate])["matched"])

    def test_unchanged_rows_cannot_hide_a_replaced_paragraph(self):
        for tilted in (False, True):
            paper = _sheet(41)
            paper[395:675] = _sheet(87)[395:675]
            with self.subTest(tilted=tilted):
                result = self.matcher.match_page(_photo(paper, tilted=tilted), self.library)
                self.assertFalse(result["matched"])

    def test_cache_eviction_cannot_substitute_guessed_page_geometry(self):
        photo = _photo(_sheet(41))
        key = ("41", "rev-A")
        features = self.matcher.compute_and_cache_features(key, photo)
        self.matcher.clear_descriptor_cache()
        result = self.matcher.match_page(photo, [{"cache_key": key, "features": features}])
        self.assertFalse(result["matched"])

    def test_identical_left_column_cannot_hide_different_print_on_the_right(self):
        paper = _sheet(41)
        paper[240:900, 360:750] = _sheet(87)[240:900, 360:750]
        columns = [{"id": 99, "image_bytes": _photo(_columns(41, 87))}]
        for tilted in (False, True):
            for source, candidates, expected in (
                (paper, self.library, False),
                (_columns(41, 87), columns, True),
                (_columns(41, 88), columns, False),
                (_columns(41, 89), columns, False),
                (_columns(42, 87), columns, False),
            ):
                with self.subTest(tilted=tilted, expected=expected):
                    result = self.matcher.match_page(_photo(source, tilted=tilted), candidates)
                    self.assertEqual(result["matched"], expected)

    def test_narrow_frames_do_not_allocate_large_matcher_surfaces(self):
        raw = _photo(np.full((12000, 48), 173, np.uint8))
        with patch.object(cv2, "resize", side_effect=AssertionError("oversize resize")):
            self.assertIsNone(self.matcher.extract_features(raw))
            self.assertFalse(self.matcher.match_page(raw, self.library)["matched"])
            self.assertFalse(self.matcher.check_framing(raw)["framing_valid"])

    def test_large_frames_use_bounded_grayscale_for_framing_and_matching(self):
        raw = _photo(cv2.resize(_sheet(41), (1200, 3400)))
        with patch.object(cv2, "Laplacian", wraps=cv2.Laplacian) as sharpness:
            self.matcher.check_framing(raw)
            pixels = sharpness.call_args.args[0]
            self.assertLessEqual(pixels.shape[0], 1600)
            self.assertLessEqual(pixels.shape[1], 800)
        extracted = self.matcher._extract_features_with_size(raw)
        self.assertIsNotNone(extracted)
        width, height = extracted[1]
        self.assertEqual(height, 1600)
        self.assertAlmostEqual(width / height, 1200 / 3400, delta=0.001)
        result = self.matcher.match_page(raw, [{"image_bytes": raw}])
        self.assertTrue(result["matched"])
        self.assertEqual(result["cam_resized_size"], result["db_resized_size"])


class CameraLookupTests(unittest.IsolatedAsyncioTestCase):
    async def test_a_near_duplicate_cannot_be_reused_even_if_the_locator_is_certain(self):
        paper = _sheet(41)
        source = _photo(paper)
        cv2.circle(paper, (200, 438), 2, 22, -1)
        camera = _photo(paper)
        row = reading._CameraCandidatePage(
            uuid4(), uuid4(), 1, "books/page.jpg", uuid4(), hashlib.sha256(source).hexdigest(),
        )
        with patch.object(reading, "_fetch_stored_page_bytes", AsyncMock(return_value=source)) as fetch:
            result = await reading._match_camera_candidates(camera, [(row, reading._CameraCandidateBook("CATALOG"))])
        self.assertFalse(result["matched"])
        self.assertNotIn("page", result)
        fetch.assert_not_awaited()

    async def test_one_clear_camera_upload_uses_the_ordinary_review_queue_with_its_scope(self):
        actor, child, key = uuid4(), uuid4(), uuid4()
        raw = _photo(_sheet(42))
        for book in (None, uuid4()):
            db = MagicMock()
            db.scalar = AsyncMock(return_value="parent")
            db.rollback = AsyncMock()
            db.execute = AsyncMock(side_effect=AssertionError("Do not search similar pages"))
            now = datetime.now(timezone.utc)
            job = reading.LocalOcrPageScanJobRead(
                job_id=uuid4(), child_id=child, book_id=book, status="QUEUED",
                worker_online=True, created_at=now, updated_at=now,
            )
            async def enqueue(owner, file, **kwargs):
                self.assertEqual(owner, actor)
                self.assertEqual(await file.read(), raw)
                self.assertEqual(kwargs["idempotency_key"], key)
                self.assertEqual(kwargs["child_id"], child)
                self.assertEqual(kwargs["book_id"], book)
                return job

            endpoint = reading.match_book_page_from_camera if book else reading.match_page_global_from_camera
            for framed in (False, True):
                with self.subTest(book=book, framed=framed):
                    file = UploadFile(file=BytesIO(raw), filename="page.jpg")
                    with (
                        patch.object(reading.vision_page_matcher, "check_framing", return_value={
                            "framing_valid": framed, "status_code": "FRAME_OK" if framed else "TOO_DARK",
                            "message": "Image quality",
                        }),
                        patch.object(reading.LocalOcrScanService, "enqueue_scan_page_job", side_effect=enqueue) as submit,
                    ):
                        result = await endpoint(
                            file=file, actor_id=actor, child_id=child, idempotency_key=key,
                            db=db, _rate_limited=None, **({"book_id": book} if book else {}),
                        )
                    self.assertTrue(file.file.closed)
                    self.assertFalse(result.matched)
                    self.assertIsNone(result.matched_page)
                    self.assertIsNone(result.review_status)
                    if framed:
                        submit.assert_awaited_once()
                        self.assertEqual(result.status_code, "SCAN_SUBMITTED")
                        self.assertEqual(result.scan_job, job)
                    else:
                        submit.assert_not_awaited()
                        self.assertEqual(result.status_code, "TOO_DARK")
                        self.assertIsNone(result.scan_job)

    async def test_reject_extreme_aspect_before_pixel_decode(self):
        raw = _photo(np.full((12000, 48), 173, np.uint8))
        upload = UploadFile(file=BytesIO(raw), filename="strip.jpg")
        with patch("app.services.source_image.require_opaque") as pixels:
            with self.assertRaises(HTTPException) as failure:
                await reading._read_and_validate_camera_frame(upload)
            self.assertEqual(failure.exception.status_code, 422)
            pixels.assert_not_called()
        self.assertTrue(upload.file.closed)

    async def test_exclude_hidden_pixels_and_additional_frames_before_lookup(self):
        clean = Image.new("RGBA", (80, 120), (245, 245, 245, 255))
        masked = clean.copy()
        masked.putpixel((32, 70), (10, 20, 30, 254))
        for image, kwargs in (
            (masked, {}),
            (clean, {"save_all": True, "append_images": [Image.new("RGBA", clean.size, "red")]}),
        ):
            with self.subTest(animated=bool(kwargs)):
                buf = BytesIO()
                image.save(buf, "PNG", **kwargs)
                upload = UploadFile(file=BytesIO(buf.getvalue()), filename="page.png")
                with self.assertRaises(HTTPException) as failure:
                    await reading._read_and_validate_camera_frame(upload)
                self.assertEqual(failure.exception.status_code, 422)
                self.assertTrue(upload.file.closed)

    async def test_byte_identical_source_loads_only_its_authorized_candidate(self):
        raw = _photo(_sheet(42))
        digest = hashlib.sha256(raw).hexdigest()
        book = reading._CameraCandidateBook("CATALOG")
        def entry(index, sha):
            page = reading._CameraCandidatePage(
                uuid4(), uuid4(), index, f"books/{index}.jpg", uuid4(), sha,
            )
            return (page, book)

        rows = [entry(i, str(i).zfill(64)) for i in range(1, 60)]
        exact = entry(60, digest)
        loader = AsyncMock(return_value=raw)
        with (
            patch.object(reading, "_fetch_stored_page_bytes", loader),
            patch.object(reading, "vision_page_matcher", ViReadPageMatcher()),
        ):
            result = await reading._match_camera_candidates(raw, [*rows, exact])
            self.assertTrue(result["matched"])
            self.assertIs(result["page"]["page_orm"], exact[0])
            loader.assert_awaited_once_with("books/60.jpg", bucket_name=None)
            # No arbitrary edition if the very same page belongs to two books.
            held = await reading._match_camera_candidates(raw, [exact, entry(61, digest)])
            self.assertFalse(held["matched"])
            self.assertNotIn("page", held)
            self.assertEqual(loader.await_count, 1)
            # A changed object must not fall back to visually similar pages.
            loader.return_value = _photo(_sheet(52))
            with self.assertRaises(HTTPException) as unavailable:
                await reading._match_camera_candidates(raw, [*rows, entry(62, digest)])
            self.assertEqual(unavailable.exception.status_code, 503)
            self.assertEqual(loader.await_count, 2)
