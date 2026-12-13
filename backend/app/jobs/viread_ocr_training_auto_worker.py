from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import logging
import os
import shutil
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import text

from app.database.session import AsyncSessionLocal
from app.diagnostic_logging import log_diagnostic
from app.jobs.viread_ocr_outbox_worker import is_flow2_ingestion_paused
from app.services.storage_service import download_object
from app.services.training_storage import is_gdrive_ref
from app.services.viread_drive_connection_service import VireadDriveConnectionService
from app.services.viread_ocr_training_service import (
    MAX_SHARD_BYTES,
    ORIGINAL_ARCHITECTURE_SHA256,
    ORIGINAL_SHA256,
    ORIGINAL_VOCAB_SHA256,
    VireadOcrTrainingService,
    _is_flow2_profile,
)
from app.services.worker_telemetry import (
    persist_worker_heartbeat_with_factory,
    record_worker_error,
    record_worker_success,
)

logger = logging.getLogger(__name__)
POLL_SECONDS = 20
LEASE_SECONDS = 900
MAX_ATTEMPTS = 3
DEFAULT_FLOW2_CANDIDATE_RETENTION_DAYS = 14
DEFAULT_FLOW2_KEEP_LATEST_CANDIDATES = 3
DEFAULT_FLOW2_RESUME_RETENTION_DAYS = 7
DEFAULT_FLOW2_PRUNE_BATCH_LIMIT = 2

_FLOW2_PRUNE_REQUIRED_TABLES: tuple[str, ...] = (
    "viread_ocr_training_runs",
    "viread_ocr_checkpoint_chunks",
    "viread_ocr_training_jobs",
    "viread_ocr_active_model",
    "viread_ocr_model_decisions",
    "viread_ocr_drive_connections",
)
_UNRESOLVED_JOB_STATUSES: tuple[str, ...] = (
    "QUEUED",
    "LOCAL_RUNNING",
    "FALLBACK_QUEUED_COLAB",
    "COLAB_RUNNING",
    "WAITING_FOR_DATA",
    "WAITING_FOR_COLAB_WORKER",
    "COLAB_SUBMITTING",
    "COLAB_SUBMITTED",
    "COLAB_EXECUTING",
    "BLOCKED_CONFIGURATION",
    "BLOCKED",
    "CANDIDATE",
)
_TERMINAL_RESUME_JOB_STATUSES: tuple[str, ...] = (
    "FAILED",
    "CANCELLED",
    "QUALITY_GATE_REJECTED",
)


async def _download_training_object(
    reference: str,
    *,
    expected_sha256: str | None = None,
) -> bytes:
    """Read a training artifact from Google Drive (gdrive://) or legacy Supabase Storage."""
    if is_gdrive_ref(reference):
        async with AsyncSessionLocal() as db:
            router = await VireadDriveConnectionService(db).build_artifact_router()
        return await asyncio.to_thread(router.get, reference, expected_sha256=expected_sha256)
    return await asyncio.to_thread(download_object, reference)


