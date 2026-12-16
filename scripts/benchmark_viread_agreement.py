"""Paired, noncommercial ViMD research. No network, prompts, children or training.

The decision mask sees the two hypotheses only. Reference scoring happens
afterward. Only aggregate counts and times leave the private research cache.
See DONG_THUAN.md for definitions and the limits of agreement as evidence.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass
import json
import math
from pathlib import Path
from time import perf_counter_ns, process_time_ns

import benchmark_viread_regions as regional
from benchmark_viread_speech import DIGESTS, ROOT, model_file, tokens
from compare_viread_denoisers import RATE, decode, make_recognizer, sha
import numpy as np
from rapidfuzz.distance import Levenshtein
import sherpa_onnx as sherpa

VERSION = "vimd-same-clip-greedy-beam4-v1"
METHODS = ("beam", "greedy")
DRAWS = 10_000
SEED = 20261216


@dataclass(frozen=True)
class Mask:
    flagged: frozenset[int]
    ambiguous: frozenset[int]
    gaps: frozenset[int]
    simple_flags: frozenset[int]


def distances(a, b):
    """All prefix edit distances with unit substitution, insertion and deletion."""
    matrix = [list(range(len(b) + 1))]
    for i, token in enumerate(a, 1):
        old = matrix[-1]
        row = [i]
        for j, other in enumerate(b, 1):
            row.append(min(row[-1] + 1, old[j] + 1, old[j-1] + (token != other)))
        matrix.append(row)
    return matrix


def disagreement(beam, greedy):
    """Classify an emitted beam token as stable only if every shortest alignment
    pairs it with the same, equal greedy token. Possible extra greedy tokens
    flag boundaries, without automatically flagging either adjacent beam token.
    """
    simple = frozenset(e.src_pos for e in Levenshtein.editops(beam, greedy) if e.tag != "insert")
    if beam == greedy:
        return Mask(frozenset(), frozenset(), frozenset(), simple)
    forward = distances(beam, greedy)
    backward = distances(beam[::-1], greedy[::-1])
    n, m = len(beam), len(greedy)
    optimum = forward[n][m]
    flags, ambiguous, gaps = set(), set(), set()
    for i in range(n + 1):
        alignments = set()
        for j in range(m + 1):
            cost = forward[i][j]
            if j < m and cost + 1 + backward[n-i][m-j-1] == optimum:
                gaps.add(i)
            if i == n:
                continue
            if cost + 1 + backward[n-i-1][m-j] == optimum:
                alignments.add(None)
            if j < m and cost + (beam[i] != greedy[j]) + backward[n-i-1][m-j-1] == optimum:
                alignments.add(j)
        if i < n:
            if not alignments:
                raise ValueError("No optimal path")
            if len(alignments) > 1:
                ambiguous.add(i)
                flags.add(i)
            else:
                j = next(iter(alignments))
                if j is None or beam[i] != greedy[j]:
                    flags.add(i)
    if not simple.issubset(flags):
        raise ValueError("Inconsistent optimal alignments")
    return Mask(frozenset(flags), frozenset(ambiguous), frozenset(gaps), simple)


def score(reference, beam, greedy, mask):
    """The two reference alignments are scorekeepers, never inputs to the mask."""
    if not reference:
        raise ValueError("A nonempty independent reference is required")
    beam_ops = Levenshtein.editops(reference, beam)
    greedy_ops = Levenshtein.editops(reference, greedy)
    wrong = {op.dest_pos for op in beam_ops if op.tag != "delete"}
    deleted = {op.src_pos: op.dest_pos for op in beam_ops if op.tag == "delete"}
    greedy_deleted = {op.src_pos for op in greedy_ops if op.tag == "delete"}
    greedy_subs = {op.src_pos: greedy[op.dest_pos] for op in greedy_ops if op.tag == "replace"}
    shared_wrong = {op.dest_pos for op in beam_ops if op.tag == "replace"
                    and greedy_subs.get(op.src_pos) == beam[op.dest_pos]}
    tone_changes = {
        op.dest_pos for op in beam_ops if op.tag == "replace"
        and regional.errors([reference[op.src_pos]], [beam[op.dest_pos]])["changed_tone"]
    }
    unstable = mask.flagged
    marked_missing = sum(gap in mask.gaps for gap in deleted.values())
    stable_wrong = wrong - unstable
    wrong_flagged = wrong & unstable
    if (not unstable.issubset(range(len(beam))) or not mask.gaps.issubset(range(len(beam) + 1))
            or not mask.ambiguous.issubset(unstable) or not mask.simple_flags.issubset(unstable)):
        raise ValueError("Invalid decision mask")
    same = beam == greedy
    return {
        "clips": 1, "reference_tokens": len(reference), "beam_tokens": len(beam),
        "greedy_tokens": len(greedy), "beam_errors": len(beam_ops), "greedy_errors": len(greedy_ops),
        "both_empty_clips": int(not beam and not greedy),
        "identical_clips": int(same), "identical_with_errors": int(same and bool(beam_ops)),
        "beam_wrong_emitted": len(wrong), "beam_correct_emitted": len(beam) - len(wrong),
        "flagged_emitted": len(unstable), "flagged_wrong": len(wrong_flagged),
        "flagged_correct": len(unstable - wrong), "stable_emitted": len(beam) - len(unstable),
        "stable_wrong": len(stable_wrong),
        "simple_flagged_emitted": len(mask.simple_flags),
        "simple_flagged_wrong": len(wrong & mask.simple_flags),
        "ambiguous_emitted": len(mask.ambiguous),
        "shared_substitutions": len(shared_wrong),
        "stable_shared_substitutions": len(shared_wrong - unstable),
        "beam_tone_changes": len(tone_changes),
        "stable_tone_changes": len(tone_changes - unstable),
        "same_reference_tone_changes": len(tone_changes & shared_wrong),
        "beam_deletions": len(deleted), "greedy_deletions": len(greedy_deleted),
        "same_reference_deletions": len(deleted.keys() & greedy_deleted),
        "beam_gaps": len(beam) + 1, "possible_extra_greedy_gaps": len(mask.gaps),
        "flagged_gaps_with_deletions": len(mask.gaps.intersection(deleted.values())),
        "flagged_missing_tokens": marked_missing,
        "unflagged_missing_tokens": len(deleted) - marked_missing,
        "unflagged_total_errors": len(stable_wrong) + len(deleted) - marked_missing,
    }


def validate(counts):
    if any(type(v) is not int or v < 0 for v in counts.values()):
        raise ValueError("Invalid counter")
    c = counts
    if (not c["reference_tokens"] or c["beam_errors"] != c["beam_wrong_emitted"] + c["beam_deletions"]
            or c["beam_tokens"] != c["flagged_emitted"] + c["stable_emitted"]
            or c["beam_tokens"] != c["beam_wrong_emitted"] + c["beam_correct_emitted"]
            or c["beam_wrong_emitted"] != c["stable_wrong"] + c["flagged_wrong"]
            or c["flagged_emitted"] != c["flagged_correct"] + c["flagged_wrong"]
            or c["beam_deletions"] != c["flagged_missing_tokens"] + c["unflagged_missing_tokens"]
            or c["beam_errors"] != c["unflagged_total_errors"] + c["flagged_wrong"] + c["flagged_missing_tokens"]
            or c["simple_flagged_wrong"] > c["flagged_wrong"]
            or c["simple_flagged_emitted"] > c["flagged_emitted"]
            or c["stable_shared_substitutions"] > c["stable_wrong"]
            or c["stable_tone_changes"] > min(c["stable_wrong"], c["beam_tone_changes"])
            or c["same_reference_tone_changes"] > min(c["shared_substitutions"], c["beam_tone_changes"])
            or c["same_reference_deletions"] > min(c["beam_deletions"], c["greedy_deletions"])
            or c["flagged_gaps_with_deletions"] > c["possible_extra_greedy_gaps"]
            or c["stable_wrong"] > c["stable_emitted"]):
        raise ValueError("Unbalanced agreement totals")


def greedy_recognizer():
    names = {"encoder": "encoder.int8.onnx", "decoder": "decoder.onnx",
             "joiner": "joiner.int8.onnx", "tokens": "tokens.txt"}
    weights = {key: model_file(filename, regional.STORE.parent, False) for key, filename in names.items()}
    return sherpa.OfflineRecognizer.from_transducer(
        **weights, num_threads=1, sample_rate=RATE, feature_dim=80,
        decoding_method="greedy_search", max_active_paths=1, provider="cpu", blank_penalty=0,
    )


def measure(action, *args):
    start = perf_counter_ns()
    cpu = process_time_ns()
    value = action(*args)
    cpu_ms = (process_time_ns() - cpu) / 1e6
    wall_ms = (perf_counter_ns() - start) / 1e6
    return value, {"wall_ms": round(wall_ms, 3), "python_cpu_ms": round(cpu_ms, 3)}


def evaluate(item, first, models, bridge, baseline):
    audio = regional.mono(regional.clip(item))
    prepared, preprocessing = measure(bridge, audio)
    if prepared.flags.writeable:
        prepared.flags.writeable = False
    order = METHODS if first == "beam" else METHODS[::-1]
    decoded, timings = {}, {}
    for name in order:
        decoded[name], timings[name] = measure(decode, models[name], prepared)
    mask, alignment = measure(disagreement, decoded["beam"], decoded["greedy"])
    ref = tokens(item.reference)
    beam_counts = regional.errors(ref, decoded["beam"])
    if (baseline["samples"] != len(audio)
            or beam_counts != baseline["methods"]["original"]):
        raise ValueError("Beam results differ from the independently scored original")
    counts = score(ref, decoded["beam"], decoded["greedy"], mask)
    validate(counts)
    return {
        "index": item.index, "samples": len(audio), "first": first, "counts": counts,
        "times": {**timings, "worker": preprocessing, "alignment": alignment},
    }


def descriptor():
    return {
        "id": VERSION, "source": regional.SOURCE, "split": "test", "revision": regional.PIN,
        "sampling": "same 189 distinct speaker labels as speech-regions.json, no added noise",
        "decoder": "same 16 kHz mono float32 full waveform, greedy 1 vs modified beam 4, no prompts",
        "asr_revision": regional.REVISION,
        "model_sha256": {k: v for k, v in DIGESTS.items() if k != "dpdfnet2.onnx"},
        "worker_sha256": sha(regional.WORKER), "region_runner_sha256": sha(regional.__file__),
        "agreement_runner_sha256": sha(__file__),
        "mask": "beam anchored, flag any non-unique equal-token pairing across all optimal edit paths",
        "scope": "non-commercial exploratory recognition study, no verified child labels",
        "threads_per_decoder": 1, "decode_in_parallel": False,
    }


def load_inputs(items):
    source = regional.STORE / "private-pairs.jsonl"
    originals = {}
    profile = regional.profile()
    for line in source.read_text("ascii").splitlines():
        row = json.loads(line)
        key = row["index"]
        if key in originals or row["profile"] != profile:
            raise ValueError("Changed or duplicate baseline")
        regional.validate_pair(row)
        originals[key] = row
    checks = regional.verification(items)
    manifest = json.loads((regional.STORE / "audio-integrity.json").read_text("ascii"))
    if (set(originals) != {x.index for x in items} or len(items) != len(manifest)
            or any(sha(regional.clip(x)) != digest or originals[x.index]["input_sha256"] != digest
                   for x, digest in zip(items, manifest, strict=True))):
        raise ValueError("Incomplete or changed original audio")
    return originals, checks


def run(items):
    regional.check_design(items)
    originals, checks = load_inputs(items)
    profile = descriptor()
    rows = {}
    path = regional.STORE / "agreement-counts.jsonl"
    order = {item.index: METHODS[i % 2] for i, item in enumerate(items)}
    if path.is_file():
        for line in path.read_text("ascii").splitlines():
            row = json.loads(line)
            key = row["index"]
            if (row["profile"] != profile or key in rows or key not in originals or row["first"] != order[key]
                    or row["audio_sha256"] != originals[key]["input_sha256"]):
                raise ValueError("Stale or duplicate agreement result")
            validate(row["counts"])
            rows[key] = row
    pending = [item for item in items if item.index not in rows]
    if pending:
        models = {"beam": make_recognizer(), "greedy": greedy_recognizer()}
        with regional.WholeClipWorker() as bridge, path.open("a", encoding="ascii") as log:
            # Same warmup for both, excluded from all counters and timings.
            warm = bridge(regional.mono(regional.clip(items[0])))
            for recognizer in models.values():
                decode(recognizer, warm)
            for item in pending:
                row = evaluate(item, order[item.index], models, bridge, originals[item.index])
                row["profile"] = profile
                row["audio_sha256"] = originals[item.index]["input_sha256"]
                rows[item.index] = row
                print(json.dumps(row), file=log, flush=True)
                if len(rows) % 10 == 0:
                    print(f"Paired decodes {len(rows)}/{len(items)}", flush=True)
    return rows, checks


RATIOS = {
    "beam_token_error_pct": ("beam_errors", "reference_tokens"),
    "greedy_token_error_pct": ("greedy_errors", "reference_tokens"),
    "stable_coverage_pct": ("stable_emitted", "beam_tokens"),
    "stable_error_pct": ("stable_wrong", "stable_emitted"),
    "flagged_error_pct": ("flagged_wrong", "flagged_emitted"),
    "emitted_error_detection_pct": ("flagged_wrong", "beam_wrong_emitted"),
    "correct_emitted_flagged_pct": ("flagged_correct", "beam_correct_emitted"),
    "same_deletions_among_beam_deletions_pct": ("same_reference_deletions", "beam_deletions"),
    "tone_change_errors_unflagged_pct": ("stable_tone_changes", "beam_tone_changes"),
    "unflagged_all_errors_pct": ("unflagged_total_errors", "beam_errors"),
    "unflagged_errors_per_100_reference": ("unflagged_total_errors", "reference_tokens"),
    "simple_flag_coverage_pct": ("simple_flagged_emitted", "beam_tokens"),
    "simple_emitted_error_detection_pct": ("simple_flagged_wrong", "beam_wrong_emitted"),
}


def ratio(numerator, denominator):
    if not denominator:
        return None
    return round(100 * numerator / denominator, 4)


def summarize(items, rows, seed):
    totals, clusters, regions = Counter(), defaultdict(Counter), {}
    for item in items:
        counts = rows[item.index]["counts"]
        validate(counts)
        totals.update(counts)
        clusters[item.province].update(counts)
        regions[item.province] = item.region
    validate(totals)
    rates = {key: ratio(totals[a], totals[b]) for key, (a, b) in RATIOS.items()}
    fields = sorted({name for pair in RATIOS.values() for name in pair})
    sums = np.zeros((DRAWS, len(fields)), dtype=np.int64)
    rng = np.random.default_rng(seed)
    for region in regional.REGIONS:
        matrix = [[counts[k] for k in fields] for p, counts in sorted(clusters.items())
                  if regions[p] == region]
        if not matrix:
            continue
        weights = rng.multinomial(len(matrix), np.full(len(matrix), 1 / len(matrix)), size=DRAWS)
        sums += weights @ np.asarray(matrix, dtype=np.int64)
    intervals = {}
    for metric, (a, b) in RATIOS.items():
        denominator = sums[:, fields.index(b)]
        intervals[metric] = (regional.interval(100 * sums[:, fields.index(a)] / denominator)
                             if np.all(denominator > 0) else None)
    return {"provinces": len(clusters), "counts": dict(totals), "rates": rates, "ci95": intervals}


def timing(rows):
    def distribution(values):
        if any(v < 0 or not math.isfinite(v) for v in values):
            raise ValueError("Invalid duration")
        median, p95 = np.quantile(values, [0.5, 0.95])
        return {"median": round(float(median), 3), "p95": round(float(p95), 3)}

    def duration(data, names, key, normalize=False):
        return distribution([sum(row["times"][name][key] for name in names)
                             / (row["samples"] / RATE if normalize else 1) for row in data])

    all_rows = list(rows.values())
    report = {
        "scope": "warm sequential CPU, full speech clip, excludes input reading and resampling",
        "worker_in_python_cpu": False, "beam_first": sum(row["first"] == "beam" for row in all_rows),
        "greedy_first": sum(row["first"] == "greedy" for row in all_rows),
        "clip_seconds": distribution([row["samples"] / RATE for row in all_rows]),
        "steps": {},
    }
    for label, steps in {
        "worker": ("worker",), "beam": ("beam",), "greedy": ("greedy",),
        "align": ("alignment",), "add_greedy_to_beam": ("greedy", "alignment"),
        "add_beam_to_greedy": ("beam", "alignment"),
        "both_and_one_worker": ("worker", "beam", "greedy", "alignment"),
    }.items():
        stage = {"wall_ms": duration(all_rows, steps, "wall_ms"),
                 "wall_ms_per_audio_second": duration(all_rows, steps, "wall_ms", True)}
        if "worker" not in steps:
            stage["python_cpu_ms"] = duration(all_rows, steps, "python_cpu_ms")
        report["steps"][label] = stage
    return report


def report(items, rows, checks):
    regional.check_design(items)
    if set(rows) != {x.index for x in items}:
        raise ValueError("Incomplete comparison")
    groups = {"all": items, **{r: [x for x in items if x.region == r] for r in regional.REGIONS},
              "North_upland_2024": [x for x in items if x.province in regional.UPLAND],
              "North_other_2024": [x for x in items if x.region == "North" and x.province not in regional.UPLAND]}
    summary = {key: summarize(subset, rows, SEED + i)
               for i, (key, subset) in enumerate(groups.items())}
    return {
        "protocol": descriptor(), "verification": checks,
        "bootstrap": {"draws": DRAWS, "unit": "province, stratified by region",
                      "confidence": 0.95, "base_seed": SEED, "multiple_testing": "uncorrected exploratory"},
        "groups": summary, "timing": timing(rows),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    items, _ = regional.catalog()
    rows, checks = run(items)
    summary = report(items, rows, checks)
    region_report = json.loads((ROOT / "docs/research/viread-reading-lab/speech-regions.json").read_text("utf-8"))
    for name, group in summary["groups"].items():
        reference = region_report["groups"][name]["original"]
        counts = group["counts"]
        if (counts["reference_tokens"], counts["beam_errors"], counts["beam_deletions"],
                counts["beam_tone_changes"]) != (
                reference["tokens"], reference["errors"], reference["del"], reference["changed_tone"]):
            raise ValueError("Group totals differ from the regional comparison")
    if args.output:
        args.output.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary["groups"]["all"], indent=2))


if __name__ == "__main__":
    main()
