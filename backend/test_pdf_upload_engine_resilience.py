"""Native PDF engine upload regressions; no external services or real books."""
from __future__ import annotations

import builtins
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import patch

import pymupdf
import pypdfium2
from fastapi import HTTPException
from PIL import Image, ImageChops

from app.services import document_rasterizer_service as rasterizer


def _pdf_bytes(*, password=None, pages=2):
    with pymupdf.open() as doc:
        for idx in range(pages):
            page = doc.new_page(width=180, height=240)
            page.insert_text((15, 45), f"Synthetic page {idx + 1}", fontsize=16)
        if password:
            return doc.tobytes(encryption=pymupdf.PDF_ENCRYPT_AES_256,
                               user_pw=password, owner_pw=password + "-owner")
        return doc.tobytes()


def _render(raw):
    with rasterizer.iter_rasterized_document_pages(
        filename="fixture.pdf", content_type="application/pdf", data=raw,
    ) as (_name, fmt, _sha, pages):
        assert fmt == "PDF"
        return list(pages)


class PdfUploadEngineResilienceTests(unittest.TestCase):
    def test_distinct_pdfium_documents_never_enter_native_engine_simultaneously(self):
        # Simulate independent native calls without risking a crash in the red
        # baseline. Hold the first render while a second upload enters.
        entered = threading.Event()
        release = threading.Event()
        second_started = threading.Event()
        concurrent = threading.Event()
        mutex = threading.Lock()
        active = 0
        first = True
        closes = []

        def native_call(callback):
            nonlocal active
            with mutex:
                active += 1
                if active > 1:
                    concurrent.set()
            try:
                return callback()
            finally:
                with mutex:
                    active -= 1

        class Bitmap:
            def to_pil(self):
                return native_call(lambda: Image.new("RGB", (60, 60), (220, 230, 240)))
            def close(self):
                native_call(lambda: None)

        class Page:
            def get_size(self):
                return native_call(lambda: (60.0, 60.0))
            def close(self):
                native_call(lambda: None)
            def render(self, *, scale):
                def work():
                    nonlocal first
                    with mutex:
                        is_first = first
                        first = False
                    if is_first:
                        entered.set()
                        if not release.wait(5):
                            raise AssertionError("first render not released")
                    return Bitmap()
                return native_call(work)

        class Document:
            def __init__(self, _data):
                native_call(lambda: None)
            def __len__(self):
                return native_call(lambda: 2)
            def __getitem__(self, _idx):
                return native_call(Page)
            def close(self):
                native_call(lambda: closes.append(1))

        def consume(second=False):
            if second:
                second_started.set()
            return rasterizer._rasterize_pdf_with_pypdfium2(b"%PDF-1.4")

        with patch.dict("sys.modules", {"pypdfium2": SimpleNamespace(PdfDocument=Document)}):
            with ThreadPoolExecutor(max_workers=2) as pool:
                one = pool.submit(consume)
                try:
                    self.assertTrue(entered.wait(3))
                    two = pool.submit(consume, True)
                    self.assertTrue(second_started.wait(3))
                    # A correct implementation waits on the native mutex,
                    # not on a storage/network wait or the entire document.
                    concurrent.wait(0.3)
                finally:
                    release.set()
                self.assertEqual(len(one.result(timeout=5)), 2)
                self.assertEqual(len(two.result(timeout=5)), 2)
        self.assertFalse(concurrent.is_set(), "PDFium operations overlapped")
        self.assertEqual(len(closes), 2)

    def test_concurrent_real_multipage_uploads_equal_sequential_rendering_and_close(self):
        # Two distinct PDFs are created before the threads run. Do not hold
        # any native-engine mutex during the caller's simulated storage wait
        # between pages, and permit early close while other uploads run.
        first, second = _pdf_bytes(pages=2), _pdf_bytes(pages=3)
        expected_first = _render(first)
        expected_second = _render(second)
        with ThreadPoolExecutor(max_workers=2) as pool:
            with rasterizer.iter_rasterized_document_pages(
                filename="first.pdf", content_type="application/pdf", data=first,
            ) as (_name, _fmt, _sha, stream):
                self.assertEqual(next(stream), expected_first[0])
                # Simulated network storage of the first page is incomplete;
                # a second whole document must still make progress.
                other = pool.submit(_render, second)
                self.assertEqual(other.result(timeout=10), expected_second)
            # Repeated concurrent uploads (including cross-thread closes)
            # must preserve page order and exactly the same output bytes.
            jobs = [pool.submit(_render, raw) for raw in (first, second, first, second)]
            for index, job in enumerate(jobs):
                self.assertEqual(job.result(timeout=15),
                                 expected_first if index % 2 == 0 else expected_second)

    def test_native_library_load_error_uses_already_supported_engine(self):
        raw = _pdf_bytes()
        original_import = builtins.__import__
        def unavailable(name, *args, **kwargs):
            if name == "pypdfium2":
                raise OSError("synthetic missing native DLL")
            return original_import(name, *args, **kwargs)

        with patch("builtins.__import__", side_effect=unavailable):
            pages = _render(raw)
        self.assertEqual([p.source_page for p in pages], [1, 2])
        for page in pages:
            with Image.open(BytesIO(page.image_bytes)) as decoded:
                self.assertGreater(decoded.width, 0)
                self.assertIsNotNone(ImageChops.difference(
                    decoded.convert("RGB"), Image.new("RGB", decoded.size, "white"),
                ).getbbox())

    def test_native_page_failure_is_an_actionable_safe_error_without_fallback(self):
        raw = _pdf_bytes()
        with (
            patch.object(pypdfium2.PdfPage, "render", side_effect=pypdfium2.PdfiumError("synthetic internal detail")),
            patch.object(rasterizer, "_iter_pdf_with_pymupdf") as fallback,
        ):
            with self.assertRaises(HTTPException) as ctx:
                _render(raw)
        self.assertEqual(ctx.exception.status_code, 422)
        self.assertEqual(ctx.exception.detail, "The uploaded document is empty or corrupted")
        fallback.assert_not_called()

    def test_encrypted_and_corrupt_pdf_are_never_retried_with_a_different_engine(self):
        raw = _pdf_bytes(password="fixture-only")
        with patch.object(rasterizer, "_iter_pdf_with_pymupdf") as fallback:
            for data, detail in (
                (raw, "Password-protected PDF files are not supported"),
                (b"%PDF-1.4\ncorrupt file contents", "The uploaded document is empty or corrupted"),
            ):
                with self.subTest(detail=detail):
                    with self.assertRaises(HTTPException) as ctx:
                        _render(data)
                    self.assertEqual(ctx.exception.status_code, 422)
                    self.assertEqual(ctx.exception.detail, detail)
        fallback.assert_not_called()

    def test_both_engines_unavailable_is_503_not_an_internal_exception(self):
        raw = _pdf_bytes()
        original_import = builtins.__import__
        def unavailable(name, *args, **kwargs):
            if name in {"pypdfium2", "pymupdf"}:
                raise OSError("synthetic missing native DLL")
            return original_import(name, *args, **kwargs)
        with patch("builtins.__import__", side_effect=unavailable):
            with self.assertRaises(HTTPException) as ctx:
                _render(raw)
        self.assertEqual(ctx.exception.status_code, 503)
        self.assertEqual(ctx.exception.detail, "PDF rendering engine is not available on the server")