def _sha256_file_sync(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def _valid_cached_file(path: Path, digest: str) -> bool:
    return path.is_file() and _sha256_file_sync(path) == digest


def _write_bytes_atomic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_bytes(data)
    temporary.replace(path)


def _read_json_sync(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _write_json_sync(path: Path, payload: Any) -> None:
    _write_bytes_atomic(path, json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8"))


def _write_handle_chunk_sync(handle, data: bytes, aggregate_digest) -> None:
    handle.write(data)
    aggregate_digest.update(data)


async def _stream_training_object_to_file(
    reference: str,
    handle,
    aggregate_digest,
    *,
    expected_bytes: int,
    expected_sha256: str,
) -> None:
    if is_gdrive_ref(reference):
        async with AsyncSessionLocal() as db:
            router = await VireadDriveConnectionService(db).build_artifact_router()

        def _copy() -> tuple[int, str]:
            shard_digest = hashlib.sha256()
            count = 0
            for block in router.open_stream(reference, expected_sha256=expected_sha256):
                handle.write(block)
                shard_digest.update(block)
                aggregate_digest.update(block)
                count += len(block)
            return count, shard_digest.hexdigest()

        count, actual_sha = await asyncio.to_thread(_copy)
        if count != expected_bytes or actual_sha != expected_sha256:
            raise ValueError("ACTIVE_CHECKPOINT_SHARD_MISMATCH")
        return

    data = await asyncio.to_thread(download_object, reference)
    if len(data) != expected_bytes or hashlib.sha256(data).hexdigest() != expected_sha256:
        raise ValueError("ACTIVE_CHECKPOINT_SHARD_MISMATCH")
    await asyncio.to_thread(_write_handle_chunk_sync, handle, data, aggregate_digest)


def _work_root() -> Path:
    configured = os.getenv("VIETOCR_TRAINING_WORK_DIR", "").strip()
    return Path(configured) if configured else Path(tempfile.gettempdir())


def _read_proc_meminfo(meminfo_path: Path) -> dict[str, int]:
    values: dict[str, int] = {}
    try:
        for line in meminfo_path.read_text(encoding="ascii", errors="ignore").splitlines():
            if ":" not in line:
                continue
            key, rest = line.split(":", 1)
            parts = rest.strip().split()
            if parts and parts[0].isdigit():
                values[key.strip()] = int(parts[0]) * 1024
    except OSError:
        return {}
    return values


def _read_cgroup_stat(stat_path: Path) -> dict[str, int]:
    values: dict[str, int] = {}
    try:
        for line in stat_path.read_text(encoding="ascii", errors="ignore").splitlines():
            parts = line.strip().split()
            if len(parts) >= 2 and parts[1].isdigit():
                values[parts[0]] = int(parts[1])
    except OSError:
        return {}
    return values


def _available_ram_bytes_linux(
    *,
    meminfo_path: Path = Path("/proc/meminfo"),
    cgroup_root: Path = Path("/sys/fs/cgroup"),
) -> int:
    meminfo = _read_proc_meminfo(meminfo_path)
    if "MemAvailable" in meminfo:
        available = meminfo["MemAvailable"]
    elif any(k in meminfo for k in ("MemFree", "Buffers", "Cached", "SReclaimable")):
        available = sum(
            meminfo.get(k, 0) for k in ("MemFree", "Buffers", "Cached", "SReclaimable")
        )
    else:
        available = int(os.sysconf("SC_AVPHYS_PAGES") * os.sysconf("SC_PAGE_SIZE"))

    # Cgroup v2
    v2_max = cgroup_root / "memory.max"
    v2_cur = cgroup_root / "memory.current"
    v2_stat = cgroup_root / "memory.stat"
    cgroup_applied = False
    try:
        maximum = v2_max.read_text(encoding="ascii").strip()
        if maximum.isdigit():
            current = int(v2_cur.read_text(encoding="ascii").strip())
            stat = _read_cgroup_stat(v2_stat)
            reclaimable = stat.get("inactive_file", 0) + stat.get("slab_reclaimable", 0)
            used = max(0, current - reclaimable)
            available = min(available, max(0, int(maximum) - used))
            cgroup_applied = True
    except (OSError, ValueError):
        pass

    # Cgroup v1 fallback
    if not cgroup_applied:
        v1_max = cgroup_root / "memory" / "memory.limit_in_bytes"
        v1_cur = cgroup_root / "memory" / "memory.usage_in_bytes"
        v1_stat = cgroup_root / "memory" / "memory.stat"
        try:
            maximum = v1_max.read_text(encoding="ascii").strip()
            if maximum.isdigit():
                current = int(v1_cur.read_text(encoding="ascii").strip())
                stat = _read_cgroup_stat(v1_stat)
                reclaimable = stat.get("total_inactive_file", stat.get("inactive_file", 0))
                used = max(0, current - reclaimable)
                available = min(available, max(0, int(maximum) - used))
        except (OSError, ValueError):
            pass
    return available


def _available_ram_bytes() -> int:
    if os.name == "nt":
        import ctypes

        class MemoryStatusEx(ctypes.Structure):
            _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                        ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                        ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                        ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]

        memory = MemoryStatusEx()
        memory.dwLength = ctypes.sizeof(memory)
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(memory)):
            raise OSError("GlobalMemoryStatusEx failed")
        return int(memory.ullAvailPhys)
    return _available_ram_bytes_linux()


def available_ram_bytes() -> int:
    return _available_ram_bytes()


def local_training_capacity() -> tuple[bool, dict[str, Any]]:
    """Require a real CUDA runtime and configurable free VRAM/disk before claiming local work."""
    local_enabled = os.getenv("VIREAD_LOCAL_TRAINING_ENABLED", "false").strip().lower() in {
        "1", "true", "yes", "on",
    }
    if not local_enabled:
        return False, {"reason": "LOCAL_TRAINING_DISABLED"}
    minimum_vram = int(os.getenv("VIETOCR_TRAINING_MIN_VRAM_MIB", "6144"))
    minimum_ram = int(os.getenv("VIETOCR_TRAINING_MIN_RAM_GB", "8")) * 1024**3
    minimum_disk = int(os.getenv("VIETOCR_TRAINING_MIN_DISK_GB", "8")) * 1024**3
    details: dict[str, Any] = {"minimum_vram_mib": minimum_vram,
                               "minimum_ram_bytes": minimum_ram,
                               "minimum_disk_bytes": minimum_disk}
    try:
        import torch

        if not torch.cuda.is_available():
            return False, {**details, "reason": "CUDA_UNAVAILABLE", "torch_version": torch.__version__}
        free_bytes, total_bytes = torch.cuda.mem_get_info(0)
        if not getattr(torch.version, "cuda", None):
            return False, {**details, "reason": "PYTORCH_CPU_BUILD", "torch_version": torch.__version__}
        details.update({"device": torch.cuda.get_device_name(0),
                        "cuda_version": torch.version.cuda,
                        "device_capability": list(torch.cuda.get_device_capability(0)),
                        "vram_free_bytes": int(free_bytes),
                        "vram_total_bytes": int(total_bytes), "torch_version": torch.__version__})
        if free_bytes < minimum_vram * 1024**2:
            return False, {**details, "reason": "INSUFFICIENT_VRAM"}
    except Exception as exc:
        return False, {**details, "reason": "CUDA_PROBE_FAILED", "error_type": type(exc).__name__}
    try:
        available_ram = _available_ram_bytes()
        details["ram_available_bytes"] = available_ram
        if available_ram < minimum_ram:
            return False, {**details, "reason": "INSUFFICIENT_RAM"}
    except Exception as exc:
        return False, {**details, "reason": "RAM_PROBE_FAILED", "error_type": type(exc).__name__}
    work_root = _work_root()
    try:
        work_root.mkdir(parents=True, exist_ok=True)
        free_disk = shutil.disk_usage(work_root).free
        details["disk_free_bytes"] = free_disk
        if free_disk < minimum_disk:
            return False, {**details, "reason": "INSUFFICIENT_DISK"}
    except OSError as exc:
        return False, {**details, "reason": "WORK_DIRECTORY_UNAVAILABLE", "error_type": type(exc).__name__}
    return True, {**details, "reason": "LOCAL_GPU_READY"}


async def _has_unresolved_training_job(db) -> bool:
    result = await db.execute(text("""
        SELECT EXISTS (
            SELECT 1 FROM public.viread_ocr_training_jobs
            WHERE status IN (
                'QUEUED', 'LOCAL_RUNNING', 'FALLBACK_QUEUED_COLAB', 'COLAB_RUNNING',
                'WAITING_FOR_COLAB_WORKER', 'COLAB_SUBMITTING', 'COLAB_SUBMITTED',
                'COLAB_EXECUTING', 'BLOCKED_CONFIGURATION'
            )
              AND COALESCE(metadata->>'operation','TRAIN') <> 'BENCHMARK_ONLY'
        )
    """))
    return bool(result.scalar_one())


_CLOSED_UNBENCHMARKED_DISPOSITIONS = frozenset({
    "closed_unbenchmarked_candidate",
    "closed_config_lineage_mismatch",
})


def next_job_generation(latest_generation: int | None, disposition: str | None) -> int | None:
    """Only an explicitly closed candidate may create a replacement generation."""
    if latest_generation is None:
        return 1
    if disposition in _CLOSED_UNBENCHMARKED_DISPOSITIONS:
        return int(latest_generation) + 1
    return None


async def _ensure_automatic_locked_test(actor_id: UUID | None = None) -> dict[str, Any] | None:
    """Create/use a sealed test only from real, verified holdout samples."""
    if is_flow2_ingestion_paused():
        return None
    async with AsyncSessionLocal() as db:
        effective_actor_id = actor_id
        if effective_actor_id is None:
            actor = await db.execute(text("""
                SELECT actor_id FROM public.viread_ocr_outbox
                WHERE status='DONE' AND actor_id IS NOT NULL
                ORDER BY updated_at DESC LIMIT 1
            """))
            effective_actor_id = actor.scalar_one_or_none()
        if effective_actor_id is None:
            actor = await db.execute(text("""
                SELECT created_by FROM public.viread_ocr_dataset_versions
                WHERE source_flow IN ('FLOW2_EXTERNAL_TRDG','FLOW2_EXTERNAL','FLOW1_VERIFIED')
                  AND created_by IS NOT NULL
                ORDER BY created_at DESC LIMIT 1
            """))
            effective_actor_id = actor.scalar_one_or_none()
        if effective_actor_id is None:
            admin_row = await db.execute(text("""
                SELECT id FROM public.profiles
                WHERE lower(COALESCE(to_jsonb(profiles)->>'role', '')) = 'admin'
                ORDER BY id LIMIT 1
            """))
            effective_actor_id = admin_row.scalar_one_or_none()
        if effective_actor_id is None:
            await db.commit()
            return None
        readiness = await VireadOcrTrainingService(db).ensure_locked_test(UUID(str(effective_actor_id)))
        if (readiness.get("status") != "READY" or not readiness.get("version_id")
                or not readiness.get("manifest_sha256")):
            return None
        return readiness


async def _resolve_unconsumed_locked_test(
    db,
    locked_test: dict[str, Any] | None,
) -> tuple[str | None, str | None]:
    """Return `(version_id, manifest_sha256)` only when `locked_test` is READY and still unconsumed."""
    if not isinstance(locked_test, dict) or locked_test.get("status") != "READY":
        return None, None
    version_id = locked_test.get("version_id")
    manifest_sha = locked_test.get("manifest_sha256")
    if not version_id or not manifest_sha:
        return None, None
    check = await db.execute(text("""
        SELECT locked.id
        FROM public.viread_ocr_dataset_versions locked
        WHERE locked.id = CAST(:locked_test_id AS uuid)
          AND locked.version_sha256 = :locked_test_sha
          AND locked.source_flow = 'LOCKED_TEST'
          AND locked.is_locked_test = TRUE
          AND NOT EXISTS (
              SELECT 1 FROM public.viread_ocr_benchmarks b
              WHERE b.locked_test_version_id = locked.id
          )
          AND NOT EXISTS (
              SELECT 1 FROM public.viread_ocr_evaluation_cohorts c
              JOIN public.viread_ocr_benchmarks b ON b.evaluation_cohort_id = c.id
              WHERE c.dataset_version_id = locked.id
          )
    """), {"locked_test_id": str(version_id), "locked_test_sha": str(manifest_sha)})
    if check.scalar_one_or_none() is None:
        return None, None
    return str(version_id), str(manifest_sha)


def _training_int_setting(name: str, default: int, minimum: int, maximum: int | None = None) -> int:
    """Reject invalid server settings before pinning a job that no worker can run."""
    raw = (os.getenv(name) or "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        raise HTTPException(status_code=503, detail=f"{name} must be an integer") from None
    if value < minimum or (maximum is not None and value > maximum):
        bounds = f"between {minimum} and {maximum}" if maximum is not None else f"at least {minimum}"
        raise HTTPException(status_code=503, detail=f"{name} must be {bounds}")
    return value


def _training_config(profile: str, repo_root: Path) -> tuple[dict[str, Any], str]:
    repo_root = repo_root.resolve()
    if str(repo_root) not in sys.path:
        sys.path.insert(0, str(repo_root))
    from ai.vietocr_v2.contracts import canonical_sha256

    is_flow2 = _is_flow2_profile(profile)
    config = {
        "config_schema_version": "viread-training-job-config-v2",
        "profile": profile,
        "steps": _training_int_setting("VIETOCR_TRAINING_STEPS", 5000, 2),
        "batch_size": _training_int_setting("VIETOCR_TRAINING_BATCH_SIZE", 16 if is_flow2 else 8, 1),
        "freeze_epochs": _training_int_setting("VIETOCR_TRAINING_FREEZE_EPOCHS", 3 if is_flow2 else 5, 1),
        "seed": _training_int_setting("VIETOCR_TRAINING_SEED", 20261113, 0, 2**32 - 1),
        "fp16": True, "scheduler": "CosineAnnealingLR", "optimizer": "AdamW",
        "preprocessing": "opencv-line-v1",
        "architecture_sha256": ORIGINAL_ARCHITECTURE_SHA256,
        "vocabulary_sha256": ORIGINAL_VOCAB_SHA256,
    }
    config["trainer_sha256"] = hashlib.sha256(
        (repo_root / "ai" / "vietocr_v2" / "train.py").read_bytes()
    ).hexdigest()
    config["requirements_sha256"] = hashlib.sha256(
        (repo_root / "ai" / "vietocr_v2" / "requirements.txt").read_bytes()
    ).hexdigest()
    config["colab_requirements_sha256"] = hashlib.sha256(
        (repo_root / "ai" / "vietocr_v2" / "requirements-colab.txt").read_bytes()
    ).hexdigest()
    config_sha = canonical_sha256(config)
    return config, config_sha


async def _set_job(job_id: UUID, *, status: str, target: str | None = None,
                   run_id: UUID | None = None, error_code: str | None = None,
                   metadata: dict[str, Any] | None = None, retry_delay: int = 0,
                   worker_id: str | None = None) -> None:
    async with AsyncSessionLocal() as db:
        await db.execute(text("""
            UPDATE public.viread_ocr_training_jobs
            SET status=:status, target=COALESCE(:target, target), run_id=COALESCE(:run_id, run_id),
                last_error_code=:error_code, lease_expires_at=NULL, worker_id=NULL,
                available_at=now() + (:retry_delay * interval '1 second'),
                metadata=metadata || CAST(:metadata AS jsonb), updated_at=now()
            WHERE id=:id
              AND (CAST(:worker_id AS text) IS NULL
                   OR (worker_id=:worker_id AND status='LOCAL_RUNNING' AND lease_expires_at > now()))
        """), {"id": job_id, "status": status, "target": target, "run_id": run_id,
              "error_code": error_code, "retry_delay": retry_delay,
              "metadata": json.dumps(metadata or {}), "worker_id": worker_id})
        await db.commit()


def flow1_dataset_readiness(counts: dict[str, int]) -> tuple[bool, str | None]:
    """Apply the existing Flow 1 real/TRDG limits without lowering them to make a dataset ready."""
    limits = {"FLOW2_EXTERNAL": (500, 1_000), "FLOW2_TRDG": (20_000, 50_000)}
    for flow, (minimum, maximum) in limits.items():
        count = int(counts.get(flow, 0))
        if count < minimum:
            return False, f"{flow}_BELOW_MINIMUM"
        if count > maximum:
            return False, f"{flow}_ABOVE_MAXIMUM"
        if not int(counts.get(f"{flow}_train", 0)) or not int(counts.get(f"{flow}_validation", 0)):
            return False, f"{flow}_TRAIN_AND_VALIDATION_REQUIRED"
    return True, None


def colab_failure_action(execution_number: int, run_id: Any) -> tuple[str, str | None]:
    """Retry failed executions only before they create partial registered run state."""
    if run_id is not None:
        return "BLOCKED", "COLAB_RETRY_REQUIRES_RUN_RECOVERY"
    if execution_number >= MAX_ATTEMPTS:
        return "FAILED", "COLAB_EXECUTION_RETRY_LIMIT"
    return "WAITING_FOR_COLAB_WORKER", "COLAB_EXECUTION_FAILED"


def dataset_snapshot_count_matches(declared_count: int, materialized_count: int | None) -> bool:
    """Refuse to launch a paid worker when DB rows disagree with the immutable receipt count."""
    return materialized_count is not None and declared_count >= 0 and declared_count == materialized_count


async def _schedule_ready_flow1(locked_test: dict[str, Any] | None = None) -> int:
    result = await _schedule_ready_flow1_detailed(locked_test)
    return int(result["scheduled"])


async def _schedule_ready_flow1_detailed(
    locked_test: dict[str, Any] | None = None,
    *,
    dataset_version_id: UUID | None = None,
    actor_id: UUID | None = None,
) -> dict[str, Any]:
    """Enqueue an immutable Flow 1 job when its training dataset meets its contract."""
    async with AsyncSessionLocal() as db:
        await db.execute(text("SELECT pg_advisory_xact_lock(hashtext('viread_training_job_schedule'))"))
        if await _has_unresolved_training_job(db):
            return {"scheduled": 0, "reason": "UNRESOLVED_TRAINING_JOB_EXISTS"}
        result = await db.execute(text("""
            SELECT version.id AS dataset_version_id, version.version_sha256,
                   version.created_by, version.created_at,
                   count(*) FILTER (WHERE sample.source_flow='FLOW2_EXTERNAL')::integer AS external_count,
                   count(*) FILTER (WHERE sample.source_flow='FLOW2_TRDG')::integer AS trdg_count,
                   count(*) FILTER (WHERE sample.source_flow='FLOW2_EXTERNAL' AND sample.split='train')::integer AS external_train,
                   count(*) FILTER (WHERE sample.source_flow='FLOW2_EXTERNAL' AND sample.split='validation')::integer AS external_validation,
                   count(*) FILTER (WHERE sample.source_flow='FLOW2_TRDG' AND sample.split='train')::integer AS trdg_train,
                   count(*) FILTER (WHERE sample.source_flow='FLOW2_TRDG' AND sample.split='validation')::integer AS trdg_validation
            FROM public.viread_ocr_dataset_versions version
            JOIN public.viread_ocr_samples sample ON sample.dataset_version_id=version.id
            WHERE version.source_flow='FLOW2_EXTERNAL_TRDG' AND version.is_locked_test=FALSE
              AND (CAST(:requested_id AS uuid) IS NULL OR version.id=CAST(:requested_id AS uuid))
              AND COALESCE(to_jsonb(version)->>'dataset_status', 'ACTIVE')='ACTIVE'
              AND (version.created_by IS NOT NULL OR CAST(:actor_id AS uuid) IS NOT NULL)
            GROUP BY version.id HAVING count(*)=version.sample_count
            ORDER BY version.created_at, version.id
        """), {"requested_id": dataset_version_id, "actor_id": actor_id})
        datasets = [dict(row) for row in result.mappings().all()]
        eligible = []
        reason = "NO_ELIGIBLE_FLOW1_DATASET"
        for dataset in datasets:
            counts = {
                "FLOW2_EXTERNAL": dataset["external_count"],
                "FLOW2_TRDG": dataset["trdg_count"],
                "FLOW2_EXTERNAL_train": dataset["external_train"],
                "FLOW2_EXTERNAL_validation": dataset["external_validation"],
                "FLOW2_TRDG_train": dataset["trdg_train"],
                "FLOW2_TRDG_validation": dataset["trdg_validation"],
            }
            ready, problem = flow1_dataset_readiness(counts)
            if ready:
                eligible.append((dataset, counts))
            elif problem:
                reason = problem
        if not eligible:
            return {"scheduled": 0, "reason": reason}
        parent = await db.execute(text("""
            SELECT checkpoint_sha256 FROM public.viread_ocr_active_model WHERE singleton=TRUE
        """))
        parent_sha = parent.scalar_one_or_none()
        if not parent_sha:
            return {"scheduled": 0, "reason": "NO_ACTIVE_PARENT_MODEL"}
        repo_root = Path(__file__).resolve().parents[3]
        training_config, config_sha = await asyncio.to_thread(
            _training_config, "FLOW1_EXTERNAL_TRDG", repo_root
        )
        locked_test_id, locked_test_sha = await _resolve_unconsumed_locked_test(db, locked_test)
        evaluation_status = (
            "LOCKED_TEST_PINNED" if (locked_test_id and locked_test_sha) else "WAITING_FOR_HOLDOUT"
        )
        for selected, counts in eligible:
            prior = await db.execute(text("""
                SELECT generation, metadata->>'candidate_disposition' AS disposition
                FROM public.viread_ocr_training_jobs
                WHERE profile='FLOW1_EXTERNAL_TRDG' AND dataset_version_id=:dataset_id
                  AND manifest_sha256=:manifest_sha AND config_sha256=:config_sha
                  AND parent_checkpoint_sha256=:parent_sha
                  AND locked_test_version_id IS NOT DISTINCT FROM CAST(:locked_test_id AS uuid)
                ORDER BY generation DESC LIMIT 1 FOR UPDATE
            """), {"dataset_id": selected["dataset_version_id"], "manifest_sha": selected["version_sha256"],
                  "config_sha": config_sha, "parent_sha": parent_sha, "locked_test_id": locked_test_id})
            prior_row = prior.mappings().first()
            generation = next_job_generation(
                int(prior_row["generation"]) if prior_row else None,
                prior_row["disposition"] if prior_row else None,
            )
            if generation is not None:
                break
        else:
            await db.commit()
            return {"scheduled": 0, "reason": "ALREADY_TRAINED_FOR_CURRENT_DATASET_AND_CONFIG"}
        local_ready, hardware = await asyncio.to_thread(local_training_capacity)
        target = "LOCAL" if local_ready else "COLAB"
        initial_status = "QUEUED" if local_ready else "WAITING_FOR_COLAB_WORKER"
        inserted = await db.execute(text("""
            INSERT INTO public.viread_ocr_training_jobs
                (profile, dataset_version_id, manifest_sha256, config_sha256, parent_checkpoint_sha256,
                 locked_test_version_id, locked_test_manifest_sha256, generation,
                 target, status, created_by, metadata)
            VALUES ('FLOW1_EXTERNAL_TRDG', :dataset_id, :manifest_sha, :config_sha, :parent_sha,
                    CAST(:locked_test_id AS uuid), :locked_test_sha, :generation,
                    :target, :status, :actor_id, CAST(:metadata AS jsonb))
            ON CONFLICT DO NOTHING
            RETURNING id
        """), {"dataset_id": selected["dataset_version_id"], "manifest_sha": selected["version_sha256"],
              "config_sha": config_sha, "parent_sha": parent_sha,
              "locked_test_id": locked_test_id, "locked_test_sha": locked_test_sha,
              "target": target, "status": initial_status,
              "generation": generation,
              "actor_id": actor_id or selected["created_by"], "metadata": json.dumps({
                  "hardware": hardware, "train_count": counts["FLOW2_EXTERNAL_train"] + counts["FLOW2_TRDG_train"],
                  "validation_count": counts["FLOW2_EXTERNAL_validation"] + counts["FLOW2_TRDG_validation"],
                  "components": {key: value for key, value in counts.items() if not key.endswith(("_train", "_validation"))},
                  "training_config": training_config,
                  "evaluation_status": evaluation_status})})
        new_job_id = inserted.scalar_one_or_none()
        await db.commit()
        return {
            "scheduled": int(new_job_id is not None),
            "reason": "JOB_ENQUEUED" if new_job_id else "JOB_CONFLICT",
            "job_id": str(new_job_id) if new_job_id else None,
            "status": initial_status if new_job_id else None,
            "target": target,
            "dataset_version_id": str(selected["dataset_version_id"]),
            "manifest_sha256": selected["version_sha256"],
            "evaluation_status": evaluation_status,
            "locked_test_version_id": locked_test_id,
            "train_count": counts["FLOW2_EXTERNAL_train"] + counts["FLOW2_TRDG_train"],
            "validation_count": counts["FLOW2_EXTERNAL_validation"] + counts["FLOW2_TRDG_validation"],
        }


async def trigger_flow1_schedule_once(*, actor_id: UUID, dataset_version_id: UUID) -> dict[str, Any]:
    """Allow an Admin to queue a specific registered version with background scheduling disabled."""
    await _expire_exhausted_jobs()
    locked_test = await _ensure_automatic_locked_test(actor_id=actor_id)
    return await _schedule_ready_flow1_detailed(
        locked_test, actor_id=actor_id, dataset_version_id=dataset_version_id,
    )


async def _schedule_ready_flow2_detailed(
    locked_test: dict[str, Any] | None = None,
    *,
    actor_id: UUID | None = None,
) -> dict[str, Any]:
    """Snapshot committed VERIFIED samples and enqueue once train/validation are ready."""
    if os.getenv("VIREAD_FLOW2_INGESTION_PAUSED", "false").strip().lower() in {
        "1",
        "true",
        "yes",
        "on",
    }:
        return {"scheduled": 0, "reason": "FLOW2_INGESTION_PAUSED"}
    async with AsyncSessionLocal() as db:
        await db.execute(text("SELECT pg_advisory_xact_lock(hashtext('viread_training_job_schedule'))"))
        if await _has_unresolved_training_job(db):
            return {"scheduled": 0, "reason": "UNRESOLVED_TRAINING_JOB_EXISTS"}
        effective_actor_id = actor_id
        if effective_actor_id is None:
            actor = await db.execute(text("""
                SELECT actor_id FROM public.viread_ocr_outbox
                WHERE status='DONE' AND actor_id IS NOT NULL
                ORDER BY updated_at DESC LIMIT 1
            """))
            effective_actor_id = actor.scalar_one_or_none()
        if effective_actor_id is None:
            admin_row = await db.execute(text("""
                SELECT id FROM public.profiles
                WHERE lower(COALESCE(to_jsonb(profiles)->>'role', '')) = 'admin'
                ORDER BY id LIMIT 1
            """))
            effective_actor_id = admin_row.scalar_one_or_none()
        if effective_actor_id is None:
            return {"scheduled": 0, "reason": "NO_ADMIN_ACTOR_AVAILABLE"}
        overview = await VireadOcrTrainingService(db).admin_verified_manifest(
            effective_actor_id, limit=1, offset=0
        )
        dataset_id = overview.get("dataset_version_id")
        manifest_sha = overview.get("manifest_sha256")
        if not dataset_id or not manifest_sha:
            return {"scheduled": 0, "reason": "NO_ELIGIBLE_FLOW2_SAMPLES"}
        # Building the snapshot commits/releases its transaction. Serialize again
        # before checking the parent, locked test and inserting a new job.
        await db.execute(text("SELECT pg_advisory_xact_lock(hashtext('viread_training_job_schedule'))"))
        if await _has_unresolved_training_job(db):
            return {"scheduled": 0, "reason": "UNRESOLVED_TRAINING_JOB_EXISTS"}
        result = await db.execute(text("""
            SELECT count(*) FILTER (WHERE split='train')::integer AS train_count,
                   count(*) FILTER (WHERE split='validation')::integer AS validation_count
            FROM public.viread_ocr_samples WHERE dataset_version_id=:dataset_id
        """), {"dataset_id": dataset_id})
        counts = result.mappings().one()
        parent = await db.execute(text("""
            SELECT checkpoint_sha256 FROM public.viread_ocr_active_model WHERE singleton=TRUE
        """))
        parent_sha = parent.scalar_one_or_none()
        if not parent_sha:
            return {
                "scheduled": 0,
                "reason": "NO_ACTIVE_PARENT_MODEL",
                "dataset_version_id": str(dataset_id),
                "manifest_sha256": manifest_sha,
            }
        has_splits = bool(counts["train_count"] and counts["validation_count"])
        if not has_splits:
            return {
                "scheduled": 0,
                "reason": "TRAIN_AND_VALIDATION_REQUIRED",
                "dataset_version_id": str(dataset_id),
                "manifest_sha256": manifest_sha,
                "train_count": int(counts["train_count"] or 0),
                "validation_count": int(counts["validation_count"] or 0),
            }
        locked_test_id, locked_test_sha = await _resolve_unconsumed_locked_test(db, locked_test)
        if not locked_test_id or not locked_test_sha:
            await db.commit()
            return {
                "scheduled": 0,
                "reason": "LOCKED_TEST_REQUIRED_BEFORE_TRAINING",
                "dataset_version_id": str(dataset_id),
                "manifest_sha256": manifest_sha,
            }
        local_ready, hardware = await asyncio.to_thread(local_training_capacity)
        target = "LOCAL" if local_ready else "COLAB"
        initial_status = "QUEUED" if local_ready else "WAITING_FOR_COLAB_WORKER"
        repo_root = Path(__file__).resolve().parents[3]
        training_config, config_sha = await asyncio.to_thread(
            _training_config, "FLOW2_ADMIN_VERIFIED", repo_root
        )
        evaluation_status = "LOCKED_TEST_PINNED"
        prior = await db.execute(text("""
            SELECT generation, metadata->>'candidate_disposition' AS disposition
            FROM public.viread_ocr_training_jobs
            WHERE profile='FLOW2_ADMIN_VERIFIED' AND dataset_version_id=:dataset_id
              AND manifest_sha256=:manifest_sha AND config_sha256=:config_sha
              AND parent_checkpoint_sha256=:parent_sha
            ORDER BY generation DESC LIMIT 1 FOR UPDATE
        """), {"dataset_id": dataset_id, "manifest_sha": manifest_sha,
              "config_sha": config_sha, "parent_sha": parent_sha})
        prior_row = prior.mappings().first()
        generation = next_job_generation(
            int(prior_row["generation"]) if prior_row else None,
            prior_row["disposition"] if prior_row else None,
        )
        if generation is None:
            await db.commit()
            return {
                "scheduled": 0,
                "reason": "ALREADY_TRAINED_FOR_CURRENT_DATASET_AND_CONFIG",
                "dataset_version_id": str(dataset_id),
                "manifest_sha256": manifest_sha,
                "config_sha256": config_sha,
                "parent_checkpoint_sha256": parent_sha,
                "train_count": int(counts["train_count"]),
                "validation_count": int(counts["validation_count"]),
            }
        inserted = await db.execute(text("""
            INSERT INTO public.viread_ocr_training_jobs
                (profile, dataset_version_id, manifest_sha256, config_sha256, parent_checkpoint_sha256,
                 locked_test_version_id, locked_test_manifest_sha256, generation,
                 target, status, created_by, metadata)
            VALUES ('FLOW2_ADMIN_VERIFIED', :dataset_id, :manifest_sha, :config_sha, :parent_sha,
                    CAST(:locked_test_id AS uuid), :locked_test_sha, :generation,
                    :target, :status, :actor_id, CAST(:metadata AS jsonb))
            ON CONFLICT DO NOTHING
            RETURNING id
        """), {"dataset_id": dataset_id, "manifest_sha": manifest_sha, "config_sha": config_sha,
              "parent_sha": parent_sha,
              "locked_test_id": locked_test_id, "locked_test_sha": locked_test_sha,
              "target": target, "status": initial_status,
              "generation": generation,
              "actor_id": effective_actor_id, "metadata": json.dumps({"hardware": hardware,
                                                                      "train_count": counts["train_count"],
                                                                      "validation_count": counts["validation_count"],
                                                                      "training_config": training_config,
                                                                      "evaluation_status": evaluation_status})})
        new_job_id = inserted.scalar_one_or_none()
        await db.commit()
        return {
            "scheduled": 1 if new_job_id else 0,
            "reason": "JOB_ENQUEUED" if new_job_id else "JOB_CONFLICT",
            "job_id": str(new_job_id) if new_job_id else None,
            "status": initial_status if new_job_id else None,
            "target": target,
            "dataset_version_id": str(dataset_id),
            "manifest_sha256": manifest_sha,
            "config_sha256": config_sha,
            "parent_checkpoint_sha256": parent_sha,
            "locked_test_version_id": locked_test_id,
            "locked_test_manifest_sha256": locked_test_sha,
            "evaluation_status": evaluation_status,
            "generation": generation,
            "train_count": int(counts["train_count"]),
            "validation_count": int(counts["validation_count"]),
        }


async def _schedule_ready_flow2(
    locked_test: dict[str, Any] | None = None,
    *,
    actor_id: UUID | None = None,
) -> int:
    details = await _schedule_ready_flow2_detailed(locked_test, actor_id=actor_id)
    return int(details.get("scheduled") or 0)


async def trigger_flow2_schedule_once(actor_id: UUID | None = None) -> dict[str, Any]:
    """On-demand trigger for Flow 2 snapshot & job scheduling (works when background pollers are off)."""
    await _expire_exhausted_jobs()
    locked_test = await _ensure_automatic_locked_test(actor_id=actor_id)
    result = await _schedule_ready_flow2_detailed(locked_test, actor_id=actor_id)
    return {
        **result,
        "locked_test_ready": bool(locked_test and locked_test.get("status") == "READY"),
    }


async def _expire_exhausted_jobs() -> None:
    async with AsyncSessionLocal() as db:
        # Older free/manual Colab workers reported a failure, but the API stored
        # COLAB_EXECUTING even though no Google execution existed to poll. Repair
        # only terminal pre-run jobs with an error and no execution/run identity.
        await db.execute(text("""
            UPDATE public.viread_ocr_training_jobs
            SET status='FAILED', worker_id=NULL, lease_expires_at=NULL,
                progress='{"stage":"failed"}'::jsonb,
                metadata=metadata || CAST(:reconciliation_metadata AS jsonb),
                updated_at=now()
            WHERE target='COLAB' AND status='COLAB_EXECUTING'
              AND last_error_code IS NOT NULL AND run_id IS NULL
              AND colab_execution_id IS NULL
              AND colab_execution_resource_name IS NULL
              AND colab_operation_name IS NULL
        """), {"reconciliation_metadata": json.dumps({"manual_colab_failure_reconciled": True})})
        await db.execute(text("""
            UPDATE public.viread_ocr_training_jobs
            SET status=CASE
                    WHEN colab_execution_id IS NOT NULL
                      OR colab_execution_resource_name IS NOT NULL
                      OR colab_operation_name IS NOT NULL
                    THEN 'COLAB_EXECUTING'
                    ELSE 'WAITING_FOR_COLAB_WORKER'
                END,
                worker_id=NULL, lease_expires_at=NULL,
                last_error_code=COALESCE(last_error_code, 'COLAB_WORKER_LEASE_EXPIRED'), updated_at=now()
            WHERE target='COLAB' AND status='COLAB_RUNNING'
              AND (lease_expires_at < now()
                   OR (lease_expires_at IS NULL AND updated_at < now() - interval '30 minutes'))
              AND ((metadata->>'operation'='BENCHMARK_ONLY' AND evaluation_attempts < :max_attempts)
                   OR (COALESCE(metadata->>'operation','TRAIN') <> 'BENCHMARK_ONLY' AND attempts < :max_attempts))
        """), {"max_attempts": MAX_ATTEMPTS})
        await db.execute(text("""
            UPDATE public.viread_ocr_training_jobs
            SET status=CASE WHEN metadata->>'operation'='BENCHMARK_ONLY' THEN 'CANDIDATE' ELSE 'FAILED' END,
                worker_id=NULL, lease_expires_at=NULL,
                last_error_code='WORKER_LEASE_EXPIRED_RETRY_LIMIT',
                progress=CASE WHEN metadata->>'operation'='BENCHMARK_ONLY'
                               THEN '{"stage":"evaluation_failed"}'::jsonb
                               ELSE '{"stage":"failed"}'::jsonb END,
                metadata=metadata || CASE WHEN metadata->>'operation'='BENCHMARK_ONLY'
                    THEN jsonb_build_object('evaluation_status','FAILED',
                                            'evaluation_error_code','WORKER_LEASE_EXPIRED_RETRY_LIMIT')
                    ELSE '{}'::jsonb END,
                updated_at=now()
            WHERE status IN ('LOCAL_RUNNING','COLAB_RUNNING')
              AND (lease_expires_at < now()
                   OR (lease_expires_at IS NULL AND updated_at < now() - interval '30 minutes'))
              AND ((metadata->>'operation'='BENCHMARK_ONLY' AND evaluation_attempts >= :max_attempts)
                   OR (COALESCE(metadata->>'operation','TRAIN') <> 'BENCHMARK_ONLY' AND attempts >= :max_attempts))
        """), {"max_attempts": MAX_ATTEMPTS})
        await db.commit()


async def _claim_local_job(worker_id: str) -> dict[str, Any] | None:
    ready, hardware = await asyncio.to_thread(local_training_capacity)
    if not ready:
        async with AsyncSessionLocal() as db:
            await db.execute(text("""
                UPDATE public.viread_ocr_training_jobs SET target='COLAB',
                    status='WAITING_FOR_COLAB_WORKER', metadata=metadata || CAST(:metadata AS jsonb),
                    updated_at=now()
                WHERE target='LOCAL' AND status='QUEUED'
                RETURNING id
            """), {"metadata": json.dumps({"local_unavailable": hardware.get("reason")})})
            expired = await db.execute(text("""
                SELECT id FROM public.viread_ocr_training_jobs
                WHERE target='LOCAL' AND status='LOCAL_RUNNING' AND lease_expires_at < now()
                  AND attempts < :max_attempts
            """), {"max_attempts": MAX_ATTEMPTS})
            expired_ids = [UUID(str(row["id"])) for row in expired.mappings().all()]
            work_root = _work_root() / "viread-vietocr-training"
            for job_id in expired_ids:
                resumable = await asyncio.to_thread((work_root / str(job_id) / "latest.pt").is_file)
                if resumable:
                    await db.execute(text("""
                        UPDATE public.viread_ocr_training_jobs SET status='BLOCKED',
                            worker_id=NULL, lease_expires_at=NULL,
                            last_error_code='LOCAL_RESUME_STATE_NOT_PORTABLE', updated_at=now()
                        WHERE id=:id
                    """), {"id": job_id})
                else:
                    await db.execute(text("""
                        UPDATE public.viread_ocr_training_jobs SET target='COLAB',
                            status='WAITING_FOR_COLAB_WORKER', worker_id=NULL,
                            lease_expires_at=NULL, metadata=metadata || CAST(:metadata AS jsonb),
                            updated_at=now() WHERE id=:id
                    """), {"id": job_id, "metadata": json.dumps({"local_unavailable": hardware.get("reason")})})
            await db.commit()
        return None
    async with AsyncSessionLocal() as db:
        result = await db.execute(text("""
            WITH next_job AS (
                SELECT id FROM public.viread_ocr_training_jobs
                WHERE target='LOCAL' AND available_at <= now() AND (
                    status='QUEUED' OR
                    (status='LOCAL_RUNNING' AND lease_expires_at < now())
                ) AND attempts < :max_attempts
                  AND NOT EXISTS (
                    SELECT 1 FROM public.viread_ocr_training_jobs running
                    WHERE running.status='LOCAL_RUNNING' AND running.lease_expires_at > now()
                  )
                ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1
            )
            UPDATE public.viread_ocr_training_jobs AS job
            SET status='LOCAL_RUNNING', worker_id=:worker_id,
                lease_expires_at=now() + (:lease_seconds * interval '1 second'),
                attempts=job.attempts+1, progress='{"stage":"starting"}'::jsonb,
                metadata=job.metadata || CAST(:hardware AS jsonb), updated_at=now()
            FROM next_job WHERE job.id=next_job.id
            RETURNING job.id, job.profile, job.config_sha256, job.dataset_version_id, job.manifest_sha256,
                      job.parent_checkpoint_sha256, job.created_by, job.attempts, job.run_id,
                      job.locked_test_version_id, job.locked_test_manifest_sha256, job.metadata
        """), {"max_attempts": MAX_ATTEMPTS, "worker_id": worker_id,
              "lease_seconds": LEASE_SECONDS, "hardware": json.dumps(hardware)})
        row = result.mappings().first()
        await db.commit()
        return dict(row) if row else None


async def _heartbeat(
    job_id: UUID,
    worker_id: str,
    stop: asyncio.Event,
    progress: dict[str, Any],
    *,
    lease_lost: asyncio.Event | None = None,
) -> None:
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), timeout=60)
            return
        except TimeoutError:
            pass
        try:
            async with AsyncSessionLocal() as db:
                result = await db.execute(text("""
                    UPDATE public.viread_ocr_training_jobs SET
                        lease_expires_at=now() + (:lease_seconds * interval '1 second'),
                        progress=CAST(:progress AS jsonb), updated_at=now()
                    WHERE id=:id AND worker_id=:worker_id AND status='LOCAL_RUNNING'
                """), {"id": job_id, "worker_id": worker_id, "lease_seconds": LEASE_SECONDS,
                      "progress": json.dumps(progress)})
                await db.commit()
            rowcount = getattr(result, "rowcount", None)
            if rowcount == 0:
                log_diagnostic(
                    logger,
                    logging.WARNING,
                    event="viread_local_training_lease_lost",
                    stage="heartbeat",
                    job_id=str(job_id),
                    worker_id=worker_id,
                )
                if lease_lost is not None:
                    lease_lost.set()
                return
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log_diagnostic(
                logger,
                logging.WARNING,
                event="viread_local_training_heartbeat_failed",
                stage="heartbeat",
                job_id=str(job_id),
                worker_id=worker_id,
                error_code=type(exc).__name__.upper(),
            )
            continue


