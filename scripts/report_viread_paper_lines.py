"""Collect aggregate-only guide measurements and check them without image data."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".cache/reading-research"
OUT = ROOT / "docs/research/viread-reading-lab/paper-lines.json"
BROWSER = ROOT / "frontend/tests/reading-lab/paper-lines-browser.mjs"
PARSE = ROOT / "frontend/lib/reading/paper-lines.ts"
BOXES = ROOT / "frontend/tests/reading-lab/paper-boxes.mjs"
SYNTHETIC = ROOT / "scripts/benchmark_viread_paper_lines.py"
PLAIN = ("flat", "dense", "paragraph", "short", "ragged", "notes", "sparse", "photo")
COUNTERS = (
    "cols2",
    "cols3",
    "twoPhotos",
    "strong",
    "blank",
    "lines",
    "illustration",
    "one",
)
SETS = {"development": 20, "stress": 24, "tiny": 32, "validation": 36}


def demand(ok, why):
    if not ok:
        raise ValueError(why)


def digest(path):
    return hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def verify(report):
    demand(set(report) == set(SETS) | {"fixtures"}, "Unknown measurement")
    for group, count in SETS.items():
        obj = report[group]
        demand(
            obj["group"] == group and obj["detector_sha256"] == digest(PARSE),
            "Changed guide",
        )
        demand(obj["benchmark_sha256"] == digest(BROWSER), "Changed page generator")
        measures = obj["groups"]
        expected = PLAIN + (COUNTERS[:3] if group == "development" else COUNTERS)
        demand(set(expected) == set(measures), "Incomplete rendering conditions")
        for kind, row in measures.items():
            manual = kind in COUNTERS
            demand(row["target"] == ("manual" if manual else "lines"), "Wrong target")
            demand(
                row["pages"] == count
                and isinstance(row["manual"], int)
                and 0 <= row["manual"] <= count,
                "Wrong page counts",
            )
            demand(0 <= row["p50_ms"] <= row["p95_ms"], "Invalid times")
            if manual:
                demand(
                    row["false_automatic"] == count - row["manual"],
                    "Bad abstention count",
                )
            else:
                demand(
                    row["complete"] + row["manual"] + row["wrong_count"] <= count,
                    "Overlapping counts",
                )
                demand(
                    0 <= row["split_words"] <= row["measured_words"], "Bad word counts"
                )
                demand(
                    row["clipped_rows"] >= 0 and row["wrong_count"] >= 0,
                    "Bad row count",
                )
                if not row["split_words"] and not row["clipped_rows"]:
                    demand(
                        row["complete"] + row["manual"] + row["wrong_count"] == count,
                        "Unclassified page",
                    )
    fixtures = report["fixtures"]
    demand(
        fixtures["benchmark_sha256"] == digest(SYNTHETIC)
        and fixtures["checker_sha256"] == digest(BOXES)
        and fixtures["detector_sha256"] == digest(PARSE),
        "Changed fixture path",
    )
    for kind, n in (("fixed", 63), ("noisy", 48), ("phone", 36), ("extra", 48)):
        group = fixtures["groups"][kind]
        demand(group["pages"] == n and group["rows"] == 3 * n, "Incomplete fixture set")
        demand(
            group.get("matched", 0) + group.get("wrong", 0) + group.get("declined", 0)
            == n,
            "Unclassified fixture",
        )
        demand(0 < group["measured"] <= group["matched"], "Missing word boxes")
    published = json.dumps(report)
    for private in (
        "pixels",
        "audio",
        "rows_list",
        "transcript",
        "image",
        "path",
        "bounds",
        "photo_path",
        "query",
    ):
        demand('"' + private + '":' not in published, "Unexpected input data")


def collect():
    return {
        name: json.loads((CACHE / f"paper-{name}.json").read_text("utf-8-sig"))
        for name in (*SETS, "fixtures")
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--collect", action="store_true")
    args = parser.parse_args()
    data = collect() if args.collect else json.loads(OUT.read_text("utf-8"))
    verify(data)
    if args.collect:
        OUT.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    groups = data["validation"]["groups"]
    good = sum(groups[k]["complete"] for k in PLAIN)
    total = sum(groups[k]["pages"] for k in PLAIN)
    manual = sum(groups[k]["manual"] for k in PLAIN)
    away = sum(groups[k]["false_automatic"] for k in COUNTERS)
    checked = sum(groups[k]["measured_words"] for k in PLAIN)
    print(
        f"Validation {good}/{total} complete, {manual} manual. {away} false automatic choices. {checked} measured words."
    )
