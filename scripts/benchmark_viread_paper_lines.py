"""Evaluate local paper line guides on existing synthetic OCR fixtures only."""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import subprocess
import sys
from collections import Counter
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
DETECTOR = ROOT / "frontend/lib/reading/paper-lines.ts"
CHECKER = ROOT / "frontend/tests/reading-lab/paper-boxes.mjs"
sys.path.insert(0, str(ROOT / "backend/scripts"))
from ocr_reading_benchmark import configure, extra_pages, simulated_photos

configure()
from ocr_color_benchmark import load_fixtures


def batches():
    for key, group in [
        ("extra", extra_pages()),
        ("noisy", extra_pages(noise=True)),
        ("phone", simulated_photos()),
        ("fixed", load_fixtures()),
    ]:
        for p in group:
            im = cv2.imdecode(
                np.frombuffer(p["_png"], dtype=np.uint8), cv2.IMREAD_COLOR
            )
            h, w = im.shape[:2]
            scale = min(1, 1024 / max(w, h))
            dst = cv2.resize(
                im, (round(w * scale), round(h * scale)), interpolation=cv2.INTER_AREA
            )
            data = cv2.cvtColor(dst, cv2.COLOR_BGR2RGBA)
            lines = p["expected_text"].strip().splitlines()
            words = p.get("word_boxes_px") or []
            bounds = []
            if len(words) == sum(len(line.split()) for line in lines):
                start = 0
                for row in lines:
                    end = start + len(row.split())
                    bounds.append(
                        [
                            [coord * scale for coord in word["box"]]
                            for word in words[start:end]
                        ]
                    )
                    start = end
            yield (
                key,
                {
                    "width": data.shape[1],
                    "height": data.shape[0],
                    "pixels": base64.b64encode(data).decode("ascii"),
                    "rows": len(lines),
                    "bounds": bounds,
                },
            )


def digest(path):
    return hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def measure():
    groups = {}
    with subprocess.Popen(
        ["node", "--experimental-strip-types", str(CHECKER)],
        cwd=ROOT,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        encoding="ascii",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ) as sim:
        try:
            for group, payload in batches():
                sim.stdin.write(json.dumps(payload) + "\n")
                sim.stdin.flush()
                groups.setdefault(group, Counter()).update(
                    json.loads(sim.stdout.readline())
                )
            sim.stdin.close()
            if sim.wait(timeout=20):
                raise RuntimeError("Paper guide checker exited with a failure")
        finally:
            if sim.poll() is None:
                sim.terminate()
    return {
        "groups": groups,
        "opencv": cv2.__version__,
        "detector_sha256": digest(DETECTOR),
        "checker_sha256": digest(CHECKER),
        "benchmark_sha256": digest(Path(__file__)),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    text = json.dumps(measure(), indent=2)
    print(text)
    if args.output:
        args.output.write_text(text + "\n", encoding="utf-8")
