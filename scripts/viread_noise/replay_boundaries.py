"""Ablate local chunking, timing, and overlap at the boundary of a read-aloud.

This process never opens a microphone. It pipes public evaluation PCM to the
actual controller and worker. Only native inference replaces WASM. Counts, not
transcripts or recordings, can be saved. Use the denoiser benchmark environment.
"""
from __future__ import annotations

import argparse
import base64
from collections import Counter, defaultdict
from contextlib import contextmanager
import json
from pathlib import Path
import subprocess
import sys

import numpy as np
import sherpa_onnx

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from analyze_viread_denoisers import bootstrap  # noqa: E402
from benchmark_viread_speech import model_file, tokens  # noqa: E402
from compare_viread_denoisers import (  # noqa: E402
    RATE, WORKER, WorkerInput, count_errors, decode, make_engine, mix, variants,
)
from viread_noise.corpus import CACHE, FLEURS_REV, WAV_HASH, demand, read_fleurs, sha  # noqa: E402
from viread_noise.engines import make_recognizer  # noqa: E402

JS = ROOT / "frontend/scripts/replay-reading-previews.mjs"
RULES = JS.with_name("reading-boundary-trials.mjs")
CONTROLLER = ROOT / "frontend/lib/reading/local-segment-speech-recognition.ts"
POLICIES = ("original", "short", "dip", "dip_short", "longer", "longer_dip")
PAIRED = {"confidence": 0.95, "seed": 20261216, "draws": 10000}
SETS = {"smoke": ("dev", 0, 2), "development": ("dev", 0, 24),
        "bridge": ("test", 0, 12), "validation": ("test", 60, 60)}
FIELDS = ("errors", "ins", "del", "tone_only_sub", "char_errors", "chars", "tokens")


def stimuli(group):
    split, start, length = SETS[group]
    rooms = {name: demand(name) for name in WAV_HASH}
    data = read_fleurs(split, start + length)
    for i, (key, ref, x) in enumerate(data[start:], start=start):
        for k, name in enumerate(("clean", *rooms)):
            if group == "smoke" and k > 1:
                continue
            snr = None if not k else 0 if (i + k) % 2 else 10
            yield i, name, snr, mix(x, rooms.get(name), snr, f"{split}/{key}/{name}", split), tokens(ref)


@contextmanager
def decoder(interims):
    final = make_recognizer()
    models = {False: final}
    if interims:
        models[True] = sherpa_onnx.OfflineRecognizer.from_transducer(
            encoder=model_file("encoder.int8.onnx", CACHE.parent, False),
            decoder=model_file("decoder.onnx", CACHE.parent, False),
            joiner=model_file("joiner.int8.onnx", CACHE.parent, False),
            tokens=model_file("tokens.txt", CACHE.parent, False),
            num_threads=1, sample_rate=RATE, feature_dim=80,
            decoding_method="greedy_search", provider="cpu", blank_penalty=0,
        )
    with subprocess.Popen(
        ["node", str(JS), "--boundaries"], cwd=ROOT / "frontend", stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, encoding="utf-8",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ) as child:
        def write(message):
            child.stdin.write(json.dumps(message, allow_nan=False) + "\n")
            child.stdin.flush()

        def read():
            line = child.stdout.readline()
            if not line:
                raise RuntimeError("Capture simulation stopped")
            return json.loads(line)

        def simulate(x, ref, policies):
            write({"kind": "clip", "ref": ref if interims else [], "trials": policies,
                   "interims": interims,
                   "audio": base64.b64encode(np.asarray(x, dtype="<f4").tobytes()).decode("ascii")})
            while (res := read())["kind"] == "decode":
                pcm = np.frombuffer(base64.b64decode(res["pcm"], validate=True), dtype="<f4")
                if not 0 < len(pcm) <= RATE * 7 or not np.isfinite(pcm).all():
                    raise ValueError("Bad decoder window")
                write({"text": " ".join(decode(models[res["interim"]], pcm))})
            if res["kind"] != "segments" or list(res["result"]) != list(policies):
                raise ValueError("Unexpected response from replay worker")
            return res["result"]

        try:
            if read() != {"kind": "ready", "worker": sha(WORKER)}:
                raise ValueError("Changed worker")
            yield final, simulate
            write({"kind": "done"})
            if child.wait(timeout=30):
                raise RuntimeError("Simulator failed")
        finally:
            if child.poll() is None:
                child.terminate()


def summarize(rows):
    """Pool errors by token count, bootstrap paired prompts not mix variants."""
    if not rows or len({r["pair"] for r in rows}) != len(rows):
        raise ValueError("Expected one row per paired mixture")
    groups, by_prompt, totals = defaultdict(Counter), defaultdict(lambda: [0, 0]), Counter()
    for row in rows:
        index, room = row["pair"]
        item, base = row["score"], row["base"]
        if base["tokens"] != item["tokens"] or not item["tokens"]:
            raise ValueError("Mismatch in reference length")
        change = item["errors"] - base["errors"]
        by_prompt[index][0] += change
        by_prompt[index][1] += item["tokens"]
        totals["better" if change < 0 else "worse" if change > 0 else "tie"] += 1
        groups[room].update({key: item[key] for key in FIELDS})
        if room != "clean":
            groups[f"{row['snr']}dB"].update({key: item[key] for key in FIELDS})
        totals.update({key: item[key] for key in FIELDS})
        totals.update(row["stats"])
    totals["error_percent"] = round(100 * totals["errors"] / totals["tokens"], 4)
    totals["clips"] = len(rows)
    return {"all": totals, "vs_original": bootstrap(list(by_prompt.values()), PAIRED),
            "groups": dict(groups)}