class MultipartAdminUploadFixtures(unittest.TestCase):
    """The actual FastAPI multipart route and rasterizer; only DB/storage are fixtures."""

    def setUp(self):
        from uuid import uuid4
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from app.api.deps import get_current_parent_id, get_db
        from app.api.routes.admin_ocr import router
        from app.models import Book
        from app.services.admin_ocr_service import AdminOcrService
        from unittest.mock import AsyncMock
        from test_ocr_inference_jobs import FakeAsyncSession, InMemoryDbState

        self.state = InMemoryDbState()
        self.actor = uuid4()
        self.book_id = uuid4()
        self.state.roles[self.actor] = "admin"
        self.db = FakeAsyncSession(self.state)
        book = Book(Id=self.book_id, Name="Synthetic", Title="Synthetic",
                    MinGrade=1, MaxGrade=3, LifecycleStatus="ACTIVE",
                    VisibilityScope="CATALOG", IsDeleted=False, CreatedBy=self.actor)
        self.state.tables[Book].append(book)
        self.service = AdminOcrService(self.db)
        self.service.repo.role = AsyncMock(side_effect=lambda actor: self.state.roles.get(actor))
        self.service.repo.book = AsyncMock(return_value=book)
        from app.models import BookPage
        self.service.repo.next_active_page_number = AsyncMock(
            side_effect=lambda *_: len(self.state.tables.get(BookPage, []))+1,
        )
        self.app = FastAPI()
        self.app.include_router(router, prefix="/books")
        self.app.dependency_overrides[get_current_parent_id] = lambda: self.actor
        self.app.dependency_overrides[get_db] = lambda: self.db
        self.client = TestClient(self.app)
        self.addCleanup(self.client.close)
        patchers = [
            patch("app.api.routes.admin_ocr.AdminOcrService", return_value=self.service),
            patch("app.services.admin_ocr_service.upload_object"),
            patch("app.services.ocr_inference_job_service.storage_service.create_signed_image_url",
                  return_value="https://signed.example/mock-source.png"),
            patch("app.services.remote_ocr_wakeup.is_remote_worker_wakeup_configured", return_value=False),
            patch("app.services.remote_ocr_wakeup.schedule_post_commit_ocr_wakeup", return_value=None),
        ]
        self.storage = None
        for index, patcher in enumerate(patchers):
            result = patcher.start()
            self.addCleanup(patcher.stop)
            if index == 1:
                self.storage = result

    def _post(self, file_name, data, mime, *, document=False, upload_id=None):
        from uuid import uuid4
        collection = "documents" if document else "pages"
        field = "document" if document else "image"
        return self.client.post(
            f"/books/admin/catalog/{self.book_id}/{collection}/jobs",
            files={field: (file_name, data, mime)},
            data={"upload_id": str(upload_id or uuid4())},
        )

    @staticmethod
    def _image(fmt):
        from PIL import ImageDraw
        buf = BytesIO()
        with Image.new("RGB", (140, 200), "white") as image:
            ImageDraw.Draw(image).text((10, 20), "Test page", fill="black")
            image.save(buf, format=fmt)
        return buf.getvalue()

    def test_generic_and_known_aliases_for_real_page_images_are_accepted(self):
        cases = [
            ("page.jpg", "JPEG", "application/octet-stream"),
            ("page.png", "PNG", "binary/octet-stream"),
            ("page.webp", "WEBP", "application/octet-stream"),
            ("page.jpeg", "JPEG", "image/jpg"),
            ("page.jpg", "JPEG", "image/pjpeg"),
            ("page.png", "PNG", "image/x-png"),
        ]
        for name, fmt, mime in cases:
            with self.subTest(name=name, mime=mime):
                response = self._post(name, self._image(fmt), mime)
                self.assertEqual(response.status_code, 202, response.json())
                self.assertEqual(response.json()["status"], "QUEUED")
        self.assertEqual(self.storage.call_count, len(cases))
        self.assertEqual(
            [call.args[2] for call in self.storage.call_args_list],
            ["image/jpeg", "image/png", "image/webp", "image/jpeg", "image/jpeg", "image/png"],
        )

    def test_image_mismatch_and_generic_spoof_still_rejected_before_storage(self):
        for name, raw, mime in [
            ("page.jpg", self._image("PNG"), "application/octet-stream"),
            ("page.png", self._image("PNG"), "image/jpg"),
            ("page.jpg", self._image("JPEG"), "image/x-png"),
            ("page.png", b"not image content", "application/octet-stream"),
            ("page.svg", self._image("PNG"), "application/octet-stream"),
            ("page.png", self._image("PNG"), "text/plain"),
        ]:
            with self.subTest(name=name, mime=mime):
                response = self._post(name, raw, mime)
                self.assertIn(response.status_code, (415, 422), response.json())
        self.storage.assert_not_called()

    def test_all_document_formats_queue_and_pdf_retry_is_idempotent(self):
        from uuid import uuid4
        from test_ocr_pipeline_hardening import _make_multipage_docx_bytes
        from test_document_rasterizer_and_upload import _make_tiff_bytes
        pdf = _pdf_bytes()
        upload_id = uuid4()
        docs = [
            ("story.PDF", pdf, "application/x-pdf", 2, upload_id),
            ("story.docx", _make_multipage_docx_bytes(1),
             "application/vnd.openxmlformats-officedocument.wordprocessingml.document", 1, None),
            ("page.bmp", self._image("BMP"), "image/x-ms-bmp", 1, None),
            ("pages.tiff", _make_tiff_bytes(2), "application/octet-stream", 2, None),
        ]
        pdf_jobs = None
        for name, raw, mime, expected, identity in docs:
            with self.subTest(name=name):
                response = self._post(name, raw, mime, document=True, upload_id=identity)
                self.assertEqual(response.status_code, 202, response.json())
                result = response.json()
                self.assertEqual(result["total_source_pages"], expected)
                self.assertEqual(result["queued_count"], expected)
                if identity:
                    pdf_jobs = result["job_ids"]
        self.assertEqual(self.storage.call_count, 6)
        retry = self._post("story.PDF", pdf, "application/pdf", document=True, upload_id=upload_id)
        self.assertEqual(retry.status_code, 202, retry.json())
        self.assertEqual(retry.json()["job_ids"], pdf_jobs)
        self.assertEqual(self.storage.call_count, 6)

    def test_shared_document_image_alias_still_requires_matching_magic(self):
        accepted = self._post("page.png", self._image("PNG"), "image/x-png", document=True)
        self.assertEqual(accepted.status_code, 202, accepted.json())
        self.assertEqual(accepted.json()["source_format"], "PNG")
        self.assertEqual(accepted.json()["queued_count"], 1)
        mismatch = self._post("page.png", self._image("JPEG"), "image/x-png", document=True)
        self.assertEqual(mismatch.status_code, 415, mismatch.json())
        self.assertEqual(self.storage.call_count, 1)

    def test_invalid_pdf_and_oversize_rejected_without_any_page_writes(self):
        for name, raw, mime, code in [
            ("story.pdf", b"%PDF-1.4\nbroken", "application/pdf", 422),
            ("story.pdf", _pdf_bytes(password="fixture-only"), "application/pdf", 422),
            ("story.pdf", _pdf_bytes(pages=31), "application/pdf", 422),
            ("story.pdf", self._image("PNG"), "application/pdf", 415),
            ("story.pdf", b"", "application/pdf", 422),
        ]:
            with self.subTest(code=code, size=len(raw)):
                response = self._post(name, raw, mime, document=True)
                self.assertEqual(response.status_code, code, response.json())
        # Exercise stream limit without allocating or transmitting 50 MB:
        # patch the route's bound to a small fixture-size equivalent.
        with patch("app.services.admin_ocr_service.MAX_DOCUMENT_BYTES", 32):
            response = self._post("story.pdf", _pdf_bytes(), "application/pdf", document=True)
        self.assertEqual(response.status_code, 413, response.json())
        self.storage.assert_not_called()


