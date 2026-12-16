# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = [
#   "numpy==1.26.4", "scipy==1.17.1", "sherpa-onnx==2.0.2",
#   "soundfile==0.14.0", "rapidfuzz==3.14.7",
# ]
# ///
"""Local, reproducible ASR stress test with ViRead's synthetic teacher previews.

No microphone, account, web API, presentation text prompts or child recordings.
Only --fetch-models enables downloads. The optional denoiser is research-only.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
import re
from time import perf_counter
import unicodedata
from urllib.request import urlopen

import numpy as np
from rapidfuzz.distance import Levenshtein
from scipy import signal
import sherpa_onnx as sherpa
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
RATE = 16_000
REVISION = "83e140db6d23fbb8480fd5fb868f74ab80e7092c"
ZIPFORMER = (
    "https://huggingface.co/csukuangfj2/sherpa-onnx-zipformer-vi-30M-int8-2026-02-09"
    f"/resolve/{REVISION}/"
)
ENHANCEMENT = "https://github.com/k2-fsa/sherpa-onnx/releases/download/speech-enhancement-models/"
DIGESTS = {
    "encoder.int8.onnx": "8ef5286dd427eb108055c2ddc1982aa31e544706072d5ea228729292dacade68",
    "decoder.onnx": "cf2aa385b82c9d5d40cd29c3188af52d0249b3b78f0d4b7eb84ad502d50c7e7f",
    "joiner.int8.onnx": "7311d2e17b810ecea515d79c71cc4668af8759256a06fa01d27047772320c821",
    "tokens.txt": "ca8171f8bbd516c050b627582f2125c8f5f1f6ed967ab41b0fa9aae2cf61b492",
    "dpdfnet2.onnx": "ce35d6025fc71df0ef10d1540e1b7916837bbfe5f6896deb744508d2cad487a9",
}


def model_file(name: str, cache: Path, fetch: bool) -> str:
    path = cache / name
    if not path.exists() and fetch:
        cache.mkdir(parents=True, exist_ok=True)
        source = (ENHANCEMENT if name == "dpdfnet2.onnx" else ZIPFORMER) + name
        with urlopen(source, timeout=120) as response:
            data = response.read(80 * 1024 * 1024)
        if sha256(data).hexdigest() != DIGESTS[name]:
            raise ValueError(f"Unexpected checksum for {name}")
        path.write_bytes(data)
    if not path.exists():
        raise FileNotFoundError(f"{name} is missing. Run with --fetch-models once.")
    if sha256(path.read_bytes()).hexdigest() != DIGESTS[name]:
        raise ValueError(f"Unexpected checksum for {name}")
    return str(path)


def tokens(text: str) -> list[str]:
    return re.findall(r"\w+", unicodedata.normalize("NFC", text).lower())


def teacher_clips():
    clips = []
    for path in sorted((ROOT / "frontend/public/audio/voice-previews").glob("*__*.mp3")):
        match = re.fullmatch(r"local_(north|central|south)_\w+__(female|male)", path.stem)
        if not match:
            raise ValueError(f"Missing reference for {path.name}")
        samples, rate = sf.read(path, dtype="float32")
        if samples.ndim == 2:
            samples = samples.mean(axis=1)
        audio = signal.resample_poly(samples, RATE, rate)
        teacher = "cô" if match[2] == "female" else "thầy"
        ref = tokens(f"Chào con, hôm nay {teacher} trò mình cùng đọc sách bài Hai mươi mốt bông hoa nhé.")
        clips.append((path.stem, match[1], ref, audio))
    if len(clips) != 16:
        raise ValueError("Expected the 16 versioned ViRead previews. Check the corpus before comparing.")
    return clips


def conditions(index, clips):
    # Stable order mirrors the exploratory trials, including random draws.
    x = clips[index][3]
    t = np.arange(len(x)) / RATE
    rng = np.random.default_rng(index * 758 + 1)
    draws = lambda: rng.standard_normal(len(t))
    hum = np.sin(2 * np.pi * 50 * t)
    noises = {
        "clean": np.zeros_like(t),
        "hum": np.sin(2 * np.pi * 50 * t + 0.25),
        "rumble": signal.sosfilt(signal.butter(3, 68, "lowpass", fs=RATE, output="sos"), draws()),
        "fan": hum + 0.15 * np.sin(2 * np.pi * 100 * t) + 0.10 * draws(),
        "mix": hum + 0.15 * draws() + np.sin(2 * np.pi * 32 * t),
        "hiss": draws(),
        "competing_preview": np.resize(clips[(index + 3) % len(clips)][3], len(x)),
    }
    for name, noise in noises.items():
        scale = 0.35 if name in {"competing_preview", "hiss"} else 1.0
        yield name, x + noise * float(np.std(x)) / (np.std(noise) + 1e-10) * scale


def run(args):
    paths = {name: model_file(name, args.cache, args.fetch_models) for name in DIGESTS
             if args.denoise or name != "dpdfnet2.onnx"}
    recognizer = sherpa.OfflineRecognizer.from_transducer(
        encoder=paths["encoder.int8.onnx"], decoder=paths["decoder.onnx"],
        joiner=paths["joiner.int8.onnx"], tokens=paths["tokens.txt"],
        num_threads=2, sample_rate=RATE, feature_dim=80, decoding_method="greedy_search", provider="cpu",
    )
    denoiser = None
    if args.denoise:
        denoiser = sherpa.OfflineSpeechDenoiser(sherpa.OfflineSpeechDenoiserConfig(
            model=sherpa.OfflineSpeechDenoiserModelConfig(
                dpdfnet=sherpa.OfflineSpeechDenoiserDpdfNetModelConfig(
                    model=paths["dpdfnet2.onnx"], attenuation_limit_db=12,
                ), num_threads=1, provider="cpu",
            ),
        ))
    clips = teacher_clips()
    stats = defaultdict(lambda: defaultdict(lambda: defaultdict(Counter)))
    latencies = []
    asr_times = []
    for i, (_, region, ref, x) in enumerate(clips):
        for setting, raw in conditions(i, clips):
            variants = {"original": raw, "hp75": signal.sosfilt(
                signal.butter(2, 75, "highpass", fs=RATE, output="sos"), raw,
            )}
            if denoiser:
                start = perf_counter()
                enhanced = denoiser.run(raw.astype(np.float32), RATE)
                latencies.append((perf_counter() - start) * 1000)
                if enhanced.sample_rate != RATE:
                    raise ValueError("Enhancer returned an unexpected sample rate")
                variants["dpdfnet2_12db"] = np.asarray(enhanced.samples)
            for variant, audio in variants.items():
                stream = recognizer.create_stream()
                stream.accept_waveform(RATE, audio.astype(np.float32))
                start = perf_counter()
                recognizer.decode_stream(stream)
                asr_times.append((perf_counter() - start) * 1000)
                guess = tokens(stream.result.text)
                e = Levenshtein.distance(ref, guess)
                char_e = Levenshtein.distance("".join(ref), "".join(guess))
                for group in (region, "all"):
                    stats[setting][variant][group].update(
                        clips=1, tokens=len(ref), errors=e, chars=len("".join(ref)), char_errors=char_e,
                        clipped_inputs=int(np.abs(audio).max() > 1.0),
                    )
        print(f"Processed {i+1}/{len(clips)} synthetic clips", flush=True)
    results = {
        "corpus": "Synthetic teacher previews, two nearly identical sentences, not child speech",
        "model_revision": REVISION,
        "files": {name: DIGESTS[name] for name in paths},
        "sherpa_onnx": sherpa.__version__,
        "rate": RATE, "profiles": len({c[0].split('__')[0] for c in clips}),
        "clips": len(clips), "unique_waveforms": len({sha256(c[3].tobytes()).hexdigest() for c in clips}),
        "reference_texts": len({tuple(c[2]) for c in clips}),
        "median_clip_ms": round(float(np.median([len(c[3]) * 1000 / RATE for c in clips])), 1),
        "median_decode_ms": round(float(np.median(asr_times)), 1),
        "median_enhance_ms": round(float(np.median(latencies)), 1) if latencies else None,
        "conditions": stats,
    }
    for setting, variants in stats.items():
        print(setting, {k: v["all"]["errors"] for k, v in variants.items()})
    if args.output:
        args.output.parent.mkdir(exist_ok=True, parents=True)
        args.output.write_text(json.dumps(results, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=ROOT / ".cache/reading-research")
    parser.add_argument("--fetch-models", action="store_true")
    parser.add_argument("--denoise", action="store_true", help="Evaluate DPDFNet2, limited to 12 dB attenuation")
    parser.add_argument("--output", type=Path)
    run(parser.parse_args())