async def _release_local_claim_on_cancel(job_id: UUID, worker_id: str) -> None:
    try:
        async with AsyncSessionLocal() as db:
            await db.execute(text("""
                UPDATE public.viread_ocr_training_jobs
                SET status='QUEUED',
                    worker_id=NULL,
                    lease_expires_at=NULL,
                    attempts=GREATEST(0, attempts - 1),
                    updated_at=now()
                WHERE id=:id AND worker_id=:worker_id AND status='LOCAL_RUNNING'
            """), {"id": job_id, "worker_id": worker_id})
            await db.commit()
    except Exception as exc:
        log_diagnostic(
            logger,
            logging.WARNING,
            event="viread_local_training_claim_release_failed",
            stage="shutdown",
            job_id=str(job_id),
            worker_id=worker_id,
            error_code=type(exc).__name__.upper(),
        )


async def _materialize_dataset(job: dict[str, Any], run_dir: Path) -> tuple[Path, Path, Path]:
    from ai.vietocr_v2.contracts import training_row_from_sample, verified_external_annotations, write_jsonl

    async with AsyncSessionLocal() as db:
        dataset_result = await db.execute(text("""
            SELECT manifest_storage_path, version_sha256, source_flow,
                   COALESCE(to_jsonb(viread_ocr_dataset_versions)->>'dataset_status', 'ACTIVE') AS dataset_status
            FROM public.viread_ocr_dataset_versions WHERE id=:id AND is_locked_test=FALSE
        """), {"id": job["dataset_version_id"]})
        dataset = dataset_result.mappings().first()
        if not dataset or dataset["version_sha256"] != job["manifest_sha256"]:
            raise ValueError("DATASET_MANIFEST_MISMATCH")
        if str(dataset.get("dataset_status") or "ACTIVE").upper() != "ACTIVE":
            raise ValueError("DATASET_CONSENT_REVOKED")
        samples_result = await db.execute(text("""
            SELECT source_flow, source_group_id, split, image_storage_path,
                   image_sha256, label, source_annotation_id
            FROM public.viread_ocr_samples WHERE dataset_version_id=:id
              AND split IN ('train','validation')
            ORDER BY source_group_id, source_annotation_id, id
        """), {"id": job["dataset_version_id"]})
        samples = [dict(row) for row in samples_result.mappings().all()]
    if {row["split"] for row in samples} < {"train", "validation"}:
        raise ValueError("TRAIN_VALIDATION_REQUIRED")
    receipt_bytes = await _download_training_object(
        dataset["manifest_storage_path"],
        expected_sha256=job["manifest_sha256"],
    )
    if hashlib.sha256(receipt_bytes).hexdigest() != job["manifest_sha256"]:
        raise ValueError("DATASET_RECEIPT_HASH_MISMATCH")
    receipt_path = run_dir / "dataset-receipt.json"
    image_dir = run_dir / "source-images"
    annotations = verified_external_annotations(json.loads(receipt_bytes))
    await asyncio.to_thread(_write_bytes_atomic, receipt_path, receipt_bytes)
    await asyncio.to_thread(image_dir.mkdir, parents=True, exist_ok=True)
    rows = []
    for sample in samples:
        image_path = image_dir / f"{sample['image_sha256']}.png"
        if not await asyncio.to_thread(_valid_cached_file, image_path, sample["image_sha256"]):
            image_bytes = await _download_training_object(
                sample["image_storage_path"],
                expected_sha256=sample["image_sha256"],
            )
            if hashlib.sha256(image_bytes).hexdigest() != sample["image_sha256"]:
                raise ValueError("DATASET_IMAGE_HASH_MISMATCH")
            await asyncio.to_thread(_write_bytes_atomic, image_path, image_bytes)
        rows.append(training_row_from_sample(sample, image_path, annotations))
    manifest_path = run_dir / "training.jsonl"
    await asyncio.to_thread(write_jsonl, manifest_path, rows)
    return manifest_path, receipt_path, run_dir


