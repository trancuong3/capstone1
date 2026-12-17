"""Versioned FLEURS Vietnamese and one 16 kHz channel per DEMAND environment.

Only the explicit prepare step touches the network. Do not distribute raw clips,
local caches or mixes with results. See GIONG_DOC_VA_TIENG_ON.md for sources.
"""
from __future__ import annotations

import csv
import hashlib
import io
import tarfile
import tempfile
import time
import urllib.request as http
import zipfile
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / ".cache/reading-research/noise"
FLEURS_REV = "70bb2e84b976b7e960aa89f1c648e09c59f894dd"
FLEURS = {
    "dev.tar.gz": "8821a394c99069409b3ce7bb5cd14b10b709f2ee2fea16f42b4701e1cc9ef673",
    "test.tar.gz": "b359261216ef14b8eea159abce794e270c2a0be903218cf1e1e8f7c7c1565b5c",
    "dev.tsv": "c9bc17cede9765b1c75cb7a608f7066cb6bb6f8245cc75d721a5217a5dffb414",
    "test.tsv": "eb744c2be5f677b49c35527d428a4f647294bd0f67abd790c296e91efaaffb93",
}
# DOI 10.5281/zenodo.1227121, channel 01 only. ZIP header CRC is verified
# automatically and the uncompressed audio is independently pinned below.
ZIP_BYTES = {
    "PCAFETER": 107431494, "DKITCHEN": 110501049, "OHALLWAY": 77941854,
    "STRAFFIC": 118572691, "NRIVER": 98689565,
}
WAV_HASH = {
    "PCAFETER": "854dd0e5ef334a66abdd02d6d2b3e9d01b685df033d0acd1cd06e471c062550b",
    "DKITCHEN": "94eda18f9461348d1d070ca69d001e7fa9e51604731509026b4905d2e321561d",
    "OHALLWAY": "bf0252101b88e3e9d1d16a93d8d266d053f202be6f25eb46c5949687ee855822",
    "STRAFFIC": "8fa49dcf3996af655a3ecef8d06f0d9ef217c35410e3adce3d461da797987dbb",
    "NRIVER": "5ebb169c264b60337b0d8366aee9ad93adab3689049f236108282a652f40bd6d",
}


def sha(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def get_range(url, start, end):
    request = http.Request(url, headers={"Range": f"bytes={start}-{end}", "Accept-Encoding": "identity"})
    for attempt in range(3):
        try:
            with http.urlopen(request, timeout=80) as response:
                if response.status != 206 or not response.headers.get("Content-Range", "").startswith(
                    f"bytes {start}-{end}/"
                ):
                    raise ValueError(f"Expected archive range {start}-{end}")
                data = response.read(end - start + 2)
            if len(data) != end + 1 - start:
                raise ValueError("Unexpected byte count")
            return data
        except OSError:
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)


def fetch_demand(name: str, cache: Path = CACHE) -> None:
    target = cache / f"{name}.wav"
    if target.exists() and sha(target) == WAV_HASH.get(name):
        return
    size = ZIP_BYTES[name]
    url = f"https://zenodo.org/records/1227121/files/{name}_16k.zip?download=1"
    # Fetch just the ZIP directory and the compressed entry, never extract paths.
    tail_size = 16384
    tail = get_range(url, size-tail_size, size-1)
    with tempfile.TemporaryFile(dir=cache) as archive:
        archive.seek(size-tail_size)
        archive.write(tail)
        with zipfile.ZipFile(archive) as z:
            entry = next(row for row in z.infolist() if row.filename.lower().endswith("/ch01.wav"))
            if not (0 < entry.file_size < 16_000_000 and 0 < entry.compress_size < 16_000_000):
                raise ValueError("Invalid audio archive size")
            start = entry.header_offset
            end = min(size-1, start + 4096 + entry.compress_size)
            data = get_range(url, start, end)
            archive.seek(start)
            archive.write(data)
            frame = z.read(entry)
    actual = hashlib.sha256(frame).hexdigest()
    if actual != WAV_HASH[name]:
        raise ValueError(f"Unexpected SHA-256 for {name}")
    target.write_bytes(frame)
    print(name, len(frame), actual, flush=True)


