"""Prepare only the optional, local listening lab. Uses Python 3.11+ stdlib.

Run from anywhere with --prepare once. --check verifies all source copies,
licenses, weights and runtime hashes offline. No package install hooks.
"""
from __future__ import annotations

import argparse
import hashlib
from pathlib import Path
import tarfile
import tempfile
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
LAB = ROOT / "frontend/lib/reading-lab"
OUTPUT = ROOT / ".cache/reading-research/lab-assets/noise"
CACHE = ROOT / ".cache/reading-research/noise"
ASR = ROOT / "frontend/public/workers/sherpa-stt-worker.js"
ASR_URL = (
    "https://huggingface.co/csukuangfj2/sherpa-onnx-zipformer-vi-30M-int8-2026-02-09/"
    "resolve/83e140db6d23fbb8480fd5fb868f74ab80e7092c/"
)
SOURCES = [
    LAB / "audio-worker.mjs", LAB / "denoise-core.mjs", LAB / "wiener.mjs",
    LAB / "silero.mjs",
    Path(__file__).with_name("rnnoise-web-core.mjs"),
]
CEVA = "https://huggingface.co/Ceva-IP/DPDFNet/resolve/3b0a4ee55df845f6afd6be7e3253cdf5dbcfe634/"
RAW = "https://raw.githubusercontent.com/"
ORT = RAW + "microsoft/onnxruntime/v1.31.1/"
REGISTRY = "https://registry.npmjs.org/"
SILERO = RAW + "snakers4/silero-vad/63d4a2a7bfce8cd9bb39ed8fa0afcb5236d73e01/"
# No archive paths are used outside the whitelist. Every lookup is by exact SHA.
ARCHIVES = {
    "ort-web.tgz": (
        REGISTRY + "onnxruntime-web/-/onnxruntime-web-1.31.1.tgz",
        "bdccdb9fbb9ab537247c0c734e9b1d2b1b338b4f2a09faa58f0dc1cfa27c312c", {
            "dist/ort.wasm.min.mjs": ("ort.wasm.min.mjs", "c21d9c326d453a4a61398270c804d5979e118540597cb0c07f7b3d64e6098234"),
            "dist/ort-wasm-simd-threaded.mjs": ("ort-wasm-simd-threaded.mjs", "30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3"),
            "dist/ort-wasm-simd-threaded.wasm": ("ort-wasm-simd-threaded.wasm", "4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d"),
        }),
    "gtcrn-web/source.tgz": (
        REGISTRY + "@sapphi-red/gtcrn-wasm/-/gtcrn-wasm-0.0.3.tgz",
        "d0dd19d7494d687834657a8d16914849fc38bf6863532c9213d24642470ff7f2", {
            "dist/index.js": ("gtcrn.mjs", "472878b0fb37c4b7baa2dd8ea11355f4febc1fa0d96bb7a49e1774207edf2f3a"),
            "dist/gtcrn.wasm": ("gtcrn.wasm", "01a5286ddaa1ce6d0dd5510bd9241f3bf0cc727a05d5767ae6881d85d9983719"),
            "LICENSE": ("gtcrn-wasm-LICENSE.txt", "ada7bc11ad5af42b0aab8d2e0ea7b028de3a9cd230a97f20bf57c90280a86a89"),
        }),
    "rnnoise-web/source.tgz": (
        REGISTRY + "@shiguredo/rnnoise-wasm/-/rnnoise-wasm-2025.1.5.tgz",
        "8e0690aee3f83fd80f45fbe69a5a243808f7a5bd42e0e28501f34dbe14700bb1", {
            "dist/rnnoise.js": ("rnnoise.mjs", "e6958293a0118bf9860cb2753332f7562531cc987c914552c426cd7d7180a63e"),
            "LICENSE": ("shiguredo-LICENSE.txt", "a6cba85bc92e0cff7a450b1d873c0eaa2e9fc96bf472df0247a26bec77bf3ff9"),
        }),
}
FILES = {
    "silero_vad_16k_op15.onnx": (SILERO + "src/silero_vad/data/silero_vad_16k_op15.onnx", "59892301a48e373121ff29ef512598b4e5ff7ebba1a461e05d490fb3c21b354b", CACHE / "silero_vad_16k_op15.onnx"),
    "silero-LICENSE.txt": (SILERO + "LICENSE", "2e63e9a38b6e8fc0c7bc37ce174caca1862870856c6daf5697cfb785e925520b", CACHE / "silero-LICENSE"),
    "dpdfnet2.onnx": (CEVA + "onnx/dpdfnet2.onnx", "ce35d6025fc71df0ef10d1540e1b7916837bbfe5f6896deb744508d2cad487a9", CACHE.parent / "dpdfnet2.onnx"),
    "dpdf-LICENSE.txt": (RAW + "ceva-ip/DPDFNet/main/LICENSE", "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4", CACHE / "dpdf-LICENSE"),
    "gtcrn-LICENSE.txt": (RAW + "Xiaobin-Rong/gtcrn/main/LICENSE", "c467165e5860b4a7494ef4a6e2788e4115d95b5b8989bb5f86287089adddf794", CACHE / "gtcrn-LICENSE"),
    "ort-LICENSE.txt": (ORT + "LICENSE", "2f07c72751aed99790b8a4869cf2311df85a860b22ded05fa22803587a48922c", CACHE / "ort-LICENSE"),
    "ort-ThirdPartyNotices.txt": (ORT + "ThirdPartyNotices.txt", "143764b952fdb1a7c69ce653bfba74a7744d6a8a573bfb73e235fba356c83de3", CACHE / "ort-ThirdPartyNotices"),
    "rnnoise-COPYING.txt": (RAW + "xiph/rnnoise/70f1d256acd4b34a572f999a05c87bf00b67730d/COPYING", "45d37ca1cdb278c088e1aa85e0e65ca3a534ed86a28dcc96ca16810248a61d35", CACHE / "rnnoise-web/COPYING"),
}
for weight, expected in {
    "encoder.int8.onnx": "8ef5286dd427eb108055c2ddc1982aa31e544706072d5ea228729292dacade68",
    "decoder.onnx": "cf2aa385b82c9d5d40cd29c3188af52d0249b3b78f0d4b7eb84ad502d50c7e7f",
    "joiner.int8.onnx": "7311d2e17b810ecea515d79c71cc4668af8759256a06fa01d27047772320c821",
    "tokens.txt": "ca8171f8bbd516c050b627582f2125c8f5f1f6ed967ab41b0fa9aae2cf61b492",
}.items():
    FILES[weight] = (ASR_URL + weight, expected, CACHE.parent / weight)


