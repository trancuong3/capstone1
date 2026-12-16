"""Isolated, CPU-only GigaEdge Enhance v1.0.0 quality48 research adapter.

Only prepare() uses the network. No recording, CLI executable or online inference.
Keep this module independent of sherpa_onnx, which ships a different ORT DLL.
"""
from __future__ import annotations

import ctypes as c
import hashlib
import multiprocessing as mp
import os
from pathlib import Path
import platform
import tempfile
import urllib.request
import zipfile

FOLDER = Path(__file__).resolve().parents[2] / ".cache/reading-research/noise/gigaedge"
RELEASE = "v1.0.0"
REV = "f1553bd1859bcef52d0037a0ebe4d17da293548e"
GH = f"https://github.com/salute-developers/giga-edge-enhance/releases/download/{RELEASE}/"
HF = f"https://huggingface.co/ai-sage/GigaEdge-Enhance/resolve/{REV}/"
SDK = f"gigaedge-enhance-windows-x64-onnx-{RELEASE}.zip"
FILES = {
    SDK: (GH + SDK, 12094704, "a2159f2a40abea8a28d9a7a526c902bfecf4488f999186801b3af67c7ed59cc1"),
    "model.onnx": (HF + "quality48/onnx/model.onnx", 9068327,
                   "ff227f44600ca71fb54b4902c5ebe698ce812a110c2d4b400f96d959a69dde85"),
    "config.yaml": (HF + "quality48/onnx/config.yaml", 361,
                    "6f8fb18bd7b868d8079265c0c061778a0f5bdc55d942ae30c1c369aeaacb5309"),
    "LICENSE.txt": (HF + "LICENSE.txt", 1061, "d02ed0afc408cb4ed5eb34b233096ad8c3db8b6751cd9385276a6725dbf92925"),
}
DLLS = {
    "giga-edge-enhance.dll": (6451712, "918e57668d121e7aac35d73c6a1f946472ffa4cc46eff92520da184065948e3e"),
    "onnxruntime.dll": (12088320, "b83f3beaca2944c5d5fc0fc3732a390d7d16a864670b7f4fcf903924c6be1896"),
}
RATE, HOP = 16000, 256
MAX_SAMPLES = RATE * 12
VOID, U64, REF = c.c_void_p, c.c_uint64, c.byref


def verify(path, size, digest):
    if path.stat().st_size == size:
        with path.open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() == digest:
                return
    raise ValueError(f"Unexpected size or SHA-256: {path.name}")


def prepare(folder=FOLDER):
    folder.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=folder) as temp:
        for name, (url, size, digest) in FILES.items():
            dest = folder / name
            if not dest.exists():
                stage = Path(temp) / name
                with urllib.request.urlopen(url, timeout=120) as response:
                    stage.write_bytes(response.read(size + 1))
                verify(stage, size, digest)
                stage.replace(dest)
            verify(dest, size, digest)
        # Never unpack archive paths, invoke an EXE or search PATH for libraries.
        with zipfile.ZipFile(folder / SDK) as z:
            for name, (size, digest) in DLLS.items():
                entry = z.getinfo("bin/" + name)
                if entry.file_size != size:
                    raise ValueError(f"Unexpected library in SDK: {name}")
                dest = folder / name
                if not dest.exists():
                    stage = Path(temp) / name
                    stage.write_bytes(z.read(entry))
                    verify(stage, size, digest)
                    stage.replace(dest)
                verify(dest, size, digest)


def limit_process_tree():
    """Apply to the standalone benchmark before importing array or ASR libraries."""
    if os.name != "nt" or platform.machine().lower() not in {"amd64", "x86_64"}:
        raise RuntimeError("The pinned SDK requires Windows x64")
    for name in ("OPENBLAS", "MKL", "OMP", "NUMEXPR", "BLIS"):
        os.environ[name + "_NUM_THREADS"] = "1"
    k = c.WinDLL("kernel32", use_last_error=True)
    k.GetCurrentProcess.restype = k.CreateJobObjectW.restype = VOID
    current = VOID(k.GetCurrentProcess())
    available, system = c.c_size_t(), c.c_size_t()
    if not k.GetProcessAffinityMask(current, REF(available), REF(system)):
        raise c.WinError(c.get_last_error())
    cpu = c.c_size_t(available.value & -available.value)
    if not k.SetProcessAffinityMask(current, cpu) or not k.SetPriorityClass(current, 0x4000):
        raise c.WinError(c.get_last_error())

    class Limits(c.Structure):
        # Win64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION, including the IO_COUNTERS.
        _fields_ = [("times", U64 * 2), ("flags", c.c_uint32), ("minmax", U64 * 2),
                    ("active", c.c_uint32), ("affinity", U64), ("priority", c.c_uint32),
                    ("scheduling", c.c_uint32), ("io", U64 * 6), ("process", U64),
                    ("job", U64), ("peak_process", U64), ("peak_job", U64)]

    job = VOID(k.CreateJobObjectW(None, None))
    limits = Limits(flags=0x200, job=1 << 30)  # JOB_OBJECT_LIMIT_JOB_MEMORY
    if (not job.value or not k.SetInformationJobObject(job, 9, REF(limits), c.sizeof(limits))
            or not k.AssignProcessToJobObject(job, current)):
        raise c.WinError(c.get_last_error())

    def peak_bytes():
        if not k.QueryInformationJobObject(job, 9, REF(limits), c.sizeof(limits), None):
            raise c.WinError(c.get_last_error())
        return limits.peak_job
    return peak_bytes


def checked(status, name):
    if status < 0:
        raise RuntimeError(f"GigaEdge {name} failed ({status})")


