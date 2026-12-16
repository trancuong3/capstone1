# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = [
#   "numpy==1.26.4", "scipy==1.17.1", "sherpa-onnx==2.0.2",
#   "soundfile==0.14.0", "rapidfuzz==3.14.7",
# ]
# ///
"""Compare noise suppression using identical Vietnamese phrases and ambient noise.

Results are local counters and timings only. No text, audio, mic or remote ASR.
The profile used here is the app's final-pass Zipformer beam, not the interim.
See docs/research/viread-reading-lab/GIONG_DOC_VA_TIENG_ON.md for the protocol.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
import hashlib
import json
from pathlib import Path
import struct
import subprocess
import time
import unicodedata

import numpy as np
from rapidfuzz.distance import Levenshtein

from benchmark_viread_speech import ROOT, tokens
from viread_noise.corpus import CACHE, WAV_HASH, demand, fetch_demand, prepare_fleurs, read_fleurs, sha
from viread_noise.engines import RATE, make_engine, make_recognizer, prepare_models

EXPERIMENT = "fleurs-v1"
COUNTS = {"dev": 24, "test": 60}
ENGINES = ("base", "gtcrn", "rnnoise", "dpdfnet2", "dfnet3", "wiener", "fast_tiny", "fast_base")
WORKER = ROOT / "frontend/public/workers/sherpa-stt-worker.js"
TONE_MARKS = frozenset("\u0301\u0300\u0303\u0309\u0323")


class WorkerInput:
    """Run the actual JavaScript preprocessing and padding via a local pipe."""
    def __enter__(self):
        self.proc = subprocess.Popen(
            ["node", str(Path(__file__).parent / "viread_noise/worker-audio.mjs")],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return self

    def __call__(self, x):
        raw = np.asarray(x, dtype="<f4").tobytes()
        self.proc.stdin.write(struct.pack("<I", len(raw)))
        self.proc.stdin.write(raw)
        self.proc.stdin.flush()
        size, = struct.unpack("<I", self.proc.stdout.read(4))
        return np.frombuffer(self.proc.stdout.read(size), dtype="<f4")

    def __exit__(self, exc_type, exc, tb):
        self.proc.stdin.close()
        self.proc.stdout.close()
        if self.proc.wait(timeout=15) and not exc:
            raise RuntimeError("Worker preprocessing failed")


def no_tone(s: str) -> str:
    return unicodedata.normalize("NFC", "".join(
        c for c in unicodedata.normalize("NFD", s) if c not in TONE_MARKS
    ))


def count_errors(ref, hypothesis):
    edits = Levenshtein.editops(ref, hypothesis)
    tone_only = sum(
        op.tag == "replace" and no_tone(ref[op.src_pos]) == no_tone(hypothesis[op.dest_pos])
        for op in edits
    )
    return {
        "tokens": len(ref), "errors": len(edits),
        "del": sum(op.tag == "delete" for op in edits),
        "ins": sum(op.tag == "insert" for op in edits),
        "tone_only_sub": tone_only,
        "chars": len("".join(ref)),
        "char_errors": Levenshtein.distance("".join(ref), "".join(hypothesis)),
    }


def rms(x):
    return float(np.sqrt(np.mean(np.square(x, dtype=np.float64))))


def mix(audio, background, snr_db, offset_key, split):
    # Separate the sections of each ambient file used for development and test.
    # Mix by full-clip RMS. Normalize the entire mixture only to prevent clipping.
    x = np.asarray(audio, dtype=np.float32)
    if background is None:
        return x
    boundary = len(background) // 3
    source = background[:boundary] if split == "dev" else background[boundary:]
    index = int.from_bytes(hashlib.sha256(offset_key.encode()).digest()[:4], "little")
    start = index % (len(source) - len(x) + 1)
    noise = source[start:start+len(x)]
    noise = noise - noise.mean()
    y = x + noise * (rms(x) / max(rms(noise), 1e-10)) * 10 ** (-snr_db / 20)
    return (y / max(1.0, float(np.abs(y).max()) / 0.95)).astype(np.float32)


def decode(rec, waveform):
    if not len(waveform):
        return []
    stream = rec.create_stream()
    stream.accept_waveform(RATE, waveform)
    rec.decode_stream(stream)
    return tokens(stream.result.text)


def variants(filtered, noisy, blend):
    yield "full", filtered
    if blend:
        # Observation adding, energy-matched. No reference audio or transcript.
        scaled = filtered * min(3.0, rms(noisy) / max(rms(filtered), 1e-8))
        for name, weight in (("mix25", 0.25), ("mix50", 0.50)):
            mixed = (1-weight) * scaled + weight * noisy
            yield name, (mixed / max(1.0, float(np.abs(mixed).max()) / 0.98)).astype(np.float32)


def evaluate(args):
    engine = make_engine(args.engine)
    recognizer = make_recognizer()
    data = read_fleurs(args.split, COUNTS[args.split])
    noises = {name: demand(name) for name in WAV_HASH}
    if args.blend and args.engine == "base":
        raise ValueError("Blending the input with itself is unnecessary")
    noise_names = ["clean", *noises]
    folder = CACHE / EXPERIMENT
    folder.mkdir(exist_ok=True)
    out = folder / f"{args.split}-{args.engine}{'-blend' if args.blend else ''}.jsonl"
    fingerprint = {
        "version": EXPERIMENT, "engine": args.engine, "split": args.split,
        "worker": sha(WORKER), "blend": args.blend,
    }
    done = set()
    if out.exists():
        for line in out.read_text("utf-8").splitlines():
            row = json.loads(line)
            if row["run"] != fingerprint:
                raise ValueError("Changed protocol, select a fresh experiment folder")
            done.add((row["case"], row["condition"]))
    with WorkerInput() as prepare, out.open("a", encoding="utf-8") as f:
        # Warm-up excluded. DeepFilterNet3 still includes its CLI startup per clip.
        _ = decode(recognizer, prepare(engine(data[0][2])))
        for i, (key, ref_text, x) in enumerate(data):
            ref = tokens(ref_text)
            for k, kind in enumerate(noise_names):
                if (i, kind) in done:
                    continue
                snr = None if kind == "clean" else (0 if (i + k) % 2 else 10)
                noisy = mix(x, noises.get(kind), snr, f"{args.split}/{key}/{kind}", args.split)
                started = time.perf_counter()
                z = engine(noisy)
                filter_ms = (time.perf_counter() - started) * 1000
                if z.shape != noisy.shape or not np.isfinite(z).all():
                    raise ValueError(f"Unexpected audio for {kind}")
                results = {}
                for label, variant in variants(z, noisy, args.blend):
                    final = prepare(variant)
                    start = time.perf_counter()
                    hypothesis = decode(recognizer, final)
                    elapsed = time.perf_counter() - start
                    results[label] = {
                        **count_errors(ref, hypothesis),
                        "decode_ms": round(elapsed * 1000, 3),
                    }
                row = {
                    "run": fingerprint, "case": i, "condition": kind, "snr": snr,
                    "samples": len(x), "filter_ms": round(filter_ms, 3),
                    "results": results,
                }
                print(json.dumps(row), file=f, flush=True)
            print(f"{args.engine} {args.split} {i+1}/{len(data)}", flush=True)
            if args.stop_after is not None and i+1 >= args.stop_after:
                break
    rows = [json.loads(l) for l in out.read_text("utf-8").splitlines()]
    total = defaultdict(int)
    for row in rows:
        for method, result in row["results"].items():
            total[method] += result["errors"]
    print(dict(total), round(float(np.median([r["filter_ms"] for r in rows])), 1), "ms")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepare", action="store_true", help="Only download and verify public assets")
    parser.add_argument("--split", choices=list(COUNTS), default="dev")
    parser.add_argument("--engine", choices=ENGINES, default="base")
    parser.add_argument("--blend", action="store_true", help="Compare fixed, reference-free mixes")
    parser.add_argument("--stop-after", type=int, help="Smoke-test the first N development clips")
    args = parser.parse_args()
    if args.prepare:
        prepare_models()
        from viread_noise.alternatives import prepare_fast
        prepare_fast()
        prepare_fleurs()
        for name in WAV_HASH:
            fetch_demand(name)
        return
    if args.split == "test" and args.stop_after is not None:
        parser.error("Use the development split to debug the benchmark")
    evaluate(args)


if __name__ == "__main__":
    main()
