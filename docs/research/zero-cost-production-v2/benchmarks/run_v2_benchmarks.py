#!/usr/bin/env python3
"""ViRead Zero-Cost Production Research v2 Benchmark Runner.

Executes real, non-simulated hardware/quality/concurrency benchmarks:
1. OCR thread scaling (threads=1, 2, 4) in isolated subprocesses using Python 3.12
   (strictly avoiding .venv Smart App Control WinError 4551), measuring:
   - Torch / Paddle CPU vs CUDA availability & thread caps
   - Cold init + cold first page vs warm P50/P95 latencies
   - Subprocess RSS, Peak RSS, Private Commit MB, and CPU%
   - CER, WER, Exact Match, Diacritic/Tone/Vowel/d Accuracy, Reading Order, BBox Validity
   - Hopcroft-Karp Word-Box IoU (@0.50, @0.75, mean IoU) on authored ground-truth fixtures
   - Exact per-sample diffs across threads=1/2/4 -> ocr_per_sample_diff.csv
2. Non-destructive HTTP load, concurrency, and minimal-pair tone tests against the
   running Local Voice Worker (127.0.0.1:8010) -> voice_concurrency_and_tone.json.

Privacy & Security:
- Never writes private dataset text, local image file paths, tokens, or secrets.
- Never modifies ocr_engine.py, requirements.txt, checkpoints, or Voice Worker PID.
"""
from __future__ import annotations

import argparse
import asyncio
import csv
import ctypes
import hashlib
import importlib.metadata as md
import io
import json
import math
import os
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[4]
BACKEND_ROOT = REPO_ROOT / "backend"
BACKEND_SCRIPTS = BACKEND_ROOT / "scripts"
DEFAULT_DATASET = Path(r"F:\c1\ocr-private-eval\pages.jsonl")
DEFAULT_MANUAL_BBOX = Path(r"F:\c1\ocr-private-eval\bbox-annotations-ui-draft.jsonl")
DEFAULT_FIXTURE_DIR = BACKEND_ROOT / "tests" / "fixtures" / "ocr"
DEFAULT_OUTPUT_DIR = Path(__file__).resolve().parent
VOICE_BASE_URL = "http://127.0.0.1:8010"
VOICE_CACHE_DIR = Path(r"F:\c1\tools\voice-runtime\tts-cache")
EXPECTED_FLOW1_SHA = "200edce460606275481dda19c50b7763620a112ddc66a8378982bddc013114a6"
MATCHING_IOU_CONDITIONS = (
    "clean",
    "childrens_font",
    "small_text",
    "low_light",
    "shadow",
    "noise",
    "compressed",
    "mixed_background",
)


def _normalize_text(value: str) -> str:
    return unicodedata.normalize("NFC", " ".join(value.split()))


def _normalize_line(value: str) -> str:
    return unicodedata.normalize("NFC", " ".join(value.split()))


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _percentile(values: list[float], q: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    idx = max(0, math.ceil(q * len(ordered)) - 1)
    return round(float(ordered[idx]), 2)


def _edit_distance(left: list[str] | str, right: list[str] | str) -> int:
    if len(left) < len(right):
        left, right = right, left
    prev = list(range(len(right) + 1))
    for i, a in enumerate(left, start=1):
        curr = [i]
        for j, b in enumerate(right, start=1):
            curr.append(min(curr[-1] + 1, prev[j] + 1, prev[j - 1] + (a != b)))
        prev = curr
    return prev[-1]


# ---------------------------------------------------------------------------
# Windows Process & System Resource Telemetry (Zero external psutil needed)
# ---------------------------------------------------------------------------
class _PROCESS_MEMORY_COUNTERS_EX(ctypes.Structure):
    _fields_ = [
        ("cb", ctypes.c_ulong),
        ("PageFaultCount", ctypes.c_ulong),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
        ("PrivateUsage", ctypes.c_size_t),
    ]


class _FILETIME(ctypes.Structure):
    _fields_ = [("dwLowDateTime", ctypes.c_uint32), ("dwHighDateTime", ctypes.c_uint32)]


class _MEMORYSTATUSEX(ctypes.Structure):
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


def _ft_to_seconds(ft: _FILETIME) -> float:
    ticks = (int(ft.dwHighDateTime) << 32) | int(ft.dwLowDateTime)
    return ticks / 10_000_000.0


def get_process_stats(pid: int | None = None) -> dict[str, Any]:
    if os.name != "nt":
        return {}
    target_pid = pid or os.getpid()
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    PROCESS_VM_READ = 0x0010
    k32 = ctypes.windll.kernel32
    psapi = ctypes.windll.psapi
    handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, False, target_pid)
    if not handle:
        handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, target_pid)
    if not handle:
        return {"pid": target_pid, "error": "open_failed"}
    try:
        mem = _PROCESS_MEMORY_COUNTERS_EX()
        mem.cb = ctypes.sizeof(mem)
        ok_mem = bool(psapi.GetProcessMemoryInfo(handle, ctypes.byref(mem), mem.cb))

        creation, exit_t, kernel_t, user_t = _FILETIME(), _FILETIME(), _FILETIME(), _FILETIME()
        ok_time = bool(
            k32.GetProcessTimes(
                handle,
                ctypes.byref(creation),
                ctypes.byref(exit_t),
                ctypes.byref(kernel_t),
                ctypes.byref(user_t),
            )
        )
        out: dict[str, Any] = {"pid": target_pid}
        if ok_mem:
            out["rss_mb"] = round(mem.WorkingSetSize / (1024 * 1024), 2)
            out["peak_rss_mb"] = round(mem.PeakWorkingSetSize / (1024 * 1024), 2)
            out["commit_mb"] = round(mem.PrivateUsage / (1024 * 1024), 2)
            out["peak_commit_mb"] = round(mem.PeakPagefileUsage / (1024 * 1024), 2)
        if ok_time:
            out["cpu_time_s"] = round(_ft_to_seconds(kernel_t) + _ft_to_seconds(user_t), 4)
        return out
    finally:
        k32.CloseHandle(handle)


def get_system_ram_and_cpu() -> dict[str, Any]:
    if os.name != "nt":
        return {}
    k32 = ctypes.windll.kernel32
    m = _MEMORYSTATUSEX()
    m.dwLength = ctypes.sizeof(m)
    k32.GlobalMemoryStatusEx(ctypes.byref(m))
    idle_t, kern_t, user_t = _FILETIME(), _FILETIME(), _FILETIME()
    k32.GetSystemTimes(ctypes.byref(idle_t), ctypes.byref(kern_t), ctypes.byref(user_t))
    total = m.ullTotalPhys / (1024 * 1024)
    avail = m.ullAvailPhys / (1024 * 1024)
    return {
        "ram_total_mib": round(total, 1),
        "ram_avail_mib": round(avail, 1),
        "ram_used_mib": round(total - avail, 1),
        "ram_load_pct": float(m.dwMemoryLoad),
        "_sys_idle_s": _ft_to_seconds(idle_t),
        "_sys_total_s": _ft_to_seconds(kern_t) + _ft_to_seconds(user_t),
    }


def find_listening_pid(port: int) -> int | None:
    try:
        out = subprocess.check_output(
            [
                "powershell",
                "-NoProfile",
                "-Command",
                f"(Get-NetTCPConnection -LocalPort {port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess",
            ],
            text=True,
            timeout=5,
        ).strip()
        return int(out) if out else None
    except Exception:
        return None