def lab_asr():
    """Reuse ViRead's real decoder. Replace only the source of the public assets.

    Skip IndexedDB to keep this demo independent of the signed-in reading flow.
    A change to the worker requires rechecking the scientific protocol.
    """
    # The current worker adds opt-in karaoke timestamps. Lab requests never
    # set includeTokenTimings, and retain the same waveform and decoder.
    if digest(ASR) != "fa714e70724c3e40b464c4afc5ab8bd6126492ee958fe5b1d122a57a3f2f8baf":
        raise ValueError("Review the changed ASR worker before using it in the lab")
    code = ASR.read_text("utf-8")
    begin = code.index("const HF_BASE_URL =")
    end = code.index("const SAMPLE_RATE =", begin)
    code = code[:begin] + 'const HF_BASE_URL = "/reading-lab-assets/noise";\n' + code[end:]
    code = code.replace("ensureWasmModule(), openModelsDb()", "ensureWasmModule(), null")
    code = code.replace('mode: "cors",', 'mode: "same-origin", redirect: "error",')
    if "huggingface.co/" in code or "ensureWasmModule(), null" not in code:
        raise ValueError("Unexpected lab model source")
    return code.encode("utf-8")


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def valid(path, expected):
    return path.is_file() and digest(path) == expected


def atomic_write(target, data, expected):
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f"Checksum mismatch: {target.name}")
    if not valid(target, expected):
        target.parent.mkdir(exist_ok=True, parents=True)
        with tempfile.TemporaryDirectory(dir=target.parent) as folder:
            staging = Path(folder) / "asset"
            staging.write_bytes(data)
            staging.replace(target)


def fetch(url, expected, path):
    if not valid(path, expected):
        with urllib.request.urlopen(url, timeout=120) as response:
            data = response.read(36_000_000)
        atomic_write(path, data, expected)
    return path


def provision():
    for archive, (url, expected, members) in ARCHIVES.items():
        if all(valid(OUTPUT / name, h) for name, h in members.values()):
            continue
        with tarfile.open(fetch(url, expected, CACHE / archive), mode="r|gz") as tar:
            for item in tar:
                if not item.name.startswith("package/") or not item.isfile():
                    continue
                entry = members.get(item.name.removeprefix("package/"))
                if entry is not None and item.size < 16_000_000:
                    atomic_write(OUTPUT / entry[0], tar.extractfile(item).read(), entry[1])
    for name, (url, expected, cached) in FILES.items():
        if not valid(OUTPUT / name, expected):
            atomic_write(OUTPUT / name, fetch(url, expected, cached).read_bytes(), expected)
    for path in SOURCES:
        atomic_write(OUTPUT / path.name, path.read_bytes(), digest(path))
    worker = lab_asr()
    atomic_write(OUTPUT / "demo-transcribe.js", worker, hashlib.sha256(worker).hexdigest())


def check():
    required = {name: h for _, _, members in ARCHIVES.values() for name, h in members.values()}
    required.update({name: entry[1] for name, entry in FILES.items()})
    required.update({path.name: digest(path) for path in SOURCES})
    required["demo-transcribe.js"] = hashlib.sha256(lab_asr()).hexdigest()
    stale = [name for name, h in required.items() if not valid(OUTPUT / name, h)]
    if stale:
        raise RuntimeError("Run --prepare. Missing or outdated: " + ", ".join(stale))
    print(f"Verified {len(required)} local assets in {OUTPUT}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--prepare", action="store_true")
    group.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if args.prepare:
        provision()
    check()
