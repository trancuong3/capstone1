"""Exploratory noncommercial paired audit on DNU-ViSpeech v1.1 test items.

The published request to read a sentence and the human reference transcript can
differ. Neither is supplied to ASR. Use a frozen configuration selected elsewhere.
No recordings, text, row or speaker identifiers are written to the report or disk.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import csv
from decimal import Decimal
from hashlib import sha256
from importlib.metadata import version
import io
import json
from pathlib import Path
import re
import time
import unicodedata
import urllib.error
import urllib.request

import numpy as np
from rapidfuzz.distance import Levenshtein
import soundfile as sf

from benchmark_viread_speech import DIGESTS, REVISION
from compare_viread_denoisers import (
    RATE, WORKER, WorkerInput, count_errors, make_engine, make_recognizer, rms, sha, variants,
)
from viread_noise.corpus import WAV_HASH, demand

DATASET = "TrangLe2108/DNU-ViSpeech"
REV = "33b2a469901cb71b243403254d3cfef25170526c"
PREFIX = f"https://huggingface.co/datasets/{DATASET}/resolve/{REV}/data/test/"
METADATA_SHA = "624982d0a5f479a6cb3dd23efeb0e1f0baacbc6d8bb5b6d80d3c52e125ca798a"
PUNCT = re.compile(r"""[.,!?;:"'“”‘’()\[\]…\-–—/]""")
KINDS = ("as_recorded", "cafeteria_0dB")


def normalize(text):
    """Replicate DNU-ASR-v1.1 consistently for prompt, spoken reference and ASR."""
    if text is None or str(text).strip().lower() in ("none", "nan"):
        return []
    return PUNCT.sub(" ", unicodedata.normalize("NFC", str(text)).lower()).split()


def fetch(relative, digest, limit):
    """Pinned HTTPS inputs. No permanent dataset cache or external inference."""
    for attempt in range(4):
        try:
            with urllib.request.urlopen(PREFIX + relative, timeout=40) as response:
                raw = response.read(limit + 1)
            break
        except (OSError, urllib.error.URLError):
            if attempt == 3:
                raise RuntimeError("Unable to fetch verified research file") from None
            time.sleep(2 ** attempt)
    if len(raw) > limit or sha256(raw).hexdigest() != digest:
        raise ValueError("Unrecognized research asset")
    return raw


def selection(rows):
    """Use all differing pairs. Greedily match a distinct control by duration."""
    target, unchanged = [], []
    for row in rows:
        if row["split"] != "test" or row["verification_level"] != "verified":
            raise ValueError("Unexpected reference set")
        for field in ("text", "prompt_text"):
            if " ".join(normalize(row[field])) != row[field + "_normalized"]:
                raise ValueError("Reference normalization differs from the release")
        different = row["text_normalized"] != row["prompt_text_normalized"]
        if different != (row["reference_source"] == "human_corrected"):
            raise ValueError("Unexpected source of correction")
        (target if different else unchanged).append(row)
    key = lambda row: row["checksum_sha256"]
    pairs = []
    used = {key(row) for row in target}
    for row in sorted(target, key=key):
        available = (r for r in unchanged if r["speaker_id"] == row["speaker_id"]
                     and key(r) not in used and r["review_status"] == "accepted")
        def distance(r):
            return abs(Decimal(row["duration"]) - Decimal(r["duration"])), key(r)
        other = min(available, key=distance)
        used.add(key(other))
        pairs.append((row, other))
    if len(used) != 2 * len(pairs):
        raise ValueError("Duplicate samples")
    return pairs


def samples(row):
    name = row["file_name"]
    if not re.fullmatch(r"audio/speaker\d{3}/speaker\d{3}_\d+(?:\.orig)?\.wav", name):
        raise ValueError("Unexpected public audio path")
    raw = fetch(name, row["checksum_sha256"], 2_500_000)
    x, rate = sf.read(io.BytesIO(raw), dtype="float32")
    if (rate != RATE or x.ndim != 1 or not np.isfinite(x).all() or
            not 0 < len(x) < 60 * rate or abs(len(x) / rate - float(row["duration"])) > 0.002):
        raise ValueError("Unexpected sample format")
    return x