class ProcessResourceSampler:
    """Samples subprocess RSS, commit, and host RAM/CPU at 200ms intervals."""

    def __init__(self, pid: int | None = None, interval_s: float = 0.2) -> None:
        self.pid = pid or os.getpid()
        self.interval_s = interval_s
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.rss_samples: list[float] = []
        self.commit_samples: list[float] = []
        self.ram_avail_samples: list[float] = []
        self.sys_cpu_pcts: list[float] = []
        self._proc_cpu_start: float | None = None
        self._wall_start: float | None = None
        self._proc_cpu_end: float | None = None
        self._wall_end: float | None = None

    def _run(self) -> None:
        prev_sys = get_system_ram_and_cpu()
        while not self._stop.is_set():
            self._stop.wait(self.interval_s)
            p = get_process_stats(self.pid)
            s = get_system_ram_and_cpu()
            if "rss_mb" in p:
                self.rss_samples.append(float(p["rss_mb"]))
            if "commit_mb" in p:
                self.commit_samples.append(float(p["commit_mb"]))
            if "ram_avail_mib" in s:
                self.ram_avail_samples.append(float(s["ram_avail_mib"]))
            dt_total = s.get("_sys_total_s", 0.0) - prev_sys.get("_sys_total_s", 0.0)
            dt_idle = s.get("_sys_idle_s", 0.0) - prev_sys.get("_sys_idle_s", 0.0)
            if dt_total > 0.01:
                cpu_pct = max(0.0, min(100.0, 100.0 * (1.0 - (dt_idle / dt_total))))
                self.sys_cpu_pcts.append(cpu_pct)
            prev_sys = s

    def __enter__(self) -> "ProcessResourceSampler":
        st = get_process_stats(self.pid)
        self._proc_cpu_start = st.get("cpu_time_s")
        self._wall_start = time.perf_counter()
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2.0)
        st = get_process_stats(self.pid)
        self._proc_cpu_end = st.get("cpu_time_s")
        self._wall_end = time.perf_counter()

    def summary(self) -> dict[str, Any]:
        final_proc = get_process_stats(self.pid)
        logical_cores = os.cpu_count() or 1
        proc_cpu_avg_1core_pct = None
        proc_cpu_avg_host_pct = None
        if (
            self._proc_cpu_start is not None
            and self._proc_cpu_end is not None
            and self._wall_start is not None
            and self._wall_end is not None
            and (self._wall_end - self._wall_start) > 0.01
        ):
            dt_cpu = self._proc_cpu_end - self._proc_cpu_start
            dt_wall = self._wall_end - self._wall_start
            proc_cpu_avg_1core_pct = round(100.0 * dt_cpu / dt_wall, 1)
            proc_cpu_avg_host_pct = round(100.0 * dt_cpu / (dt_wall * logical_cores), 1)
        return {
            "final_rss_mb": final_proc.get("rss_mb"),
            "os_peak_rss_mb": final_proc.get("peak_rss_mb"),
            "sampled_peak_rss_mb": round(max(self.rss_samples), 2) if self.rss_samples else None,
            "final_commit_mb": final_proc.get("commit_mb"),
            "os_peak_commit_mb": final_proc.get("peak_commit_mb"),
            "sampled_peak_commit_mb": round(max(self.commit_samples), 2) if self.commit_samples else None,
            "proc_cpu_avg_single_core_equiv_pct": proc_cpu_avg_1core_pct,
            "proc_cpu_avg_host_pct": proc_cpu_avg_host_pct,
            "sys_cpu_mean_pct": round(statistics.mean(self.sys_cpu_pcts), 1) if self.sys_cpu_pcts else None,
            "sys_cpu_max_pct": round(max(self.sys_cpu_pcts), 1) if self.sys_cpu_pcts else None,
            "sys_ram_avail_min_mib": round(min(self.ram_avail_samples), 1) if self.ram_avail_samples else None,
        }


# ---------------------------------------------------------------------------
# OCR Benchmark Worker Subprocess
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class EvalCase:
    sample_id: str
    condition: str
    source_type: str
    image_path: Path
    image_sha256_prefix: str
    truth_norm: str
    truth_lines: tuple[str, ...]


def _load_eval_cases(dataset_path: Path) -> list[EvalCase]:
    manifest = dataset_path.expanduser().resolve()
    root = manifest.parent
    cases: list[EvalCase] = []
    for idx, line in enumerate(manifest.read_text(encoding="utf-8-sig").splitlines(), start=1):
        if not line.strip():
            continue
        row = json.loads(line)
        rel = Path(str(row["image"]))
        img = rel.resolve() if rel.is_absolute() else (root / rel).resolve()
        if not img.is_file():
            raise FileNotFoundError(f"Missing image at dataset row #{idx}")
        raw_gt = str(row["ground_truth"])
        truth_lines = tuple(norm for ln in raw_gt.splitlines() if (norm := _normalize_line(ln)))
        truth_norm = _normalize_text(raw_gt)
        img_bytes = img.read_bytes()
        cases.append(
            EvalCase(
                sample_id=f"case_{len(cases) + 1:02d}",
                condition=str(row.get("condition", "unspecified")),
                source_type=str(row.get("source_type", "unspecified")),
                image_path=img,
                image_sha256_prefix=_sha256_bytes(img_bytes)[:12],
                truth_norm=truth_norm,
                truth_lines=truth_lines,
            )
        )
    if not cases:
        raise ValueError("Dataset contains no cases")
    return cases


def _load_manual_bbox_map(bbox_path: Path, dataset_path: Path) -> dict[str, list[dict[str, Any]]]:
    if not bbox_path.is_file():
        return {}
    ds_root = dataset_path.expanduser().resolve().parent
    out: dict[str, list[dict[str, Any]]] = {}
    for line in bbox_path.read_text(encoding="utf-8-sig").splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if not row.get("reviewer_confirmed") or not row.get("words"):
            continue
        rel = Path(str(row["image"]))
        resolved = str((rel if rel.is_absolute() else ds_root / rel).resolve())
        out[resolved] = list(row["words"])
    return out


def _evaluate_reading_order(gt_lines: tuple[str, ...], ocr_text: str) -> dict[str, Any]:
    ocr_lines = [norm for ln in ocr_text.splitlines() if (norm := _normalize_line(ln))]
    matched_gt_indices: list[int] = []
    used_gt: set[int] = set()
    for o_line in ocr_lines:
        best_idx = None
        best_sim = 0.0
        for g_idx, g_line in enumerate(gt_lines):
            if g_idx in used_gt:
                continue
            denom = max(1, len(g_line), len(o_line))
            sim = 1.0 - (_edit_distance(list(g_line), list(o_line)) / denom)
            if sim > best_sim:
                best_sim = sim
                best_idx = g_idx
        if best_idx is not None and best_sim >= 0.45:
            used_gt.add(best_idx)
            matched_gt_indices.append(best_idx)
    inversions = 0
    for i in range(len(matched_gt_indices)):
        for j in range(i + 1, len(matched_gt_indices)):
            if matched_gt_indices[i] > matched_gt_indices[j]:
                inversions += 1
    return {
        "gt_line_count": len(gt_lines),
        "ocr_line_count": len(ocr_lines),
        "line_count_exact": len(ocr_lines) == len(gt_lines),
        "matched_lines": len(matched_gt_indices),
        "order_inversions": inversions,
        "strict_order_ok": (
            inversions == 0
            and len(matched_gt_indices) == len(gt_lines)
            and len(ocr_lines) == len(gt_lines)
        ),
    }


def _strict_bbox_check(words: object, inspect_word_boxes_fn: Any) -> dict[str, Any]:
    report = inspect_word_boxes_fn(words)
    strict_unit_violations = 0
    if isinstance(words, list):
        for w in words:
            if not isinstance(w, dict):
                continue
            bbox = w.get("bbox")
            if not isinstance(bbox, (list, tuple)) or len(bbox) != 4:
                continue
            x, y, bw, bh = [float(v) for v in bbox]
            if x < 0.0 or y < 0.0 or bw <= 0.0 or bh <= 0.0 or (x + bw) > 1.0 or (y + bh) > 1.0:
                strict_unit_violations += 1
    report["strict_unit_violations"] = strict_unit_violations
    return report


def _apply_thread_env(threads: int) -> None:
    cap = str(max(1, int(threads)))
    for var in (
        "OMP_NUM_THREADS",
        "OMP_THREAD_LIMIT",
        "OPENBLAS_NUM_THREADS",
        "MKL_NUM_THREADS",
        "NUMEXPR_NUM_THREADS",
        "VECLIB_MAXIMUM_THREADS",
        "BLIS_NUM_THREADS",
        "FLAGS_omp_num_threads",
        "VIREAD_OCR_CPU_THREADS",
    ):
        os.environ[var] = cap
    os.environ["VIREAD_OCR_WORKER_MODEL_PROFILE"] = "FLOW1_EXTERNAL_TRDG"
    os.environ["VIREAD_OCR_WORKER_MODEL_SHA256"] = EXPECTED_FLOW1_SHA


def _compute_mean_matched_iou(
    pred_words: list[dict[str, Any]],
    ref_words: list[dict[str, Any]],
    iou_mod: Any,
) -> float | None:
    if not pred_words or not ref_words:
        return None
    ious: list[float] = []
    used_ref: set[int] = set()
    for pw in pred_words:
        pbox = pw.get("bbox")
        if not iou_mod.valid_box(pbox):
            continue
        best_iou = 0.0
        best_idx = None
        for idx, rw in enumerate(ref_words):
            if idx in used_ref:
                continue
            val = iou_mod.intersection_over_union(pbox, rw.get("bbox"))
            if val > best_iou:
                best_iou = val
                best_idx = idx
        if best_idx is not None and best_iou > 0.0:
            used_ref.add(best_idx)
            ious.append(best_iou)
    return round(statistics.mean(ious), 4) if ious else 0.0