async def _active_parent(job: dict[str, Any], run_dir: Path) -> str:
    async with AsyncSessionLocal() as db:
        result = await db.execute(text("""
            SELECT checkpoint_sha256, storage_path FROM public.viread_ocr_active_model
            WHERE singleton=TRUE
        """))
        active = result.mappings().first()
    if not active or active["checkpoint_sha256"] != job["parent_checkpoint_sha256"]:
        raise ValueError("ACTIVE_PARENT_CHANGED")
    if active["checkpoint_sha256"] == ORIGINAL_SHA256 and active["storage_path"] is None:
        return "original"
    if not active["storage_path"]:
        raise ValueError("ACTIVE_CHECKPOINT_STORAGE_MISSING")
    raw = await _download_training_object(active["storage_path"])
    artifact = json.loads(raw)
    if artifact.get("checkpoint_sha256") != active["checkpoint_sha256"]:
        raise ValueError("ACTIVE_CHECKPOINT_MANIFEST_MISMATCH")
    output = run_dir / "parent-v2.pth"
    digest = hashlib.sha256()
    await asyncio.to_thread(output.parent.mkdir, parents=True, exist_ok=True)
    stream = await asyncio.to_thread(output.open, "wb")
    try:
        for chunk in artifact.get("chunks", []):
            await _stream_training_object_to_file(
                chunk["path"],
                stream,
                digest,
                expected_bytes=int(chunk["bytes"]),
                expected_sha256=str(chunk["sha256"]).lower(),
            )
    finally:
        await asyncio.to_thread(stream.close)
    if digest.hexdigest() != active["checkpoint_sha256"]:
        raise ValueError("ACTIVE_CHECKPOINT_HASH_MISMATCH")
    return str(output)


async def _register_candidate(job: dict[str, Any], candidate: dict[str, Any]) -> UUID:
    from app.schemas.viread_ocr_training import TrainingRunComplete, TrainingRunCreate

    actor_id = UUID(str(job["created_by"]))
    async with AsyncSessionLocal() as db:
        service = VireadOcrTrainingService(db)
        if job.get("run_id"):
            run_id = UUID(str(job["run_id"]))
        else:
            created = await service.create_run(actor_id, TrainingRunCreate(
                profile=job["profile"], dataset_version_id=job["dataset_version_id"],
                parent_checkpoint_sha256=candidate["parent_checkpoint_sha256"],
                manifest_sha256=candidate["manifest_sha256"], config_sha256=candidate["config_sha256"],
                architecture_sha256=candidate["architecture_sha256"], vocabulary_sha256=candidate["vocabulary_sha256"],
            ), commit=False)
            run_id = UUID(str(created["run_id"]))
            await db.execute(text("UPDATE public.viread_ocr_training_jobs SET run_id=:run_id WHERE id=:id"),
                             {"run_id": run_id, "id": UUID(str(job["id"]))})
            await db.commit()
        existing_run = await service.repo.one("SELECT status FROM public.viread_ocr_training_runs WHERE id=:id", {"id": run_id})
        path = Path(candidate["candidate_path"])
        checkpoint_size = await asyncio.to_thread(lambda: path.stat().st_size)
        if existing_run and existing_run["status"] not in {"CANDIDATE", "BENCHMARKED"}:
            stream = await asyncio.to_thread(path.open, "rb")
            try:
                chunk_index = 0
                while True:
                    data = await asyncio.to_thread(stream.read, MAX_SHARD_BYTES)
                    if not data:
                        break
                    await service.upload_checkpoint_chunk(actor_id, run_id, chunk_index, data)
                    chunk_index += 1
            finally:
                await asyncio.to_thread(stream.close)
            await service.complete_run(actor_id, run_id, TrainingRunComplete(
                profile=job["profile"], parent_checkpoint_sha256=candidate["parent_checkpoint_sha256"],
                manifest_sha256=candidate["manifest_sha256"], config_sha256=candidate["config_sha256"],
                architecture_sha256=candidate["architecture_sha256"], vocabulary_sha256=candidate["vocabulary_sha256"],
                checkpoint_sha256=candidate["checkpoint_sha256"], checkpoint_bytes=checkpoint_size,
                step=candidate["steps"],
            ))
        elif existing_run and existing_run["status"] == "CANDIDATE":
            await service.complete_run(actor_id, run_id, TrainingRunComplete(
                profile=job["profile"], parent_checkpoint_sha256=candidate["parent_checkpoint_sha256"],
                manifest_sha256=candidate["manifest_sha256"], config_sha256=candidate["config_sha256"],
                architecture_sha256=candidate["architecture_sha256"], vocabulary_sha256=candidate["vocabulary_sha256"],
                checkpoint_sha256=candidate["checkpoint_sha256"], checkpoint_bytes=checkpoint_size,
                step=candidate["steps"],
            ))
        await db.execute(text("""
            UPDATE public.viread_ocr_training_runs SET metadata=metadata || CAST(:metadata AS jsonb)
            WHERE id=:run_id
        """), {"run_id": run_id, "metadata": json.dumps({
            "execution_target": "LOCAL", "training_job_id": str(job["id"]),
            "runtime": {key: job.get("metadata", {}).get("hardware", {}).get(key)
                        for key in ("device", "cuda_version", "torch_version", "vram_free_bytes",
                                    "vram_total_bytes", "ram_available_bytes", "disk_free_bytes")
                        if job.get("metadata", {}).get("hardware", {}).get(key) is not None},
        })})
        await db.commit()
        return run_id


