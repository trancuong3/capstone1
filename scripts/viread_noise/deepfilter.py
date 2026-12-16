"""Offline DeepFilterNet3 reference adapter for ViRead's Windows CPU benchmark.

Prepare once with `python scripts/viread_noise/deepfilter.py --prepare`.
Calling DeepFilter(cache) never downloads resources. One Rust process per clip
resets the recurrent state, so timings include file I/O and model startup.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import platform
import subprocess
import tempfile
import urllib.request
from pathlib import Path

import numpy as np
from scipy.io import wavfile
from scipy.signal import resample_poly

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CACHE = ROOT / ".cache" / "reading-research"
REVISION = "978576aa8400552a4ce9730838c635aa30db5e61"
RAW = f"https://raw.githubusercontent.com/Rikorose/DeepFilterNet/{REVISION}"
CLI_NAME = "deep-filter.exe"
MODEL_NAME = "DeepFilterNet3_onnx.tar.gz"
MODEL_SHA256 = "c94d91f70911001c946e0fabb4aa9adc37045f45a03b56008cb0c8244cb63616"
CLI_SHA256 = "75e11fa16445f560cb6b021521ddb89e89270d13b83089705d98776f58fd7915"
ASSETS = {
    CLI_NAME: (
        "https://github.com/Rikorose/DeepFilterNet/releases/download/v0.5.6/"
        "deep-filter-0.5.6-x86_64-pc-windows-msvc.exe",
        26_912_256,
        CLI_SHA256,
    ),
    MODEL_NAME: (f"{RAW}/models/{MODEL_NAME}", 7_983_136, MODEL_SHA256),
    "LICENSE": (
        f"{RAW}/LICENSE",
        495,
        "f7ef673bf046d823dcd775bdd0768432bd8855f81d0e5e1290a0a48c42e2dca3",
    ),
    "LICENSE-MIT": (
        f"{RAW}/LICENSE-MIT",
        1_083,
        "24e6bb09c928af8d8e56268082f87413247ce36b39dd5d33add2f9893968065e",
    ),
    "LICENSE-APACHE": (
        f"{RAW}/LICENSE-APACHE",
        10_837,
        "1eaee808c5fb6b4e895ba30425285a5cdc5dd25bba2cd230f264c2200c331aec",
    ),
}
RATE = 48_000
HOP = 480
# v0.5.6 libDF/src/bin/enhance_wav.rs and libDF/src/tract.rs:
# fft_size - hop_size + max(conv_lookahead, df_lookahead) * hop_size.
DELAY = 960 - HOP + max(2, 2) * HOP
# At v0.5.6, DfTract::process returns silence *without advancing state*
# below 1e-7 mean square. An all-zero trailer therefore loses the final hops.
# This 24 kHz alternating sequence is beyond the 16 kHz input's Nyquist band.
# It appears only in the appended flush, which is discarded by the CLI's -D.
FLUSH = np.tile(np.array([0.0004, -0.0004], dtype=np.float32), DELAY // 2)


def _folder(cache: Path) -> Path:
    path = Path(cache).resolve()
    return path if path.name.lower() == "deepfilter" else path / "deepfilter"


def _valid(path: Path, size: int, sha256: str) -> bool:
    if not path.is_file() or path.stat().st_size != size:
        return False
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest() == sha256


def prepare(cache: Path = DEFAULT_CACHE) -> None:
    """Fetch only pinned public assets. Never send a clip to a remote service."""
    folder = _folder(cache)
    folder.mkdir(parents=True, exist_ok=True)
    for name, (url, size, expected) in ASSETS.items():
        target = folder / name
        if _valid(target, size, expected):
            continue
        with urllib.request.urlopen(url, timeout=90) as response:
            data = response.read(size + 1)
        if len(data) != size or hashlib.sha256(data).hexdigest() != expected:
            raise ValueError(f"Unexpected size or SHA-256 for {name}")
        with tempfile.TemporaryDirectory(dir=folder) as tmp:
            staged = Path(tmp) / name
            staged.write_bytes(data)
            staged.replace(target)


class DeepFilter:
    """Filter finite mono 16 kHz samples, preserving their length and time origin."""

    def __init__(self, cache: Path, *, attenuation_db: float = 100.0) -> None:
        if os.name != "nt" or platform.machine().lower() not in {"amd64", "x86_64"}:
            raise OSError("This adapter requires the Windows x86-64 release.")
        if not 0 <= attenuation_db <= 100:
            raise ValueError("attenuation_db must be between 0 and 100.")
        self.attenuation_db = float(attenuation_db)
        self.folder = _folder(cache)
        for name, (_, size, digest) in ASSETS.items():
            if not _valid(self.folder / name, size, digest):
                raise FileNotFoundError(
                    f"Missing or unverified {name}. Run deepfilter.py --prepare "
                    f'--cache "{self.folder}" before the offline benchmark.'
                )

    def __call__(self, samples: np.ndarray) -> np.ndarray:
        source = np.asarray(samples, dtype=np.float32)
        if source.ndim != 1 or not np.isfinite(source).all():
            raise ValueError("Expected finite mono samples at 16 kHz.")
        # The upstream <0.01 dB bypass returns the undelayed input directly.
        if not source.size or self.attenuation_db < 0.01:
            return source.copy()

        # The CLI's -D discards the leading delay but does not flush the tail,
        # and its frame loop skips partial hops. Pad for both before inference.
        audio = resample_poly(source, 3, 1)
        blocks = np.pad(audio, (0, (-audio.size) % HOP)).reshape(-1, HOP)
        # Match the Rust f32 sum and skip rule. Compact skipped hops before
        # applying -D, then put the zeros back at their *original* timestamps.
        # Otherwise a pause can move the preceding syllable to the next word.
        energy = np.cumsum(blocks * blocks, axis=1, dtype=np.float32)[:, -1]
        active = energy / np.float32(HOP) >= np.float32(1e-7)
        if not np.any(active):
            return np.zeros_like(source)
        padded = np.concatenate((blocks[active].ravel(), FLUSH))
        with tempfile.TemporaryDirectory(dir=self.folder, prefix="clip-") as tmp:
            # Hound accepts float32 input but this release writes 16-bit PCM.
            wavfile.write(Path(tmp) / "in.wav", RATE, padded)
            subprocess.run(
                [
                    str(self.folder / CLI_NAME),
                    "--model",
                    str(self.folder / MODEL_NAME),
                    "--compensate-delay",
                    "--atten-lim-db",
                    str(self.attenuation_db),
                    "--output-dir",
                    "out",
                    "in.wav",
                ],
                cwd=tmp,
                check=True,
                capture_output=True,
                creationflags=subprocess.CREATE_NO_WINDOW,
                timeout=max(30, source.size / 8_000),
            )
            rate, enhanced = wavfile.read(Path(tmp) / "out" / "in.wav")
        if (
            rate != RATE
            or enhanced.dtype != np.int16
            or enhanced.shape != (padded.size - DELAY,)
        ):
            raise RuntimeError("Unexpected DeepFilterNet3 output format or delay.")
        # The upstream writer multiplies by i16::MAX (32767), not 32768.
        decoded = np.zeros_like(blocks)
        decoded[active] = enhanced.reshape(-1, HOP).astype(np.float32) / np.float32(32767)
        result = resample_poly(decoded.ravel(), 1, 3)[: source.size]
        if result.shape != source.shape or not np.isfinite(result).all():
            raise RuntimeError("Invalid output after resampling to 16 kHz.")
        return np.ascontiguousarray(result, dtype=np.float32)


def _smoke_test(adapter: DeepFilter) -> None:
    """Check time origin, reset, silence and a deliberately truncated syllable."""
    import soundfile as sf
    from scipy.signal import correlate

    directory = ROOT / "frontend" / "public" / "audio" / "voice-previews"
    clips = []
    for name in (
        "local_central_ngoc_tran__female.mp3",
        "local_north_ngoc_linh__male.mp3",
        "local_south_thuc_doan__male.mp3",
    ):
        waveform, rate = sf.read(directory / name, dtype="float32", always_2d=True)
        source = resample_poly(waveform.mean(axis=1), 16_000, rate)
        enhanced = adapter(source)
        lag = int(np.argmax(correlate(enhanced, source, method="fft"))) - source.size + 1
        if abs(lag) > 1 or enhanced.dtype != np.float32 or enhanced.shape != source.shape:
            raise RuntimeError(f"Timing or format mismatch in {name}")
        clips.append((source, enhanced))
        print(f"{name}: {source.size} samples, lag {lag}")

    first, reference = clips[0]
    if not np.array_equal(adapter(first), reference):
        raise RuntimeError("Repeating a clip after two different clips changed the output.")

    # Place a one-second pause between two copies ending inside a loud syllable.
    width = 480  # 30 ms at 16 kHz
    end = np.argmax(np.convolve(first**2, np.ones(width), mode="valid")) + width
    phrase = first[:end]
    joined = np.concatenate((phrase, np.zeros(16_000, dtype=np.float32), phrase))
    result = adapter(joined)
    for stop in (end, joined.size):
        corr = np.corrcoef(result[stop - width : stop], phrase[-width:])[0, 1]
        if not corr > 0.94:
            raise RuntimeError("The final syllable was truncated or shifted.")
    if np.max(np.abs(result[end + width : end + 16_000 - width])) > 1e-7:
        raise RuntimeError("Audio leaked into the pause.")
    for size in (0, 1, 159, 160, 161, 16_013):
        silence = np.zeros(size, dtype=np.float32)
        if not np.array_equal(adapter(silence), silence):
            raise RuntimeError("A silent clip changed.")
    print("Reset, end of speech, middle pause and silence checks passed.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE)
    parser.add_argument("--prepare", action="store_true", help="Download pinned resources.")
    parser.add_argument("--check", action="store_true", help="Verify local resources offline.")
    parser.add_argument("--smoke", action="store_true", help="Test synthetic previews offline.")
    args = parser.parse_args()
    if args.prepare and args.check:
        parser.error("Choose --prepare or --check.")
    if args.prepare:
        prepare(args.cache)
    adapter = DeepFilter(args.cache)
    print(f"Verified DeepFilterNet3 v0.5.6 in {adapter.folder}")
    print(f"Model SHA-256 {MODEL_SHA256}")
    if args.smoke:
        _smoke_test(adapter)


if __name__ == "__main__":
    main()
