"""Would a second voice detector make retries of very soft words reliable?

Offline-only follow-up to speech-quiet-retry.json. Same inputs and ViRead
worker, same 60 Hz timing. The detector never sees the prompt or transcript.
Compute the intersection with LOW_VOLUME replays, with no new app permission.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from importlib.metadata import version
import json
from pathlib import Path
import subprocess

import benchmark_viread_quiet_retry as quiet
import numpy as np
from viread_noise import compare_activity as vad, compare_earshot as ear
from viread_noise.corpus import sha

REPORT = quiet.ROOT / "docs/research/viread-reading-lab/speech-quiet-retry.json"
METHODS = ("no_second_gate", "silero_0.5", "silero_0.2", "earshot_0.5", "webrtc_2", "webrtc_3")


def decide(pcm, model, scores):
    if len(scores) != (len(pcm)+ear.FRAME-1)//ear.FRAME or not all(0 <= p <= 1 for p in scores):
        raise ValueError("Bad Earshot frames")
    p = np.array(list(model.probabilities(pcm)))
    if len(p) != (len(pcm)+511)//512 or not ((p >= 0) & (p <= 1)).all():
        raise ValueError("Bad Silero frames")
    return {
        "no_second_gate": True,
        **{f"silero_{v}": vad.active90(p >= v, 512, len(pcm)) for v in (0.5, 0.2)},
        "earshot_0.5": vad.active90(np.asarray(scores) >= 0.5, ear.FRAME, len(pcm)),
        **{f"webrtc_{m}": vad.active90(vad.webrtc_frames(pcm, m), 320, len(pcm)) for m in (2, 3)},
    }


def combine(inputs, gates):
    """No second gate can add a decode or a word that the ungated run lacked."""
    if (set(gates) != set(METHODS) or not gates["no_second_gate"]
            or gates["silero_0.5"] > gates["silero_0.2"]
            or any(type(v) is not bool for v in gates.values())):
        raise ValueError("Invalid decisions")
    values = Counter()
    for key in ("eligible", "worker", "nonempty", "one_token", "exact", "off_target",
                "playback_exact", "one_of_two"):
        values[key] = inputs.get("low_" + key, 0)
    if (any(type(n) is not int or n not in (0, 1) for n in values.values())
            or not values["eligible"] >= values["worker"] >= values["nonempty"] >= values["one_token"]
            or values["exact"] + values["off_target"] > values["nonempty"]
            or not values["playback_exact"] <= values["one_of_two"] <= values["one_token"]
            or values["exact"] > values["one_token"]):
        raise ValueError("Invalid retry counters")
    return {name: {"detector_active": int(on), **{k: int(on) * v for k, v in values.items()}}
            for name, on in gates.items()}


def validate(groups, original):
    if set(groups) != set(quiet.COUNTS) or set(original) != set(groups):
        raise ValueError("Unexpected input group")
    for group, methods in groups.items():
        if set(methods) != set(METHODS):
            raise ValueError("Missing detector")
        base = methods["no_second_gate"]
        if base["detector_active"] != quiet.COUNTS[group]:
            raise ValueError("Incomplete inputs")
        for name, result in methods.items():
            if (set(result) != set(base) or any(type(v) is not int or not 0 <= v <= base[k]
                                                for k, v in result.items())):
                raise ValueError("The new gate must be a subset")
            if not (result["detector_active"] >= result["eligible"] >= result["worker"]
                    >= result["nonempty"] >= result["one_token"] >= result["exact"]):
                raise ValueError("Incoherent gated result")
            if group.endswith("_target") and result["exact"] + result["off_target"] != result["nonempty"]:
                raise ValueError("Incoherent target counts")
            if name == "no_second_gate" and any(
                v != original[group].get("low_" + k, 0) for k, v in result.items() if k != "detector_active"
            ):
                raise ValueError("Ungated retry baseline changed")


def detector_pass():
    """Finish the small detector runs before starting the larger WASM recognizer."""
    model = vad.Silero()
    batch, all_decisions, runtimes = [], [], set()

    def flush():
        probs = ear.predict([(None, c.pcm) for c in batch], ear.MODEL)
        runtimes.add(probs["node"])
        for case, item in zip(batch, probs["results"], strict=True):
            # Private in-memory identity check, never included in the report.
            key = quiet.sha256(case.pcm.tobytes()).digest()
            all_decisions.append((key, decide(case.pcm, model, item["scores"])))
        batch.clear()

    for case in quiet.cases():
        batch.append(case)
        if len(batch) == 24:
            flush()
    if batch:
        flush()
    if len(runtimes) != 1 or len(all_decisions) != sum(quiet.COUNTS.values()):
        raise ValueError("Incomplete or inconsistent detector pass")
    return all_decisions, runtimes.pop()


def run():
    reference = json.loads(REPORT.read_text("utf-8"))
    if (quiet.hashes() != reference["sources"]["dependencies"] or sha(ear.MODEL) != ear.BINARY_HASH
            or reference["takes"] != sum(quiet.COUNTS.values())):
        raise ValueError("Running code or model differs from the reference")
    for name in quiet.MODELS:
        quiet.model_file(name, quiet.CACHE.parent, False)
    sources = {p.name: sha(p) for p in (Path(__file__), Path(vad.__file__), Path(ear.__file__),
                                          Path(ear.__file__).with_name("earshot-probe.mjs"))}
    decisions, runtime = detector_pass()
    groups, baseline = defaultdict(lambda: defaultdict(Counter)), defaultdict(Counter)
    with subprocess.Popen(
        ["node", "--v8-pool-size=1", "--wasm-num-compilation-tasks=1", str(quiet.JS)],
        cwd=quiet.ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ) as child:
        try:
            handshake = json.loads(child.stdout.readline())
            if handshake.get("protocol") != 1 or handshake.get("node") != runtime:
                raise ValueError("Unexpected Node probe")
            count = 0
            for case, (digest, gates) in zip(quiet.cases(), decisions, strict=True):
                if digest != quiet.sha256(case.pcm.tobytes()).digest():
                    raise ValueError("Detector and ASR stimuli differ")
                child.stdin.write(quiet.packet(case.pcm))
                child.stdin.flush()
                event = json.loads(child.stdout.readline())
                counts = quiet.score(case, event)
                baseline[case.group].update(counts)
                for name, scored in combine(counts, gates).items():
                    groups[case.group][name].update(scored)
                count += 1
                if count % 25 == 0:
                    print("Quiet trials", count, flush=True)
            child.stdin.close()
            if child.wait(timeout=30):
                raise RuntimeError("Worker simulation failed")
        finally:
            if child.poll() is None:
                child.terminate()
    if baseline != reference["groups"] or quiet.hashes() != reference["sources"]["dependencies"]:
        raise ValueError("Replayed counts differ from speech-quiet-retry.json")
    validate(groups, baseline)
    return {
        "scope": "Exploratory gate after an unobserved onset in a simulated short-word retry. "
                 "No microphones, real children, network access, concurrent frame scheduling or scores.",
        "design": {"takes": count, "probe": "90 ms positive frames, reset after 320 ms of negatives",
                   "primary_candidate": "silero_0.5", "others": "exploratory sensitivity checks",
                   "post_gate": "same LOW_VOLUME subset, no gain or trimming, replay worker only if prepared",
                   "detector_active": "all clips before the retry gate. no_second_gate accepts all by definition",
                   "baseline_replayed_exactly": True, "reference": REPORT.name},
        "sources": {"silero": vad.DIGEST, "earshot": ear.BINARY_HASH, "scripts": sources,
                    "node": handshake["node"], "libraries": {
                        k: version(k) for k in ("numpy", "onnxruntime", "webrtcvad-wheels")}},
        "groups": groups,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    report = run()
    args.output.write_text(json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n",
                           encoding="utf-8")
    for key, group in report["groups"].items():
        print(key, dict(group["silero_0.5"]))