async def _benchmark_candidate(job: dict[str, Any], run_id: UUID, candidate_path: Path, run_dir: Path) -> dict[str, Any] | None:
    from app.schemas.viread_ocr_training import BenchmarkCreate, BenchmarkOutput
    from ai.vietocr_v2.contracts import ORIGINAL_CHECKPOINT_SHA256

    actor_id = UUID(str(job["created_by"]))
    if not job.get("locked_test_version_id") or not job.get("locked_test_manifest_sha256"):
        raise ValueError("JOB_LOCKED_TEST_NOT_PINNED")
    async with AsyncSessionLocal() as db:
        result = await db.execute(text("""
            SELECT id, version_sha256, manifest_storage_path FROM public.viread_ocr_dataset_versions
            WHERE source_flow='LOCKED_TEST' AND is_locked_test=TRUE
              AND id=CAST(:locked_id AS uuid) AND version_sha256=:locked_sha
        """), {"locked_id": job["locked_test_version_id"],
              "locked_sha": job["locked_test_manifest_sha256"]})
        locked = result.mappings().first()
        if not locked:
            raise ValueError("LOCKED_TEST_VERSION_CHANGED")
        await db.commit()
        rows_result = await db.execute(text("""
            SELECT source_annotation_id AS sample_id, source_group_id AS group_id,
                   image_storage_path, image_sha256
            FROM public.viread_ocr_samples
            WHERE dataset_version_id=:dataset_id AND source_flow='LOCKED_TEST'
              AND split='locked_test' ORDER BY source_group_id, source_annotation_id, id
        """), {"dataset_id": locked["id"]})
        locked_rows = [dict(row) for row in rows_result.mappings().all()]
    receipt_bytes = await _download_training_object(
        locked["manifest_storage_path"],
        expected_sha256=locked["version_sha256"],
    )
    if hashlib.sha256(receipt_bytes).hexdigest() != locked["version_sha256"]:
        raise ValueError("LOCKED_TEST_RECEIPT_HASH_MISMATCH")
    receipt_path = run_dir / "locked-test-receipt.json"
    await asyncio.to_thread(_write_bytes_atomic, receipt_path, receipt_bytes)
    cache = run_dir / "locked-test-images"
    await asyncio.to_thread(cache.mkdir, parents=True, exist_ok=True)
    for row in locked_rows:
        image_path = cache / row["image_sha256"]
        if not await asyncio.to_thread(_valid_cached_file, image_path, row["image_sha256"]):
            data = await _download_training_object(
                row["image_storage_path"],
                expected_sha256=row["image_sha256"],
            )
            if hashlib.sha256(data).hexdigest() != row["image_sha256"]:
                raise ValueError("LOCKED_TEST_IMAGE_HASH_MISMATCH")
            await asyncio.to_thread(_write_bytes_atomic, image_path, data)
    original_path = run_dir / f"original-{ORIGINAL_CHECKPOINT_SHA256}.pth"
    if not await asyncio.to_thread(original_path.exists):
        from vietocr.tool.utils import download_weights
        downloaded = Path(await asyncio.to_thread(download_weights,
                                                   "https://vocr.vn/data/vietocr/vgg_transformer.pth", quiet=True))
        if await asyncio.to_thread(_sha256_file_sync, downloaded) != ORIGINAL_CHECKPOINT_SHA256:
            raise ValueError("ORIGINAL_CHECKPOINT_HASH_MISMATCH")
        await asyncio.to_thread(shutil.copyfile, downloaded, original_path)
    if await asyncio.to_thread(_sha256_file_sync, original_path) != ORIGINAL_CHECKPOINT_SHA256:
        raise ValueError("ORIGINAL_CHECKPOINT_HASH_MISMATCH")
    parent_path = await _active_parent(job, run_dir)
    if parent_path == "original":
        parent_path = str(original_path)
    async with AsyncSessionLocal() as db:
        active_result = await db.execute(text("""
            SELECT checkpoint_sha256, profile FROM public.viread_ocr_active_model
            WHERE singleton=TRUE
        """))
        active_row = active_result.mappings().first()
    if (not active_row or active_row["checkpoint_sha256"] != job["parent_checkpoint_sha256"]):
        raise ValueError("ACTIVE_PARENT_CHANGED_BEFORE_BENCHMARK")
    from ai.vietocr_v2.benchmark import run_locked_benchmark
    report_path = run_dir / f"production-{locked['version_sha256']}-{job['parent_checkpoint_sha256']}.json"
    if await asyncio.to_thread(report_path.exists):
        report = await asyncio.to_thread(_read_json_sync, report_path)
    else:
        report = await asyncio.to_thread(
            run_locked_benchmark, manifest_path=str(receipt_path),
            expected_manifest_sha256=locked["version_sha256"],
            original_checkpoint=str(original_path), candidate_checkpoint=str(candidate_path),
            candidate_profile=job["profile"], output_path=str(report_path),
            image_cache_dir=str(cache),
            parent_checkpoint=parent_path, active_checkpoint=parent_path,
            parent_profile=active_row["profile"], active_profile=active_row["profile"],
        )
    candidate_actual_sha = await asyncio.to_thread(_sha256_file_sync, candidate_path)
    if (report.get("candidate_checkpoint_sha256") != candidate_actual_sha
            or report.get("locked_manifest_sha256") != locked["version_sha256"]):
        raise ValueError("BENCHMARK_CANDIDATE_HASH_MISMATCH")
    outputs = [BenchmarkOutput(sample_id=item["sample_id"], group_id=item["group_id"],
                               original=item["original"], candidate=item["candidate"],
                               parent=item.get("parent"), active=item.get("active"))
               for item in report.get("outputs", [])]
    async with AsyncSessionLocal() as db:
        prior = await db.execute(text("""
            SELECT status FROM public.viread_ocr_training_runs WHERE id=:id
        """), {"id": run_id})
        prior_run = prior.mappings().first()
        if prior_run and prior_run["status"] == "BENCHMARKED":
            benchmark_row = await db.execute(text("""
                SELECT gate_status FROM public.viread_ocr_benchmarks WHERE run_id=:run_id
                ORDER BY created_at DESC LIMIT 1
            """), {"run_id": run_id})
            gate = benchmark_row.scalar_one_or_none()
            return {"gate_status": gate or "BENCHMARKED", "promotion_allowed": gate == "V2_WIN"}
        service = VireadOcrTrainingService(db)
        registered = await service.benchmark(actor_id, BenchmarkCreate(
            run_id=run_id, locked_test_version_id=locked["id"],
            locked_test_manifest_sha256=locked["version_sha256"],
            parent_checkpoint_sha256=job["parent_checkpoint_sha256"],
            active_checkpoint_sha256=job["parent_checkpoint_sha256"], outputs=outputs,
        ))
    return registered


async def _validate_local_training_config(job: dict[str, Any]) -> dict[str, Any]:
    config = job.get("metadata", {}).get("training_config")
    if not isinstance(config, dict):
        raise ValueError("TRAINING_CONFIG_MISSING")
    repo_root = Path(__file__).resolve().parents[3]
    if str(repo_root) not in sys.path:
        sys.path.insert(0, str(repo_root))
    from ai.vietocr_v2.contracts import canonical_sha256

    if canonical_sha256(config) != job.get("config_sha256"):
        raise ValueError("JOB_CONFIG_FINGERPRINT_MISMATCH")
    if (config.get("profile") != job.get("profile")
            or int(config.get("steps", 0)) < 2
            or int(config.get("batch_size", 0)) < 1
            or int(config.get("freeze_epochs", 0)) < 1
            or config.get("optimizer") != "AdamW"
            or config.get("scheduler") != "CosineAnnealingLR"
            or config.get("preprocessing") != "opencv-line-v1"
            or config.get("architecture_sha256") != ORIGINAL_ARCHITECTURE_SHA256
            or config.get("vocabulary_sha256") != ORIGINAL_VOCAB_SHA256):
        raise ValueError("JOB_TRAINING_PARAMETERS_MISMATCH")
    from ai.vietocr_v2.colab_worker import verify_worker_source_lock

    await asyncio.to_thread(verify_worker_source_lock, config)
    return config


async def _process_local_job(job: dict[str, Any], progress: dict[str, Any]) -> None:
    job_id = UUID(str(job["id"]))
    config = await _validate_local_training_config(job)
    import torch
    if not torch.cuda.is_available():
        raise RuntimeError("CUDA_UNAVAILABLE_AFTER_CLAIM")
    work_root = _work_root() / "viread-vietocr-training"
    run_dir = work_root / str(job_id)
    candidate_record = run_dir / "candidate.json"
    stable_candidate = run_dir / "candidate.pth"
    has_persisted_candidate = await asyncio.to_thread(
        lambda: candidate_record.is_file() and stable_candidate.is_file()
    )
    if has_persisted_candidate:
        candidate = await asyncio.to_thread(_read_json_sync, candidate_record)
        if await asyncio.to_thread(_sha256_file_sync, stable_candidate) != candidate.get("checkpoint_sha256"):
            raise ValueError("PERSISTED_CANDIDATE_HASH_MISMATCH")
        candidate["candidate_path"] = str(stable_candidate)
    else:
        if job.get("run_id"):
            raise ValueError("PERSISTED_CANDIDATE_REQUIRED_FOR_RUN_RECOVERY")
        manifest, receipt, run_dir = await _materialize_dataset(job, run_dir)
        parent = await _active_parent(job, run_dir)
        from ai.vietocr_v2.train import run_training
        progress.update({"stage": "training", "completed_steps": 0,
                         "total_steps": int(config["steps"])})
        has_resume_checkpoint = await asyncio.to_thread((run_dir / "latest.pt").is_file)
        candidate = await asyncio.to_thread(
            run_training, profile=job["profile"], manifest_path=str(manifest),
            output_dir=str(run_dir), parent_checkpoint=parent,
            total_steps=int(config["steps"]),
            dataset_receipt_path=str(receipt), dataset_version_sha256=job["manifest_sha256"],
            batch_size=int(config["batch_size"]), seed=int(config["seed"]),
            resume=has_resume_checkpoint,
            freeze_epochs=int(config["freeze_epochs"]), use_fp16=bool(config["fp16"]),
            job_config_sha256=job["config_sha256"],
            progress_callback=lambda completed, total: progress.update(
                {"stage": "training", "completed_steps": completed, "total_steps": total}),
        )
        temporary = stable_candidate.with_suffix(".pth.tmp")
        await asyncio.to_thread(shutil.copyfile, candidate["candidate_path"], temporary)
        await asyncio.to_thread(temporary.replace, stable_candidate)
        candidate["candidate_path"] = str(stable_candidate)
        await asyncio.to_thread(_write_json_sync, candidate_record, candidate)
    if candidate.get("config_sha256") != job.get("config_sha256"):
        raise ValueError("CANDIDATE_CONFIG_FINGERPRINT_MISMATCH")
    if any(candidate.get(key) != job[key] for key in ("profile", "manifest_sha256", "parent_checkpoint_sha256")):
        raise ValueError("CANDIDATE_LINEAGE_MISMATCH")
    run_id = await _register_candidate(job, candidate)
    benchmark = None
    if job.get("locked_test_version_id") and job.get("locked_test_manifest_sha256"):
        benchmark = await _benchmark_candidate(job, run_id, stable_candidate, run_dir)
    final_status = ("BENCHMARKED" if benchmark and benchmark.get("gate_status") == "V2_WIN"
                    else "QUALITY_GATE_REJECTED" if benchmark else "CANDIDATE")
    await _set_job(job_id, status=final_status, run_id=run_id, worker_id=job.get("worker_id"),
                   metadata={"device": candidate.get("device"), "steps": candidate.get("steps"),
                             "checkpoint_sha256": candidate.get("checkpoint_sha256"),
                             "benchmark_status": benchmark.get("gate_status") if benchmark else "WAITING_FOR_EVALUATION"})