def paired_noise(waves, ambient, pair_index):
    """Use a shared start, including for unequal lengths. Match full-clip RMS at 0 dB."""
    pool = ambient[len(ambient) // 3:]
    longest = max(map(len, waves))
    if longest > len(pool) or any(not len(x) for x in waves):
        raise ValueError("Invalid duration for the shared ambient window")
    key = f"dnu-v1/{pair_index}/PCAFETER".encode()
    start = int.from_bytes(sha256(key).digest()[:4], "little") % (len(pool) - longest + 1)
    background = pool[start:start + longest]
    result = []
    for x in waves:
        noise = background[:len(x)]
        noise = noise - noise.mean()
        if not np.isfinite(noise).all() or rms(noise) < 1e-10 or rms(x) < 1e-10:
            raise ValueError("No meaningful speech/noise level for mixing")
        mixed = x + noise * (rms(x) / rms(noise))
        result.append((mixed / max(1.0, float(np.abs(mixed).max()) / 0.95)).astype(np.float32))
    return tuple(result)


def score(reference, prompt, output):
    """A difference is a property of the text pair, never a diagnosis or a score."""
    if not reference or not prompt:
        raise ValueError("Missing text")
    metrics = count_errors(reference, output)
    gap = Levenshtein.distance(reference, prompt)
    to_prompt = Levenshtein.distance(prompt, output)
    to_ref = metrics["errors"]
    if not abs(to_ref - to_prompt) <= gap <= to_ref + to_prompt:
        raise ValueError("Distance identity failed")
    return {
        "clips": 1, "reference_tokens": len(reference), "prompt_tokens": len(prompt),
        "reference_prompt_distance": gap, "asr_reference_errors": to_ref,
        "asr_prompt_distance": to_prompt, "deletions": metrics["del"],
        "insertions": metrics["ins"], "tone_substitutions": metrics["tone_only_sub"],
        "reference_exact": int(not to_ref), "prompt_exact": int(not to_prompt),
        "empty": int(not output),
        "closer_to_reference": int(to_ref < to_prompt),
        "at_equal_distance": int(to_ref == to_prompt),
        "closer_to_prompt": int(to_ref > to_prompt),
        "reference_differs": int(gap > 0),
        "different_and_prompt_exact": int(gap > 0 and not to_prompt),
    }


def recognize(asr, audio):
    """Decode the audio without a prompt. Keep raw text until DNU normalization."""
    if not len(audio):
        return []
    stream = asr.create_stream()
    stream.accept_waveform(RATE, audio)
    asr.decode_stream(stream)
    return normalize(stream.result.text)


def run():
    meta = fetch("metadata.csv", METADATA_SHA, 3_000_000)
    rows = list(csv.DictReader(io.StringIO(meta.decode("utf-8-sig"))))
    pairs = selection(rows)
    if len(rows) != 3345 or len(pairs) != 30 or len({r["speaker_id"] for r, _ in pairs}) != 1:
        raise ValueError("Unexpected subset")
    ambient = demand("PCAFETER")
    asr, denoiser = make_recognizer(), make_engine("dpdfnet2")
    totals = defaultdict(lambda: defaultdict(lambda: defaultdict(Counter)))
    lengths = Counter()
    duration_gaps = []
    with WorkerInput() as prepare:
        for index, pair in enumerate(pairs):
            duration_gaps.append(abs(float(pair[0]["duration"]) - float(pair[1]["duration"])))
            waves = tuple(samples(row) for row in pair)
            mixtures = paired_noise(waves, ambient, index)
            for subset, row, x, mixture in zip(
                    ("corrected", "control"), pair, waves, mixtures, strict=True):
                lengths[subset] += len(x)
                reference, prompt = normalize(row["text"]), normalize(row["prompt_text"])
                for kind in KINDS:
                    noisy = x if kind == "as_recorded" else mixture
                    filtered = denoiser(noisy)
                    if filtered.shape != noisy.shape or not np.isfinite(filtered).all():
                        raise ValueError("Filter changed number of samples")
                    blend = dict(variants(filtered, noisy, True))["mix25"]
                    group = totals[subset][kind]
                    results = {}
                    for engine, wave in (("original", noisy), ("dpdfnet2_mix25", blend)):
                        result = score(reference, prompt, recognize(asr, prepare(wave)))
                        group[engine].update(result)
                        results[engine] = result["asr_reference_errors"]
                    diff = results["dpdfnet2_mix25"] - results["original"]
                    group["change"].update({"fewer": int(diff < 0), "same": int(diff == 0),
                                            "more": int(diff > 0)})
            print("Checked pairs", index + 1, flush=True)
    if any(group["original"]["clips"] != 30 or group["dpdfnet2_mix25"]["clips"] != 30
           for subset in totals.values() for group in subset.values()):
        raise RuntimeError("Incomplete pairs")
    return {
        "scope": "Exploratory research only. One source speaker label. "
                 "Prompt corrections include large text mismatches, not labelled reading errors. "
                 "No training or parameter selection. No child data verified.",
        "data": {"repo": DATASET, "revision": REV, "split": "test", "metadata": METADATA_SHA,
                 "license": "CC BY-NC 4.0", "attribution": "Lê Thị Thùy Trang, DNU-ViSpeech v1.1",
                 "rows": len(rows), "pairs": len(pairs), "distinct_speaker_labels": 1,
                 "selection": "all verified transcript changes and same-speaker unused accepted "
                              "prompt-confirmed controls minimizing absolute duration gap, "
                              "target order and tie break by public checksum",
                 "seconds": {k: round(v / RATE, 4) for k, v in lengths.items()},
                 "largest_control_duration_gap_seconds": round(max(duration_gaps), 3)},
        "design": {"recognizer_revision": REVISION, "hashes": DIGESTS,
                   "worker": sha(WORKER), "script": sha(__file__),
                   "decoder": "Zipformer INT8, beam 4, zero blank penalty, no hints",
                   "normalization": "DNU-ASR-v1.1 on all three texts, checked against published fields",
                   "added_noise": "DEMAND PCAFETER channel 01, 0 dB full-clip RMS per recording, "
                                  "shared start in final two thirds by longest paired duration",
                   "noise_sha": WAV_HASH["PCAFETER"], "attenuation_limit_db": 12,
                   "original_fraction": 0.25, "rate": RATE,
                   "libraries": {n: version(n) for n in ["numpy", "rapidfuzz", "sherpa-onnx", "soundfile"]}},
        "groups": totals,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--research", action="store_true", help="Fetch public noncommercial evaluation data into RAM")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not args.research:
        parser.error("This study uses noncommercial DNU-ViSpeech data. See --research.")
    report = run()
    args.output.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print("Research report complete, 60 clips, 240 local decodes.")