def _run_ocr_worker_subprocess(
    *,
    threads: int,
    repeats: int,
    dataset_path: Path,
    manual_bbox_path: Path,
    fixture_dir: Path,
    include_iou_suite: bool,
) -> dict[str, Any]:
    _apply_thread_env(threads)
    for p in (str(REPO_ROOT), str(BACKEND_ROOT), str(BACKEND_SCRIPTS)):
        if p not in sys.path:
            sys.path.insert(0, p)

    t_import0 = time.perf_counter()
    from ocr_worker.service import OcrRuntimeManager, install_zero_db_config_shim

    install_zero_db_config_shim()
    # Provide dummy non-secret database pool defaults so backend/scripts/ocr_benchmark_metrics.py
    # can import AdminOcrService._collapse_isolated_replacements without reading any .env secrets.
    _db_cfg = sys.modules["app.database.config"]
    _db_cfg.APP_ENVIRONMENT = "test"
    _db_cfg.DATABASE_URL = "postgresql+asyncpg://bench:bench@127.0.0.1:1/bench"
    _db_cfg.SUPABASE_URL = "https://example.invalid"
    _db_cfg.SUPABASE_KEY = "isolated-dummy-key"
    _db_cfg.SUPABASE_ADMIN_KEY = None
    _db_cfg.DATABASE_POOLER_MODE = "local"
    _db_cfg.DATABASE_SSL_REQUIRED = False
    _db_cfg.DATABASE_SSL_ROOT_CERT = None
    _db_cfg.DATABASE_CONCURRENCY_LIMIT = 8
    _db_cfg.DATABASE_CONCURRENCY_WAIT_TIMEOUT = 5.0
    _db_cfg.DATABASE_CONNECT_TIMEOUT = 10.0
    _db_cfg.DATABASE_COMMAND_TIMEOUT = 30.0
    _db_cfg.CORS_ALLOWED_ORIGINS = ("http://localhost:3000",)
    import torch  # noqa: E402
    import paddle  # noqa: E402
    from PIL import Image  # noqa: E402
    from app.services import ocr_engine  # noqa: E402
    import ocr_benchmark_metrics as bm  # noqa: E402
    from ocr_bbox_integrity import inspect_word_boxes  # noqa: E402
    from ocr_word_error_diagnostics import analyze_word_errors  # noqa: E402
    import ocr_word_box_iou as iou_mod  # noqa: E402

    try:
        torch.set_num_threads(threads)
        torch.set_num_interop_threads(1)
    except Exception:
        pass
    import_ms = (time.perf_counter() - t_import0) * 1000.0

    cases = _load_eval_cases(dataset_path)
    manual_bboxes = _load_manual_bbox_map(manual_bbox_path, dataset_path)

    # Use OcrRuntimeManager helper so FLOW1_EXTERNAL_TRDG loads cleanly from %TEMP%
    # without requiring Supabase credentials or modifying ocr_engine.py.
    runtime_mgr = OcrRuntimeManager()
    runtime_mgr.sync_active_model()
    runtime_mgr._install_local_artifact_resolver(ocr_engine)
    ocr_engine.set_active_viread_model_cache(
        {
            "profile": "FLOW1_EXTERNAL_TRDG",
            "checkpoint_sha256": EXPECTED_FLOW1_SHA,
            "storage_path": f"worker-cache/viread-vietocr-v2-{EXPECTED_FLOW1_SHA}.pth",
        }
    )

    gpu_info_error = None
    nvidia_smi_line = None
    try:
        nvidia_smi_line = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.total,memory.free,driver_version",
                "--format=csv,noheader",
            ],
            text=True,
            timeout=5,
        ).strip()
    except Exception as exc:
        gpu_info_error = type(exc).__name__

    tess_cmd = ocr_engine._resolve_tesseract_command()
    ocr_engine._configure_tesseract()
    tess_version = None
    if tess_cmd:
        try:
            tess_version = subprocess.check_output([tess_cmd, "--version"], text=True, timeout=5).splitlines()[0].strip()
        except Exception:
            pass

    with ProcessResourceSampler(interval_s=0.2) as sampler:
        proc_before_init = get_process_stats()
        t_init0 = time.perf_counter()
        ocr_engine._get_ocr_engines()
        engine_init_ms = (time.perf_counter() - t_init0) * 1000.0
        torch_threads_after_ocr_engine_init = torch.get_num_threads()
        torch.set_num_threads(threads)
        torch_threads_effective = torch.get_num_threads()
        viet_status = ocr_engine.get_loaded_vietocr_runtime_status()
        proc_after_init = get_process_stats()

        # Cold first inference on case 0
        case0_bytes = cases[0].image_path.read_bytes()
        t_cold_p0 = time.perf_counter()
        cold_out = ocr_engine.extract_text_and_boxes(case0_bytes)
        cold_first_page_ms = (time.perf_counter() - t_cold_p0) * 1000.0
        proc_after_cold_p0 = get_process_stats()

        # Warm passes across all 10 cases
        warm_latencies_all: list[float] = []
        per_sample_runs: dict[str, list[dict[str, Any]]] = {c.sample_id: [] for c in cases}

        for rep in range(1, repeats + 1):
            print(f"[ocr-t{threads}] starting warm pass {rep}/{repeats}...", file=sys.stderr, flush=True)
            for case in cases:
                img_bytes = case.image_path.read_bytes()
                with Image.open(io.BytesIO(img_bytes)) as im:
                    width_px, height_px = im.size

                t0 = time.perf_counter()
                out = ocr_engine.extract_text_and_boxes(img_bytes)
                elapsed_ms = (time.perf_counter() - t0) * 1000.0
                warm_latencies_all.append(elapsed_ms)

                raw_text = str(out.get("text") or "")
                pred_norm = _normalize_text(raw_text)
                words = list(out.get("words") or [])
                meta = dict(out.get("metadata") or {})
                statuses = dict(meta.get("engine_statuses") or {})
                prov = dict(meta.get("vietocr_runtime_provenance") or {})

                t_metric = bm.text_metrics(case.truth_norm.split(), pred_norm.split())
                diag = analyze_word_errors(case.truth_norm, pred_norm)
                diac_err_cnt = (
                    sum(1 for e in diag.get("errors", []) if e.get("kind") == "diacritic_or_d_stroke")
                    if diag.get("status") == "complete"
                    else 0
                )
                order_info = _evaluate_reading_order(case.truth_lines, raw_text)
                bbox_info = _strict_bbox_check(words, inspect_word_boxes)

                # Alignment against GT for per-sample diff tracking
                gt_toks = bm.attach_punctuation(case.truth_norm.split())
                pred_toks = bm.attach_punctuation(pred_norm.split())
                alignment = bm.align_words(gt_toks, pred_toks) if gt_toks and pred_toks else []
                gt_aligned_status: list[dict[str, Any]] = []
                aligned_map: dict[int, str] = {}
                for step in alignment:
                    p_idx = step["primary_index"]
                    s_idx = step["secondary_index"]
                    if p_idx is not None and s_idx is not None:
                        aligned_map[int(p_idx)] = str(pred_toks[int(s_idx)]["key"])
                for g_idx, g_tok in enumerate(gt_toks):
                    g_key = str(g_tok["key"])
                    p_key = aligned_map.get(g_idx)
                    gt_aligned_status.append(
                        {
                            "gt_idx": g_idx,
                            "exact": (p_key == g_key),
                            "tone_ok": (p_key is not None and bm.tone_of(p_key) == bm.tone_of(g_key)),
                            "base_ok": (p_key is not None and bm.base_letters(p_key) == bm.base_letters(g_key)),
                            "paired": (p_key is not None),
                        }
                    )

                manual_iou = None
                resolved_img = str(case.image_path.resolve())
                if resolved_img in manual_bboxes:
                    ref_words = manual_bboxes[resolved_img]
                    pred_for_iou = [
                        {"text": str(w.get("text") or ""), "bbox": w.get("bbox")}
                        for w in words
                        if isinstance(w, dict)
                    ]
                    try:
                        sc = iou_mod.score_page(pred_for_iou, ref_words)
                        manual_iou = {
                            "iou_0_50": sc["0.50"],
                            "iou_0_75": sc["0.75"],
                            "mean_matched_iou": _compute_mean_matched_iou(pred_for_iou, ref_words, iou_mod),
                        }
                    except ValueError as exc:
                        manual_iou = {"error": str(exc)}

                per_sample_runs[case.sample_id].append(
                    {
                        "repeat": rep,
                        "sample_id": case.sample_id,
                        "condition": case.condition,
                        "source_type": case.source_type,
                        "image_sha256_prefix": case.image_sha256_prefix,
                        "width_px": width_px,
                        "height_px": height_px,
                        "latency_ms": round(elapsed_ms, 2),
                        "text_sha256": _sha256_bytes(pred_norm.encode("utf-8")),
                        "char_edits": _edit_distance(list(pred_norm), list(case.truth_norm)),
                        "ref_chars": len(case.truth_norm),
                        "word_edits": _edit_distance(pred_norm.split(), case.truth_norm.split()),
                        "ref_words": len(case.truth_norm.split()),
                        "cer": round(float(t_metric["cer"]), 6),
                        "wer": round(float(t_metric["wer"]), 6),
                        "exact_page_match": pred_norm == case.truth_norm,
                        "exact_word": list(t_metric["exact"] if isinstance(t_metric["exact"], tuple) else (int(t_metric["exact"]), int(t_metric["truth_words"]))),
                        "diacritic_word": [int(t_metric["marked_exact"]), int(t_metric["marked_total"])],
                        "diacritic_error_count": diac_err_cnt,
                        "tone": list(t_metric["tone"]),
                        "vowel_quality": list(t_metric["vowel_quality"]),
                        "d_stroke": list(t_metric["d_stroke"]),
                        "reading_order": order_info,
                        "bbox_integrity": bbox_info,
                        "word_boxes_coords": [
                            [round(float(v), 5) for v in (w.get("bbox") or [0, 0, 0, 0])]
                            for w in words
                            if isinstance(w, dict)
                        ],
                        "manual_iou": manual_iou,
                        "engine_statuses": statuses,
                        "vietocr_profile": prov.get("model_profile"),
                        "vietocr_sha256": prov.get("checkpoint_sha256"),
                        "vietocr_load_status": prov.get("model_load_status"),
                        "gt_aligned_status": gt_aligned_status,
                    }
                )

    res_summary = sampler.summary()

    # Optional Repo Fixture Word-Box IoU Suite (at configured threads=2)
    fixture_iou_summary: dict[str, Any] | None = None
    if include_iou_suite and fixture_dir.is_dir():
        iou_rows: list[dict[str, dict[str, int]]] = []
        by_cond_iou: dict[str, Any] = {}
        for cond in MATCHING_IOU_CONDITIONS:
            cond_rows: list[dict[str, dict[str, int]]] = []
            cond_mean_ious: list[float] = []
            cond_valid_boxes = 0
            cond_total_boxes = 0
            cond_strict_violations = 0
            for jpath in sorted((fixture_dir / cond).glob("*.json")):
                fix = json.loads(jpath.read_text(encoding="utf-8"))
                true_boxes = fix.get("word_boxes_px")
                if not isinstance(true_boxes, list) or not true_boxes:
                    continue
                fw, fh = float(fix["width"]), float(fix["height"])
                ref_words = []
                for tb in true_boxes:
                    x0, y0, x1, y1 = [float(v) for v in tb["box"]]
                    ref_words.append(
                        {
                            "text": str(tb["text"]),
                            "bbox": [
                                max(0.0, x0 / fw),
                                max(0.0, y0 / fh),
                                max(1e-5, (x1 - x0) / fw),
                                max(1e-5, (y1 - y0) / fh),
                            ],
                        }
                    )
                png_bytes = (jpath.parent / str(fix["image"])).read_bytes()
                fout = ocr_engine.extract_text_and_boxes(png_bytes)
                fwords = list(fout.get("words") or [])
                bx_chk = _strict_bbox_check(fwords, inspect_word_boxes)
                cond_valid_boxes += int(bx_chk["valid_boxes"])
                cond_total_boxes += int(bx_chk["reported_words"])
                cond_strict_violations += int(bx_chk["strict_unit_violations"])
                pred_for_iou = [
                    {"text": str(w.get("text") or ""), "bbox": w.get("bbox")}
                    for w in fwords
                    if isinstance(w, dict)
                ]
                sc = iou_mod.score_page(pred_for_iou, ref_words)
                iou_rows.append(sc)
                cond_rows.append(sc)
                m_iou = _compute_mean_matched_iou(pred_for_iou, ref_words, iou_mod)
                if m_iou is not None:
                    cond_mean_ious.append(m_iou)
            if cond_rows:
                c_sum = iou_mod.summarize_scores(cond_rows)
                by_cond_iou[cond] = {
                    "pages": len(cond_rows),
                    "valid_boxes": f"{cond_valid_boxes}/{cond_total_boxes}",
                    "strict_unit_violations": cond_strict_violations,
                    "mean_matched_iou": round(statistics.mean(cond_mean_ious), 4) if cond_mean_ious else None,
                    "iou_0_50": c_sum["0.50"],
                    "iou_0_75": c_sum["0.75"],
                }
        if iou_rows:
            fixture_iou_summary = {
                "fixture_pages_evaluated": len(iou_rows),
                "conditions_evaluated": list(by_cond_iou.keys()),
                "overall": iou_mod.summarize_scores(iou_rows),
                "by_condition": by_cond_iou,
            }

    # Aggregate pooled metrics across Pass 1 (clean 10-case comparison) & all warm repeats
    pass1_samples = [per_sample_runs[c.sample_id][0] for c in cases]
    all_warm_samples = [r for c in cases for r in per_sample_runs[c.sample_id]]

    def _agg(rows: list[dict[str, Any]], lats: list[float]) -> dict[str, Any]:
        c_wrong = sum(r["char_edits"] for r in rows)
        c_tot = sum(r["ref_chars"] for r in rows)
        w_wrong = sum(r["word_edits"] for r in rows)
        w_tot = sum(r["ref_words"] for r in rows)
        ex_w = sum(r["exact_word"][0] for r in rows)
        tot_w = sum(r["exact_word"][1] for r in rows)
        di_w = sum(r["diacritic_word"][0] for r in rows)
        tot_di = sum(r["diacritic_word"][1] for r in rows)
        t_ok = sum(r["tone"][0] for r in rows)
        t_tot = sum(r["tone"][1] for r in rows)
        vq_ok = sum(r["vowel_quality"][0] for r in rows)
        vq_tot = sum(r["vowel_quality"][1] for r in rows)
        d_ok = sum(r["d_stroke"][0] for r in rows)
        d_tot = sum(r["d_stroke"][1] for r in rows)
        rep_words = sum(r["bbox_integrity"]["reported_words"] for r in rows)
        val_boxes = sum(r["bbox_integrity"]["valid_boxes"] for r in rows)
        inv_boxes = sum(r["bbox_integrity"]["invalid_boxes"] for r in rows)
        strict_viol = sum(r["bbox_integrity"]["strict_unit_violations"] for r in rows)
        return {
            "sample_runs": len(rows),
            "exact_page_matches": sum(1 for r in rows if r["exact_page_match"]),
            "micro_cer": round(c_wrong / max(1, c_tot), 6),
            "micro_wer": round(w_wrong / max(1, w_tot), 6),
            "mean_cer": round(statistics.mean(r["cer"] for r in rows), 6),
            "mean_wer": round(statistics.mean(r["wer"] for r in rows), 6),
            "exact_word_accuracy": f"{ex_w}/{tot_w} ({100.0 * ex_w / max(1, tot_w):.2f}%)",
            "diacritic_word_accuracy": f"{di_w}/{tot_di} ({100.0 * di_w / max(1, tot_di):.2f}%)",
            "diacritic_error_count": sum(r["diacritic_error_count"] for r in rows),
            "tone_accuracy": f"{t_ok}/{t_tot} ({100.0 * t_ok / max(1, t_tot):.2f}%)",
            "vowel_quality_accuracy": f"{vq_ok}/{vq_tot} ({100.0 * vq_ok / max(1, vq_tot):.2f}%)",
            "d_stroke_accuracy": f"{d_ok}/{d_tot} ({100.0 * d_ok / max(1, d_tot):.2f}%)",
            "strict_order_ok_runs": f"{sum(1 for r in rows if r['reading_order']['strict_order_ok'])}/{len(rows)}",
            "total_order_inversions": sum(int(r["reading_order"]["order_inversions"]) for r in rows),
            "bbox_validity": {
                "reported_words": rep_words,
                "valid_boxes": val_boxes,
                "invalid_boxes": inv_boxes,
                "strict_unit_violations": strict_viol,
            },
            "latency_ms": {
                "mean": round(statistics.mean(lats), 2),
                "p50": _percentile(lats, 0.50),
                "p95": _percentile(lats, 0.95),
                "min": round(min(lats), 2),
                "max": round(max(lats), 2),
                "total": round(sum(lats), 2),
            },
        }

    return {
        "threads_requested": threads,
        "runtime": {
            "python_executable": sys.executable,
            "python_version": sys.version.split()[0],
            "torch_version": torch.__version__,
            "torch_cuda_available": bool(torch.cuda.is_available()),
            "torch_cuda_device_count": int(torch.cuda.device_count()),
            "torch_threads_after_ocr_engine_init": torch_threads_after_ocr_engine_init,
            "torch_threads_effective": torch_threads_effective,
            "torch_interop_threads": torch.get_num_interop_threads(),
            "paddle_version": md.version("paddlepaddle"),
            "paddle_compiled_with_cuda": bool(paddle.device.is_compiled_with_cuda()),
            "paddle_device": str(paddle.device.get_device()),
            "paddleocr_version": md.version("paddleocr"),
            "vietocr_version": md.version("vietocr"),
            "pytesseract_version": md.version("pytesseract"),
            "numpy_version": md.version("numpy"),
            "protobuf_version": md.version("protobuf"),
            "opencv_version": md.version("opencv-python-headless"),
            "tesseract_version": tess_version,
            "host_nvidia_smi": nvidia_smi_line or gpu_info_error,
            "vietocr_runtime_status": viet_status,
            "all_runs_3_engines_success": all(
                all(r["engine_statuses"].get(e) == "success" for e in ("paddleocr", "vietocr", "tesseract"))
                for r in all_warm_samples
            ),
            "all_runs_flow1_provenance_ok": all(
                r["vietocr_profile"] == "FLOW1_EXTERNAL_TRDG"
                and r["vietocr_sha256"] == EXPECTED_FLOW1_SHA
                and r["vietocr_load_status"] == "loaded"
                for r in all_warm_samples
            ),
        },
        "cold_start": {
            "import_ms": round(import_ms, 2),
            "engine_init_ms": round(engine_init_ms, 2),
            "cold_first_page_ms": round(cold_first_page_ms, 2),
            "cold_total_ms": round(import_ms + engine_init_ms + cold_first_page_ms, 2),
            "proc_before_init": proc_before_init,
            "proc_after_init": proc_after_init,
            "proc_after_cold_p0": proc_after_cold_p0,
            "cold_first_page_text_sha256": _sha256_bytes(_normalize_text(str(cold_out.get("text") or "")).encode("utf-8")),
            "matches_warm_case01_text": (
                _sha256_bytes(_normalize_text(str(cold_out.get("text") or "")).encode("utf-8"))
                == pass1_samples[0]["text_sha256"]
            ),
        },
        "warm_pass1_aggregate": _agg(pass1_samples, [r["latency_ms"] for r in pass1_samples]),
        "warm_all_repeats_aggregate": _agg(all_warm_samples, warm_latencies_all),
        "resources": res_summary,
        "per_sample": per_sample_runs,
        "fixture_iou_suite": fixture_iou_summary,
    }