async def _run_local_once(worker_id: str) -> bool:
    job = await _claim_local_job(worker_id)
    if not job:
        return False
    job["worker_id"] = worker_id
    job_id = UUID(str(job["id"]))
    heartbeat_stop = asyncio.Event()
    lease_lost = asyncio.Event()
    progress: dict[str, Any] = {"stage": "preparing"}
    heartbeat = asyncio.create_task(
        _heartbeat(job_id, worker_id, heartbeat_stop, progress, lease_lost=lease_lost)
    )
    try:
        await _process_local_job(job, progress)
    except asyncio.CancelledError:
        try:
            await asyncio.shield(
                asyncio.wait_for(_release_local_claim_on_cancel(job_id, worker_id), timeout=3.0)
            )
        except Exception:
            pass
        raise
    except Exception as exc:
        error_code = type(exc).__name__[:64]
        resource_failure = any(term in str(exc).upper() for term in ("CUDA", "OUT OF MEMORY", "VRAM"))
        work_root = _work_root() / "viread-vietocr-training" / str(job_id)
        has_local_resume = await asyncio.to_thread((work_root / "latest.pt").is_file)
        if resource_failure and not has_local_resume:
            await _set_job(job_id, status="FALLBACK_QUEUED_COLAB", target="COLAB",
                           error_code=error_code, worker_id=worker_id,
                           metadata={"fallback_reason": error_code})
        elif resource_failure:
            await _set_job(job_id, status="BLOCKED", error_code="LOCAL_RESUME_STATE_NOT_PORTABLE",
                           worker_id=worker_id,
                           metadata={"fallback_blocked_reason": "LOCAL_RESUME_STATE_NOT_PORTABLE"})
        elif "ACTIVE_PARENT_CHANGED" in str(exc):
            await _set_job(job_id, status="BLOCKED", error_code="ACTIVE_PARENT_CHANGED", worker_id=worker_id)
        elif isinstance(exc, (TimeoutError, OSError, ConnectionError)) and int(job["attempts"]) < MAX_ATTEMPTS:
            delay = min(300, 30 * 2 ** max(0, int(job["attempts"]) - 1))
            await _set_job(job_id, status="QUEUED", error_code=error_code, retry_delay=delay,
                           worker_id=worker_id,
                           metadata={"retry_in_seconds": delay, "failure_attempt": int(job["attempts"])})
        else:
            await _set_job(job_id, status="FAILED", error_code=error_code, worker_id=worker_id,
                           metadata={"failure_attempt": int(job["attempts"]), "retry_limit": MAX_ATTEMPTS})
        log_diagnostic(logger, logging.ERROR, event="viread_local_training_failed",
                       stage="training_run", exception=exc, job_id=str(job_id),
                       fallback=resource_failure)
    finally:
        heartbeat_stop.set()
        if not heartbeat.done():
            heartbeat.cancel()
        await asyncio.gather(heartbeat, return_exceptions=True)
    return True


async def _dispatch_or_poll_colab_once() -> bool:
    """Submit or poll exactly one Colab Enterprise execution, with a stable per-attempt ID."""
    from app.services.viread_colab_enterprise import (
        ColabEnterpriseConfigurationError,
        ColabEnterpriseDispatchError,
        ColabEnterpriseDispatcher,
        enterprise_configuration,
        new_execution_id,
    )

    try:
        config = enterprise_configuration()
    except ColabEnterpriseConfigurationError as exc:
        async with AsyncSessionLocal() as db:
            await db.execute(text("""
                UPDATE public.viread_ocr_training_jobs
                SET status='BLOCKED_CONFIGURATION', last_error_code=:error_code,
                    progress='{"stage":"blocked_configuration"}'::jsonb,
                    metadata=metadata || CAST(:metadata AS jsonb), updated_at=now()
                WHERE target='COLAB' AND status IN ('WAITING_FOR_COLAB_WORKER','FALLBACK_QUEUED_COLAB')
            """), {"error_code": exc.code, "metadata": json.dumps({
                "configuration_help": "docs/viread-colab-enterprise-setup.md"})})
            await db.commit()
        return False

    if config["mode"] == "manual":
        async with AsyncSessionLocal() as db:
            await db.execute(text("""
                UPDATE public.viread_ocr_training_jobs
                SET status='WAITING_FOR_COLAB_WORKER', last_error_code=NULL,
                    progress='{"stage":"waiting_for_manual_colab_worker"}'::jsonb, updated_at=now()
                WHERE target='COLAB' AND status='BLOCKED_CONFIGURATION'
            """))
            await db.commit()
        return False
    if config["mode"] == "disabled":
        return False

    async with AsyncSessionLocal() as db:
        # Recover a scheduler crash between reserving an id and calling Cloud Run.
        await db.execute(text("""
            UPDATE public.viread_ocr_training_jobs
            SET status='WAITING_FOR_COLAB_WORKER', updated_at=now()
            WHERE target='COLAB' AND status='COLAB_SUBMITTING'
              AND updated_at < now() - interval '2 minutes'
        """))
        await db.execute(text("""
            UPDATE public.viread_ocr_training_jobs
            SET status='WAITING_FOR_COLAB_WORKER', last_error_code=NULL,
                progress='{"stage":"colab_configuration_recheck"}'::jsonb, updated_at=now()
            WHERE target='COLAB' AND status='BLOCKED_CONFIGURATION'
              AND updated_at < now() - interval '5 minutes'
        """))

        poll_result = await db.execute(text("""
            SELECT id, colab_execution_id, colab_execution_resource_name,
                   colab_operation_name, status, colab_execution_number, run_id
            FROM public.viread_ocr_training_jobs
            WHERE target='COLAB' AND status IN ('COLAB_SUBMITTED','COLAB_EXECUTING')
            ORDER BY colab_submitted_at NULLS FIRST, created_at, id
            FOR UPDATE SKIP LOCKED LIMIT 1
        """))
        poll_job = poll_result.mappings().first()
        if poll_job:
            await db.commit()
        else:
            result = await db.execute(text("""
                SELECT job.id, job.profile, job.attempts, job.evaluation_attempts,
                       job.dataset_version_id, job.colab_execution_id,
                       job.colab_execution_number, job.run_id, job.metadata
                FROM public.viread_ocr_training_jobs job
                WHERE job.target='COLAB' AND job.available_at <= now()
                  AND job.status IN ('WAITING_FOR_COLAB_WORKER','FALLBACK_QUEUED_COLAB')
                  AND ((job.metadata->>'operation'='BENCHMARK_ONLY'
                        AND job.evaluation_attempts < :max_attempts)
                       OR (COALESCE(job.metadata->>'operation','TRAIN') <> 'BENCHMARK_ONLY'
                           AND job.attempts < :max_attempts))
                  AND NOT EXISTS (
                    SELECT 1 FROM public.viread_ocr_training_jobs other
                    WHERE other.id <> job.id AND other.status IN (
                        'QUEUED','LOCAL_RUNNING','FALLBACK_QUEUED_COLAB','COLAB_RUNNING',
                        'WAITING_FOR_COLAB_WORKER','COLAB_SUBMITTING','COLAB_SUBMITTED',
                        'COLAB_EXECUTING','BLOCKED_CONFIGURATION'
                    )
                      AND COALESCE(other.metadata->>'operation','TRAIN') <> 'BENCHMARK_ONLY'
                  )
                ORDER BY job.created_at, job.id
                FOR UPDATE OF job SKIP LOCKED LIMIT 1
            """), {"max_attempts": MAX_ATTEMPTS})
            row = result.mappings().first()
            if not row:
                await db.commit()
                return False
            if row["colab_execution_number"] == 0 and row["run_id"] is None:
                dataset_count = await db.execute(text("""
                    SELECT dataset.sample_count,
                           count(sample.id)::integer AS materialized_count
                    FROM public.viread_ocr_dataset_versions dataset
                    LEFT JOIN public.viread_ocr_samples sample
                      ON sample.dataset_version_id=dataset.id
                    WHERE dataset.id=:dataset_id
                    GROUP BY dataset.sample_count
                """), {"dataset_id": row["dataset_version_id"]})
                count_row = dataset_count.mappings().first()
                declared_count = int(count_row["sample_count"]) if count_row else -1
                materialized_count = int(count_row["materialized_count"]) if count_row else None
                if not dataset_snapshot_count_matches(declared_count, materialized_count):
                    await db.execute(text("""
                        UPDATE public.viread_ocr_training_jobs
                        SET status='FAILED', last_error_code='DATASET_SAMPLE_COUNT_MISMATCH',
                            progress='{"stage":"dataset_integrity_check_failed"}'::jsonb,
                            updated_at=now()
                        WHERE id=:id AND status IN ('WAITING_FOR_COLAB_WORKER','FALLBACK_QUEUED_COLAB')
                          AND colab_execution_number=0 AND run_id IS NULL
                    """), {"id": row["id"]})
                    await db.commit()
                    return True
            execution_id = row["colab_execution_id"] or new_execution_id(
                str(row["id"]), int(row["colab_execution_number"]) + 1
            )
            selected = await db.execute(text("""
                UPDATE public.viread_ocr_training_jobs
                SET status='COLAB_SUBMITTING', colab_execution_id=:execution_id,
                    colab_execution_number=CASE WHEN colab_execution_id IS NULL
                        THEN colab_execution_number+1 ELSE colab_execution_number END,
                    colab_dispatch_attempts=colab_dispatch_attempts+1,
                    last_error_code=NULL,
                    metadata=metadata || CAST(:metadata AS jsonb),
                    progress='{"stage":"submitting_colab_enterprise"}'::jsonb,
                    updated_at=now()
                WHERE id=:id
                RETURNING id, profile, status, colab_execution_id, metadata
            """), {"id": row["id"], "execution_id": execution_id,
                  "metadata": json.dumps({"repository_commit": config["repository_commit"],
                                          "repository_url": config["repository_url"]})})
            poll_job = selected.mappings().one()
            await db.commit()

    if poll_job["status"] in {"COLAB_SUBMITTED", "COLAB_EXECUTING"}:
        client = ColabEnterpriseDispatcher(config)
        try:
            state = await asyncio.to_thread(client.status,
                execution_id=poll_job["colab_execution_id"],
                operation_name=poll_job["colab_operation_name"])
        except ColabEnterpriseDispatchError as exc:
            async with AsyncSessionLocal() as db:
                await db.execute(text("""
                    UPDATE public.viread_ocr_training_jobs
                    SET last_error_code=:error_code, colab_last_polled_at=now(), updated_at=now()
                    WHERE id=:id AND colab_execution_id=:execution_id
                """), {"id": poll_job["id"], "execution_id": poll_job["colab_execution_id"],
                      "error_code": exc.code})
                await db.commit()
            return False
        job_state = str(state.get("job_state", "JOB_STATE_PENDING")).upper()
        if job_state in {"JOB_STATE_SUCCEEDED", "JOB_STATE_COMPLETED"}:
            next_status, error_code = "BLOCKED", "COLAB_EXECUTION_FINISHED_WITHOUT_JOB_RESULT"
        elif job_state in {"JOB_STATE_FAILED", "JOB_STATE_CANCELLED", "JOB_STATE_EXPIRED", "JOB_STATE_DELETED"}:
            next_status, error_code = colab_failure_action(
                int(poll_job["colab_execution_number"]), poll_job["run_id"]
            )
        elif job_state in {"JOB_STATE_RUNNING", "JOB_STATE_CANCELLING"}:
            next_status, error_code = "COLAB_EXECUTING", None
        else:
            next_status, error_code = "COLAB_SUBMITTED", None
        async with AsyncSessionLocal() as db:
            if next_status == "WAITING_FOR_COLAB_WORKER":
                history = json.dumps({"execution_id": poll_job["colab_execution_id"],
                                      "resource_name": poll_job["colab_execution_resource_name"],
                                      "state": job_state, "error_code": error_code})
                delay = min(900, 60 * 2 ** max(0, int(poll_job["colab_execution_number"]) - 1))
                await db.execute(text("""
                    UPDATE public.viread_ocr_training_jobs SET status=:status,
                        colab_execution_id=NULL, colab_execution_resource_name=NULL,
                        colab_operation_name=NULL, colab_submitted_at=NULL,
                        available_at=now() + (:delay * interval '1 second'),
                        last_error_code=:error_code, colab_last_polled_at=now(),
                        metadata=jsonb_set(metadata, '{colab_execution_history}',
                            COALESCE(metadata->'colab_execution_history','[]'::jsonb) ||
                            jsonb_build_array(CAST(:history AS jsonb)), true), updated_at=now()
                    WHERE id=:id AND colab_execution_id=:execution_id
                """), {"id": poll_job["id"], "execution_id": poll_job["colab_execution_id"],
                      "status": next_status, "delay": delay, "error_code": error_code,
                      "history": history})
            else:
                await db.execute(text("""
                    UPDATE public.viread_ocr_training_jobs SET status=:status,
                        last_error_code=:error_code, colab_last_polled_at=now(),
                        progress=CAST(:progress AS jsonb), updated_at=now()
                    WHERE id=:id AND colab_execution_id=:execution_id
                      AND status IN ('COLAB_SUBMITTED','COLAB_EXECUTING')
                """), {"id": poll_job["id"], "execution_id": poll_job["colab_execution_id"],
                      "status": next_status, "error_code": error_code,
                      "progress": json.dumps({"stage": job_state.lower(),
                          "colab_execution_resource_name": poll_job["colab_execution_resource_name"]})})
            await db.commit()
        return True

    job_id = str(poll_job["id"])
    client = ColabEnterpriseDispatcher(config)
    try:
        response = await asyncio.to_thread(
            client.dispatch, job_id=job_id, execution_id=poll_job["colab_execution_id"],
            profile=poll_job["profile"], repository_url=config["repository_url"],
            repository_commit=config["repository_commit"],
        )
        resource_name = str(response.get("resource_name", ""))
        if not resource_name.startswith("projects/") or "/notebookExecutionJobs/" not in resource_name:
            raise ColabEnterpriseDispatchError("COLAB_DISPATCH_INVALID_RESOURCE", retryable=False)
        async with AsyncSessionLocal() as db:
            await db.execute(text("""
            UPDATE public.viread_ocr_training_jobs SET
                status=CASE WHEN status='COLAB_SUBMITTING' THEN 'COLAB_SUBMITTED' ELSE status END,
                colab_execution_resource_name=:resource_name,
                colab_operation_name=:operation_name, colab_submitted_at=COALESCE(colab_submitted_at, now()),
                colab_last_polled_at=now(), last_error_code=NULL,
                progress=CASE WHEN status='COLAB_SUBMITTING'
                    THEN '{"stage":"colab_enterprise_submitted"}'::jsonb ELSE progress END,
                updated_at=now()
            WHERE id=:id AND colab_execution_id=:execution_id
              AND status IN ('COLAB_SUBMITTING','COLAB_RUNNING')
            """), {"id": poll_job["id"], "execution_id": poll_job["colab_execution_id"],
                  "resource_name": resource_name,
                  "operation_name": response.get("operation_name")})
            await db.commit()
        return True
    except ColabEnterpriseDispatchError as exc:
        terminal = not exc.retryable
        async with AsyncSessionLocal() as db:
            await db.execute(text("""
                UPDATE public.viread_ocr_training_jobs SET
                    status=CASE WHEN :terminal THEN 'BLOCKED_CONFIGURATION'
                                WHEN colab_dispatch_attempts >= :max_attempts THEN 'FAILED'
                                ELSE 'WAITING_FOR_COLAB_WORKER' END,
                    last_error_code=:error_code,
                    available_at=now() + (CASE WHEN :terminal THEN 0
                        ELSE LEAST(900, 30 * power(2, GREATEST(0, colab_dispatch_attempts-1))) END * interval '1 second'),
                    progress=CAST(:progress AS jsonb), updated_at=now()
                WHERE id=:id AND colab_execution_id=:execution_id AND status='COLAB_SUBMITTING'
            """), {"id": poll_job["id"], "execution_id": poll_job["colab_execution_id"],
                  "terminal": terminal, "error_code": exc.code, "max_attempts": MAX_ATTEMPTS,
                  "progress": json.dumps({"stage": "dispatch_retry" if exc.retryable else "blocked_configuration"})})
            await db.commit()
        return True


