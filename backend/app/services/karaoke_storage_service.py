"""Private karaoke bucket adapter; never accepts legacy/external object URLs."""
from functools import lru_cache
import logging
import re
from threading import Lock
from urllib.parse import unquote, urlsplit

import httpx
from fastapi import HTTPException
from storage3 import SyncStorageClient

from app.database.config import SUPABASE_ADMIN_KEY, SUPABASE_URL, supabase_admin_headers
from app.diagnostic_logging import log_diagnostic

logger = logging.getLogger(__name__)
BUCKET = "viread-karaoke"
URL_TTL = 3600
_UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
_PATH = re.compile(rf"songs/({_UUID})/versions/{_UUID}/(?:audio/{_UUID}\.mp3|covers/{_UUID}\.webp)\Z")
_private_bucket_lock = Lock()


@lru_cache(maxsize=1)
def _private_bucket(url: str, key: str):
    # SDK Auth mặc định đưa cả khóa opaque vào Bearer. Storage dùng đúng header theo loại khóa.
    # Tái dùng connection pool và từ chối chuyển hướng request mang khóa quản trị.
    client = SyncStorageClient(
        url.rstrip("/") + "/storage/v1/", supabase_admin_headers(key),
        http_client=httpx.Client(timeout=30.0, follow_redirects=False),
    )
    return client.from_(BUCKET)


