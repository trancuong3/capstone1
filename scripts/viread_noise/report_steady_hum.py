"""Check and publish only aggregate measurements for the steady-hum experiment."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / ".cache/reading-research"
REPORT = ROOT / "docs/research/viread-reading-lab/steady-hum.json"
FILES = {
    path.name: path
    for path in [
        ROOT / "frontend/public/workers/sherpa-stt-worker.js",
        ROOT / "frontend/lib/reading/steady-hum.ts",
        ROOT / "frontend/lib/reading/browser-wasm-stt.ts",
        ROOT / "frontend/lib/reading/local-segment-speech-recognition.ts",
        ROOT / "frontend/scripts/replay-reading-previews.mjs",
        ROOT / "frontend/scripts/reading-boundary-trials.mjs",
        ROOT / "scripts/viread_noise/replay_steady_hum.py",
        ROOT / "scripts/viread_noise/corpus.py",
        ROOT / "scripts/benchmark_viread_steady_hum.py",
    ]
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digests():
    return {
        name: hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()
        for name, path in FILES.items()
    }


def check(report):
    require(
        set(report) == {"clips", "controls", "controller", "windows"},
        "Unknown experiment",
    )
    hashes = digests()
    for split, pairs in (("dev", 72), ("test", 180), ("holdout", 180)):
        clips = report["clips"][split]
        require(clips["source_sha256"] == hashes["steady-hum.ts"], "Filter changed")
        require(
            clips["worker_sha256"] == hashes["sherpa-stt-worker.js"], "Worker changed"
        )
        require(
            clips["split"] == split and "rows" not in clips,
            "Do not publish clip records",
        )
        total = clips["summary"]["all"]
        require(total["pairs"] == pairs, "Unexpected number of clips")
        for key in (
            "pairs",
            "tokens",
            "applied",
            "before",
            "after",
            "better",
            "worse",
            "lost_before",
            "lost_after",
            "tone_before",
            "tone_after",
        ):
            require(
                total[key]
                == sum(
                    clips["summary"][group][key]
                    for group in ("mains50", "drift60", "room50")
                ),
                key,
            )
    windows = report["windows"]
    require(windows["source_sha256"] == hashes["steady-hum.ts"], "Stale segment filter")
    require(
        windows["replay_sha256"] == hashes["replay-reading-previews.mjs"],
        "Stale replay",
    )
    for key, n in (
        ("development", 144),
        ("validation", 360),
        ("added_hum", 72),
        ("ViMD", 189),
    ):
        stats = windows["groups"][key]
        require(stats["clips"] == n and stats["finals"] > 0, "Incomplete window check")
        require(0 <= stats["changed"] <= stats["finals"], "Invalid changed count")
        require(
            bool(stats["changed"]) == (key == "added_hum"),
            "Review final window changes",
        )
    verified = windows["independent_originals"]
    require(
        verified["clips"] == 60 and verified["finals"] > 0,
        "Missing independent originals",
    )
    require(
        0 <= verified["distinct_text"] <= verified["clips"],
        "Invalid distinct transcripts",
    )
    require(
        0 <= verified["distinct_before_join"] <= verified["clips"],
        "Invalid raw differences",
    )
    safety = report["controls"]
    require(safety["source_sha256"] == hashes["steady-hum.ts"], "Stale controls")
    groups = safety["controls"]
    expected = {
        "original": 84,
        "PCAFETER": 84,
        "DKITCHEN": 84,
        "NRIVER": 84,
        "OHALLWAY": 84,
        "STRAFFIC": 84,
        "ViMD": 189,
        "silence": 1,
        "short": 16,
        "sentence": 6,
        "no_target": 20,
        "hum": 4,
    }
    require(
        {key: item["cases"] for key, item in groups.items()} == expected,
        "Incomplete controls",
    )
    require(
        all(item["changed"] == 0 for key, item in groups.items() if key != "hum"),
        "Inspect unplanned changes without added hum",
    )
    experiments = (
        ("test", True, 180),
        ("blind", False, 180),
        ("controls", False, 360),
        ("holdout", True, 180),
        ("holdout-blind", False, 180),
        ("holdout-controls", False, 360),
    )
    for experiment, previews, count in experiments:
        data = report["controller"][experiment]
        design = data["design"]
        require(
            not design["quick"]
            and design["interims_and_book_reconciliation"] is previews,
            "Wrong run",
        )
        expected = (
            experiment.removesuffix("-blind") if experiment != "blind" else "test"
        )
        require(design["split"] == expected, "Wrong split")
        require(design["sha256"] == hashes, "Changed controller code, rerun both paths")
        a, b = (data["methods"][key]["all"] for key in ("original", "hum"))
        require(a["clips"] == count and b["clips"] == count, "Incomplete pairs")
        source = report["clips"][
            "holdout" if experiment.startswith("holdout") else "test"
        ]
        require(
            a["tokens"] == source["summary"]["all"]["tokens"] * (count // 180),
            "Changed reference set",
        )
        for key in (
            "tokens",
            "calls",
            "preview_samples",
            "finals",
            "forced",
            "decode_samples",
        ):
            require(a[key] == b[key], "Inconsistent segment decisions")
        require(
            sum(b.get(key, 0) for key in ("better", "worse", "tie")) == count,
            "Bad pair count",
        )
        require(b["filtered"] <= b["finals"], "More filters than transfers")
        if experiment == "holdout-controls":
            require(
                b["filtered"] == verified["changed"],
                "Unexpected change in background controls",
            )
            require(
                data["changed_clips_by_group"]["clean"]
                == sum(data["changed_clips_by_group"].values()),
                "Unexpected changes outside original audio",
            )
        require(
            b["errors"] - a["errors"]
            == data["methods"]["hum"]["vs_original"]["delta_errors"],
            "Invalid difference",
        )
    for key in (
        '"audio":',
        '"transcript":',
        '"speaker":',
        '"rows":',
        '"text":',
        '"ref":',
    ):
        require(key not in json.dumps(report), "Unexpected private field")


def collect():
    def load(name):
        return json.loads((CACHE / f"steady-{name}.json").read_text("utf-8"))

    clips = {}
    for split in ("dev", "test", "holdout"):
        whole = load(split)
        clips[split] = {
            key: whole[key]
            for key in (
                "split",
                "source_sha256",
                "worker_sha256",
                "filter_only_timing",
                "summary",
            )
        }
    parts = (
        "test",
        "blind",
        "controls",
        "holdout",
        "holdout-blind",
        "holdout-controls",
    )
    controller = {part: load(f"replay-{part}") for part in parts}
    return {
        "clips": clips,
        "controls": load("controls"),
        "controller": controller,
        "windows": load("windows"),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--collect",
        action="store_true",
        help="Assemble local results after measurement.",
    )
    args = parser.parse_args()
    result = collect() if args.collect else json.loads(REPORT.read_text("utf-8"))
    check(result)
    if args.collect:
        REPORT.write_text(
            json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
    print(
        "Checked whole clips, final windows, control groups and paired replays. Public report contains no clip rows."
    )