async def _pipeline_change_token() -> tuple[Any, ...]:
    """Lightweight 1-row watermark so idle ticks skip full manifest & holdout scans."""
    async with AsyncSessionLocal() as db:
        res = await db.execute(text("""
            SELECT
                (SELECT max(updated_at) FROM public.viread_ocr_outbox WHERE status = 'DONE') AS last_outbox_done,
                (SELECT max(created_at) FROM public.viread_ocr_dataset_versions) AS last_dataset_at,
                (SELECT max(updated_at) FROM public.viread_ocr_training_jobs) AS last_job_at,
                (SELECT updated_at FROM public.viread_ocr_active_model WHERE singleton = TRUE) AS active_model_at,
                (SELECT max(created_at) FROM public.viread_ocr_samples WHERE source_flow = 'FLOW1_VERIFIED' AND dataset_version_id IS NULL) AS last_flow2_pool_at,
                (SELECT count(*)::integer FROM public.viread_ocr_samples WHERE source_flow = 'FLOW1_VERIFIED' AND dataset_version_id IS NULL) AS flow2_pool_count,
                EXISTS (
                    SELECT 1 FROM public.viread_ocr_training_jobs
                    WHERE status IN (
                        'QUEUED', 'LOCAL_RUNNING', 'COLAB_RUNNING', 'COLAB_SUBMITTING',
                        'COLAB_SUBMITTED', 'COLAB_EXECUTING', 'WAITING_FOR_COLAB_WORKER',
                        'FALLBACK_QUEUED_COLAB', 'BLOCKED_CONFIGURATION'
                    )
                ) AS has_active_jobs
        """))
        row = res.mappings().one()
        return (
            row["last_outbox_done"],
            row["last_dataset_at"],
            row["last_job_at"],
            row["active_model_at"],
            row["last_flow2_pool_at"],
            int(row["flow2_pool_count"] or 0),
            bool(row["has_active_jobs"]),
        )


def _flow2_candidate_retention_days() -> int:
    raw = (os.getenv("VIREAD_FLOW2_CANDIDATE_RETENTION_DAYS") or "").strip()
    try:
        return max(3, int(raw)) if raw else DEFAULT_FLOW2_CANDIDATE_RETENTION_DAYS
    except ValueError:
        return DEFAULT_FLOW2_CANDIDATE_RETENTION_DAYS


def _flow2_keep_latest_candidates() -> int:
    raw = (os.getenv("VIREAD_FLOW2_KEEP_LATEST_CANDIDATES") or "").strip()
    try:
        return max(1, int(raw)) if raw else DEFAULT_FLOW2_KEEP_LATEST_CANDIDATES
    except ValueError:
        return DEFAULT_FLOW2_KEEP_LATEST_CANDIDATES


def _flow2_resume_retention_days() -> int:
    raw = (os.getenv("VIREAD_FLOW2_RESUME_RETENTION_DAYS") or "").strip()
    try:
        return max(1, int(raw)) if raw else DEFAULT_FLOW2_RESUME_RETENTION_DAYS
    except ValueError:
        return DEFAULT_FLOW2_RESUME_RETENTION_DAYS