class UploadSpoolCancellationTests(unittest.IsolatedAsyncioTestCase):
    async def test_cancelled_upload_closes_spooled_source(self):
        import asyncio
        import tempfile
        from unittest.mock import AsyncMock

        spool = tempfile.SpooledTemporaryFile(max_size=2, mode="w+b")
        self.addCleanup(spool.close)
        upload = SimpleNamespace(
            filename="page.pdf",
            content_type="application/pdf",
            read=AsyncMock(side_effect=[b"%PDF-1.4", asyncio.CancelledError()]),
        )
        with patch.object(rasterizer.tempfile, "SpooledTemporaryFile", return_value=spool):
            with self.assertRaises(asyncio.CancelledError):
                await rasterizer.spool_upload_file(upload)
        self.assertTrue(spool.closed)


class QuickScanFormatFixtures(unittest.TestCase):
    def setUp(self):
        # Reuse the existing isolated FastAPI scan fixture without inheriting
        # and running its entire suite a second time. OCR/review are synthetic.
        from tests.test_local_ocr_contract import LocalOcrContractTests
        LocalOcrContractTests.setUp(self)

    def tearDown(self):
        from tests.test_local_ocr_contract import LocalOcrContractTests
        LocalOcrContractTests.tearDown(self)

    def test_quick_photo_scan_accepts_supported_images_and_rejects_pdf_before_ocr(self):
        from tests.test_local_ocr_contract import _sample_ocr_output

        with patch(
            "app.services.local_ocr_scan_service.extract_text_and_boxes",
            return_value=_sample_ocr_output("Bé đọc trang sách thử."),
        ) as ocr:
            for index, (fmt, suffix, mime) in enumerate([
                ("JPEG", "jpg", "application/octet-stream"),
                ("PNG", "png", "image/x-png"),
                ("WEBP", "webp", "image/webp"),
            ]):
                buf = BytesIO()
                with Image.new("RGB", (320, 180), (220-index*20, 230, 240)) as image:
                    image.save(buf, format=fmt)
                response = self.client.post(
                    "/reading/scan-page-ocr",
                    files={"file": (f"page.{suffix}", buf.getvalue(), mime)},
                )
                self.assertEqual(response.status_code, 200, response.json())
                self.assertEqual(response.json()["review_status"], "APPROVED")
            accepted = ocr.call_count
            self.assertEqual(accepted, 3)
            pdf = self.client.post(
                "/reading/scan-page-ocr",
                files={"file": ("pages.pdf", _pdf_bytes(), "application/pdf")},
            )
            self.assertIn(pdf.status_code, (415, 422), pdf.json())
            self.assertEqual(ocr.call_count, accepted)
