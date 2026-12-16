# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = [
#   "vosk==0.3.45", "numpy==1.26.4", "scipy==1.17.1", "sherpa-onnx==2.0.2",
#   "soundfile==0.14.0", "rapidfuzz==3.14.7",
# ]
# ///
"""Exploratory Vosk VN comparison using the existing ViRead test inputs.

Only --prepare downloads the pinned Vosk archive. For the reference data
and run order see docs/research/viread-reading-lab/VOSK.md. No microphone,
transcripts, grammar hints, or speech data are sent to a service.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import ctypes
import hashlib
from importlib.metadata import version
import json
import os
from pathlib import Path
import stat
import struct
import tempfile
from urllib.request import urlopen
import zipfile

if __name__ == "__main__":
    for key in ("OMP", "OPENBLAS", "MKL", "NUMEXPR", "BLIS"):
        os.environ[key + "_NUM_THREADS"] = "1"

import numpy as np
import vosk

from analyze_viread_denoisers import CONDITIONS, PLAN, bootstrap, metrics, summarize, validate
from benchmark_viread_speech import teacher_clips, tokens
from compare_viread_denoisers import (
    CACHE, COUNTS, EXPERIMENT, RATE, WORKER, WorkerInput, count_errors,
    decode, make_recognizer, mix, read_fleurs, sha,
)
from viread_noise.check_negatives import controls
from viread_noise.corpus import FLEURS_REV, WAV_HASH, demand

MODEL = "vosk-model-small-vn-0.4"
URL = f"https://alphacephei.com/vosk/models/{MODEL}.zip"
DIGEST = "efe5c8494212110471a79befc48c79da679e5b1fc52a4ffb500222ff86d622e5"
SIZE = 33_656_337
STORE = CACHE / "vosk-vn"
ARCHIVE = STORE / f"{MODEL}.zip"
FILES = {
    "conf/model.conf": 272, "conf/mfcc.conf": 82, "ivector/final.dubm": 168048,
    "ivector/final.mat": 22575, "ivector/global_cmvn.stats": 538,
    "ivector/final.ie": 8288887, "ivector/splice.conf": 35, "ivector/online_cmvn.conf": 95,
    "am/final.mdl": 9232677, "README": 125, "graph/disambig_tid.int": 65,
    "graph/phones/word_boundary.int": 11267, "graph/Gr.fst": 24998257, "graph/HCLr.fst": 10567442,
}


def low_load():
    """Limit only this benchmark process and children, never system settings."""
    if os.name == "nt":
        api = ctypes.WinDLL("kernel32", use_last_error=True)
        api.GetCurrentProcess.restype = ctypes.c_void_p
        proc = ctypes.c_void_p(api.GetCurrentProcess())
        allowed, system = ctypes.c_size_t(), ctypes.c_size_t()
        if not api.GetProcessAffinityMask(proc, ctypes.byref(allowed), ctypes.byref(system)):
            raise ctypes.WinError(ctypes.get_last_error())
        single = ctypes.c_size_t(allowed.value & -allowed.value)
        if not api.SetProcessAffinityMask(proc, single) or not api.SetPriorityClass(proc, 0x4000):
            raise ctypes.WinError(ctypes.get_last_error())
    elif hasattr(os, "sched_setaffinity"):
        os.sched_setaffinity(0, {min(os.sched_getaffinity(0))})
        os.nice(5)


def verify_archive(download):
    if ARCHIVE.is_file() and ARCHIVE.stat().st_size == SIZE and sha(ARCHIVE) == DIGEST:
        return
    if not download:
        raise ValueError("Missing or changed Vosk archive. Run --prepare first.")
    STORE.mkdir(parents=True, exist_ok=True)
    with urlopen(URL, timeout=120) as response:
        data = response.read(SIZE + 1)
    if len(data) != SIZE or hashlib.sha256(data).hexdigest() != DIGEST:
        raise ValueError("Unexpected Vosk download")
    with tempfile.TemporaryDirectory(dir=STORE) as folder:
        path = Path(folder) / "verified.zip"
        path.write_bytes(data)
        path.replace(ARCHIVE)


def unpack(folder):
    # No archive entry controls a destination path. The per-file limits also
    # cap the total decompressed bytes, independent of ZIP metadata.
    with zipfile.ZipFile(ARCHIVE) as archive:
        entries = [entry for entry in archive.infolist() if not entry.is_dir()]
        if len(entries) != len(FILES) or {e.filename for e in entries} != {f"{MODEL}/{p}" for p in FILES}:
            raise ValueError("Unexpected archive layout")
        for name, size in FILES.items():
            info = archive.getinfo(f"{MODEL}/{name}")
            if info.file_size != size or stat.S_ISLNK(info.external_attr >> 16):
                raise ValueError(f"Invalid model entry: {name}")
            with archive.open(info) as stream:
                data = stream.read(size + 1)
            if len(data) != size:
                raise ValueError(f"Unexpected extracted size: {name}")
            target = Path(folder) / name
            target.parent.mkdir(exist_ok=True, parents=True)
            target.write_bytes(data)


def pcm16(audio, stats):
    if not np.isfinite(audio).all():
        raise ValueError("Invalid audio")
    scaled = np.rint(audio * 32768)
    stats["samples"] += len(audio)
    stats["clipped_samples"] += int(np.count_nonzero((scaled < -32768) | (scaled > 32767)))
    return np.clip(scaled, -32768, 32767).astype("<i2").tobytes()


def transcribe(model, audio, stats):
    stats["clips"] += 1
    if not len(audio):
        stats["worker_empty"] += 1
        return []
    pcm = pcm16(audio, stats)
    recognizer = vosk.KaldiRecognizer(model, RATE)
    segments = []
    for start in range(0, len(pcm), 8000):
        if recognizer.AcceptWaveform(pcm[start:start + 8000]):
            segments.append(json.loads(recognizer.Result())["text"])
    segments.append(json.loads(recognizer.FinalResult())["text"])
    return tokens(" ".join(segments))


def audit_input(model):
    """Post hoc sanity checks. Keep this run separate from the paired test."""
    inputs = [("short_clean", ref, x) for category, label, x, ref in controls()
              if category == "short" and label.endswith("clean")]
    inputs += [("teacher", ref, x) for _, _, ref, x in teacher_clips()]
    raw, vocabulary, checked = defaultdict(list), defaultdict(Counter), Counter()
    exact = Counter()
    with WorkerInput() as prepare:
        for group, ref, x in inputs:
            for samples in (x, prepare(x)):
                packed = pcm16(samples, checked)
                # Compare every signed little-endian sample to a scalar conversion.
                for (value,), sample in zip(struct.iter_unpack("<h", packed), samples, strict=True):
                    if value != min(32767, max(-32768, round(float(sample) * 32768))):
                        raise ValueError("Inconsistent PCM conversion")
            guess = transcribe(model, x, Counter())
            raw[group].append(count_errors(ref, guess))
            exact[group] += int(ref == guess)
            vocabulary[group].update(ref)
    # Lookups happen after all decoding. They never prime the recognizer.
    for _, text, _ in read_fleurs("test", COUNTS["test"]):
        vocabulary["fleurs_unique_prompts"].update(tokens(text))
    coverage = {}
    for group, counts in vocabulary.items():
        missing = [word for word in counts if model.vosk_model_find_word(word) < 0]
        coverage[group] = {
            "types": len(counts), "missing_types": len(missing),
            "tokens": sum(counts.values()), "missing_tokens": sum(counts[w] for w in missing),
        }
    return {
        "scalar_pcm_check": checked, "vocabulary": coverage,
        "without_worker": {k: {**metrics(rows), "clips": len(rows), "exact": exact[k]}
                           for k, rows in raw.items()},
    }


def probes(prepare, model, stats):
    base = make_recognizer()
    counts = {engine: defaultdict(Counter) for engine in ("base", "vosk")}
    teacher = {engine: [] for engine in counts}
    for category, label, x, ref in controls():
        if category not in {"short", "no_target"}:
            continue
        audio = prepare(x)
        groups = [category]
        if category == "no_target":
            groups.append("room_" + label)
        else:
            groups.extend(("short_clean" if label.endswith("clean") else "short_mixed",
                           "tone_" + label.split("-")[0]))
        for engine, hyp in (("base", decode(base, audio)), ("vosk", transcribe(model, audio, stats))):
            values = Counter(clips=1, nonempty=int(bool(hyp)), output_tokens=len(hyp))
            if ref:
                edits = count_errors(ref, hyp)
                values.update(exact=int(hyp == ref), errors=edits["errors"],
                              tone_only=edits["tone_only_sub"], reference_tokens=len(ref))
            for group in groups:
                counts[engine][group].update(values)
    original = json.loads(PLAN.with_name("speech-negatives.json").read_text("utf-8"))["counts"]["base"]
    for group, data in counts["base"].items():
        if any(original[group][key] != value for key, value in data.items()):
            raise ValueError(f"Changed control: {group}")
    for _, _, ref, x in teacher_clips():
        audio = prepare(x)
        teacher["base"].append(count_errors(ref, decode(base, audio)))
        teacher["vosk"].append(count_errors(ref, transcribe(model, audio, stats)))
    return counts, {name: metrics(items) for name, items in teacher.items()}


def run(model):
    plan = json.loads(PLAN.read_text("utf-8"))
    if sha(WORKER) != plan["worker_sha256"] or version("vosk") != "0.3.45":
        raise ValueError("Changed worker or Vosk release")
    original = CACHE / EXPERIMENT / "test-base.jsonl"
    baseline, _ = validate((json.loads(line) for line in original.read_text("utf-8").splitlines()),
                           "base", "test", plan)
    source = read_fleurs("test", COUNTS["test"])
    rooms = {name: demand(name) for name in WAV_HASH}
    table, paired, stats = {}, [], Counter(worker_empty=0, clipped_samples=0)
    with WorkerInput() as prepare:
        counts, teachers = probes(prepare, model, stats)
        print("Vosk controls:", counts["vosk"]["short"], counts["vosk"]["no_target"], flush=True)
        print("Teacher previews:", teachers, flush=True)
        for i, (filename, text, samples) in enumerate(source):
            ref = tokens(text)
            delta = total = 0
            for k, name in enumerate(CONDITIONS):
                snr = None if name == "clean" else (0 if (i + k) % 2 else 10)
                x = mix(samples, rooms.get(name), snr, f"test/{filename}/{name}", "test")
                base = baseline[i, name]
                old = base["results"]["full"]
                if (base["snr"], base["samples"], old["tokens"], old["chars"]) != (
                        snr, len(x), len(ref), len("".join(ref))):
                    raise ValueError("Reference mismatch")
                edits = count_errors(ref, transcribe(model, prepare(x), stats))
                table[i, name] = {"snr": snr, "results": {"vosk": edits}}
                delta += edits["errors"] - old["errors"]
                total += edits["tokens"]
            paired.append([delta, total])
            print(f"Vosk {i + 1}/{len(source)}", flush=True)
    if table.keys() != baseline.keys() or stats["clips"] != 412 or sha(WORKER) != plan["worker_sha256"]:
        raise ValueError("Incomplete or mismatched benchmark")
    return {
        "exploratory": True, "model": MODEL, "url": URL, "sha256": DIGEST,
        "archive_bytes": SIZE, "unpacked_bytes": sum(FILES.values()), "vosk": version("vosk"),
        "fleurs_revision": FLEURS_REV, "worker_sha256": plan["worker_sha256"],
        "input_hz": RATE, "pcm16": stats, "bootstrap": plan["bootstrap"],
        "fleurs": summarize(table, "vosk", baseline, plan["bootstrap"]),
        "base_fleurs": metrics([r["results"]["full"] for r in baseline.values()]),
        "prompt_pairs_delta_errors_and_reference_tokens": paired,
        "controls": counts, "teacher_previews_clean": teachers,
    }


def check_report(report):
    """Recheck the published numbers without downloading data or decoding speech."""
    plan = json.loads(PLAN.read_text("utf-8"))
    previous = json.loads(PLAN.with_name("noise-comparison.json").read_text("utf-8"))
    base = previous["held_out"]["base"]
    if (report["sha256"] != DIGEST or report["worker_sha256"] != plan["worker_sha256"]
            or report["bootstrap"] != plan["bootstrap"] or report["pcm16"]["clips"] != 412
            or report["fleurs_revision"] != previous["fleurs_revision"]
            or report["base_fleurs"] != base["overall"]):
        raise ValueError("Different weights, protocol, sample count or comparator")
    test = report["fleurs"]
    groups, overall, delta = test["groups"], test["overall"], test["vs_base"]
    if groups.keys() != base["groups"].keys():
        raise ValueError("Missing test conditions")
    for name, group in groups.items():
        if any(group[k] != base["groups"][name][k] for k in ("tokens", "chars")):
            raise ValueError(f"Different reference sizes: {name}")
        if metrics([group]) != group:
            raise ValueError(f"Inconsistent edit counts: {name}")
    if (metrics([groups[k] for k in CONDITIONS]) != overall
            or metrics([groups["clean"], groups["noisy"]]) != overall
            or metrics([groups["0dB"], groups["10dB"]]) != groups["noisy"]):
        raise ValueError("Group totals disagree")
    pairs = report["prompt_pairs_delta_errors_and_reference_tokens"]
    if (len(pairs) != plan["test"]["cases"] or sum(n for _, n in pairs) != overall["tokens"]
            or sum(d for d, _ in pairs) != overall["errors"] - base["overall"]["errors"]
            or sum(delta["clips_" + k] for k in ("better", "worse", "equal")) != len(pairs) * len(CONDITIONS)
            or any(delta[k] != v for k, v in bootstrap(pairs, plan["bootstrap"]).items())):
        raise ValueError("Prompt pairs or resampled interval disagree")
    for engine in ("base", "vosk"):
        controls_by_group = report["controls"][engine]
        if (controls_by_group["short"]["clips"] != 16 or controls_by_group["no_target"]["clips"] != 20
                or report["teacher_previews_clean"][engine]["tokens"] != 272):
            raise ValueError(f"Missing control or preview: {engine}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--prepare", action="store_true", help="Only download and verify the Vosk archive")
    action.add_argument("--audit-input", action="store_true", help="Check PCM, vocabulary and unprocessed controls")
    action.add_argument("--check-report", type=Path, help="Recompute totals and interval without speech data")
    action.add_argument("--output", type=Path, help="Run the paired benchmark and save its counters")
    args = parser.parse_args()
    low_load()
    if args.check_report:
        check_report(json.loads(args.check_report.read_text("utf-8")))
        print("Verified test groups, 60 paired prompts, interval and control sizes")
        return
    verify_archive(args.prepare)
    with tempfile.TemporaryDirectory(dir=STORE) as folder:
        unpack(folder)
        if args.prepare:
            print("Verified", MODEL, DIGEST, sum(FILES.values()))
            return
        vosk.SetLogLevel(-1)
        if args.audit_input:
            print(json.dumps(audit_input(vosk.Model(folder)), indent=2))
            return
        report = run(vosk.Model(folder))
    check_report(report)
    print(report["fleurs"]["overall"], report["fleurs"]["vs_base"])
    if args.output:
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
