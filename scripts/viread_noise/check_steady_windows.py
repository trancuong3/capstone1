"""Check the optional filter on actual final windows and re-check clean control transcripts.

Only aggregate counts are emitted. The replay host compares each transfer
with its original byte for byte before the worker processes it.
"""

from __future__ import annotations

import argparse
import base64
import json
import subprocess
import sys
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from benchmark_viread_regions import STORE, catalog, clip, mono
from benchmark_viread_steady_hum import SOURCE, cases
from viread_noise.replay_boundaries import JS, WORKER, sha, stimuli


def examples():
    for name in ("development", "validation"):
        for _, _, _, samples, _ in stimuli(name):
            yield name, samples
    for _, _, _, samples, _, _ in cases("dev"):
        yield "added_hum", samples
    items, _ = catalog()
    manifest = json.loads((STORE / "audio-integrity.json").read_text("ascii"))
    if manifest != [sha(clip(item)) for item in items]:
        raise ValueError("ViMD integrity mismatch")
    for item in items:
        yield "ViMD", mono(clip(item))


def independent_originals():
    # A clip can keep the same edit count even when a different word changes.
    # Compare actual decoder strings in memory. Never print or save them.
    from viread_noise.replay_steady_hum import decoder, reserve_controls

    totals = Counter()
    with decoder(False) as (_, simulate):
        for _, group, _, samples, ref in reserve_controls():
            if group != "clean":
                continue
            pair = simulate(samples, ref, ["original", "hum"])
            a, b = pair["original"], pair["hum"]
            if a["finals"] != b["finals"]:
                raise ValueError("Different original capture windows")
            totals.update(
                clips=1,
                finals=a["finals"],
                changed=b["filtered"],
                distinct_text=int(a["transcript"] != b["transcript"]),
                distinct_before_join=int(a["before_join"] != b["before_join"]),
            )
    return dict(totals)


def measure():
    totals = defaultdict(Counter)
    with subprocess.Popen(
        ["node", str(JS), "--boundaries"],
        cwd=ROOT / "frontend",
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        encoding="ascii",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ) as process:

        def send(data):
            process.stdin.write(json.dumps(data) + "\n")
            process.stdin.flush()

        def receive():
            return json.loads(process.stdout.readline())

        try:
            if receive() != {"kind": "ready", "worker": sha(WORKER)}:
                raise ValueError("Unexpected speech worker")
            for group, audio in examples():
                send(
                    {
                        "kind": "clip",
                        "ref": [],
                        "trials": ["hum"],
                        "interims": False,
                        "audio": base64.b64encode(
                            np.asarray(audio, dtype="<f4")
                        ).decode("ascii"),
                    }
                )
                while (reply := receive())["kind"] == "decode":
                    send({"text": ""})  # Only the input buffers are under test.
                if reply["kind"] != "segments":
                    raise ValueError("Missing window counts")
                row = reply["result"]["hum"]
                if row["calls"] or row["finals"] != len(row["copy_ms"]):
                    raise ValueError("Unexpected final window")
                totals[group].update(
                    clips=1, finals=row["finals"], changed=row["filtered"]
                )
            send({"kind": "done"})
            if process.wait(timeout=30):
                raise RuntimeError("Replay failed")
        finally:
            if process.poll() is None:
                process.terminate()
    return {
        "source_sha256": sha(SOURCE),
        "replay_sha256": sha(JS),
        "groups": dict(totals),
        "independent_originals": independent_originals(),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    options = parser.parse_args()
    report = json.dumps(measure(), indent=2)
    print(report)
    if options.output:
        options.output.write_text(report + "\n", encoding="utf-8")