def _compare_sample_runs(
    base: dict[str, Any], target: dict[str, Any]
) -> dict[str, Any]:
    """Compare two thread runs for the same sample_id without exposing text."""
    base_gt = base["gt_aligned_status"]
    targ_gt = target["gt_aligned_status"]
    c2w = 0
    w2c = 0
    diac_reg = 0
    for b, t in zip(base_gt, targ_gt):
        if b["exact"] and not t["exact"]:
            c2w += 1
        elif not b["exact"] and t["exact"]:
            w2c += 1
        if (b["tone_ok"] and not t["tone_ok"]) or (b["base_ok"] and not t["base_ok"]):
            diac_reg += 1

    b_paired = sum(1 for x in base_gt if x["paired"])
    t_paired = sum(1 for x in targ_gt if x["paired"])
    align_reg = 0
    if t_paired < b_paired:
        align_reg += b_paired - t_paired
    if base["reading_order"]["strict_order_ok"] and not target["reading_order"]["strict_order_ok"]:
        align_reg += 1

    b_bx = base["bbox_integrity"]
    t_bx = target["bbox_integrity"]
    bbox_reg = max(0, int(t_bx["invalid_boxes"]) - int(b_bx["invalid_boxes"])) + max(
        0, int(t_bx["strict_unit_violations"]) - int(b_bx["strict_unit_violations"])
    )
    if len(base["word_boxes_coords"]) != len(target["word_boxes_coords"]):
        bbox_reg += abs(len(base["word_boxes_coords"]) - len(target["word_boxes_coords"]))

    mean_bbox_l1 = None
    if len(base["word_boxes_coords"]) == len(target["word_boxes_coords"]) and base["word_boxes_coords"]:
        diffs = [
            abs(bv - tv)
            for b_box, t_box in zip(base["word_boxes_coords"], target["word_boxes_coords"])
            for bv, tv in zip(b_box, t_box)
        ]
        mean_bbox_l1 = round(statistics.mean(diffs), 6)

    return {
        "exact_text_identical": base["text_sha256"] == target["text_sha256"],
        "correct_to_wrong": c2w,
        "wrong_to_correct": w2c,
        "diacritic_or_tone_regressions": diac_reg,
        "alignment_or_line_order_regressions": align_reg,
        "bbox_regressions": bbox_reg,
        "mean_bbox_coord_l1_diff": mean_bbox_l1,
    }