def prepare_fleurs(cache: Path = CACHE):
    cache.mkdir(parents=True, exist_ok=True)
    for name, digest in FLEURS.items():
        dest = cache / name
        if dest.is_file() and sha(dest) == digest:
            continue
        rel = ("audio/" if name.endswith(".gz") else "") + name
        url = f"https://huggingface.co/datasets/google/fleurs/resolve/{FLEURS_REV}/data/vi_vn/{rel}"
        with tempfile.TemporaryDirectory(dir=cache) as folder:
            tmp = Path(folder) / name
            with http.urlopen(url, timeout=120) as response, tmp.open("wb") as f:
                while chunk := response.read(1024 * 1024):
                    f.write(chunk)
                    if f.tell() > 550_000_000:
                        raise ValueError("Download too large")
            if sha(tmp) != digest:
                raise ValueError(f"Unexpected FLEURS digest for {name}")
            tmp.replace(dest)


def read_fleurs(split: str, count: int, cache: Path = CACHE, *, append_long: bool = False):
    """One rendition per unique prompt, never filter by engine performance."""
    if split not in {"dev", "test"}:
        raise ValueError("Expected dev/test")
    manifest = cache / (split + ".tsv")
    archive = cache / (split + ".tar.gz")
    if sha(manifest) != FLEURS[manifest.name] or sha(archive) != FLEURS[archive.name]:
        raise ValueError("FLEURS checksum mismatch, run --prepare")
    with manifest.open(encoding="utf-8") as f:
        rows = list(csv.reader(f, delimiter="\t", quoting=csv.QUOTE_NONE))
    # Preserve the original ordering and IDs. The extra evaluation extends the
    # tail only, skipping every prompt already represented by a shorter reading.
    maximum = 15 if append_long else 10.5
    rows = [r for r in rows if 2 <= int(r[5]) / 16000 <= maximum and not any(c.isnumeric() for c in r[3])]
    chosen = {}

    def order(row):
        return int(row[5]) > 168000, hashlib.sha256(("viread1/" + row[1]).encode()).digest()

    for row in sorted(rows, key=order):
        chosen.setdefault(row[0], row)
        if len(chosen) == count:
            break
    if len(chosen) != count:
        raise ValueError("Too few unique reference prompts")
    wanted = {row[1] for row in chosen.values()}
    clips = {}
    with tarfile.open(archive, mode="r|gz") as tar:
        for member in tar:
            key = member.name.split("/")[-1]
            if key not in wanted or not member.isfile():
                continue
            if member.size > 2_000_000:
                raise ValueError("Unexpected audio size")
            audio, sr = sf.read(io.BytesIO(tar.extractfile(member).read()), dtype="float32")
            if sr != 16000 or audio.ndim != 1:
                raise ValueError("Expected 16 kHz mono")
            clips[key] = audio
            if len(clips) == len(wanted):
                break
    return [(row[1], row[3], clips[row[1]]) for row in chosen.values()]


def demand(name, cache: Path = CACHE):
    path = cache / f"{name}.wav"
    if sha(path) != WAV_HASH[name]:
        raise ValueError(f"Unexpected DEMAND digest for {name}")
    samples, sr = sf.read(path, dtype="float32")
    if samples.ndim != 1 or sr != 16000 or not np.isfinite(samples).all():
        raise ValueError("Unexpected DEMAND format")
    return samples


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepare", action="store_true")
    args = parser.parse_args()
    if args.prepare:
        prepare_fleurs()
        for environment in ZIP_BYTES:
            fetch_demand(environment)
    for key in ZIP_BYTES:
        print(key, len(demand(key)) / 16000)
