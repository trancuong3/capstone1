"""CPU adapters. All filters reset state and compensate measured delay per clip."""
from __future__ import annotations

import ctypes
import hashlib
import os
from pathlib import Path
import platform
import urllib.request
import zipfile

import numpy as np
from scipy import signal
import sherpa_onnx as sherpa

from benchmark_viread_speech import DIGESTS, ENHANCEMENT, model_file
from .corpus import CACHE, sha

GTCRN = "gtcrn_simple.onnx"
GTCRN_SHA = "e77603ac0c23dac3227dd2d7135b3a585cbee2679048aecfa886657d3ae1b534"
WHEEL = "pyrnnoise-0.4.6-py3-none-win_amd64.whl"
WHEEL_URL = (
    "https://files.pythonhosted.org/packages/e3/a0/d15da42873e1a8474c9147de59845345ba91e495e6a2f505dfd30d39cfde/"
    + WHEEL
)
WHEEL_SHA = "f34c07815581e110a84e820e7abf452578ad6d2d8af4b4178e2541d247e2d634"
RATE = 16000


def prepare_models(cache: Path = CACHE.parent):
    from .deepfilter import prepare as prepare_df
    for name in DIGESTS:
        model_file(name, cache, True)
    (cache / "noise").mkdir(exist_ok=True)
    for target, url, digest in [
        (cache / GTCRN, ENHANCEMENT + GTCRN, GTCRN_SHA),
        (cache / "noise" / WHEEL, WHEEL_URL, WHEEL_SHA),
    ]:
        if target.is_file() and sha(target) == digest:
            continue
        with urllib.request.urlopen(url, timeout=120) as stream:
            data = stream.read(16_000_000)
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"{target.name} checksum mismatch")
        target.write_bytes(data)
    prepare_df(cache)


class RNNoise:
    """The C library shipped by pyrnnoise. Windows x86-64 benchmark only."""

    def __init__(self, cache=CACHE.parent):
        if os.name != "nt" or platform.machine().lower() not in {"amd64", "x86_64"}:
            raise RuntimeError("This pinned adapter requires Windows x86-64")
        wheel = cache / "noise" / WHEEL
        if sha(wheel) != WHEEL_SHA:
            raise ValueError("Unexpected RNNoise release")
        with zipfile.ZipFile(wheel) as z:
            data = z.read("pyrnnoise-0.4.6.data/purelib/pyrnnoise/rnnoise.dll")
        self.dll = cache / "noise" / "rnnoise-0.4.6.dll"
        if not self.dll.exists():
            self.dll.write_bytes(data)
        if sha(self.dll) != hashlib.sha256(data).hexdigest():
            raise ValueError("Unexpected RNNoise binary")
        lib = ctypes.CDLL(str(self.dll.resolve()))
        lib.rnnoise_create.argtypes = [ctypes.c_void_p]
        lib.rnnoise_create.restype = ctypes.c_void_p
        lib.rnnoise_process_frame.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
        lib.rnnoise_process_frame.restype = ctypes.c_float
        lib.rnnoise_destroy.argtypes = [ctypes.c_void_p]
        lib.rnnoise_destroy.restype = None
        if lib.rnnoise_get_frame_size() != 480:
            raise ValueError("Unexpected RNNoise frame size")
        self.lib = lib

    def __call__(self, x):
        state = self.lib.rnnoise_create(None)
        if not state:
            raise RuntimeError("RNNoise initialization failed")
        try:
            audio = signal.resample_poly(x, 3, 1)
            # Keep an extra tail for this release's frame buffering.
            padded = np.pad(audio, (0, (-len(audio)) % 480 + 3 * 480))
            pcm = np.ascontiguousarray(padded * 32768, dtype=np.float32)
            for frame in pcm.reshape(-1, 480):
                ptr = frame.ctypes.data
                self.lib.rnnoise_process_frame(state, ptr, ptr)
            aligned = pcm[RN_DELAY:RN_DELAY+len(audio)] / 32768
            return signal.resample_poly(aligned, 1, 3)[:len(x)]
        finally:
            self.lib.rnnoise_destroy(state)


RN_DELAY = 960


class SherpaDenoiser:
    def __init__(self, name, cache=CACHE.parent):
        if name == "gtcrn":
            file = cache / GTCRN
            if sha(file) != GTCRN_SHA:
                raise ValueError("GTCRN digest mismatch")
            model = sherpa.OfflineSpeechDenoiserModelConfig(
                gtcrn=sherpa.OfflineSpeechDenoiserGtcrnModelConfig(model=str(file)),
                num_threads=1, provider="cpu",
            )
        elif name == "dpdfnet2":
            model = sherpa.OfflineSpeechDenoiserModelConfig(
                dpdfnet=sherpa.OfflineSpeechDenoiserDpdfNetModelConfig(
                    model=model_file("dpdfnet2.onnx", cache, False), attenuation_limit_db=12.0,
                ), num_threads=1, provider="cpu",
            )
        else:
            raise KeyError(name)
        self.engine = sherpa.OfflineSpeechDenoiser(sherpa.OfflineSpeechDenoiserConfig(model=model))

    def __call__(self, x):
        # Keep time alignment and flush final partial frames.
        out = self.engine.run(np.pad(x, (0, 1600)).astype(np.float32), RATE)
        if out.sample_rate != RATE or len(out.samples) < len(x):
            raise ValueError("Invalid denoiser output")
        return np.asarray(out.samples, dtype=np.float32)[:len(x)]


def make_engine(name):
    if name == "wiener":
        from .alternatives import wiener
        return wiener
    if name in {"fast_tiny", "fast_base"}:
        from .alternatives import FastWeb
        return FastWeb(name.split("_")[1])
    if name == "rnnoise":
        return RNNoise()
    if name == "dfnet3":
        from .deepfilter import DeepFilter
        return DeepFilter(CACHE.parent)
    if name in {"gtcrn", "dpdfnet2"}:
        return SherpaDenoiser(name)
    if name == "base":
        return lambda x: x
    raise KeyError(name)


def make_recognizer(cache=CACHE.parent):
    return sherpa.OfflineRecognizer.from_transducer(
        encoder=model_file("encoder.int8.onnx", cache, False),
        decoder=model_file("decoder.onnx", cache, False),
        joiner=model_file("joiner.int8.onnx", cache, False),
        tokens=model_file("tokens.txt", cache, False),
        num_threads=1, sample_rate=RATE, feature_dim=80,
        decoding_method="modified_beam_search", max_active_paths=4,
        provider="cpu", blank_penalty=0,
    )