def run_ocr_thread_scaling(
    *,
    threads_list: list[int],
    repeats: int,
    dataset_path: Path,
    manual_bbox_path: Path,
    fixture_dir: Path,
    output_dir: Path,
) -> dict[str, Any]:
    thread_results: dict[str, Any] = {}
    script_path = str(Path(__file__).resolve())
    for idx, t in enumerate(threads_list):
        with tempfile.NamedTemporaryFile(suffix=".json", delete=False) as tf:
            tmp_out = Path(tf.name)
        try:
            cmd = [
                sys.executable,
                script_path,
                "--_worker-ocr",
                "--_worker-threads",
                str(t),
                "--repeats",
                str(repeats),
                "--dataset",
                str(dataset_path),
                "--manual-bbox",
                str(manual_bbox_path),
                "--fixture-dir",
                str(fixture_dir),
                "--_worker-out",
                str(tmp_out),
            ]
            if t == 2 or (2 not in threads_list and idx == 0):
                cmd.append("--_include-iou-suite")
            print(f"[ocr-threads] running isolated subprocess threads={t}, repeats={repeats}...", file=sys.stderr, flush=True)
            proc = subprocess.run(cmd, check=False, text=True)
            if proc.returncode != 0:
                raise RuntimeError(f"OCR worker subprocess threads={t} exited with {proc.returncode}")
            data = json.loads(tmp_out.read_text(encoding="utf-8"))
            thread_results[str(t)] = data
        finally:
            tmp_out.unlink(missing_ok=True)

    # Pairwise thread comparisons + CSV rows
    csv_path = output_dir / "ocr_per_sample_diff.csv"
    t1_key = "1" if "1" in thread_results else str(threads_list[0])
    t2_key = "2" if "2" in thread_results else None

    csv_rows: list[dict[str, Any]] = []
    sample_ids = list(thread_results[t1_key]["per_sample"].keys())

    pairwise_summary: dict[str, Any] = {}
    for pair_name, a_key, b_key in (
        ("t1_vs_t2", "1", "2"),
        ("t1_vs_t4", "1", "4"),
        ("t2_vs_t4", "2", "4"),
    ):
        if a_key in thread_results and b_key in thread_results:
            diffs = [
                _compare_sample_runs(
                    thread_results[a_key]["per_sample"][sid][0],
                    thread_results[b_key]["per_sample"][sid][0],
                )
                for sid in sample_ids
            ]
            pairwise_summary[pair_name] = {
                "identical_pages": sum(1 for d in diffs if d["exact_text_identical"]),
                "total_pages": len(diffs),
                "total_correct_to_wrong": sum(d["correct_to_wrong"] for d in diffs),
                "total_wrong_to_correct": sum(d["wrong_to_correct"] for d in diffs),
                "total_diacritic_or_tone_regressions": sum(d["diacritic_or_tone_regressions"] for d in diffs),
                "total_alignment_or_line_order_regressions": sum(d["alignment_or_line_order_regressions"] for d in diffs),
                "total_bbox_regressions": sum(d["bbox_regressions"] for d in diffs),
            }

    for sid in sample_ids:
        for t in threads_list:
            tk = str(t)
            runs = thread_results[tk]["per_sample"][sid]
            r1 = runs[0]
            intra_det = all(
                r["text_sha256"] == r1["text_sha256"] and r["word_boxes_coords"] == r1["word_boxes_coords"]
                for r in runs
            )
            diff_vs_t1 = _compare_sample_runs(thread_results[t1_key]["per_sample"][sid][0], r1)
            diff_vs_t2 = (
                _compare_sample_runs(thread_results[t2_key]["per_sample"][sid][0], r1)
                if t2_key
                else {}
            )
            mean_lat = round(statistics.mean(r["latency_ms"] for r in runs), 2)
            csv_rows.append(
                {
                    "sample_id": sid,
                    "condition": r1["condition"],
                    "source_type": r1["source_type"],
                    "image_sha256_prefix": r1["image_sha256_prefix"],
                    "threads": t,
                    "repeats": len(runs),
                    "latency_pass1_ms": r1["latency_ms"],
                    "latency_mean_ms": mean_lat,
                    "cer": r1["cer"],
                    "wer": r1["wer"],
                    "exact_page_match": r1["exact_page_match"],
                    "exact_words": r1["exact_word"][0],
                    "ref_words": r1["exact_word"][1],
                    "diacritic_words_ok": r1["diacritic_word"][0],
                    "diacritic_words_total": r1["diacritic_word"][1],
                    "diacritic_error_count": r1["diacritic_error_count"],
                    "tones_ok": r1["tone"][0],
                    "tones_total": r1["tone"][1],
                    "gt_lines": r1["reading_order"]["gt_line_count"],
                    "ocr_lines": r1["reading_order"]["ocr_line_count"],
                    "strict_order_ok": r1["reading_order"]["strict_order_ok"],
                    "reported_words": r1["bbox_integrity"]["reported_words"],
                    "valid_boxes": r1["bbox_integrity"]["valid_boxes"],
                    "invalid_boxes": r1["bbox_integrity"]["invalid_boxes"],
                    "strict_unit_violations": r1["bbox_integrity"]["strict_unit_violations"],
                    "manual_iou_0_50_tp": r1["manual_iou"]["iou_0_50"]["geometry_tp"] if r1["manual_iou"] else "",
                    "manual_mean_iou": r1["manual_iou"]["mean_matched_iou"] if r1["manual_iou"] else "",
                    "text_sha256_prefix": r1["text_sha256"][:16],
                    "intra_thread_deterministic": intra_det,
                    "vs_t1_exact_text_identical": diff_vs_t1["exact_text_identical"],
                    "vs_t1_correct_to_wrong": diff_vs_t1["correct_to_wrong"],
                    "vs_t1_wrong_to_correct": diff_vs_t1["wrong_to_correct"],
                    "vs_t1_diacritic_or_tone_regressions": diff_vs_t1["diacritic_or_tone_regressions"],
                    "vs_t1_alignment_regressions": diff_vs_t1["alignment_or_line_order_regressions"],
                    "vs_t1_bbox_regressions": diff_vs_t1["bbox_regressions"],
                    "vs_t1_mean_bbox_l1_diff": diff_vs_t1["mean_bbox_coord_l1_diff"],
                    "vs_t2_exact_text_identical": diff_vs_t2.get("exact_text_identical", ""),
                    "vs_t2_correct_to_wrong": diff_vs_t2.get("correct_to_wrong", ""),
                    "vs_t2_wrong_to_correct": diff_vs_t2.get("wrong_to_correct", ""),
                    "vs_t2_diacritic_or_tone_regressions": diff_vs_t2.get("diacritic_or_tone_regressions", ""),
                    "vs_t2_alignment_regressions": diff_vs_t2.get("alignment_or_line_order_regressions", ""),
                    "vs_t2_bbox_regressions": diff_vs_t2.get("bbox_regressions", ""),
                    "vs_t2_mean_bbox_l1_diff": diff_vs_t2.get("mean_bbox_coord_l1_diff", ""),
                }
            )

    fieldnames = list(csv_rows[0].keys()) if csv_rows else []
    with csv_path.open("w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(csv_rows)

    # Strip bulky gt_aligned_status and full word_boxes_coords from final JSON
    clean_threads: dict[str, Any] = {}
    for tk, tdata in thread_results.items():
        per_sample_clean: dict[str, Any] = {}
        for sid, runs in tdata["per_sample"].items():
            per_sample_clean[sid] = [
                {k: v for k, v in r.items() if k not in ("gt_aligned_status", "word_boxes_coords")}
                for r in runs
            ]
        clean_threads[tk] = {**tdata, "per_sample": per_sample_clean}

    payload = {
        "generated_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "dataset_case_count": len(sample_ids),
        "repeats_per_thread_setting": repeats,
        "threads_tested": threads_list,
        "thread_runs": clean_threads,
        "pairwise_thread_non_regression": pairwise_summary,
    }
    json_path = output_dir / "ocr_threads_and_resources.json"
    json_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return payload


# ---------------------------------------------------------------------------
# Voice Concurrency, Minimal-Pair Tone, Regional & Speed Benchmark
# ---------------------------------------------------------------------------
def _read_voice_token_in_memory(env_file: Path | None) -> str:
    tok = (os.getenv("VIREAD_VOICE_WORKER_TOKEN") or "").strip()
    if tok:
        return tok
    if env_file and env_file.is_file():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            k, v = s.split("=", 1)
            if k.strip() == "VIREAD_VOICE_WORKER_TOKEN":
                return v.strip().strip('"').strip("'")
    return ""


def _snapshot_voice_cache() -> set[str]:
    if not VOICE_CACHE_DIR.is_dir():
        return set()
    return {p.name for p in VOICE_CACHE_DIR.iterdir() if p.is_file()}


def _cleanup_new_voice_cache(before: set[str]) -> int:
    if not VOICE_CACHE_DIR.is_dir():
        return 0
    removed = 0
    for p in VOICE_CACHE_DIR.iterdir():
        if p.is_file() and p.name not in before:
            try:
                p.unlink()
                removed += 1
            except OSError:
                pass
    return removed


def _analyze_wav_acoustics(wav_bytes: bytes) -> dict[str, Any]:
    import numpy as np

    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        sr = wf.getframerate()
        n_ch = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        frames = wf.readframes(wf.getnframes())
    if sampwidth != 2:
        return {"sample_rate": sr, "duration_s": round(len(frames) / max(1, sr * n_ch * sampwidth), 3)}
    arr = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if n_ch > 1:
        arr = arr.reshape(-1, n_ch).mean(axis=1)
    dur = len(arr) / float(sr)
    rms = float(np.sqrt(np.mean(arr * arr))) if arr.size else 0.0

    # Autocorrelation F0 estimation over active frames (80 Hz - 500 Hz)
    win = int(sr * 0.04)
    hop = int(sr * 0.01)
    min_lag = max(1, int(sr / 500.0))
    max_lag = min(win - 1, int(sr / 80.0))
    f0_vals: list[float] = []
    if arr.size >= win and max_lag > min_lag:
        frame_rms_thresh = max(0.015, rms * 0.45)
        for start in range(0, arr.size - win, hop):
            seg = arr[start : start + win]
            seg_rms = float(np.sqrt(np.mean(seg * seg)))
            if seg_rms < frame_rms_thresh:
                continue
            seg = seg - float(np.mean(seg))
            energy = float(np.dot(seg, seg))
            if energy <= 1e-8:
                continue
            ac = np.correlate(seg, seg, mode="full")[win - 1 :]
            ac_norm = ac / energy
            window_ac = ac_norm[min_lag : max_lag + 1]
            peak_idx = int(np.argmax(window_ac))
            if float(window_ac[peak_idx]) >= 0.45:
                lag = min_lag + peak_idx
                f0_vals.append(float(sr) / float(lag))
    return {
        "sample_rate": sr,
        "duration_s": round(dur, 3),
        "rms": round(rms, 4),
        "voiced_frames": len(f0_vals),
        "f0_median_hz": round(float(statistics.median(f0_vals)), 1) if f0_vals else None,
        "f0_p25_hz": round(float(sorted(f0_vals)[len(f0_vals) // 4]), 1) if len(f0_vals) >= 4 else None,
        "f0_p75_hz": round(float(sorted(f0_vals)[(3 * len(f0_vals)) // 4]), 1) if len(f0_vals) >= 4 else None,
    }


async def _wait_worker_idle(client: Any, timeout_s: float = 10.0) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        try:
            r = await client.get("/health", timeout=3.0)
            if r.status_code == 200:
                h = r.json()
                if (
                    int((h.get("tts") or {}).get("active_jobs", 0)) == 0
                    and int((h.get("stt") or {}).get("active_jobs", 0)) == 0
                ):
                    return
        except Exception:
            pass
        await asyncio.sleep(0.25)


async def _run_concurrency_level(
    *,
    client: Any,
    endpoint_mode: str,
    concurrency: int,
    voice_pid: int | None,
    stt_sample_wav: bytes,
    run_tag: str,
) -> dict[str, Any]:
    await _wait_worker_idle(client)
    proc_before = get_process_stats(voice_pid) if voice_pid else {}

    vi_digits = [
        "không", "một", "hai", "ba", "bốn", "năm", "sáu", "bảy", "tám", "chín",
        "mười", "mười một", "mười hai", "mười ba", "mười bốn", "mười lăm",
        "mười sáu", "mười bảy", "mười tám", "mười chín", "hai mươi",
    ]
    phonics_syllables = [
        ("mốt", "mờ"), ("tốt", "tờ"), ("hót", "hờ"), ("bót", "bờ"), ("gót", "gờ"),
        ("lót", "lờ"), ("rót", "rờ"), ("vót", "vờ"), ("ngót", "ngờ"), ("sốt", "sờ"),
        ("cốt", "cờ"), ("đốt", "đờ"), ("cột", "cờ"), ("một", "mờ"), ("hột", "hờ"),
        ("lột", "lờ"), ("dột", "dờ"), ("chột", "chờ"), ("thột", "thờ"), ("bột", "bờ"),
    ]

    async def _one(idx: int) -> dict[str, Any]:
        t0 = time.perf_counter()
        try:
            word = vi_digits[idx % len(vi_digits)]
            tag_word = vi_digits[(idx + 7) % len(vi_digits)]
            if endpoint_mode == "tts_uncached":
                resp = await client.post(
                    "/tts",
                    json={
                        "text": f"Chú mèo nhỏ đọc bài {word} trang {tag_word} cùng {run_tag}.",
                        "voice_id": "local_north_truc_ly",
                        "speed": 1.0,
                    },
                )
            elif endpoint_mode == "tts_cached_hit":
                resp = await client.post(
                    "/tts",
                    json={
                        "text": "Chào mừng bé đến với giờ đọc sách.",
                        "voice_id": "local_north_truc_ly",
                        "speed": 1.0,
                    },
                )
            elif endpoint_mode == "tts_timed_uncached":
                resp = await client.post(
                    "/tts/timed",
                    json={
                        "text": f"Đàn chim én bay lượn bài {word} dòng {tag_word} lúc {run_tag}.",
                        "voice_id": "local_north_truc_ly",
                        "speed": 1.0,
                    },
                )
            elif endpoint_mode == "tts_phonics_uncached":
                syl, onset = phonics_syllables[idx % len(phonics_syllables)]
                resp = await client.post(
                    "/tts/phonics",
                    json={
                        "steps": [
                            {"id": "step1", "spoken_text": f"{onset}, ốt, {syl} lần {word}", "pause_after_ms": 200},
                            {"id": "step2", "spoken_text": f"{syl}, {run_tag}", "pause_after_ms": 200},
                        ],
                        "voice_id": "local_north_truc_ly",
                        "speed": 1.0,
                    },
                )
            elif endpoint_mode == "stt":
                resp = await client.post(
                    "/stt",
                    files={"audio_file": (f"c_{idx}.wav", stt_sample_wav, "audio/wav")},
                    data={"language": "vi"},
                )
            else:
                raise ValueError(endpoint_mode)
            dt_ms = (time.perf_counter() - t0) * 1000.0
            detail_code = None
            if resp.status_code >= 400:
                try:
                    detail_code = (resp.json().get("detail") or {}).get("code")
                except Exception:
                    detail_code = None
            return {
                "ok": resp.status_code == 200,
                "status_code": resp.status_code,
                "error_code": detail_code,
                "ms": dt_ms,
                "timed_out": False,
            }
        except Exception as exc:
            dt_ms = (time.perf_counter() - t0) * 1000.0
            return {
                "ok": False,
                "status_code": None,
                "error_code": type(exc).__name__,
                "ms": dt_ms,
                "timed_out": "Timeout" in type(exc).__name__,
            }

    t_wall0 = time.perf_counter()
    outcomes = await asyncio.gather(*[_one(i) for i in range(concurrency)])
    wall_ms = (time.perf_counter() - t_wall0) * 1000.0

    await _wait_worker_idle(client)
    proc_after = get_process_stats(voice_pid) if voice_pid else {}

    all_ms = [o["ms"] for o in outcomes]
    ok_ms = [o["ms"] for o in outcomes if o["ok"]]
    http_503 = sum(1 for o in outcomes if o["status_code"] == 503)
    other_err = sum(1 for o in outcomes if not o["ok"] and o["status_code"] not in (None, 503))
    timeouts = sum(1 for o in outcomes if o["timed_out"])
    other_exc = sum(1 for o in outcomes if not o["ok"] and o["status_code"] is None and not o["timed_out"])
    ok_cnt = sum(1 for o in outcomes if o["ok"])

    rss_before = proc_before.get("rss_mb")
    rss_after = proc_after.get("rss_mb")
    commit_before = proc_before.get("commit_mb")
    commit_after = proc_after.get("commit_mb")

    return {
        "endpoint_mode": endpoint_mode,
        "concurrency": concurrency,
        "total_requests": concurrency,
        "success_count": ok_cnt,
        "failure_count": concurrency - ok_cnt,
        "http_503_busy_count": http_503,
        "other_http_error_count": other_err,
        "client_timeout_count": timeouts,
        "other_exception_count": other_exc,
        "wall_ms": round(wall_ms, 2),
        "throughput_ok_rps": round(ok_cnt / max(0.001, wall_ms / 1000.0), 3),
        "throughput_total_rps": round(concurrency / max(0.001, wall_ms / 1000.0), 3),
        "latency_all_ms": {
            "min": round(min(all_ms), 2),
            "p50": _percentile(all_ms, 0.50),
            "p95": _percentile(all_ms, 0.95),
            "p99": _percentile(all_ms, 0.99),
            "max": round(max(all_ms), 2),
        },
        "latency_ok_ms": {
            "p50": _percentile(ok_ms, 0.50),
            "p95": _percentile(ok_ms, 0.95),
            "p99": _percentile(ok_ms, 0.99),
            "max": round(max(ok_ms), 2) if ok_ms else None,
        },
        "pid_26176_rss_before_mb": rss_before,
        "pid_26176_rss_after_mb": rss_after,
        "pid_26176_rss_delta_mb": round(rss_after - rss_before, 2) if (rss_before and rss_after) else None,
        "pid_26176_commit_before_mb": commit_before,
        "pid_26176_commit_after_mb": commit_after,
        "pid_26176_commit_delta_mb": round(commit_after - commit_before, 2) if (commit_before and commit_after) else None,
    }


async def run_voice_benchmarks(env_file: Path | None, output_dir: Path) -> dict[str, Any]:
    import httpx

    token = _read_voice_token_in_memory(env_file)
    headers = {"X-ViRead-Voice-Token": token} if token else {}
    voice_pid = find_listening_pid(8010)
    proc_initial = get_process_stats(voice_pid) if voice_pid else {}
    cache_before = _snapshot_voice_cache()

    vi_nonce_words = [
        "an", "bình", "châu", "dũng", "giang", "hà", "khánh", "lan", "minh", "ngọc",
        "oanh", "phong", "quân", "sơn", "thảo", "uyên", "vân", "xuân", "yến", "tâm",
    ]
    ts_digits = time.strftime("%H%M%S", time.gmtime())
    # Pure Vietnamese syllable encoding of timestamp so TTS pronounces crisp syllables
    run_tag = " ".join(vi_nonce_words[int(ch)] for ch in ts_digits)

    try:
        async with httpx.AsyncClient(
            base_url=VOICE_BASE_URL,
            headers=headers,
            timeout=httpx.Timeout(45.0, connect=5.0),
            limits=httpx.Limits(max_connections=30, max_keepalive_connections=25),
            trust_env=False,
        ) as client:
            health_before = (await client.get("/health")).json()
            voices_payload = (await client.get("/voices")).json()

            # Prime cached hit phrase + build a real 1.5s Vietnamese WAV sample for STT concurrency
            prime_cached = await client.post(
                "/tts",
                json={
                    "text": "Chào mừng bé đến với giờ đọc sách.",
                    "voice_id": "local_north_truc_ly",
                    "speed": 1.0,
                },
            )
            prime_cached.raise_for_status()

            stt_seed_resp = await client.post(
                "/tts",
                json={
                    "text": "Sáng sớm chú mèo nhỏ đeo cặp sách đỏ đi học.",
                    "voice_id": "local_north_truc_ly",
                    "speed": 1.0,
                },
            )
            stt_seed_resp.raise_for_status()
            stt_sample_wav = stt_seed_resp.content

            # 1. Concurrency sweeps: 1, 3, 5, 10, 20
            concurrency_results: dict[str, list[dict[str, Any]]] = {}
            modes = (
                "tts_cached_hit",
                "stt",
                "tts_uncached",
                "tts_timed_uncached",
                "tts_phonics_uncached",
            )
            for mode in modes:
                concurrency_results[mode] = []
                for idx_c, conc in enumerate((1, 3, 5, 10, 20)):
                    print(f"[voice-load] mode={mode} concurrency={conc}...", file=sys.stderr, flush=True)
                    res = await _run_concurrency_level(
                        client=client,
                        endpoint_mode=mode,
                        concurrency=conc,
                        voice_pid=voice_pid,
                        stt_sample_wav=stt_sample_wav,
                        run_tag=f"{run_tag} {vi_nonce_words[idx_c]}",
                    )
                    concurrency_results[mode].append(res)

            # 2. Vietnamese Minimal-Pair Tone Verification (TTS -> Acoustics + STT)
            minimal_pair_sets = {
                "ma_series": ["ma", "má", "mà", "mả", "mã", "mạ"],
                "bo_series": ["bò", "bó", "bỏ", "bõ", "bọ"],
                "tuoi_series": ["tươi", "tưới", "tười"],
                "mot_phonics_contrast": ["mốt", "một", "mót"],
            }
            minimal_pair_results: dict[str, list[dict[str, Any]]] = {}
            for group_name, words in minimal_pair_sets.items():
                rows = []
                for w in words:
                    t0 = time.perf_counter()
                    r_tts = await client.post(
                        "/tts",
                        json={
                            "text": w,
                            "voice_id": "local_north_truc_ly",
                            "speed": 1.0,
                            "word_sample": True,
                        },
                    )
                    tts_ms = (time.perf_counter() - t0) * 1000.0
                    acoustics = _analyze_wav_acoustics(r_tts.content)

                    t1 = time.perf_counter()
                    r_stt = await client.post(
                        "/stt",
                        files={"audio_file": (f"{w}.wav", r_tts.content, "audio/wav")},
                        data={"language": "vi"},
                    )
                    stt_ms = (time.perf_counter() - t1) * 1000.0
                    iso_stt = _normalize_text(str(r_stt.json().get("text") or "")).lower()

                    # Connected carrier phrase (real classroom context)
                    carrier = f"chữ {w}."
                    r_c_tts = await client.post(
                        "/tts",
                        json={
                            "text": carrier,
                            "voice_id": "local_north_truc_ly",
                            "speed": 1.0,
                            "word_sample": False,
                        },
                    )
                    r_c_stt = await client.post(
                        "/stt",
                        files={"audio_file": ("carrier.wav", r_c_tts.content, "audio/wav")},
                        data={"language": "vi"},
                    )
                    carrier_stt = _normalize_text(str(r_c_stt.json().get("text") or "")).lower()
                    rows.append(
                        {
                            "target_word": w,
                            "tts_ms": round(tts_ms, 2),
                            "stt_ms": round(stt_ms, 2),
                            "acoustics": acoustics,
                            "isolated_stt_text": iso_stt,
                            "isolated_exact_match": iso_stt == w.lower(),
                            "carrier_phrase": carrier,
                            "carrier_stt_text": carrier_stt,
                            "carrier_contains_target_exact": w.lower() in carrier_stt.split(),
                        }
                    )
                minimal_pair_results[group_name] = rows

            # Canonical Grade-1 5-step phonics for "mốt" / "hai mươi mốt"
            t0 = time.perf_counter()
            phonics_mot = await client.post(
                "/tts/phonics",
                json={
                    "steps": [
                        {"id": "rhyme_build", "spoken_text": "ô, tờ, ốt.", "pause_after_ms": 420},
                        {"id": "onset_blend", "spoken_text": "mờ, ốt.", "pause_after_ms": 420},
                        {"id": "tone_blend", "spoken_text": "sắc, mốt.", "pause_after_ms": 420},
                        {"id": "whole_syllable", "spoken_text": "mốt.", "pause_after_ms": 450},
                        {"id": "context_phrase", "spoken_text": "hai mươi mốt.", "pause_after_ms": 200},
                    ],
                    "voice_id": "local_north_truc_ly",
                    "speed": 1.0,
                },
            )
            phonics_ms = (time.perf_counter() - t0) * 1000.0
            phonics_json = phonics_mot.json()
            import base64 as _b64

            phonics_wav = _b64.b64decode(phonics_json.get("audio_base64") or "")
            phonics_stt_resp = await client.post(
                "/stt",
                files={"audio_file": ("phonics_mot.wav", phonics_wav, "audio/wav")},
                data={"language": "vi"},
            )
            phonics_stt_text = _normalize_text(str(phonics_stt_resp.json().get("text") or "")).lower()

            # 3. Regional 8 voices + Speed Scale (0.85x, 1.0x, 1.15x)
            ref_sentence = "Trên cành cây xanh, đàn chim hót vang chào buổi sáng."
            ref_norm = _normalize_text(ref_sentence).lower().rstrip(".")
            regional_results = []
            for v in voices_payload.get("voices", []):
                vid = v["voice_id"]
                t0 = time.perf_counter()
                rt = await client.post("/tts", json={"text": ref_sentence, "voice_id": vid, "speed": 1.0})
                t_ms = (time.perf_counter() - t0) * 1000.0
                ac = _analyze_wav_acoustics(rt.content)
                rs = await client.post(
                    "/stt",
                    files={"audio_file": (f"{vid}.wav", rt.content, "audio/wav")},
                    data={"language": "vi"},
                )
                stt_txt = _normalize_text(str(rs.json().get("text") or "")).lower()
                w_ed = _edit_distance(stt_txt.split(), ref_norm.split())
                regional_results.append(
                    {
                        "voice_id": vid,
                        "region": v.get("region"),
                        "gender": v.get("gender"),
                        "tts_ms": round(t_ms, 2),
                        "duration_s": ac["duration_s"],
                        "f0_median_hz": ac.get("f0_median_hz"),
                        "stt_roundtrip_text": stt_txt,
                        "stt_roundtrip_wer": round(w_ed / max(1, len(ref_norm.split())), 4),
                    }
                )

            speed_results = []
            for spd in (0.85, 1.0, 1.15):
                t0 = time.perf_counter()
                rt = await client.post(
                    "/tts",
                    json={"text": ref_sentence, "voice_id": "local_north_truc_ly", "speed": spd},
                )
                t_ms = (time.perf_counter() - t0) * 1000.0
                ac = _analyze_wav_acoustics(rt.content)
                rs = await client.post(
                    "/stt",
                    files={"audio_file": (f"spd_{spd}.wav", rt.content, "audio/wav")},
                    data={"language": "vi"},
                )
                stt_txt = _normalize_text(str(rs.json().get("text") or "")).lower()
                w_ed = _edit_distance(stt_txt.split(), ref_norm.split())
                speed_results.append(
                    {
                        "speed": spd,
                        "tts_ms": round(t_ms, 2),
                        "duration_s": ac["duration_s"],
                        "f0_median_hz": ac.get("f0_median_hz"),
                        "stt_roundtrip_wer": round(w_ed / max(1, len(ref_norm.split())), 4),
                    }
                )

            health_after = (await client.get("/health")).json()
            proc_final = get_process_stats(voice_pid) if voice_pid else {}

        payload = {
            "generated_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "voice_worker_pid": voice_pid,
            "health_before": health_before,
            "health_after": health_after,
            "process_initial": proc_initial,
            "process_final": proc_final,
            "process_memory_delta_mb": {
                "rss_delta_mb": (
                    round(proc_final["rss_mb"] - proc_initial["rss_mb"], 2)
                    if "rss_mb" in proc_final and "rss_mb" in proc_initial
                    else None
                ),
                "commit_delta_mb": (
                    round(proc_final["commit_mb"] - proc_initial["commit_mb"], 2)
                    if "commit_mb" in proc_final and "commit_mb" in proc_initial
                    else None
                ),
            },
            "voices_count": len(voices_payload.get("voices", [])),
            "concurrency_sweeps": concurrency_results,
            "minimal_pair_tones": minimal_pair_results,
            "phonics_canonical_mot": {
                "tts_phonics_ms": round(phonics_ms, 2),
                "duration_seconds": phonics_json.get("duration_seconds"),
                "step_timings": phonics_json.get("step_timings"),
                "model_version": phonics_json.get("model_version"),
                "stt_roundtrip_text": phonics_stt_text,
            },
            "regional_voices_roundtrip": regional_results,
            "speed_scale_monotonicity": {
                "strictly_decreasing_duration": (
                    speed_results[0]["duration_s"] > speed_results[1]["duration_s"] > speed_results[2]["duration_s"]
                ),
                "samples": speed_results,
            },
            "real_child_voice_evaluation": {
                "status": "UNVERIFIED",
                "reason": (
                    "Privacy boundary: no real child (6-7yo) speech dataset is collected, downloaded, "
                    "or bundled. All live worker measurements use local synthetic TTS audio and "
                    "existing public/reference audio audits."
                ),
            },
        }
        out_path = output_dir / "voice_concurrency_and_tone.json"
        out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return payload
    finally:
        _cleanup_new_voice_cache(cache_before)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("all", "ocr", "voice"), default="all")
    parser.add_argument("--threads", type=int, nargs="+", default=[1, 2, 4])
    parser.add_argument("--repeats", type=int, default=2)
    parser.add_argument("--dataset", type=Path, default=DEFAULT_DATASET)
    parser.add_argument("--manual-bbox", type=Path, default=DEFAULT_MANUAL_BBOX)
    parser.add_argument("--fixture-dir", type=Path, default=DEFAULT_FIXTURE_DIR)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR)
    parser.add_argument("--env-file", type=Path, default=None)
    # Internal subprocess worker flags
    parser.add_argument("--_worker-ocr", action="store_true")
    parser.add_argument("--_worker-threads", type=int, default=2)
    parser.add_argument("--_worker-out", type=Path, default=None)
    parser.add_argument("--_include-iou-suite", action="store_true")
    args = parser.parse_args(argv)

    if args._worker_ocr:
        res = _run_ocr_worker_subprocess(
            threads=args._worker_threads,
            repeats=args.repeats,
            dataset_path=args.dataset,
            manual_bbox_path=args.manual_bbox,
            fixture_dir=args.fixture_dir,
            include_iou_suite=args._include_iou_suite,
        )
        if args._worker_out is not None:
            args._worker_out.write_text(json.dumps(res, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return 0

    args.output_dir.mkdir(parents=True, exist_ok=True)
    summary: dict[str, Any] = {}

    if args.mode in ("all", "ocr"):
        summary["ocr"] = run_ocr_thread_scaling(
            threads_list=args.threads,
            repeats=args.repeats,
            dataset_path=args.dataset,
            manual_bbox_path=args.manual_bbox,
            fixture_dir=args.fixture_dir,
            output_dir=args.output_dir,
        )

    if args.mode in ("all", "voice"):
        summary["voice"] = asyncio.run(
            run_voice_benchmarks(env_file=args.env_file, output_dir=args.output_dir)
        )

    print(
        json.dumps(
            {
                "ok": True,
                "modes_run": args.mode,
                "output_dir": str(args.output_dir),
            },
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
