"""Non-commercial, local ViMD test of ViRead's frozen Zipformer and DPDFNet2.

No training. No access to accounts or microphones. Only --prepare contacts
the original public dataset. See GIONG_VUNG_MIEN.md for attribution, limits
and an isolated installation of PyArrow. Never distribute the private cache.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass
import io
import json
import os
from pathlib import Path
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

for key in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ[key] = "1"

import numpy as np
import soundfile as sf
from scipy.signal import resample_poly

from benchmark_viread_speech import DIGESTS, REVISION, ROOT, tokens
from compare_viread_denoisers import (
    RATE, WORKER, WorkerInput, count_errors, decode, make_engine, make_recognizer,
    sha, variants,
)

STORE = ROOT / ".cache/reading-research/regions"
SOURCE = "nguyendv02/ViMD_Dataset"
PIN = "3a5b30157034e7eadd5c75fae1a820c6f9383398"
HUB = f"https://huggingface.co/datasets/{SOURCE}/resolve/{PIN}/data"
VIEWER = "https://datasets-server.huggingface.co"
# Test shards of this revision, in filename order. Each has two row groups.
SIZES = (
    430095994, 469677893, 418649912, 458252181, 425366117, 404756514, 461551153,
    500765926, 463369845, 449628130, 426638913, 389712319, 478749861, 451834713,
)
REGIONS = ("North", "Central", "South")
# ViMD Table 10 joined to the 14 provinces of Decision 369/QD-TTg (2024).
UPLAND = frozenset({11, 12, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 97, 98})
LIMIT = 3_800_000_000
BLOCK = 12_000_000
SPEAKERS = 3


@dataclass(frozen=True)
class Selection:
    index: int
    shard: int
    group: int
    offset: int
    region: str
    province: int
    reference: str


def select(groups):
    """Fixed before decoding: prefer the smaller group, then local ordinal."""
    candidates = defaultdict(list)
    absolute = 0
    for shard, group, rows in groups:
        for ordinal, row in enumerate(rows):
            province = int(row["province_code"])
            if not row["speakerID"] or not row["text"].strip() or row["region"] not in REGIONS:
                raise ValueError("Missing ViMD label or transcript")
            item = Selection(absolute, shard, group, ordinal, row["region"], province, row["text"])
            candidates[province].append((item, row["speakerID"]))
            absolute += 1
    selected = []
    used = set()
    for province, items in sorted(candidates.items()):
        if len({x.region for x, _ in items}) != 1:
            raise ValueError("Inconsistent region label")
        ordered = sorted(items, key=lambda pair: (-pair[0].group, pair[0].offset, pair[0].shard))
        n = 0
        for item, speaker in ordered:
            if speaker in used:
                continue
            used.add(speaker)
            selected.append(item)
            n += 1
            if n == SPEAKERS:
                break
        if n != SPEAKERS:
            raise ValueError(f"Not enough distinct speakers in province {province}")
    return sorted(selected, key=lambda item: item.index)


def check_design(selected):
    labels = Counter(x.region for x in selected)
    provinces = Counter(x.province for x in selected)
    if (labels != {"North": 75, "Central": 57, "South": 57}
            or len(provinces) != 63 or set(provinces.values()) != {SPEAKERS}
            or len({x.index for x in selected}) != 189
            or {x.province for x in selected if x.region == "North"} & UPLAND != UPLAND):
        raise ValueError("Expected three distinct labels per province, 25/19/19 provinces")


def fetch(url, limit, span=None):
    """Single-request budget with retries counted, including incomplete reads."""
    ledger = STORE / "transfer-bytes.txt"
    transferred = int(ledger.read_text()) if ledger.exists() else 0
    headers = {"Accept-Encoding": "identity"}
    if span:
        headers["Range"] = f"bytes={span[0]}-{span[1]-1}"
    for attempt in range(3):
        if transferred + limit + 1 > LIMIT:
            raise RuntimeError("Regional experiment download budget exhausted")
        try:
            with urlopen(Request(url, headers=headers), timeout=90) as response:
                if span and (response.status != 206 or response.headers.get("Content-Range")
                             != f"bytes {span[0]}-{span[1]-1}/{span[2]}"):
                    raise ValueError("Hub did not return the requested range")
                if int(response.headers.get("Content-Length", 0)) > limit:
                    raise ValueError("Unexpectedly large response")
                data = bytearray()
                while len(data) <= limit:
                    block = response.read(min(1024 * 1024, limit + 1 - len(data)))
                    if not block:
                        break
                    transferred += len(block)
                    data.extend(block)
                if len(data) > limit or (span and len(data) != limit):
                    raise ValueError("Response length mismatch")
                return bytes(data), response.headers.get("X-Revision")
        except (HTTPError, URLError, TimeoutError) as exc:
            if attempt == 2:
                raise RuntimeError(f"Public data unavailable ({type(exc).__name__})") from None
            time.sleep(1 + attempt)
        finally:
            ledger.write_text(str(transferred), encoding="ascii")


def piece(i, start, end):
    if not 0 <= start < end <= SIZES[i] or end - start > BLOCK:
        raise ValueError("Invalid range")
    return fetch(f"{HUB}/test-{i:05d}-of-00014.parquet?download=true",
                 end - start, (start, end, SIZES[i]))[0]


class Metadata(io.RawIOBase):
    """Only Parquet footer and non-audio projections. No full-file fallback."""

    def __init__(self, shard, online):
        self.shard, self.online = shard, online
        self.size, self.pos, self.parts = SIZES[shard], 0, []

    def readable(self):
        return True

    def seekable(self):
        return True

    def seek(self, offset, whence=0):
        self.pos = (0, self.pos, self.size)[whence] + offset
        return self.pos

    def tell(self):
        return self.pos

    def load(self, start, end):
        if end - start > 200_000:
            raise ValueError("Unexpected metadata projection")
        path = STORE / f"meta-{self.shard:02d}-{start}-{end}"
        if not path.exists():
            if not self.online:
                raise FileNotFoundError("Missing private metadata. Use --prepare first.")
            path.write_bytes(piece(self.shard, start, end))
        data = path.read_bytes()
        if len(data) != end - start:
            raise ValueError("Truncated metadata")
        self.parts.append((start, end, data))

    def read(self, n=-1):
        start = self.pos
        end = min(start + n, self.size) if n >= 0 else self.size
        for left, right, data in self.parts:
            if start >= left and end <= right:
                self.pos = end
                return data[start-left:end-left]
        self.load(start, end)
        return self.read(n)


def catalog(online=False):
    import pyarrow.parquet as pq
    groups, locations = [], {}
    for i in range(len(SIZES)):
        source = Metadata(i, online)
        parquet = pq.ParquetFile(source, pre_buffer=False)
        if parquet.num_row_groups != 2 or parquet.metadata.num_rows != (145 if i < 10 else 144):
            raise ValueError("ViMD layout changed")
        for group in range(2):
            rg = parquet.metadata.row_group(group)
            audio = rg.column(7)
            if audio.path_in_schema != "audio.bytes" or audio.compression != "SNAPPY":
                raise ValueError("ViMD encoding changed")
            start, end = audio.dictionary_page_offset, audio.data_page_offset
            source.load(rg.column(0).dictionary_page_offset, start)
            rows = parquet.read_row_group(
                group, columns=["region", "province_code", "speakerID", "text"], use_threads=False
            ).to_pylist()
            groups.append((i, group, rows))
            locations[i, group] = (start, end, audio.total_compressed_size, len(rows))
    items = select(groups)
    check_design(items)
    return items, locations


def clip(item):
    return STORE / f"case-{item.index}.wav"


def save_clip(item, data):
    with sf.SoundFile(io.BytesIO(data)) as wav:
        if wav.format != "WAV" or not 8000 <= wav.samplerate <= 96000 or not 0 < wav.frames <= 120 * wav.samplerate:
            raise ValueError("Unexpected test audio")
    path = clip(item)
    tmp = path.with_suffix(".part")
    tmp.write_bytes(data)
    tmp.replace(path)


def viewer_group(items, n):
    """The official viewer supplies a direct WAV for each small-group row."""
    if all(clip(item).exists() for item in items):
        return
    start = items[0].index - items[0].offset
    url = f"{VIEWER}/rows?dataset=nguyendv02%2FViMD_Dataset&config=default&split=test&offset={start}&length={n}"
    payload, revision = fetch(url, 1_000_000)
    rows = json.loads(payload)["rows"]
    if revision != PIN or len(rows) != n:
        raise ValueError("Unexpected ViMD viewer revision")
    for item in items:
        if clip(item).is_file():
            continue
        record = rows[item.offset]
        row = record["row"]
        audio, = row["audio"]
        source = urlsplit(audio["src"])
        if (record["row_idx"] != item.index or row["text"] != item.reference
                or row["province_code"] != item.province or row["region"] != item.region
                or (source.scheme, source.hostname) != ("https", "datasets-server.huggingface.co")
                or audio["type"] != "audio/wav"):
            raise ValueError("Viewer row does not match the pinned Parquet projection")
        data, _ = fetch(audio["src"], 30_000_000)
        save_clip(item, data)


def varint(data, pos):
    value = 0
    for shift in range(0, 35, 7):
        b = data[pos]
        pos += 1
        value |= (b & 127) << shift
        if b < 128:
            return value, pos
    raise ValueError("Invalid unsigned integer")


def check_index(page, count=100):
    """Validate the compact-Thrift RLE_DICTIONARY layout for this ViMD revision."""
    if count == 100:
        header = bytes.fromhex("150015c80115ce012c15c8011510150615061c3600000000")
        size, levels, width = 100, bytes.fromhex("03000000c80102071b"), 7
    elif count in {44, 45}:
        code = bytes([2 * count])
        header = bytes.fromhex("15001558155c2c15") + code + bytes.fromhex("1510150615061c3600000000")
        size, levels, width = 44, bytes.fromhex("02000000") + code + bytes.fromhex("02060d"), 6
    else:
        raise ValueError("Unknown row group size")
    if not page.startswith(header):
        raise ValueError("Unexpected index page schema")
    import pyarrow as pa
    raw = pa.Codec("snappy").decompress(page[len(header):], size, asbytes=True)
    if not raw.startswith(levels):
        raise ValueError("Unexpected dictionary levels")
    ids = int.from_bytes(raw[len(levels):], "little")
    if any((ids >> (width * i)) & ((1 << width) - 1) != i for i in range(count)):
        raise ValueError("Dictionary and metadata row orders differ")


def dictionary_payload(first, dictionary_bytes, count=100):
    """Validate the pinned, unencrypted PLAIN binary dictionary header."""
    if not first.startswith(b"\x15\x04\x15"):
        raise ValueError("Missing dictionary")
    uncompressed, pos = varint(first, 3)
    if first[pos] != 0x15:
        raise ValueError("Missing dictionary size")
    compressed, pos = varint(first, pos + 1)
    code = bytes.fromhex("c801") if count == 100 else bytes([count * 2])
    suffix = bytes.fromhex("4c15") + code + bytes.fromhex("1500120000")
    if not first.startswith(suffix, pos):
        raise ValueError("Unexpected dictionary")
    pos += len(suffix)
    expected, _ = varint(first, pos)
    if (uncompressed != 2 * expected or expected > 500_000_000
            or compressed != 2 * (dictionary_bytes - pos)):
        raise ValueError("Incorrect dictionary length")
    return first[pos:]


def snappy_prefix(parts):
    """Decode bounded raw Snappy chunks, allowing the caller to stop early.

    PyArrow needs an entire 300+ MB row group. For this scan stop at the last
    selected WAV. Reject nonlocal copies, oversized literals or truncated data.
    This revision's encoder uses 64 KiB-local matches.
    """
    blocks = iter(parts)
    first = next(blocks)
    total, pos = varint(first, 0)
    if not 0 < total <= 500_000_000:
        raise ValueError("Invalid Snappy size")
    pending = first[pos:]
    history = bytearray()
    written = 0
    while True:
        cursor = 0
        n = len(pending)
        previous = len(history)
        while cursor < n:
            tag = pending[cursor]
            kind = tag & 3
            p = cursor + 1
            if not kind:
                length = (tag >> 2) + 1
                if length > 60:
                    width = length - 60
                    if p + width > n:
                        break
                    length = int.from_bytes(pending[p:p+width], "little") + 1
                    p += width
                if length > BLOCK:
                    raise ValueError("Unexpected literal length")
                if p + length > n:
                    break
                history.extend(pending[p:p+length])
                cursor = p + length
            else:
                width = (0, 1, 2, 4)[kind]
                if p + width > n:
                    break
                distance = int.from_bytes(pending[p:p+width], "little")
                if kind == 1:
                    distance |= (tag & 0xE0) << 3
                    length = 4 + ((tag >> 2) & 7)
                else:
                    length = (tag >> 2) + 1
                if not 0 < distance <= min(65536, len(history)):
                    raise ValueError("Invalid Snappy match offset")
                source = len(history) - distance
                if length <= distance:
                    history.extend(history[source:source+length])
                else:
                    history.extend((history[source:] * (length // distance + 1))[:length])
                cursor = p + width
            if len(history) - previous > 64_000_000:
                raise ValueError("Unexpected expansion")
        written += len(history) - previous
        if written > total:
            raise ValueError("Invalid expansion")
        yield bytes(history[previous:])
        history = history[-65536:]
        if written == total:
            if cursor != n or next(blocks, None) is not None:
                raise ValueError("Trailing data")
            return
        next_block = next(blocks, None)
        if not next_block:
            raise ValueError("Truncated Snappy stream")
        pending = pending[cursor:] + next_block


def selected_wavs(parts, offsets):
    """Read length-prefixed PLAIN values, without writing unrelated WAV files."""
    pending = bytearray()
    ordinal = 0
    last = max(offsets)
    for part in parts:
        pending.extend(part)
        pos = 0
        while pos + 4 <= len(pending):
            length = int.from_bytes(pending[pos:pos+4], "little")
            if not 40 <= length <= 30_000_000:
                raise ValueError("Unexpected dictionary entry length")
            end = pos + 4 + length
            if end > len(pending):
                break
            if pending[pos+4:pos+8] != b"RIFF" or pending[pos+12:pos+16] != b"WAVE":
                raise ValueError("Expected a WAV container")
            if ordinal in offsets:
                yield ordinal, bytes(pending[pos+4:end])
            if ordinal == last:
                return
            ordinal += 1
            pos = end
        del pending[:pos]
    raise ValueError("Incomplete dictionary")


def large_group(items, location):
    shard = items[0].shard
    start, end, size, count = location
    if count != 100:
        raise ValueError("Unexpected group length")
    selected = {item.offset: item for item in items if not clip(item).exists()}
    if not selected:
        return
    path = STORE / f"index-{shard}"
    if not path.exists():
        path.write_bytes(piece(shard, end, start + size))
    check_index(path.read_bytes())
    fragments = []

    def blocks():
        for pos in range(start, end, BLOCK):
            target = STORE / f"part-{shard}-{pos}"
            fragments.append(target)
            upper = min(pos + BLOCK, end)
            if not target.exists():
                target.write_bytes(piece(shard, pos, upper))
            data = target.read_bytes()
            if len(data) != upper - pos:
                raise ValueError("Truncated range")
            yield dictionary_payload(data, end - start) if pos == start else data

    for offset, data in selected_wavs(snappy_prefix(blocks()), set(selected)):
        save_clip(selected[offset], data)
    for fragment in fragments:
        fragment.unlink()


def verify_viewer_copy(item, location):
    """Check the first small-group WAV of every shard against the source bytes."""
    if item.offset or item.group != 1:
        raise ValueError("Expected the first selected viewer row")
    start, end, size, count = location
    marker = STORE / f"checked-viewer-{item.shard}"
    digest = sha(clip(item))
    if marker.is_file() and marker.read_text("ascii") == digest:
        return
    check_index(piece(item.shard, end, start + size), count)
    first = piece(item.shard, start, start + 7_000_000)
    payload = dictionary_payload(first, end - start, count)
    _, wav = next(selected_wavs(snappy_prefix([payload]), {0}))
    if wav != clip(item).read_bytes():
        raise ValueError("Viewer and Parquet WAV bytes differ")
    marker.write_text(digest, encoding="ascii")


def prepare():
    STORE.mkdir(exist_ok=True, parents=True)
    items, locations = catalog(True)
    for group in (1, 0):
        for shard in range(len(SIZES)):
            subset = [x for x in items if x.shard == shard and x.group == group]
            if not subset:
                continue
            location = locations[shard, group]
            if group:
                viewer_group(subset, location[-1])
                verify_viewer_copy(subset[0], location)
            else:
                large_group(subset, location)
            print("Private test clips", sum(clip(x).exists() for x in items), "/", len(items), flush=True)
    if not all(clip(x).is_file() for x in items):
        raise ValueError("Missing selected test audio")
    (STORE / "audio-integrity.json").write_text(
        json.dumps([sha(clip(x)) for x in items]), encoding="ascii"
    )


BRIDGE = ROOT / "scripts/viread_noise/worker-audio.mjs"
PLAN = ROOT / "docs/research/viread-reading-lab/noise-selection.json"
METHODS = ("original", "dpdfnet2_mix25")
COUNTERS = ("tokens", "errors", "del", "ins", "tone_only_sub", "position_only",
            "changed_tone", "hoi_nga", "chars", "char_errors")
BOOTSTRAP_DRAWS = 10_000
SEED = 20261216


class WholeClipWorker(WorkerInput):
    """Raise only the pipe's 30 s test limit. The worker code stays byte-identical."""

    def __enter__(self):
        import subprocess
        code = BRIDGE.read_text("utf-8")
        if code.count("16000 * 30 * 4") != 1:
            raise ValueError("Inspect the worker bridge before running this study")
        code = code.replace("16000 * 30 * 4", "16000 * 120 * 4")
        self.proc = subprocess.Popen(
            ["node", "--input-type=module", "--eval", code], cwd=BRIDGE.parent,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return self


def errors(reference, hypothesis):
    """Separate changes to tone marks from moving the same mark within a token."""
    from unicodedata import normalize
    from rapidfuzz.distance import Levenshtein
    from compare_viread_denoisers import no_tone, TONE_MARKS

    def tones(token):
        return tuple(c for c in normalize("NFD", token) if c in TONE_MARKS)

    result = count_errors(reference, hypothesis)
    position = changed = hoi_nga = 0
    for edit in Levenshtein.editops(reference, hypothesis):
        if edit.tag != "replace":
            continue
        a, b = reference[edit.src_pos], hypothesis[edit.dest_pos]
        if no_tone(a) != no_tone(b):
            continue
        ta, tb = tones(a), tones(b)
        if ta == tb:
            position += 1
        else:
            changed += 1
            hoi_nga += int({ta, tb} == {("\u0309",), ("\u0303",)})
    if changed + position != result["tone_only_sub"]:
        raise ValueError("Inconsistent tone alignment")
    return {**result, "position_only": position, "changed_tone": changed, "hoi_nga": hoi_nga}


def mono(path):
    data, rate = sf.read(path, dtype="float32", always_2d=True)
    x = data.mean(axis=1)
    if rate != RATE:
        x = resample_poly(x, RATE, rate).astype(np.float32)
    if not 0 < len(x) <= 120 * RATE or not np.isfinite(x).all():
        raise ValueError("Invalid input length or signal")
    return x


def profile():
    plan = json.loads(PLAN.read_text("utf-8"))
    if sha(WORKER) != plan["worker_sha256"] or plan["selected"]["dpdfnet2"]["method"] != "mix25":
        raise ValueError("Recheck the original configuration before using a changed worker")
    return {
        "id": "vimd-test-3-per-province-v1", "source": SOURCE, "revision": PIN,
        "split": "test", "sampling": "one clip per speaker label, smaller row group first, then local ordinal and shard",
        "purpose": "non-commercial exploratory research only", "child_data_verified": False,
        "asr_revision": REVISION, "model_sha256": DIGESTS, "worker_sha256": sha(WORKER),
        "bridge_sha256": sha(BRIDGE), "decoder": "modified_beam_search 4 paths, blank penalty 0",
        "audio": "mono mean, polyphase resampling to 16 kHz, full recordings, no added noise",
        "filter": "DPDFNet2 12 dB, RMS-matched 75% enhanced + 25% input, before worker",
        "comparison_code_sha256": sha(ROOT / "scripts/compare_viread_denoisers.py"),
        "engines_sha256": sha(ROOT / "scripts/viread_noise/engines.py"),
    }


def validate_pair(row):
    if set(row["methods"]) != set(METHODS):
        raise ValueError("Incomplete pair")
    if type(row["samples"]) is not int or not 0 < row["samples"] <= 120 * RATE:
        raise ValueError("Invalid sample count")
    for result in row["methods"].values():
        if set(result) != set(COUNTERS) or any(type(n) is not int or n < 0 for n in result.values()):
            raise ValueError("Invalid fields or edit counts")
        if (not result["tokens"] or result["chars"] < result["tokens"]
                or result["errors"] - result["ins"] > result["tokens"]
                or result["del"] + result["ins"] + result["tone_only_sub"] > result["errors"]
                or result["tone_only_sub"] != result["position_only"] + result["changed_tone"]
                or result["hoi_nga"] > result["changed_tone"]):
            raise ValueError("Inconsistent substitution counts")
    if len({(m["tokens"], m["chars"]) for m in row["methods"].values()}) != 1:
        raise ValueError("Reference mismatch")


def run(items, *, allow_incomplete=False):
    """Resume private counts safely. Do not inspect any group until all pairs exist."""
    path = STORE / "private-pairs.jsonl"
    config = profile()
    ready = {x.index: x for x in items if clip(x).is_file()}
    if not allow_incomplete:
        manifest = json.loads((STORE / "audio-integrity.json").read_text("ascii"))
        if len(ready) != len(items) or manifest != [sha(clip(x)) for x in items]:
            raise ValueError("Verify all pinned inputs with --prepare")
    rows = {}
    if path.is_file():
        for line in path.read_text("ascii").splitlines():
            row = json.loads(line)
            key = row["index"]
            if (key not in ready or key in rows or row["profile"] != config
                    or row["input_sha256"] != sha(clip(ready[key]))):
                raise ValueError("Duplicated or stale private trial")
            validate_pair(row)
            rows[key] = row
    pending = [x for x in ready.values() if x.index not in rows]
    if pending:
        recognizer, denoise = make_recognizer(), make_engine("dpdfnet2")
        with WholeClipWorker() as worker, path.open("a", encoding="ascii") as log:
            for item in pending:
                reference = tokens(item.reference)
                x = mono(clip(item))
                z = denoise(x)
                if x.shape != z.shape or not np.isfinite(z).all():
                    raise ValueError("Filter output invalid")
                enhanced = next(v for label, v in variants(z, x, True) if label == "mix25")
                if not np.isfinite(enhanced).all():
                    raise ValueError("Invalid blend")
                methods = {name: errors(reference, decode(recognizer, worker(audio)))
                           for name, audio in zip(METHODS, (x, enhanced), strict=True)}
                row = {"index": item.index, "samples": len(x), "profile": config,
                       "input_sha256": sha(clip(item)), "methods": methods}
                validate_pair(row)
                print(json.dumps(row), file=log, flush=True)
                rows[item.index] = row
                if len(rows) % 10 == 0:
                    print(f"Regional pairs {len(rows)}/{len(items)}", flush=True)
    if not allow_incomplete and len(rows) != len(items):
        raise ValueError("Missing paired results")
    return rows


def rate(numerator, denominator):
    if denominator <= 0:
        raise ValueError("Empty reference")
    return round(float(100 * numerator / denominator), 4)


def interval(values):
    return [round(float(x), 4) for x in np.quantile(values, [0.025, 0.975])]


def summarize(items, pairs, seed):
    totals = {m: Counter() for m in METHODS}
    per_clip = {m: [] for m in METHODS}
    by_province = defaultdict(lambda: np.zeros(5, dtype=np.int64))
    regions = {}
    deltas, durations = [], []
    for item in items:
        pair = pairs[item.index]
        validate_pair(pair)
        for method in METHODS:
            counts = pair["methods"][method]
            totals[method].update(counts)
            per_clip[method].append(100 * counts["errors"] / counts["tokens"])
        a, b = (pair["methods"][m] for m in METHODS)
        deltas.append(b["errors"] - a["errors"])
        durations.append(pair["samples"] / RATE)
        by_province[item.province] += np.array(
            [a["tokens"], a["errors"], b["errors"], a["changed_tone"], b["changed_tone"]]
        )
        regions[item.province] = item.region

    rng = np.random.default_rng(seed)
    draws = np.zeros((BOOTSTRAP_DRAWS, 5), dtype=np.int64)
    for region in REGIONS:
        clusters = [v for k, v in sorted(by_province.items()) if regions[k] == region]
        if clusters:
            x = np.stack(clusters)
            # Draw provinces within region, carrying all three paired speakers together.
            index = rng.integers(0, len(x), size=(BOOTSTRAP_DRAWS, len(x)))
            draws += x[index].sum(axis=1)
    samples = 100 * draws[:, 1:] / draws[:, [0]]
    result = {
        "provinces": len(by_province), "speakers_and_clips": len(items),
        "seconds": round(sum(durations), 3),
        "median_clip_seconds": round(float(np.median(durations)), 3),
        "longer_than_30_seconds": sum(s > 30 for s in durations),
    }
    for m, report in totals.items():
        report["sub"] = report["errors"] - report["ins"] - report["del"]
        result[m] = {
            **report, "token_error_pct": rate(report["errors"], report["tokens"]),
            "equal_speaker_token_error_pct": round(float(np.mean(per_clip[m])), 4),
            "changed_tone_per_100_tokens": rate(report["changed_tone"], report["tokens"]),
            "char_error_pct": rate(report["char_errors"], report["chars"]),
        }
    a, b = (totals[m] for m in METHODS)
    result["filter_minus_original"] = {
        "token_error_pp": rate(b["errors"] - a["errors"], a["tokens"]),
        "token_error_ci95_pp": interval(samples[:, 1] - samples[:, 0]),
        "changed_tone_pp": rate(b["changed_tone"] - a["changed_tone"], a["tokens"]),
        "changed_tone_ci95_pp": interval(samples[:, 3] - samples[:, 2]),
        "clips_fewer_errors": sum(x < 0 for x in deltas),
        "clips_equal_errors": sum(x == 0 for x in deltas),
        "clips_more_errors": sum(x > 0 for x in deltas),
    }
    return result, samples


def report(items, pairs):
    check_design(items)
    if set(pairs) != {item.index for item in items}:
        raise ValueError("Expected the complete paired test")
    groups = {"all": items, **{r: [x for x in items if x.region == r] for r in REGIONS},
              "North_upland_2024": [x for x in items if x.province in UPLAND],
              "North_other_2024": [x for x in items if x.region == "North" and x.province not in UPLAND]}
    results, resamples, gaps = {}, {}, {}
    for number, (name, group) in enumerate(groups.items()):
        results[name], resamples[name] = summarize(group, pairs, SEED + number)
    for left, right in [("Central", "North"), ("South", "North"), ("North_upland_2024", "North_other_2024")]:
        a, b = (results[name]["original"] for name in (left, right))
        gaps[f"{left}_minus_{right}"] = {
            "token_error_pp": round(100 * (a["errors"]/a["tokens"] - b["errors"]/b["tokens"]), 4),
            "token_error_ci95_pp": interval(resamples[left][:, 0] - resamples[right][:, 0]),
        }
    return {
        "protocol": profile(),
        "speaker_unit": "one clip per distinct source speaker label, no biometric matching",
        "bootstrap": {"sample_unit": "province within region, all paired speakers together",
                      "draws": BOOTSTRAP_DRAWS, "base_seed": SEED, "confidence": 0.95,
                      "interval": "percentile, exploratory, no correction for multiple comparisons"},
        "groups": results, "original_descriptive_gaps": gaps,
    }


def verification(items):
    from importlib.metadata import version

    for shard in range(len(SIZES)):
        first = next(x for x in items if x.shard == shard and x.group == 1 and x.offset == 0)
        marker = STORE / f"checked-viewer-{shard}"
        if not marker.exists() or marker.read_text("ascii") != sha(clip(first)):
            raise ValueError("Repeat --prepare to verify viewer and Parquet byte parity")
    return {
        "viewer_first_wav_parquet_matches": len(SIZES),
        "runner_sha256": sha(__file__),
        "tokenizer_source_sha256": sha(ROOT / "scripts/benchmark_viread_speech.py"),
        "libraries": {package: version(package) for package in
                      ("numpy", "scipy", "soundfile", "rapidfuzz", "sherpa-onnx", "pyarrow")},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepare", action="store_true", help="Fetch the restricted private test once")
    parser.add_argument("--output", type=Path, help="Write aggregate counts only")
    args = parser.parse_args()
    if args.prepare:
        if args.output:
            parser.error("--prepare and --output are separate phases")
        prepare()
        return
    items, _ = catalog()
    checks = verification(items)
    summary = report(items, run(items))
    summary["verification"] = checks
    print(json.dumps(summary["groups"]["all"], ensure_ascii=False, indent=2))
    if args.output:
        args.output.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
