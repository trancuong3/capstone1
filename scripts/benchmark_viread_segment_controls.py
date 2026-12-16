"""Offline checks of the 320 vs 160 ms forced-cut overlap.

Replay the same noncommercial ViMD sample used in the regional audit, with
no book text, no interim decoding, no denoiser and no network. This is a
separate, exploratory robustness check after the FLEURS choice was locked.
Only counts leave memory. See RANH_GIOI_GIONG_DOC.md for the limitations.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path

import benchmark_viread_regions as regional
from benchmark_viread_agreement import distances
from benchmark_viread_speech import DIGESTS, REVISION, ROOT, tokens
import numpy as np
from viread_noise import replay_boundaries as replay
from viread_noise.check_negatives import controls
from viread_noise.corpus import sha

DOCS = ROOT / "docs/research/viread-reading-lab"
METHODS = ("original", "short")
SIZES = (1, 2, 3)


def repeated_spans(ref):
    """Count adjacent repeated n-grams separately, including overlapping starts."""
    return [(i, n) for n in SIZES for i in range(len(ref) - 2*n + 1)
            if ref[i:i+n] == ref[i+n:i+2*n]]


def retained(ref, hyp, spans):
    """Check contiguous verbatim runs on minimum-edit paths, including ties.

    Possible means that at least one optimal path aligns the full span
    contiguously. Unique means all optimal paths map each token of that span
    to the exact same consecutive positions in the hypothesis.
    """
    if not spans:
        return {}
    fwd, rev = distances(ref, hyp), distances(ref[::-1], hyp[::-1])
    m, k = len(ref), len(hyp)
    best = fwd[m][k]
    positions = {}
    for i in {p for start, n in spans for p in range(start, start+2*n)}:
        choices = set()
        for j in range(k+1):
            if fwd[i][j] + 1 + rev[m-i-1][k-j] == best:
                choices.add(None)
            if j < k and fwd[i][j] + (ref[i] != hyp[j]) + rev[m-i-1][k-j-1] == best:
                choices.add(j)
        positions[i] = choices
    result = {}
    for i, n in spans:
        width = 2*n
        possible = [j for j in range(k-width+1) if ref[i:i+width] == hyp[j:j+width]
                    and fwd[i][j] + rev[m-i-width][k-j-width] == best]
        unique = any(all(positions[i+t] == {j+t} for t in range(width)) for j in possible)
        result[i, n] = (bool(possible), unique)
    return result


def repetition_counts(ref, hypotheses):
    spans = repeated_spans(ref)
    counts = {}
    a, b = (retained(ref, hypotheses[name], spans) for name in METHODS)
    for n in SIZES:
        relevant = [pos for pos in spans if pos[1] == n]
        result = {"clips_with_repeat": int(bool(relevant)), "windows": len(relevant)}
        for idx, label in enumerate(("possible", "unique")):
            old = sum(a[pos][idx] for pos in relevant)
            new = sum(b[pos][idx] for pos in relevant)
            kept = sum(a[pos][idx] and b[pos][idx] for pos in relevant)
            result.update({f"original_{label}": old, f"short_{label}": new,
                           f"lost_{label}": old-kept, f"gained_{label}": new-kept})
        counts[str(n)] = result
    return counts


def evaluate(simulate, audio, reference):
    if not reference or not 0 < len(audio) <= 120 * replay.RATE or not np.isfinite(audio).all():
        raise ValueError("Invalid speech or reference")
    # Neither the prompt nor the human reference crosses the recognition boundary.
    results = simulate(audio, [], METHODS)
    a, b = (results[m] for m in METHODS)
    if any(a[key] != b[key] for key in ("forced", "first_final", "finals", "calls")):
        raise ValueError("Unexpected dispatch change")
    if a["calls"] or (not a["forced"] and a != b):
        raise ValueError("Only forced-cut carry is allowed to change")
    hyps = {m: tokens(r["transcript"]) for m, r in results.items()}
    return {
        "samples": len(audio), "forced": a["forced"], "finals": a["finals"],
        "changed": int(hyps["original"] != hyps["short"]),
        "metrics": {m: regional.errors(reference, hyps[m]) for m in METHODS},
        "repetitions": repetition_counts(reference, hyps),
    }


def check_row(row):
    if set(row) != {"samples", "forced", "finals", "changed", "metrics", "repetitions"}:
        raise ValueError("Expected anonymous counts only")
    if (set(row["metrics"]) != set(METHODS) or set(row["repetitions"]) != {"1", "2", "3"}
            or not 0 <= row["forced"] <= row["finals"] or row["changed"] not in (0, 1)
            or (not row["forced"] and row["changed"])):
        raise ValueError("Incomplete paired trial")
    # Reuse the existing token/tone accounting invariants without labelling the
    # two overlap policies as competing noise filters in any persisted output.
    regional.validate_pair({"samples": row["samples"], "methods": dict(zip(
        regional.METHODS, (row["metrics"][m] for m in METHODS), strict=True))})
    for r in row["repetitions"].values():
        if any(type(v) is not int or v < 0 for v in r.values()):
            raise ValueError("Invalid repeated-span count")
        if (r["clips_with_repeat"] != int(bool(r["windows"]))
                or any(not r[m+"_unique"] <= r[m+"_possible"] <= r["windows"] for m in METHODS)):
            raise ValueError("Inconsistent repeat totals")
        for label in ("possible", "unique"):
            kept = r["original_"+label] - r["lost_"+label]
            if (kept < 0 or kept + r["gained_"+label] != r["short_"+label]
                    or r["original_"+label] + r["gained_"+label] > r["windows"]):
                raise ValueError("Inconsistent repeat transitions")


def summarize(items, rows, seed):
    # Three source speaker labels per province, resampled as one cluster.
    # Province draws stay within each source region.
    buckets = defaultdict(lambda: defaultdict(Counter))
    totals, events = {m: Counter() for m in METHODS}, Counter()
    for item in items:
        row = rows[item.index]
        check_row(row)
        original, short = (row["metrics"][m] for m in METHODS)
        change = short["errors"] - original["errors"]
        events["better" if change < 0 else "worse" if change > 0 else "equal"] += 1
        events["clips_with_forced_cut"] += int(bool(row["forced"]))
        events.update({key: row[key] for key in ("changed", "forced", "finals")})
        for m in METHODS:
            totals[m].update(row["metrics"][m])
        buckets[item.region][item.province].update(delta=change, tokens=original["tokens"])
    rng = np.random.default_rng(seed)
    draw = np.zeros((regional.BOOTSTRAP_DRAWS, 2), dtype=np.int64)
    for region in regional.REGIONS:
        province = buckets[region]
        if not province:
            continue
        x = np.array([[c["delta"], c["tokens"]] for _, c in sorted(province.items())])
        idx = rng.integers(0, len(x), size=(len(draw), len(x)))
        draw += x[idx].sum(axis=1)
    if not items or np.any(draw[:, 1] <= 0):
        raise ValueError("No paired reference")
    for c in totals.values():
        c["sub"] = c["errors"] - c["del"] - c["ins"]
        c["token_error_pct"] = regional.rate(c["errors"], c["tokens"])
    old, new = (totals[m] for m in METHODS)
    return {
        "clips": len(items), "dispatch_and_pairs": events, "metrics": totals,
        "delta_pp": regional.rate(new["errors"] - old["errors"], old["tokens"]),
        "cluster_ci95_pp": regional.interval(100 * draw[:, 0] / draw[:, 1]),
    }


def locked_sources():
    previous = json.loads((DOCS / "speech-segments-test.json").read_text("utf-8"))
    locked = previous["design"]["sha256"]
    actual = {p.name: sha(p) for p in
              (replay.WORKER, replay.JS, replay.RULES, replay.CONTROLLER, Path(replay.__file__))}
    if locked != actual or previous["design"]["orig_carry_ms"] != 320:
        raise ValueError("Revalidate the locked 320 ms controller and research harness first")
    return actual


def protocol():
    paths = [Path(__file__), Path(regional.__file__), ROOT / "scripts/benchmark_viread_agreement.py",
             ROOT / "scripts/benchmark_viread_speech.py", ROOT / "scripts/compare_viread_denoisers.py",
             ROOT / "scripts/viread_noise/engines.py", ROOT / "scripts/viread_noise/check_negatives.py",
             ROOT / "frontend/lib/reading/speech-band-meter.ts", ROOT / "frontend/lib/reading/speech-pre-roll.ts",
             ROOT / "frontend/public/audio/word-samples/thuc-sac.wav",
             ROOT / "frontend/public/audio/word-samples/thuc-nang.wav"]
    return {
        "scope": "Exploratory noncommercial local ViMD study. No verified child sample or school. "
                 "16 kHz, 20 ms steps. Serialized native inference, no concurrent tasks or device latency.",
        "source_revision": regional.PIN, "model_revision": REVISION,
        "model_sha256": {k: v for k, v in DIGESTS.items() if k != "dpdfnet2.onnx"},
        "interims": False, "book_context": False, "denoiser": False,
        "overlap_ms": {"original": 320, "short": 160},
        "bootstrap": {"cluster": "province within region", "draws": regional.BOOTSTRAP_DRAWS,
                      "seed": regional.SEED, "confidence": 0.95},
        "sha256": {**locked_sources(), **{p.name: sha(p) for p in paths}},
    }


def run():
    plan = protocol()
    items, _ = regional.catalog()
    plan["libraries"] = regional.verification(items)["libraries"]
    manifest = json.loads((regional.STORE / "audio-integrity.json").read_text("ascii"))
    if manifest != [sha(regional.clip(item)) for item in items]:
        raise ValueError("Missing or changed private inputs")
    # This digest and the ordinal stay in the private cache, never in a report.
    identity = sha256(json.dumps([plan, manifest, [i.reference for i in items]],
                                sort_keys=True).encode()).hexdigest()
    # Keep each verified controller's results separate so a recheck never
    # overwrites or silently reuses the previous version's local counts.
    cache = regional.STORE / f"segment-control-counts-{identity[:16]}.jsonl"
    rows = {}
    if cache.exists():
        for ordinal, line in enumerate(cache.read_text("ascii").splitlines()):
            record = json.loads(line)
            if (ordinal >= len(items) or record["identity"] != identity
                    or ordinal != record["ordinal"]):
                raise ValueError("Private trial has changed. Use an empty private cache for this version.")
            check_row(record["row"])
            rows[items[ordinal].index] = record["row"]
    short = Counter()
    with replay.decoder(False) as (_, simulate):
        for category, _, audio, ref in controls():
            if category != "short":
                continue
            row = evaluate(simulate, audio, ref)
            check_row(row)
            if row["forced"] or row["changed"] or len(ref) != 1:
                raise ValueError("Unexpected isolated word dispatch")
            c = row["metrics"]["original"]
            short.update(clips=1, exact=int(c["errors"] == 0), errors=c["errors"],
                         no_final=int(row["finals"] == 0), changed=row["changed"])
        if short["clips"] != 16:
            raise ValueError("Incomplete isolated word controls")
        with cache.open("a", encoding="ascii") as out:
            for ordinal, item in enumerate(items):
                if item.index in rows:
                    continue
                row = evaluate(simulate, regional.mono(regional.clip(item)), tokens(item.reference))
                check_row(row)
                print(json.dumps({"identity": identity, "ordinal": ordinal, "row": row}), file=out, flush=True)
                rows[item.index] = row
                if len(rows) % 10 == 0:
                    print("Paired clips", len(rows), flush=True)
    if set(rows) != {i.index for i in items} or locked_sources().items() - plan["sha256"].items():
        raise ValueError("Missing trial or changed harness")
    groups = {"all": items, **{r: [i for i in items if i.region == r] for r in regional.REGIONS},
              "North_upland_2024": [i for i in items if i.province in regional.UPLAND]}
    summary = {label: summarize(group, rows, regional.SEED+j)
               for j, (label, group) in enumerate(groups.items())}
    repeats = {str(n): sum((Counter(row["repetitions"][str(n)]) for row in rows.values()), Counter())
               for n in SIZES}
    # Keep zeros explicit when presenting transitions, even when a policy never lost a repeat.
    for n, r in repeats.items():
        for name in next(iter(rows.values()))["repetitions"][n]:
            r.setdefault(name, 0)
    return {"protocol": plan, "groups": summary, "reference_repetitions": repeats,
            "isolated_word_controls": short}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--research", required=True, action="store_true", help="Local noncommercial evaluation")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = run()
    args.output.write_text(json.dumps(result, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(result["groups"]["all"], result["reference_repetitions"], result["isolated_word_controls"])
