"""Check a Vietnamese transducer with a different weights licence and size.

Use the same local environment and --prepare step as compare_viread_denoisers.py.
Only --prepare makes network requests. Results contain edit counts, not speech.
These follow-up comparisons are exploratory, not part of noise-selection.json.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import tempfile
from time import perf_counter
from urllib.request import urlopen

import numpy as np
import sherpa_onnx as sherpa

from analyze_viread_denoisers import bootstrap, metrics, PLAN, validate
from benchmark_viread_speech import teacher_clips, tokens
from compare_viread_denoisers import (
    CACHE, COUNTS, EXPERIMENT, RATE, WORKER, WorkerInput,
    count_errors, decode, mix, read_fleurs, sha,
)
from viread_noise.corpus import demand, WAV_HASH

REVISION = "e827965a37aab92a4455566fac49c0e80a23afef"
MODEL = "zzasdf/viet_iter3_pseudo_label"
BASE_URL = f"https://huggingface.co/{MODEL}/resolve/{REVISION}/"
FILES = {
    "encoder": ("exp/encoder-epoch-12-avg-8.int8.onnx", "b3abdef7a660fea7faf5e076b3c7613b0fc98406707103784d018189bb522124"),
    "decoder": ("exp/decoder-epoch-12-avg-8.onnx", "d1d27cca84c824a8acf5ce6edf0f2c0880cfe295d2e69b95134de1707e1d9998"),
    "joiner": ("exp/joiner-epoch-12-avg-8.int8.onnx", "38ec49e1c18e4feb0cad4de13e25c83a866cf56f4a66f22e8ff579d591a69a46"),
    "tokens": ("data/Vietnam_bpe_2000_new/tokens.txt", "f536d03c2e95ebd2930cf0abec88e823bd17d3c1933da7ae6a82db3b80605e15"),
}
STORE = CACHE / "alternate-vi"


def weights(download=False):
    paths = {}
    for key, (name, digest) in FILES.items():
        target = STORE / Path(name).name
        if not target.is_file() or sha(target) != digest:
            if not download:
                raise ValueError(f"Verify the pinned weights first with --prepare: {name}")
            STORE.mkdir(exist_ok=True, parents=True)
            with urlopen(BASE_URL + name, timeout=120) as response:
                data = response.read(80_000_000)
            if hashlib.sha256(data).hexdigest() != digest:
                raise ValueError(f"Invalid weight: {name}")
            with tempfile.TemporaryDirectory(dir=STORE) as folder:
                tmp = Path(folder) / "model"
                tmp.write_bytes(data)
                tmp.replace(target)
        paths[key] = str(target)
    return paths


def model(paths):
    return sherpa.OfflineRecognizer.from_transducer(
        **paths, num_threads=1, sample_rate=RATE, feature_dim=80,
        decoding_method="modified_beam_search", max_active_paths=4,
        provider="cpu", blank_penalty=0,
    )


def evaluate(prepare, recognizer, x, reference):
    start = perf_counter()
    audio = prepare(x)
    decoded_at = perf_counter()
    hypothesis = decode(recognizer, audio)
    end = perf_counter()
    return {
        **count_errors(reference, hypothesis),
        "decoded_ms": round((end - decoded_at) * 1000, 3),
        "pipeline_ms": round((end - start) * 1000, 3),
    }


def run(paths, plan):
    if sha(WORKER) != plan["worker_sha256"]:
        raise ValueError("The worker changed. Recheck the reference first.")
    recognizer = model(paths)
    noise = {name: demand(name) for name in WAV_HASH}
    source = read_fleurs("test", COUNTS["test"])
    path = STORE / "option-1.jsonl"
    meta = {"source": REVISION, "worker": sha(WORKER), "runner": sha(__file__)}
    rows = []
    if path.is_file():
        rows = [json.loads(l) for l in path.read_text("utf-8").splitlines()]
        if any(row["meta"] != meta for row in rows):
            raise ValueError("Changed runner or model. Select a separate result file.")
    done = {(r["case"], r["condition"]) for r in rows}
    if len(done) != len(rows):
        raise ValueError("Duplicate results")
    with WorkerInput() as prepare, path.open("a", encoding="utf-8") as log:
        teacher = teacher_clips()
        _ = evaluate(prepare, recognizer, teacher[0][3], teacher[0][2])
        for i, (filename, text, samples) in enumerate(source):
            for k, name in enumerate(("clean", *noise)):
                if (i, name) in done:
                    continue
                snr = None if name == "clean" else (0 if (i + k) % 2 else 10)
                x = mix(samples, noise.get(name), snr, f"test/{filename}/{name}", "test")
                row = {"case": i, "condition": name, "snr": snr, "samples": len(x), "meta": meta,
                       "edits": evaluate(prepare, recognizer, x, tokens(text))}
                rows.append(row)
                print(json.dumps(row), file=log, flush=True)
            print(f"Alternative {i+1}/{len(source)}", flush=True)
        synthetic = [evaluate(prepare, recognizer, x, ref) for _, _, ref, x in teacher]
    original = CACHE / EXPERIMENT / "test-base.jsonl"
    baseline, _ = validate([json.loads(l) for l in original.read_text("utf-8").splitlines()],
                           "base", "test", plan)
    groups, deltas = {}, {}
    for row in rows:
        index, condition, edits = row["case"], row["condition"], row["edits"]
        base = baseline[index, condition]
        a = base["results"]["full"]
        if (base["snr"], base["samples"], a["tokens"], a["chars"]) != (
                row["snr"], row["samples"], edits["tokens"], edits["chars"]):
            raise ValueError("Reference mismatch")
        d = deltas.setdefault(index, [0, 0])
        d[0] += edits["errors"] - a["errors"]
        d[1] += a["tokens"]
        for group in ("all", condition):
            groups.setdefault(group, []).append(edits)
    if len(rows) != len(baseline):
        raise ValueError("Incomplete paired test")
    return {
        "exploratory": True, "source": MODEL, "revision": REVISION,
        "weights_bytes": sum(Path(p).stat().st_size for p in paths.values()),
        "fleurs_test_vs_current_base": bootstrap(list(deltas.values()), plan["bootstrap"]),
        "fleurs": {group: metrics(items) for group, items in groups.items()},
        "teacher_previews_clean": metrics(synthetic),
        "timing_not_serialized": {
            "worker_and_decode_median_ms": round(float(np.median([e["pipeline_ms"] for e in groups["all"]])), 2),
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepare", action="store_true")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    paths = weights(args.prepare)
    if args.prepare:
        print("Verified", MODEL, REVISION, sum(Path(p).stat().st_size for p in paths.values()))
        return
    report = run(paths, json.loads(PLAN.read_text("utf-8")))
    print(report["fleurs"]["all"])
    if args.output:
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