def compare_stats(item, original, ref):
    stats = {k: item[k] for k in ("calls", "preview_samples", "finals", "forced",
                                 "at_dip", "decode_samples")}
    stats["edits_before_reconciliation_and_join"] = count_errors(ref, tokens(item["before_join"]))["errors"]
    stats["empty"] = int(not item["transcript"])
    for where in ("first_preview", "first_final"):
        a, b = original[where], item[where]
        stats["missing_" + where] = int(a is not None and b is None)
        stats["gained_" + where] = int(a is None and b is not None)
        if a is not None and b is not None:
            stats["later_" + where] = int(b > a)
            stats["earlier_" + where] = int(b < a)
            stats["same_" + where] = int(b == a)
    return stats


def run(group, methods, interims, filter_after):
    if not methods or methods[0] != "original" or len(set(methods)) != len(methods):
        raise ValueError("Start with original and include each method once")
    if group == "validation" and len(methods) != 2:
        raise ValueError("Evaluate only the development choice on the reserved prompts")
    rows, maxima = defaultdict(list), defaultdict(Counter)
    denoiser = make_engine("dpdfnet2") if filter_after else None
    with decoder(interims) as (final, simulate), WorkerInput() as prepare:
        for count, (i, room, snr, x, ref) in enumerate(stimuli(group), 1):
            if not np.isfinite(x).all() or not ref:
                raise ValueError("Missing reference or invalid speech")
            # Same source, with no segmentation or book context.
            whole = count_errors(ref, decode(final, prepare(x)))
            data = simulate(x, ref, methods)
            if denoiser is not None:
                filtered = dict(variants(denoiser(x), x, True))["mix25"]
                for method, result in simulate(filtered, ref, methods).items():
                    data["dpdfnet2_" + method] = result
            original = data["original"]
            base = count_errors(ref, tokens(original["transcript"]))
            row = {"pair": (i, room), "snr": snr, "base": base}
            rows["whole"].append({**row, "score": whole, "stats": {}})
            for name, item in data.items():
                score = count_errors(ref, tokens(item["transcript"]))
                stats = compare_stats(item, original, ref)
                m = maxima[name]
                m["max_final_window_samples"] = max(m["max_final_window_samples"], item["peak_window"])
                for field in ("first_final", "first_preview"):
                    if original[field] is not None and item[field] is not None:
                        d = (item[field] - original[field]) / 16
                        m[field + "_max_extra_ms"] = max(m[field + "_max_extra_ms"], d)
                rows[name].append({**row, "score": score, "stats": stats})
            if count % 6 == 0 or group == "smoke":
                print("Paired mixtures", count, flush=True)
    expected = SETS[group][-1] * (2 if group == "smoke" else 6)
    if len(rows) != 1 + len(methods) * (1 + int(filter_after)) or any(len(r) != expected for r in rows.values()):
        raise ValueError("Incomplete comparison")
    return {
        "scope": "Public FLEURS / DEMAND exploratory study, 20 ms frames at 16 kHz, "
                 "no concurrent pending tasks, virtual capture time. Inference on local CPU. "
                 "Book context for reconciliation only when enabled. No child sample verified.",
        "design": {"set": group, "split_offset_count": SETS[group], "fleurs": FLEURS_REV,
                   "noise": WAV_HASH, "first_quiet_dip_ms": 2800, "dip_length_ms": 80,
                   "dip_energy_ratio": 0.16, "short_carry_ms": 160, "dip_short_carry_ms": 100,
                   "orig_carry_ms": 320, "orig_limit_ms": 3600, "longer_limit_ms": 5400,
                   "interims_and_book_reconciliation": interims, "whole_clip_filter": filter_after,
                   "bootstrap": PAIRED, "sherpa_onnx": sherpa_onnx.__version__,
                   "sha256": {p.name: sha(p) for p in (WORKER, JS, RULES, CONTROLLER, Path(__file__))}},
        "methods": {name: {**summarize(records), "maxima": maxima[name]}
                    for name, records in rows.items()},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--set", choices=SETS, default="smoke")
    parser.add_argument("--methods", nargs="+", choices=POLICIES, default=list(POLICIES))
    parser.add_argument("--interims", action="store_true")
    parser.add_argument("--with-dpdfnet2", action="store_true")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    study = run(args.set, args.methods, args.interims, args.with_dpdfnet2)
    for policy, report in study["methods"].items():
        print(policy, report["all"], report["maxima"], flush=True)
    if args.output:
        args.output.write_text(json.dumps(study, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
