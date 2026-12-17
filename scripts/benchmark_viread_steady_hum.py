"""Paired, reference-blind tests of ViRead's narrowband noise canceller.

Use Node 22.13+ and the dependencies/cache of compare_viread_denoisers.py.
No recording, remote ASR, transcript output, or retained input audio.
"""

from __future__ import annotations

import argparse
import json
import struct
import subprocess
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np
from benchmark_viread_speech import ROOT, tokens
from compare_viread_denoisers import (
    RATE,
    WAV_HASH,
    WORKER,
    WorkerInput,
    count_errors,
    decode,
    demand,
    make_recognizer,
    mix,
    read_fleurs,
    rms,
    sha,
)
from viread_noise.check_negatives import controls

HERE = Path(__file__).parent
PIPE = HERE / "viread_noise/steady-hum.mjs"
SOURCE = ROOT / "frontend/lib/reading/steady-hum.ts"


class Cleaner(WorkerInput):
    def __enter__(self):
        self.proc = subprocess.Popen(
            ["node", "--experimental-strip-types", str(PIPE)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return self

    def __call__(self, signal):
        buf = np.asarray(signal, dtype="<f4").tobytes()
        self.proc.stdin.write(struct.pack("<I", len(buf)))
        self.proc.stdin.write(buf)
        self.proc.stdin.flush()
        count, ms = struct.unpack("<Id", self.proc.stdout.read(12))
        y = np.frombuffer(self.proc.stdout.read(len(buf)), dtype="<f4")
        if len(y) != len(signal) or not np.isfinite(y).all():
            raise ValueError("Damaged output")
        if (not count) != (y.tobytes() == buf):
            raise ValueError("Inconsistent bypass")
        return y, count, ms


def buzz(x, base, offset, snr, seed):
    # A fixed set of harmonic levels, with phases independent of the reader.
    t = np.arange(len(x)) / RATE
    phases = np.random.default_rng(seed).uniform(-np.pi, np.pi, 6)
    hum = sum(
        a * np.sin(2 * np.pi * (base + offset) * n * t + phases[n - 1])
        for n, a in enumerate((1, 0.48, 0.31, 0.21, 0.13, 0.08), 1)
    )
    noise = hum * (rms(x) / rms(hum)) * 10 ** (-snr / 20)
    peak = max(1, np.max(np.abs(x + noise)) / 0.95)
    return ((x + noise) / peak).astype("<f4"), (x / peak).astype("<f4")


def compare(rec, prepare, clean, x, goal, ref):
    y, count, ms = clean(x)
    before = count_errors(ref, decode(rec, prepare(x)))
    after = count_errors(ref, decode(rec, prepare(y))) if count else dict(before)
    diff = before["errors"] - after["errors"]
    result = {
        "applied": int(count > 0),
        "components": count,
        "tokens": len(ref),
        "before": before["errors"],
        "after": after["errors"],
        "lost_before": before["del"],
        "lost_after": after["del"],
        "tone_before": before["tone_only_sub"],
        "tone_after": after["tone_only_sub"],
        "better": int(diff > 0),
        "worse": int(diff < 0),
    }
    improvement = 20 * np.log10(rms(x - goal) / max(rms(y - goal), 1e-10))
    return result, round(float(improvement), 3), round(ms, 4)


def cases(split, quick=False):
    count = 8 if quick else (24 if split == "dev" else 60)
    # The second 60 were used for inspecting the first guard. Keep the next
    # 60 out of all tuning, including the generation of offset phases.
    first = {"dev": 0, "test": 60, "holdout": 120}[split]
    split = "test" if split == "holdout" else split
    clips = read_fleurs(split, first + count, append_long=first == 120)[first:]
    cafeteria = demand("PCAFETER")
    for i, (key, text, x) in enumerate(clips):
        for j, name in enumerate(("mains50", "drift60", "room50")):
            goal = x if j != 2 else mix(x, cafeteria, 5, f"steady/{key}", split)
            snr = (-5, 0, 5)[(i + j) % 3]
            offset = (0.0, (0.08 if i % 2 else -0.13), 0.03)[j]
            y, target = buzz(
                goal,
                (50, 60, 50)[j],
                offset,
                snr,
                7200 + 10000 * (first // 60) + 3 * i + j,
            )
            yield i, name, snr, y, target, tokens(text)


def summarize(rows):
    result = {}
    for group in ("all", "mains50", "drift60", "room50"):
        subset = [r for r in rows if group in ("all", r["condition"])]
        total = Counter()
        by_case = defaultdict(int)
        for row in subset:
            total.update(row["counts"])
            by_case[row["case"]] += row["counts"]["after"] - row["counts"]["before"]
        differences = np.asarray(list(by_case.values()))
        boot = (
            np.random.default_rng(1712)
            .choice(differences, (10000, len(differences)))
            .sum(axis=1)
        )
        result[group] = {
            **dict(total),
            "pairs": len(subset),
            "bootstrap_total_error_delta_95": np.percentile(boot, [2.5, 97.5])
            .round(2)
            .tolist(),
            "median_improvement_db": round(
                float(np.median([r["db"] for r in subset])), 2
            ),
            "filter_ms_p50_p95": np.round(
                np.percentile([r["ms"] for r in subset], [50, 95]), 3
            ).tolist(),
        }
    return result


def run(split, quick):
    rows = []
    rec = make_recognizer()
    with Cleaner() as clean, WorkerInput() as prepare:
        for i, name, snr, y, goal, ref in cases(split, quick):
            if not rows:
                for _ in range(3):
                    clean(y)
            counts, db, ms = compare(rec, prepare, clean, y, goal, ref)
            rows.append(
                {
                    "case": i,
                    "condition": name,
                    "snr": snr,
                    "counts": counts,
                    "db": db,
                    "ms": ms,
                }
            )
            if len(rows) % 12 == 0:
                print(split, len(rows), "pairs", flush=True)
    return {
        "split": split,
        "source_sha256": sha(SOURCE),
        "worker_sha256": sha(WORKER),
        "filter_only_timing": True,
        "summary": summarize(rows),
        "rows": rows,
    }


def protect():
    # Check bit parity without re-decoding identical files. No speaker ID,
    # reference text, paths, or per-recording features leave the cache.
    from benchmark_viread_regions import STORE, catalog, clip, mono

    result = defaultdict(Counter)
    with Cleaner() as clean, WorkerInput() as prepare:
        rec = make_recognizer()

        def check(group, x, ref=None):
            y, count, _ = clean(x)
            result[group].update({"cases": 1, "changed": int(count > 0)})
            if count and len(x) <= RATE * 15:
                before = decode(rec, prepare(x))
                after = decode(rec, prepare(y))
                result[group].update({"changed_text": int(before != after)})
                if ref is not None:
                    result[group].update(
                        {
                            "edited_inputs_before": count_errors(ref, before)["errors"],
                            "edited_inputs_after": count_errors(ref, after)["errors"],
                        }
                    )

        for kind, _, x, ref in controls():
            check(kind, x, ref)
        rooms = {k: demand(k) for k in WAV_HASH}
        for split, n in (("dev", 24), ("test", 60)):
            for i, (key, text, x) in enumerate(read_fleurs(split, n)):
                check("original", x, tokens(text))
                for j, (kind, bg) in enumerate(rooms.items(), 1):
                    check(
                        kind,
                        mix(
                            x,
                            bg,
                            0 if (i + j) % 2 else 10,
                            f"{split}/{key}/{kind}",
                            split,
                        ),
                        tokens(text),
                    )
        items, _ = catalog()
        manifest = json.loads((STORE / "audio-integrity.json").read_text("ascii"))
        if manifest != [sha(clip(item)) for item in items]:
            raise ValueError("ViMD clip integrity mismatch")
        for item in items:
            check("ViMD", mono(clip(item)), tokens(item.reference))
    return {"source_sha256": sha(SOURCE), "controls": dict(result)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("split", choices=("dev", "test", "controls", "holdout"))
    parser.add_argument("--quick", action="store_true")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.quick and args.split != "dev":
        parser.error("Use dev for the smoke test")
    report = protect() if args.split == "controls" else run(args.split, args.quick)
    print(json.dumps(report.get("summary", report)))
    if args.output:
        args.output.write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
