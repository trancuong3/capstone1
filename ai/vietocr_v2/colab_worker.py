from __future__ import annotations

"""Colab worker for queued ViRead VietOCR jobs.

Use ``run_next_job_once`` from an interactive Colab Free session. The persistent
polling entrypoint is retained for explicitly managed runtimes only.
"""

import concurrent.futures
import gc
import hashlib
import io
import json
import logging
import os
import shutil
import subprocess
import tarfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

import requests
from requests.adapters import HTTPAdapter

from .artifact_store import assemble_shards
from .colab_state_store import LocalDriveJobStateStore, RemoteBackendJobStateStore
from .contracts import (
    ORIGINAL_CHECKPOINT_SHA256, canonical_sha256, sha256_file, training_row_from_sample,
    verified_external_annotations, write_jsonl,
)

logger = logging.getLogger("viread.vietocr.colab_worker")
API_PREFIX = "/books/admin/viread-training/worker"


def verify_worker_source_lock(config: dict[str, Any]) -> None:
    """Fail closed unless this checkout matches the job's trainer/dependency pins."""
    expected_files = {
        "trainer_sha256": Path(__file__).with_name("train.py"),
        "requirements_sha256": Path(__file__).with_name("requirements.txt"),
        "colab_requirements_sha256": Path(__file__).with_name("requirements-colab.txt"),
    }
    mismatches: list[str] = []
    for key, path in expected_files.items():
        expected = config.get(key)
        actual = sha256_file(path) if path.is_file() else "MISSING"
        if not isinstance(expected, str) or actual != expected:
            exp_short = expected[:12] if isinstance(expected, str) else repr(expected)
            mismatches.append(f"{key}(expected={exp_short},actual={actual[:12]})")
    if mismatches:
        raise ValueError(
            f"WORKER_CODE_OR_DEPENDENCY_LOCK_MISMATCH: "
            f"commit={_current_repo_commit()[:12]} {'; '.join(mismatches)}"
        )


def _current_repo_commit() -> str:
    try:
        output = subprocess.check_output(
            ["git", "-C", str(Path(__file__).resolve().parents[2]), "rev-parse", "HEAD"],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=5,
        ).strip().lower()
        if len(output) == 40 and all(ch in "0123456789abcdef" for ch in output):
            return output
    except Exception:
        pass
    return "local-unpinned"


def build_local_drive_state_store_factory(
    resume_root: str | Path,
    *,
    repository_commit: str | None = None,
) -> Callable[[dict[str, Any], Path], LocalDriveJobStateStore]:
    """Create a zero-cost mounted Google Drive state store factory for Colab Free."""
    root = Path(resume_root)
    commit_sha = repository_commit or _current_repo_commit()

    def _factory(job: dict[str, Any], run_dir: Path) -> LocalDriveJobStateStore:
        identity = {
            "training_job_id": str(job["id"]),
            "profile": str(job["profile"]),
            "dataset_manifest_sha256": str(job["manifest_sha256"]),
            "parent_checkpoint_sha256": str(job["parent_checkpoint_sha256"]),
            "config_sha256": str(job["config_sha256"]),
            "repository_commit": commit_sha,
            "locked_test_manifest_sha256": str(job.get("locked_test_manifest_sha256") or "unregistered"),
            "locked_test_version_id": str(job.get("locked_test_version_id") or "unregistered"),
        }
        return LocalDriveJobStateStore(root, identity, run_dir)

    return _factory


def build_remote_backend_state_store_factory(
    worker: Any,
    *,
    repository_commit: str | None = None,
) -> Callable[[dict[str, Any], Path], RemoteBackendJobStateStore]:
    """Create a cross-account resume state store proxied into the owner's Drive via ViRead backend."""
    commit_sha = repository_commit or _current_repo_commit()

    def _factory(job: dict[str, Any], run_dir: Path) -> RemoteBackendJobStateStore:
        identity = {
            "training_job_id": str(job["id"]),
            "profile": str(job["profile"]),
            "dataset_manifest_sha256": str(job["manifest_sha256"]),
            "parent_checkpoint_sha256": str(job["parent_checkpoint_sha256"]),
            "config_sha256": str(job["config_sha256"]),
            "repository_commit": commit_sha,
            "locked_test_manifest_sha256": str(job.get("locked_test_manifest_sha256") or "unregistered"),
            "locked_test_version_id": str(job.get("locked_test_version_id") or "unregistered"),
        }
        return RemoteBackendJobStateStore(worker, identity, run_dir, api_prefix=API_PREFIX)

    return _factory


