"""Paired replay of the real local segmenter with and without preview throttling.

Requires the regular noise comparison environment, assets, and Node. Test-only
offline replay, disclosure of aggregate counts only. No device access. No
recording, text or per-speaker information is written to disk or to the log.
"""
from __future__ import annotations

import argparse
import base64
from collections import Counter, defaultdict
import json
from pathlib import Path
import subprocess
import sys

import numpy as np
import sherpa_onnx

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from benchmark_viread_speech import model_file, tokens  # noqa: E402
from compare_viread_denoisers import WORKER, count_errors, decode, mix  # noqa: E402
from viread_noise.check_negatives import at_level, controls  # noqa: E402
from viread_noise.corpus import CACHE, WAV_HASH, demand, read_fleurs, sha  # noqa: E402
from viread_noise.engines import make_recognizer  # noqa: E402

JS = ROOT / "frontend/scripts/replay-reading-previews.mjs"


def inputs():
    for group, _, x, ref in controls():
        if group != "no_target":
            yield group, x, ref
    rooms = {name: demand(name) for name in WAV_HASH}
    for room in rooms.values():
        for i in range(8):
            j = len(room) // 3 + i * 10 * 16000
            x = room[j:j + 32000]
            yield "ambient", at_level(x - x.mean(), 0.012), []
    for i, (filename, ref, x) in enumerate(read_fleurs("test", 12)):
        for k, name in enumerate(("clean", *rooms)):
            snr = None if name == "clean" else (0 if (i + k) % 2 else 10)
            noisy = mix(x, rooms.get(name), snr, f"test/{filename}/{name}", "test")
            yield ("clean" if k == 0 else f"fleurs_{snr}dB"), noisy, tokens(ref)


def run(smoke=False):
    models = {
        False: make_recognizer(),
        True: sherpa_onnx.OfflineRecognizer.from_transducer(
            encoder=model_file("encoder.int8.onnx", CACHE.parent, False),
            decoder=model_file("decoder.onnx", CACHE.parent, False),
            joiner=model_file("joiner.int8.onnx", CACHE.parent, False),
            tokens=model_file("tokens.txt", CACHE.parent, False),
            num_threads=1, sample_rate=16000, feature_dim=80,
            decoding_method="greedy_search", provider="cpu", blank_penalty=0,
        ),
    }
    data = defaultdict(Counter)
    count = 0
    with subprocess.Popen(
        ["node", str(JS)], cwd=ROOT / "frontend", stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, encoding="utf-8",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ) as child:
        def write(message):
            child.stdin.write(json.dumps(message) + "\n")
            child.stdin.flush()

        def read():
            line = child.stdout.readline()
            if not line:
                raise RuntimeError("Capture simulation stopped")
            return json.loads(line)

        try:
            if read() != {"kind": "ready", "worker": sha(WORKER)}:
                raise ValueError("Changed worker")
            for index, (category, x, ref) in enumerate(inputs()):
                if smoke and index not in (0, 1, 5, 10, 21, 27, 67, 68):
                    continue
                write({"kind": "clip", "ref": ref, "audio":
                       base64.b64encode(np.asarray(x, dtype="<f4").tobytes()).decode("ascii")})
                while (res := read())["kind"] == "decode":
                    pcm = np.frombuffer(base64.b64decode(res["pcm"], validate=True), dtype="<f4")
                    if not 0 < len(pcm) <= 16000 * 6:
                        raise ValueError("Bad decoder window")
                    write({"text": " ".join(decode(models[res["interim"]], pcm))})
                if res["kind"] != "result" or not res["firstEqual"]:
                    raise ValueError("The first preview changed")
                before, after = res["result"]
                if before["finals"] != after["finals"]:
                    raise ValueError("Lost a segment")
                first_before, first_after = before["first_nonempty"], after["first_nonempty"]
                if smoke:
                    print(category, before["calls"], after["calls"], first_before, first_after, flush=True)
                for group in (category, "all"):
                    c = data[group]
                    c["clips"] += 1
                    c["final_segments"] += before["finals"]
                    c["reference_tokens"] += len(ref)
                    c["changed_reconciled_text"] += int(before["transcript"] != after["transcript"])
                    c["changed_first_nonempty"] += int(before["first_nonempty"] != after["first_nonempty"])
                    c["lost_nonempty_preview"] += int(first_before is not None and first_after is None)
                    c["gained_nonempty_preview"] += int(first_before is None and first_after is not None)
                    if first_before is not None and first_after is not None:
                        delta = (first_after - first_before) / 16
                        c["later_first_nonempty"] += int(delta > 0)
                        c["earlier_first_nonempty"] += int(delta < 0)
                        c["largest_extra_wait_ms"] = max(c["largest_extra_wait_ms"], delta)
                    for name, result in (("before", before), ("after", after)):
                        c[name + "_previews"] += result["calls"]
                        c[name + "_preview_samples"] += result["samples"]
                        hyp = tokens(result["transcript"])
                        c[name + "_nonempty"] += int(bool(hyp))
                        if ref:
                            errors = count_errors(ref, hyp)
                            for key in ("errors", "del", "tone_only_sub"):
                                c[name + "_" + key] += errors[key]
                count += 1
                if count % 8 == 0:
                    print("Paired clips checked", count, flush=True)
            write({"kind": "done"})
            if child.wait(timeout=30):
                raise RuntimeError("Simulator failed")
        finally:
            if child.poll() is None:
                child.terminate()
    if count != (8 if smoke else 139):
        raise ValueError("Unexpected number of paired clips")
    return {
        "scope": "Exploratory. 20 ms capture frames, WASM client with local native CPU decoding. "
                 "No parallel pending work: tests scheduling opportunities, not elapsed time.",
        "worker": sha(WORKER), "sample_rate": 16000, "sherpa_onnx": sherpa_onnx.__version__,
        "checks": "All first preview dispatch positions, final sample hashes, voiced lengths, "
                  "endpoints and raw final transcripts must match or this program stops.",
        "counts": dict(sorted(data.items())),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--smoke", action="store_true")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    report = run(args.smoke)
    print(report["counts"]["all"])
    if args.output and not args.smoke:
        args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