# Lớp truy cập kho karaoke; dùng đường dẫn object và chỉ cấp URL ký khi cần phát.
class KaraokeStorage:
    # Giới hạn đường dẫn theo song_id để không đọc/ghi object thuộc bài khác hoặc đi ra ngoài namespace.
    @staticmethod
    def validate_path(path, song_id):
        match = _PATH.fullmatch(path) if isinstance(path, str) else None
        if not match or match.group(1) != str(song_id):
            raise HTTPException(503, "Karaoke media reference is invalid")

    @staticmethod
    def _bucket():
        if not SUPABASE_URL or not SUPABASE_ADMIN_KEY:
            raise RuntimeError("Storage is not configured")
        # Coalesce concurrent first use so signing shares one connection pool.
        with _private_bucket_lock:
            return _private_bucket(SUPABASE_URL, SUPABASE_ADMIN_KEY)

    def upload(self, path, song_id, data, content_type):
        self.validate_path(path, song_id)
        try:
            self._bucket().upload(path, data, file_options={
                "content-type": content_type, "upsert": "false",
            })
        except Exception as exc:
            log_diagnostic(logger, logging.WARNING, event="karaoke_storage_upload_failed",
                           stage="storage_upload", exception=exc)
            raise HTTPException(503, "Karaoke media could not be saved") from None

    def verify(self, path, song_id, expected_size=None):
        self.validate_path(path, song_id)
        try:
            info = self._bucket().info(path)
            if not isinstance(info, dict) or not info:
                raise ValueError("Storage object unavailable")
            metadata = info.get("metadata", {})
            if not isinstance(metadata, dict):
                metadata = {}
            # The info endpoint uses top-level size; older Storage responses
            # expose the value under metadata. Both must be checked, not skipped.
            size = info.get("size", info.get("content_length", metadata.get("size")))
            if isinstance(size, bool) or size is None or int(size) < 1:
                raise ValueError("Missing Storage object size")
            if expected_size is not None and int(size) != expected_size:
                raise ValueError("Storage object size mismatch")
            mime = info.get("content_type") or info.get("contentType") or metadata.get("mimetype")
            expected_mime = "audio/mpeg" if path.endswith(".mp3") else "image/webp"
            if mime is not None and str(mime).split(";")[0].strip().lower() != expected_mime:
                raise ValueError("Storage content type mismatch")
        except Exception as exc:
            log_diagnostic(logger, logging.WARNING, event="karaoke_storage_verification_failed",
                           stage="storage_verify", exception=exc)
            raise HTTPException(503, "Karaoke media is unavailable") from None

    @staticmethod
    def _checked_link(result, path):
        signed = result.get("signedURL") or result.get("signedUrl") or result.get("signed_url")
        if not isinstance(signed, str) or not signed:
            raise ValueError("Missing signed URL")
        # Kho lưu trữ có thể trả đường dẫn tương đối. Ghép với địa chỉ đã cấu hình rồi đối
        # chiếu nguồn trước khi đưa liên kết cho trình phát.
        base = (SUPABASE_URL or "").rstrip("/")
        if signed.startswith("/storage/v1/"):
            signed = base + signed
        elif signed.startswith("/object/sign/"):
            signed = base + "/storage/v1" + signed
        url, origin = urlsplit(signed), urlsplit(base)
        if (url.scheme not in {"http", "https"} or url.scheme != origin.scheme
                or url.netloc != origin.netloc or url.username or url.password
                or unquote(url.path) != f"/storage/v1/object/sign/{BUCKET}/{path}"
                or not url.query or url.fragment):
            raise ValueError("Unexpected signed URL origin")
        return signed

    def sign_covers(self, pairs):
        """One Storage request per visible page, preserving order and never signing audio."""
        accepted = []
        for path, song_id in pairs:
            try:
                self.validate_path(path, song_id)
            except HTTPException:
                accepted.append(None)
            else:
                accepted.append(path if path.endswith(".webp") else None)
        paths = list(dict.fromkeys(path for path in accepted if path))
        links = {}
        if paths:
            try:
                results = self._bucket().create_signed_urls(paths, URL_TTL)
                for result in results:
                    if not isinstance(result, dict) or result.get("error"):
                        continue
                    path = result.get("path")
                    if path not in paths:
                        continue
                    try:
                        links[path] = self._checked_link(result, path)
                    except (ValueError, TypeError):
                        continue
            except Exception as exc:
                # Covers are optional. Do not repeat a failed batch once per song.
                log_diagnostic(logger, logging.WARNING, event="karaoke_cover_batch_failed",
                               stage="storage_sign", exception=exc)
        return [links.get(path) for path in accepted]

    # Ký URL có hạn sử dụng cho media đã được kiểm tra đường dẫn; không lưu URL này như dữ liệu lâu dài.
    def sign(self, path, song_id):
        self.validate_path(path, song_id)
        try:
            result = self._bucket().create_signed_url(path, URL_TTL)
            return self._checked_link(result, path)
        except Exception as exc:
            log_diagnostic(logger, logging.WARNING, event="karaoke_storage_sign_failed",
                           stage="storage_sign", exception=exc)
            raise HTTPException(503, "Karaoke media link is unavailable") from None

    def remove(self, path, song_id):
        self.validate_path(path, song_id)
        try:
            self._bucket().remove([path])
        except Exception:
            logger.warning("karaoke_orphan_cleanup_failed")

    def download(self, path, song_id, expected_size):
        """Only a bounded, trusted private object; never fetch a client URL."""
        from app.schemas.karaoke import MAX_AUDIO_BYTES
        if type(expected_size) is not int or not 1 <= expected_size <= MAX_AUDIO_BYTES:
            raise HTTPException(503, "Karaoke media size is invalid")
        self.verify(path, song_id, expected_size)
        try:
            # The SDK's download() buffers the whole response. Stream our own
            # validated signed URL so a corrupt upstream size cannot exhaust RAM.
            url = self.sign(path, song_id)
            chunks, size = [], 0
            with httpx.stream("GET", url, follow_redirects=False, timeout=30,
                              trust_env=False, headers={"Accept-Encoding": "identity"}) as response:
                response.raise_for_status()
                if response.headers.get("content-encoding", "identity") != "identity":
                    raise ValueError("Unexpected encoding")
                length = response.headers.get("content-length")
                if length is not None and int(length) != expected_size:
                    raise ValueError("Storage object changed")
                for block in response.iter_bytes(chunk_size=65536):
                    size += len(block)
                    if size > expected_size:
                        raise ValueError("Storage object exceeded its size")
                    chunks.append(block)
            if size != expected_size:
                raise ValueError("Storage object changed")
            return b"".join(chunks)
        except Exception:
            logger.warning("karaoke_storage_download_failed")
            raise HTTPException(503, "Karaoke media is unavailable") from None
