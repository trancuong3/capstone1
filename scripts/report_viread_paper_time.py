"""Verify paired page requests and first/repeated read timings, without a browser."""

from __future__ import annotations

import json
from itertools import product
from pathlib import Path
from statistics import median

REPORT = (
    Path(__file__).resolve().parents[1]
    / "docs/research/viread-reading-lab/paper-time.json"
)
PROJECTS = ("desktop", "mobile")
DRAWING = ("upright-full-page", "visible-strips")
CONDITIONS = ((1, 0), (1, 550), (4, 550))


def require(ok: bool, label: str) -> None:
    if not ok:
        raise ValueError(label)


def verify(data: dict) -> list[str]:
    require(data["units"] == "ms", "Expected milliseconds")
    pending = set(product(DRAWING, PROJECTS, CONDITIONS))
    table = []
    for series in data["photo"]:
        key = (
            series["drawing"],
            series["project"],
            (series["rate"], series["pickerMs"]),
        )
        require(key in pending, "Unexpected or repeated condition")
        pending.remove(key)
        require(
            (series["width"], series["height"], series["bytes"])
            == (2520, 2700, 316645),
            "Different photo fixture",
        )
        runs = series["timings"]
        require(
            [r["cold"] for r in runs] == [True, False, False] * 5, "Incomplete visit"
        )
        require(
            all(0 < r["feedback"] <= r["visible"] <= 15000 for r in runs),
            "Invalid render order",
        )
        medians = {
            group: {
                field: median(r[field] for r in runs if r["cold"] is first)
                for field in ("feedback", "visible")
            }
            for group, first in (("first", True), ("later", False))
        }
        require(series["medians"] == medians, f"Invalid median in {key}")
        table.append(
            f"{key[0]:>18} {key[1]:>7} {key[2][0]}x picker={key[2][1]:3} "
            f"dialog={medians['first']['feedback']} first={medians['first']['visible']} "
            f"later={medians['later']['visible']}"
        )
    require(not pending, "Missing conditions")
    required = set(PROJECTS)
    for turn in data["short_page"]:
        required.remove(turn["project"])
        require(
            (turn["delayMs"], turn["readingMs"]) == (450, 750),
            "Different API or dwell time",
        )
        require(turn["requests"] == [8, 8], "Missing or extra page request")
        runs = turn["results"]
        require(
            [r["ahead"] for r in runs] == [False, True, True, False] * 2,
            "Broken request pairing",
        )
        require(all(r["ms"] > 0 for r in runs), "Invalid turn")
        medians = {
            name: median(r["ms"] for r in runs if r["ahead"] is ahead)
            for name, ahead in (("on_demand", False), ("prepared", True))
        }
        require(turn["medians"] == medians, "Invalid page-turn median")
        table.append(f"{turn['project']} next page {medians}")
    require(not required, "Missing page-turn condition")
    return table


if __name__ == "__main__":
    print("\n".join(verify(json.loads(REPORT.read_text(encoding="utf8")))))