class ColabWorker:
    ARTIFACT_FETCH_MAX_ATTEMPTS = 7
    ARTIFACT_FETCH_RETRY_BASE_SECONDS = 1.5
    ARTIFACT_DOWNLOAD_WORKERS = 2
    API_CALL_MAX_ATTEMPTS = 6
    API_CALL_RETRY_BASE_SECONDS = 2.0
    RETRYABLE_HTTP_STATUSES = frozenset({
        408, 429,
        500, 502, 503, 504,
        520, 521, 522, 523, 524, 525, 526, 527, 530,
    })

    @classmethod
    def _is_retryable_http_status(cls, status_code: int | None) -> bool:
        if status_code is None:
            return True
        return status_code in cls.RETRYABLE_HTTP_STATUSES or 500 <= int(status_code) < 600

    def __init__(
        self,
        api_base: str,
        token: str,
        work_root: str | Path,
        *,
        poll_seconds: int = 30,
        state_store_factory: Callable[[dict[str, Any], Path], Any] | None = None,
        drive_root: str | Path | None = None,
        resume_root: str | Path | None = None,
        use_remote_resume_store: bool = False,
    ):
        if not api_base.startswith(("https://", "http://localhost", "http://127.0.0.1")):
            raise ValueError("VIREAD_API_BASE must use HTTPS outside localhost")
        if len(token) < 32:
            raise ValueError("VIREAD_TRAINING_WORKER_TOKEN must be at least 32 characters")
        self.api_base = api_base.rstrip("/")
        self.token = token
        self.work_root = Path(work_root)
        self.work_root.mkdir(parents=True, exist_ok=True)
        self.drive_root = Path(drive_root) if (drive_root is not None and str(drive_root).strip()) else None
        self.poll_seconds = max(5, poll_seconds)
        self.artifact_fetch_max_attempts = self.ARTIFACT_FETCH_MAX_ATTEMPTS
        self.artifact_fetch_retry_base_seconds = self.ARTIFACT_FETCH_RETRY_BASE_SECONDS
        self.artifact_download_workers = self.ARTIFACT_DOWNLOAD_WORKERS
        self.api_call_max_attempts = self.API_CALL_MAX_ATTEMPTS
        self.api_call_retry_base_seconds = self.API_CALL_RETRY_BASE_SECONDS
        has_resume_root = resume_root is not None and str(resume_root).strip() != ""
        if state_store_factory is None:
            if has_resume_root or self.drive_root is not None:
                effective_resume_root = Path(resume_root) if has_resume_root else (self.drive_root / "resume")
                state_store_factory = build_local_drive_state_store_factory(effective_resume_root)
            elif use_remote_resume_store:
                state_store_factory = build_remote_backend_state_store_factory(self)
        self.state_store_factory = state_store_factory
        self.worker_id = f"colab-{uuid.uuid4()}"
        self.runtime_data: dict[str, Any] = {}
        self.session = requests.Session()
        adapter = HTTPAdapter(pool_connections=8, pool_maxsize=8)
        self.session.mount("https://", adapter)
        self.session.mount("http://", adapter)
        self.session.headers.update({"X-ViRead-Training-Worker": token})

    @staticmethod
    def _rewind_request_files(files_arg: Any) -> None:
        items = files_arg.values() if isinstance(files_arg, dict) else (item[1] for item in files_arg)
        for entry in items:
            handle = entry[1] if isinstance(entry, tuple) and len(entry) >= 2 else entry
            if handle is not None and hasattr(handle, "seek"):
                try:
                    if not hasattr(handle, "seekable") or handle.seekable():
                        handle.seek(0)
                except (OSError, ValueError):
                    pass

    def call(self, method: str, path: str, **kwargs):
        attempts = max(1, int(getattr(self, "api_call_max_attempts", self.API_CALL_MAX_ATTEMPTS)))
        base_delay = max(
            0.0,
            float(getattr(self, "api_call_retry_base_seconds", self.API_CALL_RETRY_BASE_SECONDS)),
        )
        timeout = kwargs.pop("timeout", 300)
        last_error: Exception | None = None
        for attempt in range(1, attempts + 1):
            if "files" in kwargs and kwargs["files"] is not None:
                self._rewind_request_files(kwargs["files"])
            try:
                response = self.session.request(method, self.api_base + path, timeout=timeout, **kwargs)
                response.raise_for_status()
                return response.json() if response.content else {}
            except requests.HTTPError as exc:
                status_code = getattr(getattr(exc, "response", None), "status_code", None)
                if not self._is_retryable_http_status(status_code):
                    raise
                last_error = exc
                reason = f"http_{status_code or 'unknown'}"
            except requests.RequestException as exc:
                last_error = exc
                reason = type(exc).__name__
            assert last_error is not None
            if attempt >= attempts:
                raise last_error
            delay = base_delay * (2 ** (attempt - 1))
            logger.warning(
                "API %s attempt %d/%d failed (%s); retrying in %.1fs",
                method,
                attempt,
                attempts,
                reason,
                delay,
            )
            time.sleep(delay)

    def claim(self, training_job_id: str | None = None) -> dict[str, Any] | None:
        payload = {"worker_id": self.worker_id, "runtime": self.runtime_data}
        if training_job_id is not None:
            payload["training_job_id"] = training_job_id
        response = self.call("POST", f"{API_PREFIX}/claim", json=payload)
        return response.get("job")

    def report_status(self, status: str, reason_code: str | None = None) -> None:
        self.call("POST", f"{API_PREFIX}/status", json={
            "worker_id": self.worker_id, "status": status,
            "reason_code": reason_code, "runtime": self.runtime_data,
        })

    _last_ram_breakdown: dict[str, Any] = {}

    @staticmethod
    def _parse_linux_meminfo(path: Path) -> dict[str, int]:
        values: dict[str, int] = {}
        try:
            content = path.read_text(encoding="ascii", errors="ignore")
        except OSError:
            return values
        for line in content.splitlines():
            if ":" not in line:
                continue
            key, rest = line.split(":", 1)
            parts = rest.strip().split()
            if not parts or not parts[0].isdigit():
                continue
            amount = int(parts[0])
            unit = parts[1].lower() if len(parts) > 1 else ""
            if unit == "kb":
                amount *= 1024
            elif unit == "mb":
                amount *= 1024 * 1024
            values[key.strip()] = amount
        return values

    @staticmethod
    def _parse_cgroup_stat(path: Path) -> dict[str, int]:
        stats: dict[str, int] = {}
        try:
            content = path.read_text(encoding="ascii", errors="ignore")
        except OSError:
            return stats
        for line in content.splitlines():
            parts = line.strip().split()
            if len(parts) == 2 and parts[1].isdigit():
                stats[parts[0]] = int(parts[1])
        return stats

    @classmethod
    def _linux_available_ram_breakdown(
        cls,
        *,
        meminfo_path: Path = Path("/proc/meminfo"),
        cgroup_v2_dir: Path = Path("/sys/fs/cgroup"),
        cgroup_v1_dir: Path = Path("/sys/fs/cgroup/memory"),
    ) -> tuple[int, dict[str, Any]]:
        meminfo = cls._parse_linux_meminfo(meminfo_path)
        if "MemAvailable" in meminfo:
            host_available = meminfo["MemAvailable"]
            host_source = "proc_meminfo:MemAvailable"
        elif "MemFree" in meminfo:
            host_available = (
                meminfo["MemFree"]
                + meminfo.get("Buffers", 0)
                + meminfo.get("Cached", 0)
                + meminfo.get("SReclaimable", 0)
            )
            host_source = "proc_meminfo:MemFree+Buffers+Cached+SReclaimable"
        else:
            host_available = int(os.sysconf("SC_AVPHYS_PAGES") * os.sysconf("SC_PAGE_SIZE"))
            host_source = "sysconf:SC_AVPHYS_PAGES"

        breakdown: dict[str, Any] = {
            "host_source": host_source,
            "host_available_bytes": host_available,
            "mem_available_bytes": meminfo.get("MemAvailable"),
            "mem_free_bytes": meminfo.get("MemFree"),
            "buffers_bytes": meminfo.get("Buffers"),
            "cached_bytes": meminfo.get("Cached"),
            "sreclaimable_bytes": meminfo.get("SReclaimable"),
            "cgroup_version": None,
            "effective_available_bytes": host_available,
        }

        # Cgroup v2: memory.current includes reclaimable page cache (inactive_file)
        # and slab_reclaimable, so subtract them before computing remaining headroom.
        v2_max_path = cgroup_v2_dir / "memory.max"
        v2_current_path = cgroup_v2_dir / "memory.current"
        v2_stat_path = cgroup_v2_dir / "memory.stat"
        v2_checked = False
        try:
            v2_max_raw = v2_max_path.read_text(encoding="ascii").strip()
            v2_checked = True
            if v2_max_raw.isdigit():
                maximum = int(v2_max_raw)
                current = int(v2_current_path.read_text(encoding="ascii").strip())
                stat = cls._parse_cgroup_stat(v2_stat_path)
                inactive_file = stat.get("inactive_file", 0)
                slab_reclaimable = stat.get("slab_reclaimable", 0)
                used = max(0, current - inactive_file - slab_reclaimable)
                cgroup_available = max(0, maximum - used)
                available = min(host_available, cgroup_available)
                breakdown.update({
                    "cgroup_version": "v2",
                    "cgroup_max_bytes": maximum,
                    "cgroup_current_bytes": current,
                    "cgroup_inactive_file_bytes": inactive_file,
                    "cgroup_slab_reclaimable_bytes": slab_reclaimable,
                    "cgroup_used_bytes": used,
                    "cgroup_available_bytes": cgroup_available,
                    "effective_available_bytes": available,
                })
                return available, breakdown
            if v2_max_raw == "max":
                breakdown.update({
                    "cgroup_version": "v2",
                    "cgroup_max_bytes": None,
                    "effective_available_bytes": host_available,
                })
                return host_available, breakdown
        except (OSError, ValueError):
            pass

        if not v2_checked:
            v1_max_path = cgroup_v1_dir / "memory.limit_in_bytes"
            v1_current_path = cgroup_v1_dir / "memory.usage_in_bytes"
            v1_stat_path = cgroup_v1_dir / "memory.stat"
            try:
                v1_max_raw = v1_max_path.read_text(encoding="ascii").strip()
                if v1_max_raw.isdigit():
                    maximum = int(v1_max_raw)
                    current = int(v1_current_path.read_text(encoding="ascii").strip())
                    stat = cls._parse_cgroup_stat(v1_stat_path)
                    reclaimable = stat.get("total_inactive_file", stat.get("inactive_file", 0))
                    used = max(0, current - reclaimable)
                    cgroup_available = max(0, maximum - used)
                    available = min(host_available, cgroup_available)
                    breakdown.update({
                        "cgroup_version": "v1",
                        "cgroup_max_bytes": maximum,
                        "cgroup_current_bytes": current,
                        "cgroup_reclaimable_bytes": reclaimable,
                        "cgroup_used_bytes": used,
                        "cgroup_available_bytes": cgroup_available,
                        "effective_available_bytes": available,
                    })
                    return available, breakdown
            except (OSError, ValueError):
                pass

        return host_available, breakdown

    @staticmethod
    def available_ram_bytes() -> int:
        if os.name == "nt":
            import ctypes

            class _MemoryStatusEx(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            memory = _MemoryStatusEx()
            memory.dwLength = ctypes.sizeof(memory)
            if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(memory)):
                raise OSError("GlobalMemoryStatusEx failed")
            avail = int(memory.ullAvailPhys)
            ColabWorker._last_ram_breakdown = {
                "os": "nt",
                "total_phys_bytes": int(memory.ullTotalPhys),
                "avail_phys_bytes": avail,
                "effective_available_bytes": avail,
            }
            return avail
        available, breakdown = ColabWorker._linux_available_ram_breakdown()
        ColabWorker._last_ram_breakdown = breakdown
        return available

    @staticmethod
    def assert_runtime_capacity(work_dir: Path) -> dict[str, Any]:
        import torch

        if not torch.cuda.is_available() or not getattr(torch.version, "cuda", None):
            raise RuntimeError("COLAB_CUDA_UNAVAILABLE")
        free_vram, total_vram = torch.cuda.mem_get_info(0)
        minimum_vram = int(os.getenv("VIETOCR_TRAINING_MIN_VRAM_MIB", "6144")) * 1024**2
        if free_vram < minimum_vram:
            raise RuntimeError("COLAB_INSUFFICIENT_VRAM")
        available_ram = ColabWorker.available_ram_bytes()
        # Free Colab T4 runtimes have limited host RAM after PyTorch imports.
        # Dataset images stream from local disk with dataloader workers disabled,
        # so 4 GiB available RAM is the safe minimum for this worker.
        minimum_ram_gb = int(os.getenv("VIETOCR_TRAINING_MIN_RAM_GB", "4"))
        minimum_ram = minimum_ram_gb * 1024**3
        if available_ram < minimum_ram:
            breakdown = ColabWorker._last_ram_breakdown
            if breakdown.get("effective_available_bytes") != available_ram:
                breakdown = {"effective_available_bytes": available_ram}
            logger.warning(
                "Insufficient host RAM: available_bytes=%d (%.2f GiB) < minimum_bytes=%d (%.2f GiB); breakdown=%s",
                available_ram,
                available_ram / 1024**3,
                minimum_ram,
                minimum_ram / 1024**3,
                breakdown,
            )
            raise RuntimeError("COLAB_INSUFFICIENT_RAM")
        work_dir.mkdir(parents=True, exist_ok=True)
        free_disk = shutil.disk_usage(work_dir).free
        minimum_disk = int(os.getenv("VIETOCR_TRAINING_MIN_DISK_GB", "8")) * 1024**3
        if free_disk < minimum_disk:
            raise RuntimeError("COLAB_INSUFFICIENT_DISK")
        return {"device": torch.cuda.get_device_name(0), "cuda_version": torch.version.cuda,
                "vram_free_bytes": int(free_vram), "vram_total_bytes": int(total_vram),
                "ram_available_bytes": available_ram, "disk_free_bytes": free_disk,
                "torch_version": torch.__version__}

    def heartbeat_loop(self, job_id: str, stop: threading.Event, progress: dict[str, Any]) -> None:
        while not stop.wait(60):
            try:
                self.call("POST", f"{API_PREFIX}/jobs/{job_id}/heartbeat", json={
                    "worker_id": self.worker_id,
                    "stage": str(progress.get("stage", "working"))[:80],
                    "completed_steps": int(progress.get("completed_steps", 0)),
                    "total_steps": int(progress.get("total_steps", 0)),
                    "runtime": progress.get("runtime", self.runtime_data),
                })
            except Exception as exc:  # never log a request URL or secret-bearing headers
                logger.warning("Colab heartbeat unavailable (%s)", type(exc).__name__)

    def _dataset_page(self, job_id: str, locked_test: bool, offset: int) -> dict[str, Any]:
        endpoint = "locked-test" if locked_test else "dataset"
        return self.call("GET", f"{API_PREFIX}/jobs/{job_id}/{endpoint}", params={
            "worker_id": self.worker_id, "limit": 200, "offset": offset,
        })

    @staticmethod
    def _check_dataset_version(expected: dict[str, Any], current: dict[str, Any] | None) -> None:
        if current is None or any(
            current.get(key) != expected.get(key) for key in ("id", "version_sha256", "sample_count")
        ):
            raise ValueError("DATASET_CHANGED_DURING_PAGINATION")

    def dataset(self, job_id: str, *, locked_test: bool = False) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
        items: list[dict[str, Any]] = []
        offset = 0
        dataset = None
        while True:
            page = self._dataset_page(job_id, locked_test, offset)
            current = page.get("dataset")
            if dataset is not None:
                self._check_dataset_version(dataset, current)
            if current is None:
                return None, []
            dataset = current
            batch = page.get("items", [])
            # Retain the original offset even when holdout and packed samples are
            # filtered out later. Expired URLs only require re-signing this page.
            items.extend({**item, "_page_offset": offset} for item in batch)
            next_offset = page.get("next_offset")
            if next_offset is None:
                if dataset.get("sample_count") is not None and len(items) != int(dataset["sample_count"]):
                    raise ValueError("DATASET_SAMPLE_COUNT_MISMATCH")
                break
            if not batch or int(next_offset) != len(items):
                raise ValueError("DATASET_INVALID_NEXT_OFFSET")
            offset = int(next_offset)
        return dataset, items

    @staticmethod
    def _parse_content_length(header_value: Any) -> int | None:
        raw = str(header_value or "").strip()
        if raw.isdigit():
            return int(raw)
        return None

    @classmethod
    def _stream_http_download(
        cls,
        getter: Callable[[], Any],
        destination: Path,
        expected_sha256: str | None = None,
        *,
        max_attempts: int | None = None,
        retry_base_seconds: float | None = None,
    ) -> None:
        expected = expected_sha256.lower() if expected_sha256 else None
        if destination.exists():
            if expected is None or sha256_file(destination) == expected:
                return
            raise ValueError("CACHED_OBJECT_HASH_MISMATCH")
        attempts = max(1, int(max_attempts if max_attempts is not None else cls.ARTIFACT_FETCH_MAX_ATTEMPTS))
        base_delay = max(
            0.0,
            float(
                retry_base_seconds
                if retry_base_seconds is not None
                else cls.ARTIFACT_FETCH_RETRY_BASE_SECONDS
            ),
        )
        destination.parent.mkdir(parents=True, exist_ok=True)
        temporary = destination.with_suffix(destination.suffix + ".download")
        for attempt in range(1, attempts + 1):
            temporary.unlink(missing_ok=True)
            digest = hashlib.sha256()
            bytes_received = 0
            retry_reason: str | None = None
            last_error: Exception | None = None
            try:
                with getter() as response:
                    response.raise_for_status()
                    headers = getattr(response, "headers", None)
                    expected_length = (
                        cls._parse_content_length(headers.get("Content-Length"))
                        if headers is not None and hasattr(headers, "get")
                        else None
                    )
                    with temporary.open("xb") as output:
                        for block in response.iter_content(1024 * 1024):
                            if block:
                                output.write(block)
                                digest.update(block)
                                bytes_received += len(block)
                actual_sha = digest.hexdigest()
                if expected_length is not None and bytes_received != expected_length:
                    last_error = requests.exceptions.ChunkedEncodingError(
                        f"Incomplete artifact response ({bytes_received}/{expected_length} bytes)"
                    )
                    retry_reason = f"truncated_content_length({bytes_received}/{expected_length})"
                elif expected and actual_sha != expected:
                    last_error = ValueError("DOWNLOADED_OBJECT_HASH_MISMATCH")
                    retry_reason = (
                        f"hash_mismatch(bytes={bytes_received},expected={expected[:12]},actual={actual_sha[:12]})"
                    )
                else:
                    temporary.replace(destination)
                    return
            except requests.HTTPError as exc:
                status_code = getattr(getattr(exc, "response", None), "status_code", None)
                if not cls._is_retryable_http_status(status_code):
                    raise
                last_error = exc
                retry_reason = f"http_{status_code or 'unknown'}"
            except requests.RequestException as exc:
                last_error = exc
                retry_reason = type(exc).__name__
            finally:
                temporary.unlink(missing_ok=True)

            assert last_error is not None
            if attempt >= attempts:
                raise last_error
            delay = base_delay * (2 ** (attempt - 1))
            logger.warning(
                "Artifact download attempt %d/%d failed (%s); retrying in %.1fs",
                attempt,
                attempts,
                retry_reason or type(last_error).__name__,
                delay,
            )
            time.sleep(delay)

    @staticmethod
    def download(url: str, destination: Path, expected_sha256: str | None = None) -> None:
        ColabWorker._stream_http_download(
            lambda: requests.get(url, stream=True, timeout=300),
            destination,
            expected_sha256,
        )

    def _fetch_artifact(
        self,
        url: str | None,
        destination: Path,
        expected_sha256: str | None = None,
        *,
        local_drive_candidates: list[Path] | None = None,
    ) -> None:
        """Download via authenticated backend proxy, external signed URL, or verified mounted Drive fast-path."""
        expected = expected_sha256.lower() if expected_sha256 else None
        if destination.exists():
            if expected is None or sha256_file(destination) == expected:
                return
            raise ValueError("CACHED_OBJECT_HASH_MISMATCH")

        if self.drive_root and local_drive_candidates and expected:
            for candidate in local_drive_candidates:
                try:
                    if candidate.is_file() and sha256_file(candidate) == expected:
                        destination.parent.mkdir(parents=True, exist_ok=True)
                        temporary = destination.with_suffix(destination.suffix + ".download")
                        temporary.unlink(missing_ok=True)
                        try:
                            shutil.copyfile(candidate, temporary)
                            if sha256_file(temporary) != expected:
                                raise ValueError("DOWNLOADED_OBJECT_HASH_MISMATCH")
                            temporary.replace(destination)
                        finally:
                            temporary.unlink(missing_ok=True)
                        return
                except OSError:
                    continue

        if not url:
            raise ValueError("ARTIFACT_DOWNLOAD_URL_MISSING")
        is_backend_proxy = url.startswith("/") or url.startswith(self.api_base + "/")
        if not is_backend_proxy:
            self.download(url, destination, expected)
            return

        resolved_url = self.api_base + url if url.startswith("/") else url
        self._stream_http_download(
            lambda: self.session.get(resolved_url, stream=True, timeout=300),
            destination,
            expected,
            max_attempts=self.artifact_fetch_max_attempts,
            retry_base_seconds=self.artifact_fetch_retry_base_seconds,
        )

    def materialize_dataset(self, job_id: str, dataset: dict[str, Any], items: list[dict[str, Any]],
                            run_dir: Path, *, locked_test: bool = False) -> tuple[Path, Path, Path]:
        prefix = "locked-test" if locked_test else "training"
        receipt_path = run_dir / f"{prefix}-receipt.json"
        receipt_url = dataset["manifest_url"]
        manifest_candidates: list[Path] = []
        if self.drive_root:
            v_sha = dataset["version_sha256"]
            if locked_test:
                manifest_candidates.append(self.drive_root / "locked-tests" / "manifests" / f"{v_sha}.json")
            else:
                manifest_candidates.append(self.drive_root / "datasets" / v_sha / "manifest.json")
        self._fetch_artifact(
            receipt_url,
            receipt_path,
            dataset["version_sha256"],
            local_drive_candidates=manifest_candidates,
        )
        if not locked_test:
            # The full signed snapshot includes holdout for Flow 1 volume checks.
            # Only fetch and materialize the two splits used by the trainer.
            items = [item for item in items if item["split"] != "holdout"]
            annotations = verified_external_annotations(json.loads(receipt_path.read_bytes()))
        image_root = run_dir / f"{prefix}-images"
        workers = max(1, int(self.artifact_download_workers))
        raw_pack_shards = dataset.get("pack_shards")
        pack_shards = (
            [shard for shard in raw_pack_shards if isinstance(shard, dict) and shard.get("download_url")]
            if isinstance(raw_pack_shards, list)
            else []
        )
        expected_by_lower = {
            str(item["image_sha256"]).lower(): str(item["image_sha256"])
            for item in items
            if item.get("image_sha256")
        }
        if pack_shards and expected_by_lower:
            image_root.mkdir(parents=True, exist_ok=True)
            pack_tmp_dir = run_dir / f".{prefix}-pack-shards"
            pack_tmp_dir.mkdir(parents=True, exist_ok=True)
            pack_started = time.monotonic()
            extract_lock = threading.Lock()
            unpacked_hashes: set[str] = set()

            def _process_pack_shard(shard_idx: int, shard: dict[str, Any]) -> None:
                shard_tar_path = pack_tmp_dir / f"shard-{shard_idx:04d}-{uuid.uuid4().hex}.tar"
                try:
                    self._fetch_artifact(
                        shard["download_url"],
                        shard_tar_path,
                        shard.get("sha256"),
                    )
                    with tarfile.open(shard_tar_path, mode="r:*") as tf:
                        for member in tf:
                            if not member.isfile():
                                continue
                            member_name = Path(member.name).name
                            member_stem = Path(member_name).stem.lower()
                            if member_stem not in expected_by_lower:
                                continue
                            target_path = image_root / expected_by_lower[member_stem]
                            with extract_lock:
                                if target_path.is_file() and sha256_file(target_path) == member_stem:
                                    unpacked_hashes.add(member_stem)
                                    continue
                            extracted = tf.extractfile(member)
                            if extracted is None:
                                continue
                            temp_path = image_root / f".{member_stem}.{uuid.uuid4().hex}.tmp"
                            try:
                                with extracted, temp_path.open("wb") as out_stream:
                                    shutil.copyfileobj(extracted, out_stream, length=1024 * 1024)
                                if sha256_file(temp_path) != member_stem:
                                    logger.warning(
                                        "Pack shard %d member %s failed SHA-256 verification; leaving for item fallback",
                                        shard_idx,
                                        member_name,
                                    )
                                    temp_path.unlink(missing_ok=True)
                                    continue
                                with extract_lock:
                                    if target_path.is_file() and sha256_file(target_path) == member_stem:
                                        temp_path.unlink(missing_ok=True)
                                    else:
                                        temp_path.replace(target_path)
                                    unpacked_hashes.add(member_stem)
                            finally:
                                temp_path.unlink(missing_ok=True)
                except Exception as exc:
                    logger.warning(
                        "Pack shard %d download/extraction skipped (%s); falling back for remaining items",
                        shard_idx,
                        type(exc).__name__,
                    )
                finally:
                    shard_tar_path.unlink(missing_ok=True)

            try:
                shard_workers = min(workers, 2)
                if shard_workers > 1 and len(pack_shards) > 1:
                    with concurrent.futures.ThreadPoolExecutor(max_workers=shard_workers) as executor:
                        futures = [
                            executor.submit(_process_pack_shard, idx, shard)
                            for idx, shard in enumerate(pack_shards)
                        ]
                        for future in concurrent.futures.as_completed(futures):
                            future.result()
                else:
                    for idx, shard in enumerate(pack_shards):
                        _process_pack_shard(idx, shard)
            finally:
                shutil.rmtree(pack_tmp_dir, ignore_errors=True)
            pack_elapsed = time.monotonic() - pack_started
            print(
                f"Unpacked {prefix} pack shards: {len(unpacked_hashes)}/{len(expected_by_lower)} crops "
                f"from {len(pack_shards)} shard(s) in {pack_elapsed:.1f}s",
                flush=True,
            )

        if pack_shards:
            remaining_items = [
                item for item in items
                if not (
                    (image_root / item["image_sha256"]).is_file()
                    and sha256_file(image_root / item["image_sha256"]) == str(item["image_sha256"]).lower()
                )
            ]
        else:
            remaining_items = items
        total_items = len(remaining_items)
        progress_lock = threading.Lock()
        completed_count = [0]
        refresh_lock = threading.Lock()
        refreshed_urls: dict[tuple[str, str], str] = {}
        refresh_generation: dict[int, int] = {}

        def _refresh_image_urls(page_offset: int, observed_gen: int, item_sample_id: str, item_sha: str) -> str | None:
            with refresh_lock:
                if refresh_generation.get(page_offset, 0) == observed_gen:
                    if page_offset < 0:
                        fresh_dataset, fresh_items = self.dataset(job_id, locked_test=locked_test)
                    else:
                        page = self._dataset_page(job_id, locked_test, page_offset)
                        fresh_dataset, fresh_items = page.get("dataset"), page.get("items", [])
                    self._check_dataset_version(dataset, fresh_dataset)
                    for fresh in fresh_items:
                        fresh_url = fresh.get("image_url")
                        if not fresh_url:
                            continue
                        f_sha = str(fresh.get("image_sha256") or "")
                        f_sid = str(fresh.get("sample_id") or "")
                        refreshed_urls[(f_sid, f_sha)] = str(fresh_url)
                        refreshed_urls[("", f_sha)] = str(fresh_url)
                    refresh_generation[page_offset] = observed_gen + 1
                return refreshed_urls.get((item_sample_id, item_sha)) or refreshed_urls.get(("", item_sha))

        def _download_item(item: dict[str, Any]) -> None:
            image_path = image_root / item["image_sha256"]
            img_candidates: list[Path] = []
            img_sha_lower = str(item["image_sha256"]).lower()
            if self.drive_root and locked_test:
                for cohort_sub in ("production", "pilot"):
                    for ext in ("png", "jpg", "webp"):
                        img_candidates.append(
                            self.drive_root / "locked-tests" / cohort_sub / img_sha_lower[:2] / f"{img_sha_lower}.{ext}"
                        )
            item_sample_id = str(item.get("sample_id") or "")
            item_sha = str(item.get("image_sha256") or "")
            current_url = item.get("image_url")
            page_offset = int(item.get("_page_offset", -1))
            with refresh_lock:
                observed_gen = refresh_generation.get(page_offset, 0)
                cached_fresh = refreshed_urls.get((item_sample_id, item_sha)) or refreshed_urls.get(("", item_sha))
                if cached_fresh:
                    current_url = cached_fresh
            for refresh_cycle in range(3):
                try:
                    self._fetch_artifact(
                        current_url,
                        image_path,
                        item["image_sha256"],
                        local_drive_candidates=img_candidates,
                    )
                    break
                except requests.HTTPError as exc:
                    status_code = getattr(getattr(exc, "response", None), "status_code", None)
                    if status_code != 403 or refresh_cycle >= 2:
                        raise
                    fresh_url = _refresh_image_urls(page_offset, observed_gen, item_sample_id, item_sha)
                    with refresh_lock:
                        observed_gen = refresh_generation.get(page_offset, 0)
                    if not fresh_url or fresh_url == current_url:
                        raise
                    current_url = fresh_url
            with progress_lock:
                completed_count[0] += 1
                completed = completed_count[0]
                if completed % 25 == 0 or completed == total_items:
                    print(f"Downloaded {prefix} images: {completed}/{total_items}", flush=True)

        if total_items > 0:
            if workers > 1 and total_items > 1:
                with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as executor:
                    futures = [executor.submit(_download_item, item) for item in remaining_items]
                    for future in concurrent.futures.as_completed(futures):
                        future.result()
            else:
                for item in remaining_items:
                    _download_item(item)

        rows = []
        for item in items:
            image_path = image_root / item["image_sha256"]
            if locked_test:
                rows.append({"sample_id": item.get("source_annotation_id") or item["sample_id"],
                             "group_id": item["group_id"], "reference": item["label"],
                             "image": image_path.as_posix(), "image_sha256": item["image_sha256"]})
            else:
                rows.append(training_row_from_sample(item, image_path, annotations))
        manifest_path = run_dir / f"{prefix}.jsonl"
        if locked_test:
            # The sealed receipt remains the benchmark manifest. The JSONL is only a trace of fetched rows.
            trace = run_dir / "locked-test-fetch.json"
            if not trace.exists():
                trace.write_text(json.dumps(rows, ensure_ascii=False, sort_keys=True), encoding="utf-8")
            return receipt_path, receipt_path, image_root
        # Rebuild the local view on retry, including paths after a runtime change.
        write_jsonl(manifest_path, rows)
        return manifest_path, receipt_path, image_root

    def materialize_parent(self, job: dict[str, Any], run_dir: Path) -> Path:
        artifact = job["active_model"]
        if artifact["checkpoint_sha256"] != job["parent_checkpoint_sha256"]:
            raise ValueError("PARENT_CHECKPOINT_HASH_MISMATCH")
        parent = run_dir / f"parent-{artifact['checkpoint_sha256']}.pth"
        if parent.exists():
            if sha256_file(parent) != artifact["checkpoint_sha256"]:
                raise ValueError("CACHED_PARENT_HASH_MISMATCH")
            return parent
        if artifact["profile"] == "ORIGINAL":
            self._fetch_artifact(artifact["source_url"], parent, artifact["checkpoint_sha256"])
        else:
            shard_root = run_dir / "parent-shards"
            shard_root.mkdir(parents=True, exist_ok=True)
            chunks = []
            for chunk in artifact["chunks"]:
                local = shard_root / f"part-{int(chunk['index']):04d}.bin"
                self._fetch_artifact(chunk["url"], local, chunk["sha256"])
                chunks.append({"index": int(chunk["index"]), "name": local.name,
                               "bytes": int(chunk["bytes"]), "sha256": chunk["sha256"]})
            assemble_shards({"schema": "viread-checkpoint-shards-v1", "filename": parent.name,
                             "bytes": sum(chunk["bytes"] for chunk in chunks),
                             "sha256": artifact["checkpoint_sha256"], "chunks": chunks}, shard_root, parent)
        if sha256_file(parent) != artifact["checkpoint_sha256"]:
            raise ValueError("PARENT_CHECKPOINT_HASH_MISMATCH")
        return parent

    def upload_candidate(self, job: dict[str, Any], candidate: dict[str, Any], run_dir: Path) -> tuple[str, str, Path]:
        job_id = str(job["id"])
        record = run_dir / "candidate.json"
        stable_candidate = run_dir / "candidate.pth"
        if not (record.exists() and stable_candidate.exists()):
            source = Path(candidate["candidate_path"])
            temporary = stable_candidate.with_suffix(".tmp")
            shutil.copyfile(source, temporary)
            temporary.replace(stable_candidate)
            candidate = {**candidate, "candidate_path": str(stable_candidate)}
            record.write_text(json.dumps(candidate, ensure_ascii=False, sort_keys=True), encoding="utf-8")
        else:
            candidate = json.loads(record.read_text(encoding="utf-8"))
            candidate["candidate_path"] = str(stable_candidate)
        if sha256_file(stable_candidate) != candidate["checkpoint_sha256"]:
            raise ValueError("PERSISTED_CANDIDATE_HASH_MISMATCH")
        run_payload = {
            "profile": job["profile"], "dataset_version_id": job["dataset_version_id"],
            "parent_checkpoint_sha256": candidate["parent_checkpoint_sha256"],
            "manifest_sha256": candidate["manifest_sha256"], "config_sha256": candidate["config_sha256"],
            "architecture_sha256": candidate["architecture_sha256"],
            "vocabulary_sha256": candidate["vocabulary_sha256"],
        }
        run = self.call("POST", f"{API_PREFIX}/jobs/{job_id}/runs", params={"worker_id": self.worker_id},
                        json=run_payload)
        run_id = str(run["run_id"])
        job["run_id"] = run_id
        if run["status"] in {"CANDIDATE", "BENCHMARKED"}:
            if run.get("checkpoint_sha256") != candidate["checkpoint_sha256"]:
                raise ValueError("REGISTERED_CANDIDATE_HASH_MISMATCH")
            return run_id, run["status"], stable_candidate
        # Keep multipart bodies well below reverse-proxy request limits. The
        # storage API accepts larger objects, but Render may reject 40 MiB
        # multipart requests before FastAPI can read them.
        # Read directly from the verified checkpoint. A previous interruption
        # may have left incomplete shard files with no committed manifest.
        chunk_size = 8 * 1024 * 1024
        total_shards = (stable_candidate.stat().st_size + chunk_size - 1) // chunk_size
        with stable_candidate.open("rb") as source:
            for index in range(total_shards):
                block = source.read(chunk_size)
                name = f"part-{index:04d}-{hashlib.sha256(block).hexdigest()[:12]}.bin"
                with io.BytesIO(block) as stream:
                    self.call("POST", f"{API_PREFIX}/jobs/{job_id}/runs/{run_id}/chunks",
                              data={"worker_id": self.worker_id, "chunk_index": str(index)},
                              files={"file": (name, stream, "application/octet-stream")})
                print(f"Uploaded candidate shard {index + 1}/{total_shards}", flush=True)
        self.call("POST", f"{API_PREFIX}/jobs/{job_id}/runs/{run_id}/complete",
                  params={"worker_id": self.worker_id}, timeout=600, json={
                      "profile": candidate["profile"],
                      "parent_checkpoint_sha256": candidate["parent_checkpoint_sha256"],
                      "manifest_sha256": candidate["manifest_sha256"],
                      "config_sha256": candidate["config_sha256"],
                      "architecture_sha256": candidate["architecture_sha256"],
                      "vocabulary_sha256": candidate["vocabulary_sha256"],
                      "checkpoint_sha256": candidate["checkpoint_sha256"],
                      "checkpoint_bytes": stable_candidate.stat().st_size,
                      "step": int(candidate["steps"]),
                  })
        return run_id, "CANDIDATE", stable_candidate

    def materialize_candidate_artifact(self, job_id: str, run_id: str, run_dir: Path) -> tuple[dict[str, Any], Path]:
        artifact = self.call("GET", f"{API_PREFIX}/jobs/{job_id}/runs/{run_id}/artifact",
                             params={"worker_id": self.worker_id})
        checkpoint_sha = str(artifact.get("checkpoint_sha256", ""))
        checkpoint_bytes = int(artifact.get("checkpoint_bytes") or 0)
        chunks = artifact.get("chunks")
        if len(checkpoint_sha) != 64 or checkpoint_bytes <= 0 or not isinstance(chunks, list) or not chunks:
            raise ValueError("CANDIDATE_ARTIFACT_MANIFEST_INVALID")
        destination = run_dir / f"candidate-{checkpoint_sha}.pth"
        if destination.is_file():
            if destination.stat().st_size == checkpoint_bytes and sha256_file(destination) == checkpoint_sha:
                return artifact, destination
            raise ValueError("CACHED_CANDIDATE_ARTIFACT_HASH_MISMATCH")
        shard_root = run_dir / f"candidate-shards-{checkpoint_sha}"
        shard_root.mkdir(parents=True, exist_ok=True)
        local_chunks = []
        for index, chunk in enumerate(chunks):
            if int(chunk.get("index", -1)) != index:
                raise ValueError("CANDIDATE_ARTIFACT_CHUNK_ORDER_INVALID")
            local = shard_root / f"part-{index:04d}.bin"
            shard_sha = str(chunk["sha256"]).lower()
            shard_candidates = (
                [self.drive_root / "checkpoints" / run_id / f"chunk-{index:04d}-{shard_sha[:12]}.part"]
                if self.drive_root
                else None
            )
            self._fetch_artifact(
                chunk.get("url"),
                local,
                shard_sha,
                local_drive_candidates=shard_candidates,
            )
            if local.stat().st_size != int(chunk.get("bytes", -1)):
                raise ValueError("CANDIDATE_ARTIFACT_CHUNK_SIZE_MISMATCH")
            local_chunks.append({"index": index, "name": local.name,
                                 "bytes": int(chunk["bytes"]), "sha256": chunk["sha256"]})
        assemble_shards({"schema": "viread-checkpoint-shards-v1", "filename": destination.name,
                         "bytes": checkpoint_bytes, "sha256": checkpoint_sha,
                         "chunks": local_chunks}, shard_root, destination)
        if destination.stat().st_size != checkpoint_bytes or sha256_file(destination) != checkpoint_sha:
            destination.unlink(missing_ok=True)
            raise ValueError("CANDIDATE_ARTIFACT_HASH_MISMATCH")
        return artifact, destination

    _ORIGINAL_WEIGHTS_URL = "https://vocr.vn/data/vietocr/vgg_transformer.pth"

    def _ensure_original_checkpoint(
        self,
        run_dir: Path,
        *,
        reuse_candidates: list[Path] | None = None,
    ) -> Path:
        """Return verified Original weights from run_dir, shared cache, parent, or retried HTTP."""
        original = run_dir / f"original-{ORIGINAL_CHECKPOINT_SHA256}.pth"
        if original.is_file():
            if sha256_file(original) != ORIGINAL_CHECKPOINT_SHA256:
                raise ValueError("ORIGINAL_CHECKPOINT_HASH_MISMATCH")
            return original
        shared_cache = self.work_root / f"original-{ORIGINAL_CHECKPOINT_SHA256}.pth"
        candidates: list[Path] = [shared_cache]
        if reuse_candidates:
            for candidate in reuse_candidates:
                if candidate and candidate not in candidates:
                    candidates.append(candidate)
        for candidate in candidates:
            try:
                if candidate.is_file() and sha256_file(candidate) == ORIGINAL_CHECKPOINT_SHA256:
                    temporary = original.with_suffix(".tmp")
                    shutil.copyfile(candidate, temporary)
                    temporary.replace(original)
                    if candidate != shared_cache and not shared_cache.is_file():
                        shared_tmp = shared_cache.with_suffix(".tmp")
                        try:
                            shutil.copyfile(original, shared_tmp)
                            shared_tmp.replace(shared_cache)
                        except OSError:
                            shared_tmp.unlink(missing_ok=True)
                    return original
            except OSError:
                continue
        try:
            self.download(self._ORIGINAL_WEIGHTS_URL, shared_cache, ORIGINAL_CHECKPOINT_SHA256)
        except Exception as exc:
            logger.warning(
                "Retried HTTP download of Original weights failed (%s); falling back to vietocr downloader",
                type(exc).__name__,
            )
            from vietocr.tool.utils import download_weights

            downloaded = Path(download_weights(self._ORIGINAL_WEIGHTS_URL, quiet=True))
            if sha256_file(downloaded) != ORIGINAL_CHECKPOINT_SHA256:
                raise ValueError("ORIGINAL_CHECKPOINT_HASH_MISMATCH")
            shared_tmp = shared_cache.with_suffix(".tmp")
            shared_tmp.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(downloaded, shared_tmp)
            shared_tmp.replace(shared_cache)
        if sha256_file(shared_cache) != ORIGINAL_CHECKPOINT_SHA256:
            raise ValueError("ORIGINAL_CHECKPOINT_HASH_MISMATCH")
        temporary = original.with_suffix(".tmp")
        shutil.copyfile(shared_cache, temporary)
        temporary.replace(original)
        return original

    @staticmethod
    def _cleanup_finished_run_dir(run_dir: Path) -> None:
        """Remove ephemeral images, shards, and checkpoints after a job finishes cleanly."""
        for dirname in ("training-images", "locked-test-images", "upload-shards-8mib", "parent-shards", "dataset"):
            shutil.rmtree(run_dir / dirname, ignore_errors=True)
        for candidate_shards in run_dir.glob("candidate-shards-*"):
            if candidate_shards.is_dir():
                shutil.rmtree(candidate_shards, ignore_errors=True)
        for filename in ("latest.pt", "candidate.pth"):
            (run_dir / filename).unlink(missing_ok=True)
        for pattern in ("best-*.pth", "parent-*.pth", "candidate-*.pth", "original-*.pth"):
            for path in run_dir.glob(pattern):
                if path.is_file():
                    path.unlink(missing_ok=True)

    def process_benchmark_only_job(self, job: dict[str, Any], run_dir: Path,
                                   progress: dict[str, Any]) -> None:
        metadata = job.get("metadata") if isinstance(job.get("metadata"), dict) else {}
        evaluation_type = metadata.get("evaluation_type")
        if evaluation_type not in {"PILOT", "PRODUCTION"}:
            raise ValueError("BENCHMARK_ONLY_EVALUATION_TYPE_INVALID")
        run_id = str(job.get("run_id") or "")
        if not run_id:
            raise ValueError("BENCHMARK_ONLY_RUN_ID_MISSING")
        artifact, candidate = self.materialize_candidate_artifact(str(job["id"]), run_id, run_dir)
        if artifact.get("checkpoint_sha256") != metadata.get("candidate_checkpoint_sha256"):
            raise ValueError("BENCHMARK_ONLY_CANDIDATE_LINEAGE_MISMATCH")
        locked_data, locked_items = self.dataset(str(job["id"]), locked_test=True)
        if (not locked_data or locked_data.get("version_sha256") != job.get("locked_test_manifest_sha256")
                or str(locked_data.get("id")) != str(job.get("locked_test_version_id"))):
            raise ValueError("BENCHMARK_ONLY_COHORT_LINEAGE_MISMATCH")
        receipt, _, cache = self.materialize_dataset(str(job["id"]), locked_data, locked_items,
                                                      run_dir, locked_test=True)
        original = self._ensure_original_checkpoint(run_dir)

        parent = active = None
        parent_hash = active_hash = None
        if evaluation_type == "PRODUCTION":
            parent = self.materialize_parent(job, run_dir)
            active = parent
            parent_hash = active_hash = str(job["parent_checkpoint_sha256"])
            baseline_profile = str((job.get("active_model") or {}).get("profile") or "ORIGINAL")
        else:
            baseline_profile = "ORIGINAL"
        report_path = run_dir / f"{evaluation_type.lower()}-{locked_data['version_sha256']}-benchmark.json"
        if report_path.is_file():
            report = json.loads(report_path.read_text(encoding="utf-8"))
        else:
            from .benchmark import run_locked_benchmark
            report = run_locked_benchmark(
                manifest_path=str(receipt), expected_manifest_sha256=locked_data["version_sha256"],
                original_checkpoint=str(original), candidate_checkpoint=str(candidate),
                candidate_profile=job["profile"], output_path=str(report_path), image_cache_dir=str(cache),
                parent_checkpoint=str(parent) if parent else None,
                active_checkpoint=str(active) if active else None,
                parent_profile=baseline_profile, active_profile=baseline_profile,
            )
        if (report.get("candidate_checkpoint_sha256") != artifact["checkpoint_sha256"]
                or report.get("locked_manifest_sha256") != locked_data["version_sha256"]
                or report.get("parent_checkpoint_sha256") != parent_hash
                or report.get("active_checkpoint_sha256") != active_hash):
            raise ValueError("BENCHMARK_ONLY_REPORT_LINEAGE_MISMATCH")
        progress.update({"stage": "registering_benchmark", "completed_steps": len(report["outputs"]),
                         "total_steps": len(report["outputs"])})
        registered_benchmark = self.call("POST", f"{API_PREFIX}/jobs/{job['id']}/benchmarks",
                  params={"worker_id": self.worker_id}, json={
                      "run_id": run_id,
                      "locked_test_version_id": job["locked_test_version_id"],
                      "locked_test_manifest_sha256": job["locked_test_manifest_sha256"],
                      "parent_checkpoint_sha256": parent_hash,
                      "active_checkpoint_sha256": active_hash,
                      "outputs": [{key: row[key] for key in (
                          "sample_id", "group_id", "original", "candidate", "parent", "active"
                      ) if row.get(key) is not None} for row in report["outputs"]],
                  })
        resolved_gate = (
            (registered_benchmark or {}).get("gate_status")
            or (report.get("quality_gate") or {}).get("status")
        )
        self.call("POST", f"{API_PREFIX}/jobs/{job['id']}/finish", json={
            "worker_id": self.worker_id, "run_id": run_id,
            "status": "BENCHMARKED" if resolved_gate == "V2_WIN"
                      and evaluation_type == "PRODUCTION" else "QUALITY_GATE_REJECTED",
            "runtime": self.runtime_data,
        })

    def process_job(self, job: dict[str, Any]) -> None:
        job_id = str(job["id"])
        run_dir = self.work_root / job_id
        run_dir.mkdir(parents=True, exist_ok=True)
        metadata = job.get("metadata") if isinstance(job.get("metadata"), dict) else {}
        is_benchmark_only = metadata.get("operation") == "BENCHMARK_ONLY"
        # BENCHMARK_ONLY evaluations reuse the training job_id with newly pinned
        # locked_test_version_id/manifest_sha256; never load or overwrite the
        # training job's resume manifest during a standalone evaluation pass.
        state_store = (
            self.state_store_factory(job, run_dir)
            if (self.state_store_factory and not is_benchmark_only)
            else None
        )
        stop = threading.Event()
        progress: dict[str, Any] = {
            "stage": "restoring_resume_state" if state_store is not None else "downloading_dataset"
        }
        heartbeat = threading.Thread(target=self.heartbeat_loop, args=(job_id, stop, progress), daemon=True)
        heartbeat.start()
        job_finished = False
        restore_completed = state_store is None
        try:
            if state_store is not None:
                try:
                    state_store.restore()
                    restore_completed = True
                except Exception as restore_exc:
                    if (run_dir / "latest.pt").is_file() or (run_dir / "candidate.pth").is_file():
                        restore_completed = True
                        logger.warning(
                            "Remote resume restore skipped (%s); continuing with verified local disk state",
                            type(restore_exc).__name__,
                        )
                    else:
                        raise
                progress["stage"] = "downloading_dataset"
            runtime = self.assert_runtime_capacity(run_dir)
            self.runtime_data = runtime
            if is_benchmark_only:
                progress.update(stage="downloading_candidate_artifact", runtime=runtime)
                self.process_benchmark_only_job(job, run_dir, progress)
                job_finished = True
                return
            # Fail fast before downloading hundreds of dataset crops and the 150MB checkpoint.
            config = metadata.get("training_config") if isinstance(metadata.get("training_config"), dict) else {}
            verify_worker_source_lock(config)
            if canonical_sha256(config) != job.get("config_sha256"):
                raise ValueError("JOB_CONFIG_FINGERPRINT_MISMATCH")
            if (config.get("profile") != job.get("profile")
                    or int(config.get("steps", 0)) < 2
                    or int(config.get("batch_size", 0)) < 1
                    or int(config.get("freeze_epochs", 0)) < 1
                    or config.get("optimizer") != "AdamW"
                    or config.get("scheduler") != "CosineAnnealingLR"
                    or config.get("preprocessing") != "opencv-line-v1"):
                raise ValueError("JOB_TRAINING_PARAMETERS_MISMATCH")
            progress.update(stage="downloading_dataset", runtime=runtime)
            dataset, items = self.dataset(job_id)
            if not dataset or dataset["version_sha256"] != job["manifest_sha256"]:
                raise ValueError("JOB_DATASET_MANIFEST_MISMATCH")
            parent = self.materialize_parent(job, run_dir)
            manifest, receipt, _ = self.materialize_dataset(job_id, dataset, items, run_dir)
            progress.update(stage="training", completed_steps=0,
                            total_steps=int(config["steps"]))
            self.assert_runtime_capacity(run_dir)
            candidate_record = run_dir / "candidate.json"
            stable_candidate = run_dir / "candidate.pth"
            if job.get("run_id") and not (candidate_record.is_file() and stable_candidate.is_file()):
                raise ValueError("PERSISTED_CANDIDATE_REQUIRED_FOR_RUN_RECOVERY")
            if candidate_record.is_file() and stable_candidate.is_file():
                candidate = json.loads(candidate_record.read_text(encoding="utf-8"))
                if sha256_file(stable_candidate) != candidate.get("checkpoint_sha256"):
                    raise ValueError("PERSISTED_CANDIDATE_HASH_MISMATCH")
            else:
                from .train import run_training

                is_remote_store = isinstance(state_store, RemoteBackendJobStateStore)
                if is_remote_store:
                    raw_remote_sync = os.getenv("VIREAD_REMOTE_RESUME_SYNC_INTERVAL_STEPS", "0").strip()
                    try:
                        parsed_remote_sync = int(raw_remote_sync) if raw_remote_sync else 0
                    except ValueError:
                        parsed_remote_sync = 0
                    sync_interval = max(500, parsed_remote_sync) if parsed_remote_sync > 0 else 0
                else:
                    sync_interval = 500
                last_synced_step = [0]

                def persist_training_progress(completed: int, total: int) -> None:
                    progress.update({"stage": "training", "completed_steps": completed, "total_steps": total})
                    if completed > 0 and (completed % 100 == 0 or completed >= total):
                        print(f"Training progress: {completed}/{total} steps", flush=True)
                    if state_store is None or sync_interval <= 0:
                        return
                    if completed <= 0 or completed >= total:
                        return
                    if completed - last_synced_step[0] < sync_interval:
                        return
                    try:
                        state_store.sync()
                        last_synced_step[0] = completed
                    except Exception as sync_exc:
                        logger.warning(
                            "Mid-training resume sync at step %d failed (%s); continuing training on local disk checkpoint",
                            completed,
                            type(sync_exc).__name__,
                        )

                candidate = run_training(
                    profile=job["profile"], manifest_path=str(manifest), output_dir=str(run_dir),
                    parent_checkpoint=str(parent), total_steps=int(config["steps"]),
                    dataset_receipt_path=str(receipt), dataset_version_sha256=job["manifest_sha256"],
                    batch_size=int(config["batch_size"]), seed=int(config["seed"]),
                    resume=(run_dir / "latest.pt").is_file(), freeze_epochs=int(config["freeze_epochs"]),
                    use_fp16=bool(config["fp16"]),
                    job_config_sha256=job["config_sha256"],
                    progress_callback=persist_training_progress,
                )
                temporary = stable_candidate.with_suffix(".tmp")
                shutil.copyfile(candidate["candidate_path"], temporary)
                temporary.replace(stable_candidate)
                candidate["candidate_path"] = str(stable_candidate)
                record_json = json.dumps(candidate, ensure_ascii=False, sort_keys=True)
                record_temporary = candidate_record.with_suffix(".json.tmp")
                record_temporary.write_text(record_json, encoding="utf-8")
                record_temporary.replace(candidate_record)
                stable_manifest = run_dir / "candidate.manifest.json"
                manifest_temporary = stable_manifest.with_suffix(".json.tmp")
                manifest_temporary.write_text(json.dumps(candidate, ensure_ascii=False, sort_keys=True, indent=2),
                                              encoding="utf-8")
                manifest_temporary.replace(stable_manifest)
            if candidate.get("config_sha256") != job.get("config_sha256"):
                raise ValueError("CANDIDATE_CONFIG_FINGERPRINT_MISMATCH")
            if state_store is not None and not isinstance(state_store, RemoteBackendJobStateStore):
                # Commit the finished candidate to local Drive before registering its run in the database.
                state_store.sync()
            progress["stage"] = "uploading_candidate"
            run_id, run_status, stable_candidate = self.upload_candidate(job, candidate, run_dir)
            if run_status == "BENCHMARKED":
                registered_result = self.call(
                    "GET", f"{API_PREFIX}/jobs/{job_id}/runs/{run_id}/result",
                    params={"worker_id": self.worker_id},
                )
                self.call("POST", f"{API_PREFIX}/jobs/{job_id}/finish", json={
                    "worker_id": self.worker_id, "run_id": run_id,
                    "status": registered_result["job_status"],
                    "runtime": self.runtime_data,
                })
                job_finished = True
                return

            # Training is complete once the immutable candidate is registered.
            # A missing evaluation cohort must not turn the run into a failure.
            if not job.get("locked_test_version_id") or not job.get("locked_test_manifest_sha256"):
                self.call("POST", f"{API_PREFIX}/jobs/{job_id}/finish", json={
                    "worker_id": self.worker_id, "run_id": run_id, "status": "CANDIDATE",
                    "runtime": self.runtime_data,
                })
                job_finished = True
                return

            test_job = dict(job)
            test_job["locked_test_version_id"] = job.get("locked_test_version_id")
            test_job["locked_test_manifest_sha256"] = job.get("locked_test_manifest_sha256")
            locked_data, locked_items = self.dataset(job_id, locked_test=True)
            if not locked_data:
                self.call("POST", f"{API_PREFIX}/jobs/{job_id}/finish", json={
                    "worker_id": self.worker_id, "run_id": run_id, "status": "CANDIDATE",
                    "runtime": self.runtime_data,
                })
                job_finished = True
                return
            if str(locked_data["id"]) != str(test_job["locked_test_version_id"]) or locked_data["version_sha256"] != test_job["locked_test_manifest_sha256"]:
                raise ValueError("LOCKED_TEST_VERSION_MISMATCH")
            locked_receipt, _, cache = self.materialize_dataset(job_id, locked_data, locked_items,
                                                                 run_dir, locked_test=True)
            progress["stage"] = "benchmarking"
            original = self._ensure_original_checkpoint(run_dir, reuse_candidates=[parent] if parent else None)
            report_path = run_dir / f"production-{test_job['locked_test_manifest_sha256']}-{job['parent_checkpoint_sha256']}.json"
            if report_path.exists():
                report = json.loads(report_path.read_text(encoding="utf-8"))
            else:
                gc.collect()
                try:
                    import torch
                    if torch.cuda.is_available():
                        torch.cuda.empty_cache()
                except Exception:
                    pass
                from .benchmark import run_locked_benchmark
                report = run_locked_benchmark(
                    manifest_path=str(locked_receipt),
                    expected_manifest_sha256=test_job["locked_test_manifest_sha256"],
                    original_checkpoint=str(original), candidate_checkpoint=str(stable_candidate),
                    candidate_profile=job["profile"], output_path=str(report_path), image_cache_dir=str(cache),
                    parent_checkpoint=str(parent), active_checkpoint=str(parent),
                    parent_profile=str((job.get("active_model") or {}).get("profile") or "ORIGINAL"),
                    active_profile=str((job.get("active_model") or {}).get("profile") or "ORIGINAL"),
                )
            if (report["candidate_checkpoint_sha256"] != candidate["checkpoint_sha256"]
                    or report["locked_manifest_sha256"] != test_job["locked_test_manifest_sha256"]):
                raise ValueError("BENCHMARK_REPORT_HASH_MISMATCH")
            if state_store is not None and not isinstance(state_store, RemoteBackendJobStateStore):
                state_store.sync()
            registered_benchmark = self.call("POST", f"{API_PREFIX}/jobs/{job_id}/benchmarks",
                      params={"worker_id": self.worker_id}, json={
                          "run_id": run_id,
                          "locked_test_version_id": test_job["locked_test_version_id"],
                          "locked_test_manifest_sha256": test_job["locked_test_manifest_sha256"],
                          "parent_checkpoint_sha256": job["parent_checkpoint_sha256"],
                          "active_checkpoint_sha256": job["parent_checkpoint_sha256"],
                          "outputs": [{key: row[key] for key in (
                              "sample_id", "group_id", "original", "candidate", "parent", "active"
                          ) if row.get(key) is not None}
                                      for row in report["outputs"]],
                      })
            resolved_gate = (
                (registered_benchmark or {}).get("gate_status")
                or (report.get("quality_gate") or {}).get("status")
                or report.get("gate_status")
            )
            self.call("POST", f"{API_PREFIX}/jobs/{job_id}/finish", json={
                "worker_id": self.worker_id, "run_id": run_id,
                "status": "BENCHMARKED" if resolved_gate == "V2_WIN" else "QUALITY_GATE_REJECTED",
                "runtime": self.runtime_data,
            })
            job_finished = True
        finally:
            stop.set()
            heartbeat.join(timeout=2)
            if state_store is not None and not job_finished and (
                restore_completed or (run_dir / "latest.pt").is_file() or (run_dir / "candidate.pth").is_file()
            ):
                try:
                    state_store.sync()
                except Exception as sync_exc:
                    logger.warning("Final resume state sync failed (%s)", type(sync_exc).__name__)
            if job_finished:
                self._cleanup_finished_run_dir(run_dir)

    def run_forever(self) -> None:
        logger.info("ViRead Colab worker started; worker id=%s", self.worker_id)
        while True:
            try:
                self.runtime_data = self.assert_runtime_capacity(self.work_root)
                self.report_status("READY")
                job = self.claim()
                if job:
                    logger.info("Claimed training job %s", job["id"])
                    try:
                        self.process_job(job)
                    except Exception as exc:
                        logger.error("Training job %s failed (%s)", job.get("id"), type(exc).__name__)
                        try:
                            self.call("POST", f"{API_PREFIX}/jobs/{job['id']}/finish", json={
                                "worker_id": self.worker_id, "run_id": job.get("run_id"),
                                "status": "FAILED", "error_code": type(exc).__name__.upper()[:64],
                                "runtime": self.runtime_data,
                            })
                        except Exception as finish_exc:
                            logger.error("Could not record job failure (%s)", type(finish_exc).__name__)
                    continue
            except RuntimeError as exc:
                reason = str(exc).upper()[:64]
                state = "WAITING_FOR_GPU" if any(
                    token in reason for token in ("CUDA", "GPU", "VRAM")
                ) else "WAITING_FOR_RESOURCES"
                try:
                    self.report_status(state, reason)
                except Exception as report_exc:
                    logger.error("Could not report Colab capacity (%s)", type(report_exc).__name__)
                logger.warning("Colab worker not ready (%s); queued jobs remain waiting", reason)
                time.sleep(self.poll_seconds)
                continue
            except Exception as exc:
                logger.error("Training queue poll failed (%s)", type(exc).__name__)
            time.sleep(self.poll_seconds)

    def run_job_once(self, training_job_id: str, *, expected_profile: str | None = None) -> bool:
        """Claim and finish exactly one already-dispatched Enterprise execution job."""
        self.runtime_data = self.assert_runtime_capacity(self.work_root)
        self.report_status("READY")
        job = self.claim(training_job_id)
        if not job:
            return False
        if expected_profile and job.get("profile") != expected_profile:
            error = "COLAB_PROFILE_MISMATCH"
            try:
                self.call("POST", f"{API_PREFIX}/jobs/{training_job_id}/finish", json={
                    "worker_id": self.worker_id, "run_id": job.get("run_id"),
                    "status": "FAILED", "error_code": error, "runtime": self.runtime_data,
                })
            finally:
                raise RuntimeError(error)
        try:
            self.process_job(job)
        except Exception as exc:
            try:
                self.call("POST", f"{API_PREFIX}/jobs/{training_job_id}/finish", json={
                    "worker_id": self.worker_id, "run_id": job.get("run_id"),
                    "status": "FAILED", "error_code": type(exc).__name__.upper()[:64],
                    "runtime": self.runtime_data,
                })
            except Exception as finish_exc:
                logger.error("Could not record Enterprise job failure (%s)", type(finish_exc).__name__)
            raise
        return True

    def run_next_job_once(self) -> bool:
        """Claim and process at most one ready job from an interactive Colab session.

        Unlike ``run_forever``, this method performs one queue request and exits, so
        a free browser runtime is not used as an unattended background poller.
        """
        try:
            self.runtime_data = self.assert_runtime_capacity(self.work_root)
        except RuntimeError as exc:
            reason = str(exc).upper()[:64]
            state = ("WAITING_FOR_GPU" if any(
                token in reason for token in ("CUDA", "GPU", "VRAM")
            ) else "WAITING_FOR_RESOURCES")
            try:
                self.report_status(state, reason)
            except Exception as report_exc:
                logger.error("Could not report Colab capacity (%s)", type(report_exc).__name__)
            raise

        self.report_status("READY")
        job = self.claim()
        if not job:
            return False

        job_id = str(job["id"])
        try:
            self.process_job(job)
        except Exception as exc:
            try:
                self.call("POST", f"{API_PREFIX}/jobs/{job_id}/finish", json={
                    "worker_id": self.worker_id, "run_id": job.get("run_id"),
                    "status": "FAILED", "error_code": type(exc).__name__.upper()[:64],
                    "runtime": self.runtime_data,
                })
            except Exception as finish_exc:
                logger.error("Could not record one-shot job failure (%s)", type(finish_exc).__name__)
            raise
        return True


def run_worker(
    api_base: str,
    token: str,
    work_root: str | Path,
    *,
    poll_seconds: int = 30,
    drive_root: str | Path | None = None,
    resume_root: str | Path | None = None,
    use_remote_resume_store: bool = False,
) -> None:
    ColabWorker(
        api_base,
        token,
        work_root,
        poll_seconds=poll_seconds,
        drive_root=drive_root,
        resume_root=resume_root,
        use_remote_resume_store=use_remote_resume_store,
    ).run_forever()


def run_next_job_once(
    api_base: str,
    token: str,
    work_root: str | Path,
    *,
    drive_root: str | Path | None = None,
    resume_root: str | Path | None = None,
    use_remote_resume_store: bool = False,
) -> bool:
    """Process no more than one ready job; intended for a user-started Colab cell."""
    return ColabWorker(
        api_base,
        token,
        work_root,
        drive_root=drive_root,
        resume_root=resume_root,
        use_remote_resume_store=use_remote_resume_store,
    ).run_next_job_once()