def _parse_metadata_dict(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return dict(raw)
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            return dict(parsed) if isinstance(parsed, dict) else {}
        except ValueError:
            return {}
    return {}


def _flow2_run_not_pruned_sql(alias: str, dialect_name: str) -> str:
    if dialect_name == "sqlite":
        return (
            f"CASE WHEN json_valid({alias}.metadata) "
            f"THEN COALESCE(CAST(json_extract({alias}.metadata, '$.drive_artifacts_pruned') AS TEXT), '0') "
            f"ELSE '0' END NOT IN ('1', 'true')"
        )
    return f"COALESCE({alias}.metadata->>'drive_artifacts_pruned', 'false') NOT IN ('true', '1')"


async def _detect_flow2_prune_storage(db: Any) -> tuple[bool, str, str]:
    """Return (ready, table_prefix, dialect_name) safely for Postgres, SQLite, or mocks."""
    if not inspect.iscoroutinefunction(getattr(db, "execute", None)):
        return False, "public.", "unknown"
    dialect_name = "postgresql"
    try:
        bind = db.get_bind() if callable(getattr(db, "get_bind", None)) else getattr(db, "bind", None)
        dialect_name = str(getattr(getattr(bind, "dialect", None), "name", "postgresql") or "postgresql").lower()
    except Exception:
        dialect_name = "postgresql"

    if dialect_name == "sqlite":
        try:
            res = await db.execute(
                text(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ("
                    + ", ".join(f"'{t}'" for t in _FLOW2_PRUNE_REQUIRED_TABLES)
                    + ")"
                )
            )
            found = {str(row[0]) for row in res.fetchall()}
            return set(_FLOW2_PRUNE_REQUIRED_TABLES).issubset(found), "", "sqlite"
        except Exception:
            return False, "", "sqlite"

    try:
        checks = ", ".join(f"to_regclass('public.{t}') IS NOT NULL AS has_{t}" for t in _FLOW2_PRUNE_REQUIRED_TABLES)
        res = await db.execute(text(f"SELECT {checks}"))
        row = res.mappings().first()
        if not row:
            return False, "public.", dialect_name
        ready = all(bool(row.get(f"has_{t}")) for t in _FLOW2_PRUNE_REQUIRED_TABLES)
        return ready, "public.", dialect_name
    except Exception:
        return False, "public.", dialect_name


async def _prune_flow2_drive_artifacts_once(*, deadline_seconds: float = 2.5) -> dict[str, int]:
    """Bounded, non-fatal cron pruning of expired Flow 2 Drive candidate & resume artifacts."""
    deadline = time.monotonic() + max(0.2, float(deadline_seconds))
    pruned_runs = 0
    pruned_resume_jobs = 0

    async with AsyncSessionLocal() as db:
        ready, pfx, dialect_name = await _detect_flow2_prune_storage(db)
        if not ready:
            return {"pruned_runs": 0, "pruned_resume_jobs": 0}

        now_utc = datetime.now(timezone.utc)
        candidate_cutoff = now_utc - timedelta(days=_flow2_candidate_retention_days())
        resume_cutoff = now_utc - timedelta(days=_flow2_resume_retention_days())
        preflight_run_not_pruned_sql = _flow2_run_not_pruned_sql("pr", dialect_name)
        run_not_pruned_sql = _flow2_run_not_pruned_sql("r", dialect_name)
        if dialect_name == "sqlite":
            job_not_pruned_sql = (
                "CASE WHEN json_valid(metadata) "
                "THEN COALESCE(CAST(json_extract(metadata, '$.resume_pruned') AS TEXT), '0') "
                "ELSE '0' END NOT IN ('1', 'true')"
            )
        else:
            job_not_pruned_sql = "COALESCE(metadata->>'resume_pruned', 'false') NOT IN ('true', '1')"
        terminal_sql = ", ".join(f"'{s}'" for s in _TERMINAL_RESUME_JOB_STATUSES)

        try:
            conn_res = await db.execute(
                text(
                    f"SELECT "
                    f"(SELECT status FROM {pfx}viread_ocr_drive_connections "
                    f" WHERE connection_key = 'flow2_primary' LIMIT 1) AS status, "
                    f"EXISTS ("
                    f"  SELECT 1 FROM {pfx}viread_ocr_training_runs pr "
                    f"  WHERE pr.created_at < :candidate_cutoff "
                    f"    AND (pr.checkpoint_storage_path LIKE 'gdrive://%' "
                    f"         OR EXISTS (SELECT 1 FROM {pfx}viread_ocr_checkpoint_chunks pc "
                    f"                    WHERE pc.run_id = pr.id AND pc.storage_path LIKE 'gdrive://%')) "
                    f"    AND {preflight_run_not_pruned_sql}"
                    f") AS has_expired_runs, "
                    f"EXISTS ("
                    f"  SELECT 1 FROM {pfx}viread_ocr_training_jobs "
                    f"  WHERE status IN ({terminal_sql}) AND updated_at < :resume_cutoff AND {job_not_pruned_sql}"
                    f") AS has_expired_jobs"
                ),
                {"candidate_cutoff": candidate_cutoff, "resume_cutoff": resume_cutoff},
            )
            conn_row = conn_res.mappings().first()
        except Exception:
            await db.rollback()
            return {"pruned_runs": 0, "pruned_resume_jobs": 0}

        if not conn_row or str(conn_row.get("status") or "").upper() != "CONNECTED":
            await db.rollback()
            return {"pruned_runs": 0, "pruned_resume_jobs": 0}

        has_expired_runs = bool(conn_row.get("has_expired_runs", True))
        has_expired_jobs = bool(conn_row.get("has_expired_jobs", True))
        if not has_expired_runs and not has_expired_jobs:
            await db.rollback()
            return {"pruned_runs": 0, "pruned_resume_jobs": 0}

        protected_shas: set[str] = set()
        protected_refs: set[str] = set()
        protected_run_ids: set[str] = set()
        run_ref_owners: dict[str, set[str]] = {}
        chunks_by_run: dict[str, list[str]] = {}
        page_limit = 50
        max_scan_rows = 1000
        expired_runs: list[dict[str, Any]] = []
        expired_jobs: list[dict[str, Any]] = []

        if has_expired_runs:
            # 1. Active model protection
            active_res = await db.execute(
                text(f"SELECT checkpoint_sha256, storage_path FROM {pfx}viread_ocr_active_model WHERE singleton = TRUE")
            )
            for row in active_res.mappings().all():
                if row.get("checkpoint_sha256"):
                    protected_shas.add(str(row["checkpoint_sha256"]))
                if row.get("storage_path") and is_gdrive_ref(str(row["storage_path"])):
                    protected_refs.add(str(row["storage_path"]))

            # 2. Latest APPROVE decision protection (supports 1-click rollback)
            decision_res = await db.execute(
                text(
                    f"SELECT previous_checkpoint_sha256, previous_storage_path, "
                    f"candidate_checkpoint_sha256, candidate_storage_path "
                    f"FROM {pfx}viread_ocr_model_decisions "
                    f"WHERE action = 'APPROVE' ORDER BY created_at DESC LIMIT 1"
                )
            )
            for row in decision_res.mappings().all():
                for sha_col in ("previous_checkpoint_sha256", "candidate_checkpoint_sha256"):
                    if row.get(sha_col):
                        protected_shas.add(str(row[sha_col]))
                for path_col in ("previous_storage_path", "candidate_storage_path"):
                    if row.get(path_col) and is_gdrive_ref(str(row[path_col])):
                        protected_refs.add(str(row[path_col]))

            # 3. Keep latest N candidate/benchmarked runs
            keep_latest = _flow2_keep_latest_candidates()
            latest_res = await db.execute(
                text(
                    f"SELECT id, checkpoint_sha256, checkpoint_storage_path "
                    f"FROM {pfx}viread_ocr_training_runs "
                    f"WHERE status IN ('CANDIDATE', 'BENCHMARKED') "
                    f"ORDER BY created_at DESC LIMIT :keep_latest"
                ),
                {"keep_latest": keep_latest},
            )
            for row in latest_res.mappings().all():
                if row.get("id") is not None:
                    protected_run_ids.add(str(row["id"]))
                if row.get("checkpoint_sha256"):
                    protected_shas.add(str(row["checkpoint_sha256"]))
                if row.get("checkpoint_storage_path") and is_gdrive_ref(str(row["checkpoint_storage_path"])):
                    protected_refs.add(str(row["checkpoint_storage_path"]))

            # 4. Protect runs referenced by any active/unresolved training job
            unresolved_sql = ", ".join(f"'{s}'" for s in _UNRESOLVED_JOB_STATUSES)
            unresolved_res = await db.execute(
                text(
                    f"SELECT run_id FROM {pfx}viread_ocr_training_jobs "
                    f"WHERE status IN ({unresolved_sql}) AND run_id IS NOT NULL"
                )
            )
            for row in unresolved_res.mappings().all():
                if row.get("run_id") is not None:
                    protected_run_ids.add(str(row["run_id"]))

            # Collect all gdrive refs per run so shared deduplicated objects are never deleted while still referenced
            all_run_rows_res = await db.execute(
                text(
                    f"SELECT id, checkpoint_storage_path FROM {pfx}viread_ocr_training_runs "
                    f"WHERE checkpoint_storage_path IS NOT NULL"
                )
            )
            for row in all_run_rows_res.mappings().all():
                ref = str(row.get("checkpoint_storage_path") or "")
                if is_gdrive_ref(ref):
                    run_ref_owners.setdefault(ref, set()).add(str(row["id"]))

            all_chunk_rows_res = await db.execute(
                text(f"SELECT run_id, storage_path FROM {pfx}viread_ocr_checkpoint_chunks")
            )
            for row in all_chunk_rows_res.mappings().all():
                rid = str(row["run_id"])
                ref = str(row.get("storage_path") or "")
                if is_gdrive_ref(ref):
                    chunks_by_run.setdefault(rid, []).append(ref)
                    run_ref_owners.setdefault(ref, set()).add(rid)

            run_where_clauses = [
                "r.created_at < :cutoff",
                (
                    "(r.checkpoint_storage_path LIKE 'gdrive://%' "
                    f"OR EXISTS (SELECT 1 FROM {pfx}viread_ocr_checkpoint_chunks c "
                    "WHERE c.run_id = r.id AND c.storage_path LIKE 'gdrive://%'))"
                ),
                run_not_pruned_sql,
            ]
            run_params: dict[str, Any] = {"cutoff": candidate_cutoff}
            if protected_run_ids and len(protected_run_ids) <= 200:
                prot_id_keys = []
                for idx, prot_rid in enumerate(sorted(protected_run_ids)):
                    key = f"prot_id_{idx}"
                    prot_id_keys.append(f":{key}")
                    run_params[key] = prot_rid
                run_where_clauses.append(f"CAST(r.id AS TEXT) NOT IN ({', '.join(prot_id_keys)})")
            if protected_shas and len(protected_shas) <= 200:
                prot_sha_keys = []
                for idx, prot_sha in enumerate(sorted(protected_shas)):
                    key = f"prot_sha_{idx}"
                    prot_sha_keys.append(f":{key}")
                    run_params[key] = prot_sha
                run_where_clauses.append(
                    f"(r.checkpoint_sha256 IS NULL OR r.checkpoint_sha256 NOT IN ({', '.join(prot_sha_keys)}))"
                )

            run_where_sql = " AND ".join(run_where_clauses)
            run_offset = 0
            while (
                len(expired_runs) < DEFAULT_FLOW2_PRUNE_BATCH_LIMIT
                and run_offset < max_scan_rows
                and time.monotonic() < deadline
            ):
                runs_res = await db.execute(
                    text(
                        f"SELECT r.id, r.checkpoint_sha256, r.checkpoint_storage_path, r.metadata "
                        f"FROM {pfx}viread_ocr_training_runs r "
                        f"WHERE {run_where_sql} "
                        f"ORDER BY r.created_at ASC, r.id ASC LIMIT :page_limit OFFSET :page_offset"
                    ),
                    {**run_params, "page_limit": page_limit, "page_offset": run_offset},
                )
                run_rows = runs_res.mappings().all()
                if not run_rows:
                    break
                for row in run_rows:
                    rid = str(row["id"])
                    if rid in protected_run_ids:
                        continue
                    sha = str(row.get("checkpoint_sha256") or "")
                    if sha and sha in protected_shas:
                        continue
                    meta = _parse_metadata_dict(row.get("metadata"))
                    if meta.get("drive_artifacts_pruned") is True:
                        continue
                    ckpt_path = str(row.get("checkpoint_storage_path") or "")
                    chunk_paths = chunks_by_run.get(rid, [])
                    refs_to_prune = [
                        ref
                        for ref in ([ckpt_path] if is_gdrive_ref(ckpt_path) else []) + chunk_paths
                        if ref not in protected_refs
                    ]
                    if not refs_to_prune:
                        continue
                    expired_runs.append(
                        {
                            "id": row["id"],
                            "rid": rid,
                            "refs": list(dict.fromkeys(refs_to_prune)),
                            "metadata": meta,
                        }
                    )
                    if len(expired_runs) >= DEFAULT_FLOW2_PRUNE_BATCH_LIMIT:
                        break
                if len(run_rows) < page_limit:
                    break
                run_offset += page_limit

        if has_expired_jobs:
            job_offset = 0
            while (
                len(expired_jobs) < DEFAULT_FLOW2_PRUNE_BATCH_LIMIT
                and job_offset < max_scan_rows
                and time.monotonic() < deadline
            ):
                jobs_res = await db.execute(
                    text(
                        f"SELECT id, metadata FROM {pfx}viread_ocr_training_jobs "
                        f"WHERE status IN ({terminal_sql}) AND updated_at < :cutoff AND {job_not_pruned_sql} "
                        f"ORDER BY updated_at ASC, id ASC LIMIT :page_limit OFFSET :page_offset"
                    ),
                    {"cutoff": resume_cutoff, "page_limit": page_limit, "page_offset": job_offset},
                )
                job_rows = jobs_res.mappings().all()
                if not job_rows:
                    break
                for row in job_rows:
                    meta = _parse_metadata_dict(row.get("metadata"))
                    if meta.get("resume_pruned") is True:
                        continue
                    expired_jobs.append({"id": row["id"], "jid": str(row["id"]), "metadata": meta})
                    if len(expired_jobs) >= DEFAULT_FLOW2_PRUNE_BATCH_LIMIT:
                        break
                if len(job_rows) < page_limit:
                    break
                job_offset += page_limit

        if not expired_runs and not expired_jobs:
            await db.rollback()
            return {"pruned_runs": 0, "pruned_resume_jobs": 0}

        # Release DB transaction cleanly before external Drive RPCs.
        await db.rollback()

        if time.monotonic() >= deadline:
            return {"pruned_runs": 0, "pruned_resume_jobs": 0}

        try:
            router = await VireadDriveConnectionService(db).build_artifact_router()
            await db.rollback()
        except Exception as exc:
            await db.rollback()
            logger.debug("Flow 2 Drive prune skipped (router unavailable): %s", exc)
            return {"pruned_runs": 0, "pruned_resume_jobs": 0}

        json_cast = ":metadata_json" if dialect_name == "sqlite" else "CAST(:metadata_json AS jsonb)"

        for run_item in expired_runs:
            if time.monotonic() >= deadline:
                break
            rid = run_item["rid"]
            all_completed = True
            for ref in run_item["refs"]:
                if time.monotonic() >= deadline:
                    all_completed = False
                    break
                other_owners = {owner for owner in run_ref_owners.get(ref, set()) if owner != rid}
                is_still_ref = (ref in protected_refs) or bool(other_owners)
                try:
                    await asyncio.to_thread(
                        router.delete_if_unreferenced,
                        ref,
                        is_referenced_check=lambda _r, ref_flag=is_still_ref: ref_flag,
                    )
                    run_ref_owners.get(ref, set()).discard(rid)
                except Exception as exc:
                    logger.debug("Flow 2 Drive candidate ref prune deferred for %s: %s", rid, exc)
                    all_completed = False
                    break
            if all_completed:
                new_meta = dict(run_item["metadata"])
                new_meta["drive_artifacts_pruned"] = True
                new_meta["drive_artifacts_pruned_at"] = now_utc.isoformat()
                await db.execute(
                    text(
                        f"UPDATE {pfx}viread_ocr_training_runs "
                        f"SET checkpoint_storage_path = NULL, "
                        f"    checkpoint_drive_file_id = NULL, "
                        f"    metadata = {json_cast} "
                        f"WHERE id = :run_id"
                    ),
                    {"metadata_json": json.dumps(new_meta), "run_id": run_item["id"]},
                )
                await db.execute(
                    text(
                        f"DELETE FROM {pfx}viread_ocr_checkpoint_chunks "
                        f"WHERE run_id = :run_id AND storage_path LIKE 'gdrive://%'"
                    ),
                    {"run_id": run_item["id"]},
                )
                await db.commit()
                pruned_runs += 1

        drive_store = getattr(router, "google_drive_store", None)
        list_resume_fn = getattr(drive_store, "list_resume_files", None)
        delete_resume_fn = getattr(drive_store, "delete_resume_file", None)
        if callable(list_resume_fn) and callable(delete_resume_fn):
            for job_item in expired_jobs:
                if time.monotonic() >= deadline:
                    break
                jid = job_item["jid"]
                try:
                    files = await asyncio.to_thread(list_resume_fn, jid)
                except Exception as exc:
                    logger.debug("Flow 2 resume list skipped for %s: %s", jid, exc)
                    continue
                all_deleted = True
                for entry in files or []:
                    if time.monotonic() >= deadline:
                        all_deleted = False
                        break
                    name = entry.get("name") if isinstance(entry, dict) else None
                    if not name:
                        continue
                    try:
                        await asyncio.to_thread(delete_resume_fn, jid, str(name))
                    except Exception as exc:
                        logger.debug("Flow 2 resume file delete skipped for %s/%s: %s", jid, name, exc)
                        all_deleted = False
                        break
                if all_deleted:
                    new_meta = dict(job_item["metadata"])
                    new_meta["resume_pruned"] = True
                    new_meta["resume_pruned_at"] = now_utc.isoformat()
                    await db.execute(
                        text(
                            f"UPDATE {pfx}viread_ocr_training_jobs "
                            f"SET metadata = {json_cast} "
                            f"WHERE id = :job_id"
                        ),
                        {"metadata_json": json.dumps(new_meta), "job_id": job_item["id"]},
                    )
                    await db.commit()
                    pruned_resume_jobs += 1

    return {"pruned_runs": pruned_runs, "pruned_resume_jobs": pruned_resume_jobs}


async def run_maintenance_once(
    *,
    source: str = "cron",
    execution_mode: str = "cron_scheduled",
    persist_heartbeat: bool = True,
) -> dict[str, Any]:
    """Lightweight cron maintenance pass: expire stale leases & poll/dispatch Colab jobs.

    Strictly avoids PyTorch, dataset materialization, and local GPU probing so it runs
    safely within <2s on Render Free 512 MiB web containers.
    """
    try:
        await _expire_exhausted_jobs()
        colab_activity = bool(await _dispatch_or_poll_colab_once())
        try:
            await asyncio.wait_for(
                _prune_flow2_drive_artifacts_once(deadline_seconds=2.5),
                timeout=3.5,
            )
        except asyncio.CancelledError:
            raise
        except Exception as prune_exc:
            logger.debug("Flow 2 Drive maintenance prune skipped: %s", prune_exc)
        record_worker_success("viread_ocr_training")
        if persist_heartbeat:
            await persist_worker_heartbeat_with_factory(
                AsyncSessionLocal,
                "viread_ocr_training",
                execution_mode=execution_mode,
                ok=True,
                items_processed=1 if colab_activity else 0,
                source=source,
                timeout_seconds=5.0,
            )
        return {
            "ok": True,
            "colab_activity": colab_activity,
        }
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        record_worker_error("viread_ocr_training", exc)
        if persist_heartbeat:
            await persist_worker_heartbeat_with_factory(
                AsyncSessionLocal,
                "viread_ocr_training",
                execution_mode=execution_mode,
                ok=False,
                items_processed=0,
                source=source,
                error_code=type(exc).__name__,
                timeout_seconds=5.0,
            )
        raise


async def run_worker(stop: asyncio.Event, *, poll_seconds: int = 60) -> None:
    last_schedule_token: tuple[Any, ...] | None = None
    while not stop.is_set():
        did_work = False
        try:
            current_token = await _pipeline_change_token()
            has_active_jobs = current_token[6]
            data_changed = (last_schedule_token is None) or (current_token[:6] != last_schedule_token[:6])

            if has_active_jobs or data_changed:
                await _expire_exhausted_jobs()

            if data_changed:
                locked_test: dict[str, Any] | None = None
                try:
                    locked_test = await _ensure_automatic_locked_test()
                except asyncio.CancelledError:
                    raise
                except Exception as evaluation_error:
                    log_diagnostic(logger, logging.WARNING, event="viread_training_evaluation_snapshot_deferred",
                                   stage="automatic_locked_test_snapshot", exception=evaluation_error)
                await _schedule_ready_flow1(locked_test)
                await _schedule_ready_flow2(locked_test)
                last_schedule_token = await _pipeline_change_token()

            if has_active_jobs or data_changed:
                did_work = await _dispatch_or_poll_colab_once()
            record_worker_success("viread_ocr_training")
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            record_worker_error("viread_ocr_training", exc)
            log_diagnostic(logger, logging.ERROR, event="viread_training_scheduler_failed",
                           stage="automatic_dataset_schedule_or_colab_dispatch", exception=exc)
            did_work = False
        if did_work:
            last_schedule_token = None
            continue
        try:
            await asyncio.wait_for(stop.wait(), timeout=poll_seconds)
        except TimeoutError:
            pass


async def run_local_training_worker(stop: asyncio.Event, *, poll_seconds: int = POLL_SECONDS) -> None:
    """Dedicated process entrypoint for capable local GPUs; never called by the API lifespan."""
    worker_id = f"viread-local-{uuid4()}"
    while not stop.is_set():
        try:
            did_work = await _run_local_once(worker_id)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log_diagnostic(logger, logging.ERROR, event="viread_local_training_worker_failed",
                           stage="local_training", exception=exc)
            did_work = False
        if not did_work:
            try:
                await asyncio.wait_for(stop.wait(), timeout=poll_seconds)
            except TimeoutError:
                pass
