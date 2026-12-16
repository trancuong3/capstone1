"""Exploratory CPU alternatives. Neither uses the prompt text or noiseless input."""
from __future__ import annotations

import atexit
import hashlib
import io
from pathlib import Path, PurePosixPath
import struct
import subprocess
import tarfile
import tempfile
import urllib.request

import numpy as np
from scipy import signal
from scipy.ndimage import uniform_filter1d

from .corpus import CACHE, sha

FAST_URL = "https://registry.npmjs.org/fastenhancer-web/-/fastenhancer-web-0.1.1.tgz"
FAST_SHA = "62d63044d57eb7ba00a1ce6f881dc8e8b30599f3a0fa76f86ae5848895f8436d"
PACKAGE = CACHE / "fast-web" / "package.tgz"


def prepare_fast():
    if PACKAGE.is_file() and sha(PACKAGE) == FAST_SHA:
        return
    PACKAGE.parent.mkdir(exist_ok=True, parents=True)
    with urllib.request.urlopen(FAST_URL, timeout=60) as response:
        data = response.read(1_577_626)
    if hashlib.sha256(data).hexdigest() != FAST_SHA:
        raise ValueError("Unexpected FastEnhancer release")
    PACKAGE.write_bytes(data)


class FastWeb:
    """Benchmark the third-party WebAssembly implementation in local Node, not PyTorch."""

    def __init__(self, size):
        if size not in {"tiny", "base"}:
            raise ValueError("Unknown model size")
        archive = PACKAGE.read_bytes()
        if hashlib.sha256(archive).hexdigest() != FAST_SHA:
            raise ValueError("FastEnhancer checksum mismatch")
        self.tmp = tempfile.TemporaryDirectory(dir=PACKAGE.parent)
        folder = Path(self.tmp.name)
        # Read just the source modules from the pinned archive. No post-install.
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
            for m in tar:
                path = PurePosixPath(m.name)
                if not m.isfile() or path.parts[:2] != ("package", "dist") or path.suffix != ".js":
                    continue
                if ".." in path.parts or "\\" in m.name or ":" in m.name or m.size > 2_000_000:
                    raise ValueError("Unexpected file in pinned package")
                out = folder.joinpath(*path.parts[2:])
                out.parent.mkdir(exist_ok=True, parents=True)
                out.write_bytes(tar.extractfile(m).read())
        (folder / "package.json").write_text('{"type":"module"}', encoding="utf-8")
        self.proc = subprocess.Popen(
            ["node", str(Path(__file__).with_name("fast-web.mjs")), str(folder / "api/index.js"), size],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        atexit.register(self.close)

    def close(self):
        if not self.proc.stdin.closed:
            self.proc.stdin.close()
            self.proc.stdout.close()
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(10)
            self.tmp.cleanup()
            atexit.unregister(self.close)

    def __call__(self, x):
        if not len(x):
            return np.empty(0, dtype=np.float32)
        pcm = np.asarray(signal.resample_poly(x, 3, 1), dtype="<f4").tobytes()
        self.proc.stdin.write(struct.pack("<I", len(pcm)))
        self.proc.stdin.write(pcm)
        self.proc.stdin.flush()
        enhanced = self.proc.stdout.read(len(pcm))
        if len(enhanced) != len(pcm):
            raise RuntimeError("Truncated response from FastEnhancer")
        return signal.resample_poly(np.frombuffer(enhanced, dtype="<f4"), 1, 3)[:len(x)]


def wiener(samples):
    """Bounded single-channel spectral gain for complete clips, not a live VAD.

    Use the quiet end of each frequency bin's distribution as a noise proxy.
    Cap attenuation at 6 dB, and smooth over neighbouring frames and bins.
    This is a deliberately simple, noncausal reference for low-cost devices.
    """
    x = np.asarray(samples, dtype=np.float32)
    if len(x) < 512 or not np.any(x):
        return x.copy()
    args = {"fs": 16000, "window": "hann", "nperseg": 512, "noverlap": 352}
    _, _, spec = signal.stft(x, **args)
    power = np.abs(spec) ** 2
    noise = np.quantile(power, 0.20, axis=1, keepdims=True) / -np.log(0.8)
    smoothed = uniform_filter1d(power, size=5, axis=1)
    speech = np.maximum(smoothed - noise, 0)
    gain = speech / np.maximum(speech + noise, 1e-15)
    gain = uniform_filter1d(np.maximum(gain, 10 ** (-6 / 20)), size=3, axis=0)
    gain = uniform_filter1d(gain, size=3, axis=1)
    _, result = signal.istft(spec * gain, **args)
    return np.asarray(result[:len(x)], dtype=np.float32)
