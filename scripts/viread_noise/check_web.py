"""Offline parity check for the real lab worker against the pinned CPU filters."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import subprocess
import sys

import numpy as np
import soundfile as sf
from scipy import signal

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from benchmark_viread_speech import teacher_clips  # noqa: E402
from compare_viread_denoisers import variants  # noqa: E402
from viread_noise.engines import make_engine  # noqa: E402
from viread_noise.prepare_web import CACHE, check  # noqa: E402

FOLDER = CACHE / "ui-parity"


def fixtures():
    clips = teacher_clips()
    x = clips[0][-1][3800:35813]
    y = clips[-1][-1][5000:37013]
    t = np.arange(len(y)) / 16000
    rng = np.random.default_rng(331)
    z = y + 0.025 * np.sin(2 * np.pi * 50 * t) + 0.025 * rng.standard_normal(t.size)
    short, rate = sf.read(ROOT / "frontend/public/audio/word-samples/thuc-sac.wav",
                          dtype="float32", always_2d=True)
    short = signal.resample_poly(short.mean(axis=1), 16000, rate)
    # Deliberately end inside the loudest 30 ms, rather than leaving trailing silence.
    end = np.argmax(np.convolve(x * x, np.ones(480), mode="valid")) + 480
    cut = np.concatenate((x[:end], np.zeros(3900), x[:end]))
    return {k: np.asarray(v, dtype="<f4") for k, v in
            {"preview": x, "hiss": z, "isolated": short, "tail": cut}.items()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    methods = ["gtcrn", "rnnoise", "dpdfnet2", "wiener", "silero"]
    parser.add_argument("--engine", nargs="+", choices=methods, default=methods)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--quick", action="store_true")
    args = parser.parse_args()
    check()
    FOLDER.mkdir(exist_ok=True)
    cases = fixtures()
    if args.quick:
        cases = {"hiss": cases["hiss"]}
    for key, x in cases.items():
        x.tofile(FOLDER / f"{key}.f32")
    (FOLDER / "cases.json").write_text(
        json.dumps([{"id": name, "engines": args.engine} for name in cases]), encoding="utf-8")
    subprocess.run(["node", str(Path(__file__).with_suffix(".mjs"))], check=True, timeout=360)
    results = []
    ok = True
    for name in args.engine:
        if name == "silero":
            from viread_noise.compare_activity import Silero
            probe = Silero()
            for key, x in cases.items():
                measured = json.loads((FOLDER / f"{key}-silero.json").read_text("utf-8"))
                ref = np.array(list(probe.probabilities(x)))
                web = np.array(measured["probabilities"])
                if web.shape != ref.shape or not np.isfinite(web).all():
                    raise ValueError("Malformed Silero probabilities")
                error = float(np.max(np.abs(web - ref)))
                changes = int(np.count_nonzero((web >= 0.5) != (ref >= 0.5)))
                ok &= error < 0.001 and changes == 0
                results.append({"source": key, "engine": name, "samples": int(x.size),
                                "init_ms": round(measured["loadMs"], 2),
                                "process_ms": round(measured["processMs"], 2),
                                "frames": len(ref), "max_abs_error": round(error, 8),
                                "changed_decisions": changes})
                print("Silero", key, "max absolute error", error, "decisions changed", changes)
            continue
        engine = make_engine(name)
        for key, x in cases.items():
            label = key + "-" + name
            native = engine(x)
            if name == "wiener":
                mixed = native
            else:
                mixed = dict(variants(native, x, True))["mix25" if name == "dpdfnet2" else "mix50"]
            stats = json.loads((FOLDER / f"{label}.json").read_text("utf-8"))
            row = {"source": key, "engine": name, "samples": int(x.size),
                   "init_ms": round(stats["loadMs"], 2), "process_ms": round(stats["filterMs"], 2)}
            for variant, ref in (("filtered", native), ("mixed", mixed)):
                web = np.fromfile(FOLDER / f"{label}-{variant}.f32", dtype="<f4")
                if web.shape != ref.shape or not np.isfinite(web).all():
                    raise ValueError(f"Malformed worker result for {label}")
                lag = int(np.argmax(signal.correlate(web, ref, method="fft"))) - len(ref) + 1
                corr = float(np.corrcoef(web, ref)[0, 1])
                rel = float(np.linalg.norm(web - ref) / max(1e-10, np.linalg.norm(ref)))
                row[variant] = {"lag_samples": lag, "correlation": round(corr, 7),
                                "relative_l2": round(rel, 7)}
                ok &= lag == 0 and corr > 0.99 and rel < 0.15
                if key == "tail":
                    end_corr = float(np.corrcoef(web[-480:], ref[-480:])[0, 1])
                    row[variant]["last_30ms_correlation"] = round(end_corr, 7)
                    ok &= end_corr > 0.97
            print(label, row["filtered"], flush=True)
            results.append(row)
    if not ok:
        raise RuntimeError("Waveform parity guard failed. Inspect timing, state, padding and scaling.")
    if args.output:
        args.output.write_text(json.dumps({"rate": 16000, "offline_chromium": True, "cases": results},
                                          indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
