"""Reproduce the locked, paired FLEURS + DEMAND comparison without microphone or network.

Run with the same Python as compare_viread_denoisers.py. Refuse incomplete
results and changed configurations. The report contains counts, not recordings.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
import json
from pathlib import Path

import numpy as np

from viread_noise.corpus import CACHE, FLEURS_REV, ROOT, WAV_HASH

REPORTS = ROOT / "docs/research/viread-reading-lab"
PLAN = REPORTS / "noise-selection.json"
CONDITIONS = ("clean", *WAV_HASH)
FIELDS = ("errors", "tokens", "ins", "del", "tone_only_sub", "chars", "char_errors")
VARIANTS = ("full", "mix25", "mix50")


def percentage(errors, refs):
    if refs <= 0:
        raise ValueError("Missing reference")
    return round(100 * errors / refs, 4)


def metrics(items):
    result = {field: sum(item[field] for item in items) for field in FIELDS}
    result["sub"] = result["errors"] - result["ins"] - result["del"]
    result["token_error_pct"] = percentage(result["errors"], result["tokens"])
    result["char_error_pct"] = percentage(result["char_errors"], result["chars"])
    return result


def validate(rows, engine, split, plan):
    size = plan[split]["cases"]
    if type(size) is not int or size <= 0 or plan[split]["conditions"] != len(CONDITIONS):
        raise ValueError("Unexpected experiment size")
    expected = {
        "version": plan["experiment"], "engine": engine, "split": split,
        "worker": plan["worker_sha256"], "blend": engine != "base",
    }
    table = {}
    for row in rows:
        key = (row["case"], row["condition"])
        if row["run"] != expected or key in table:
            raise ValueError(f"Protocol mismatch or duplicate row: {key}")
        i, environment = key
        if type(i) is not int or not 0 <= i < size or environment not in CONDITIONS:
            raise ValueError(f"Unexpected case: {key}")
        snr = None if environment == "clean" else (10 if (i + CONDITIONS.index(environment)) % 2 == 0 else 0)
        if (row["snr"] != snr or type(row["snr"]) is not type(snr)
                or type(row["samples"]) is not int or not 0 < row["samples"] <= 16000 * 12):
            raise ValueError(f"SNR or clip size mismatch: {key}")
        variants = row["results"]
        if set(variants) != ({"full"} if engine == "base" else set(VARIANTS)):
            raise ValueError(f"Incomplete methods: {key}")
        for item in variants.values():
            if any(type(item[k]) is not int or item[k] < 0 for k in FIELDS):
                raise ValueError(f"Invalid edit counts: {key}")
            if (item["tokens"] <= 0 or item["chars"] < item["tokens"]
                    or item["errors"] - item["ins"] > item["tokens"]
                    or item["del"] + item["ins"] + item["tone_only_sub"] > item["errors"]):
                raise ValueError(f"Inconsistent edits: {key}")
        table[key] = row
    if len(table) != size * len(CONDITIONS):
        raise ValueError(f"Incomplete {engine}/{split}: {len(table)} of {size * len(CONDITIONS)}")
    # A reference must remain the same through each SNR, filter and blend.
    identity = {}
    for (i, _), row in table.items():
        for item in row["results"].values():
            shape = (row["samples"], item["tokens"], item["chars"])
            if identity.setdefault(i, shape) != shape:
                raise ValueError(f"Reference changed at {i}")
    return table, identity


def load_split(directory, split, plan, engines):
    all_rows, reference = {}, None
    for engine in engines:
        suffix = "" if engine == "base" else "-blend"
        path = directory / f"{split}-{engine}{suffix}.jsonl"
        rows = (json.loads(line) for line in path.read_text("utf-8").splitlines())
        table, identity = validate(rows, engine, split, plan)
        if reference is not None and reference != identity:
            raise ValueError(f"Unpaired references: {engine}/{split}")
        all_rows[engine] = table
        reference = identity
    return all_rows


def choose(table):
    def key(name):
        items = [r["results"][name] for r in table.values()]
        return (
            sum(t["errors"] for t in items),
            sum(row["results"][name]["errors"] for (_, env), row in table.items() if env == "clean"),
            sum(t["tone_only_sub"] for t in items),
            -VARIANTS.index(name),
        )
    return min(next(iter(table.values()))["results"], key=key)


def bootstrap(clusters, config):
    """Each row is one prompt: (total error delta, total reference tokens)."""
    if not clusters or any(n <= 0 for _, n in clusters):
        raise ValueError("Expected nonempty paired prompts")
    if (config["confidence"] != 0.95 or type(config["draws"]) is not int
            or config["draws"] < 1):
        raise ValueError("Report requires a 95% interval and at least one draw")
    rng = np.random.default_rng(config["seed"])
    values = np.array(clusters, dtype=np.int64)
    indexes = rng.integers(0, len(values), size=(config["draws"], len(values)))
    sums = values[indexes].sum(axis=1)
    distribution = 100 * sums[:, 0] / sums[:, 1]
    alpha = (1 - config["confidence"]) / 2
    lo, hi = np.quantile(distribution, [alpha, 1 - alpha])
    delta, total = values.sum(axis=0).tolist()
    return {
        "delta_errors": delta, "delta_pp": percentage(delta, total),
        "paired_prompt_ci95_pp": [round(float(lo), 4), round(float(hi), 4)],
        "prompts_better": sum(d < 0 for d, _ in clusters),
        "prompts_worse": sum(d > 0 for d, _ in clusters),
        "prompts_equal": sum(d == 0 for d, _ in clusters),
    }


def summarize(table, variant, reference, config):
    totals, clusters = defaultdict(list), defaultdict(lambda: [0, 0])
    fewer, more = 0, 0
    for (i, kind), row in sorted(table.items()):
        item = row["results"][variant]
        original = reference[i, kind]["results"]["full"]
        totals["all"].append(item)
        totals[kind].append(item)
        if kind != "clean":
            totals["noisy"].append(item)
            totals[str(row["snr"]) + "dB"].append(item)
        delta = item["errors"] - original["errors"]
        clusters[i][0] += delta
        clusters[i][1] += item["tokens"]
        fewer += delta < 0
        more += delta > 0
    return {
        "method": variant,
        "overall": metrics(totals.pop("all")),
        "vs_base": {
            **bootstrap(list(clusters.values()), config),
            "clips_better": fewer, "clips_worse": more,
            "clips_equal": len(table) - fewer - more,
        },
        "groups": {group: metrics(items) for group, items in totals.items()},
    }


def report(plan, directory, engines, dev_only=False):
    dev = load_split(directory, "dev", plan, engines)
    picks, pilot = {}, {}
    for engine, table in dev.items():
        selected = choose(table)
        picks[engine] = selected
        pilot[engine] = {
            v: metrics([r["results"][v] for r in table.values()])
            for v in next(iter(table.values()))["results"]
        }
        item = pilot[engine][selected]
        if item["tokens"] != plan["dev"]["tokens"]:
            raise ValueError("Reference set differs from the decision plan")
        if engine in plan["selected"] and plan["selected"][engine] != {
            "method": selected, "errors": item["errors"]
        }:
            raise ValueError(f"Development choice differs from plan: {engine}")
    result = {
        "plan": plan, "fleurs_revision": FLEURS_REV, "noise_channels": list(WAV_HASH),
        "dev_all_variants": pilot, "selected_on_dev": picks,
    }
    if dev_only:
        return result
    test = load_split(directory, "test", plan, engines)
    result["held_out"] = {
        name: summarize(table, picks[name], test["base"], plan["bootstrap"])
        for name, table in test.items()
    }
    # Full filtering is a diagnostic, not an alternative chosen on test data.
    result["test_variants_descriptive_only"] = {
        name: {
            v: metrics([r["results"][v] for r in table.values()])
            for v in next(iter(table.values()))["results"]
        }
        for name, table in test.items()
    }
    result["duration_unique_seconds"] = {
        split: sum(r["samples"] for (_, noise), r in all_data["base"].items() if noise == "clean") / 16000
        for split, all_data in (("dev", dev), ("test", test))
    }
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dev-only", action="store_true")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--exploratory", nargs="+", default=[], choices=["fast_tiny", "fast_base", "wiener"])
    args = parser.parse_args()
    plan = json.loads(PLAN.read_text("utf-8"))
    engines = list(plan["selected"]) + args.exploratory
    result = report(plan, CACHE / plan["experiment"], engines, args.dev_only)
    if args.exploratory:
        result["exploratory_only"] = args.exploratory
    for name, selection in result["selected_on_dev"].items():
        if args.dev_only:
            print(name, selection, result["dev_all_variants"][name][selection]["errors"])
        else:
            entry = result["held_out"][name]
            print(name, selection, entry["overall"]["errors"], entry["overall"]["token_error_pct"],
                  entry["vs_base"]["paired_prompt_ci95_pp"])
    if args.output:
        args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