class NativeQuality48:
    """One persistent model, one independent context per clip, mono float32."""
    def __init__(self, folder=FOLDER):
        for name, (_, size, digest) in FILES.items():
            verify(folder / name, size, digest)
        for name, (size, digest) in DLLS.items():
            verify(folder / name, size, digest)
        # DLL load directory and System32 only. The SDK and its malloc/free use UCRT.
        self.lib = c.CDLL(str(folder / "giga-edge-enhance.dll"), winmode=0x900)
        self.release = c.CDLL("ucrtbase.dll", winmode=0x800).free
        self.release.argtypes, self.release.restype = [VOID], None
        out, count = c.POINTER(VOID), c.POINTER(U64)
        signatures = {
            "Init": [c.c_char_p, out], "Free": [out],
            "GetSampleRate": [VOID, count], "GetEngineThreads": [VOID, count],
            "GetInputFrameSize": [VOID, count],
            "CreateContext": [VOID, out, c.c_uint32, c.c_uint32],
            "DestroyContext": [VOID, out],
            "ProcessChunkFp": [VOID, VOID, VOID, U64, out, count],
            "GetFinalChunkFp": [VOID, VOID, out, count],
        }
        for name, args in signatures.items():
            fn = getattr(self.lib, "GigaEdgeEnhanceDenoise" + name)
            fn.argtypes = args
            fn.restype = None if name in ("Free", "DestroyContext") else c.c_int
            setattr(self, name, fn)
        self.model = VOID()
        checked(self.Init(os.fsencode(folder / "config.yaml"), REF(self.model)), "init")
        if not self.model.value:
            raise RuntimeError("Missing model handle")
        for getter, expected in [(self.GetSampleRate, 48000), (self.GetInputFrameSize, 768),
                                 (self.GetEngineThreads, 1)]:
            actual = U64()
            checked(getter(self.model, REF(actual)), getter.__name__)
            if actual.value != expected:
                self.close()
                raise RuntimeError(f"Unexpected quality48 settings: {getter.__name__}={actual.value}")

    def close(self):
        if self.model.value:
            self.Free(REF(self.model))

    def process(self, pcm):
        if not pcm or len(pcm) % 4 or len(pcm) > MAX_SAMPLES * 4:
            raise ValueError("Expected a nonempty 16 kHz float32 clip of at most 12 s")
        ctx, output = VOID(), bytearray()
        checked(self.CreateContext(self.model, REF(ctx), RATE, RATE), "create context")
        if not ctx.value:
            raise RuntimeError("Missing context")
        try:
            # Pad the final partial hop and drain both rate converters before trimming.
            frame = 4 * HOP
            padded = pcm + bytes((-len(pcm)) % frame + 8 * frame)
            for i in range(0, len(padded) + 1, frame):
                ptr, size = VOID(), U64()
                try:
                    if i == len(padded):
                        code = self.GetFinalChunkFp(self.model, ctx, REF(ptr), REF(size))
                    else:
                        code = self.ProcessChunkFp(self.model, ctx, padded[i:i+frame], frame, REF(ptr), REF(size))
                    checked(code, "process or flush")
                    if size.value:
                        if not ptr.value or size.value % 4 or size.value > MAX_SAMPLES * 4:
                            raise RuntimeError("Invalid SDK output")
                        output.extend(c.string_at(ptr, size.value))
                finally:
                    if ptr.value:
                        self.release(ptr)
            # quality48 has zero future frames plus one overlap-add hop of latency.
            if len(output) < frame + len(pcm):
                raise RuntimeError(f"Truncated tail: got {len(output)} bytes for {len(pcm)}")
            return bytes(output[frame:frame + len(pcm)])
        finally:
            self.DestroyContext(self.model, REF(ctx))


def _serve(pipe):
    # A separate process keeps the vendor ONNX runtime isolated from the ASR runtime.
    with pipe:
        os.chdir(FOLDER)
        engine = NativeQuality48()
        try:
            pipe.send_bytes(b"ready")
            while pcm := pipe.recv_bytes(MAX_SAMPLES * 4):
                pipe.send_bytes(engine.process(pcm))
        finally:
            engine.close()


class Quality48:
    def __enter__(self):
        context = mp.get_context("spawn")
        self.pipe, other = context.Pipe()
        self.proc = context.Process(target=_serve, args=(other,), daemon=True)
        self.proc.start()
        other.close()
        try:
            if not self.pipe.poll(60) or self.pipe.recv_bytes(32) != b"ready":
                raise RuntimeError("GigaEdge initialization failed")
            return self
        except BaseException:
            self.__exit__(True, None, None)
            raise

    def __call__(self, x):
        import numpy as np
        pcm = np.asarray(x, dtype="<f4")
        if pcm.ndim != 1 or not 0 < pcm.size <= MAX_SAMPLES or not np.isfinite(pcm).all():
            raise ValueError("Expected finite mono audio")
        self.pipe.send_bytes(pcm.tobytes())
        if not self.pipe.poll(60):
            raise RuntimeError("GigaEdge inference timed out")
        result = np.frombuffer(self.pipe.recv_bytes(pcm.nbytes), dtype="<f4")
        if result.shape != pcm.shape or not np.isfinite(result).all():
            raise RuntimeError("Unexpected GigaEdge audio")
        return result

    def __exit__(self, exc_type, *_):
        if self.proc.is_alive() and not exc_type:
            self.pipe.send_bytes(b"")
        self.pipe.close()
        self.proc.join(timeout=5)
        if self.proc.is_alive():
            self.proc.terminate()
            self.proc.join(timeout=5)
        if self.proc.exitcode and not exc_type:
            raise RuntimeError(f"GigaEdge subprocess failed ({self.proc.exitcode})")
