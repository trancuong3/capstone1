"""Decode only the published EyeBlink8 zip for the offline browser benchmark.

Run this script with --split first or --split second. Frames are streamed to
that child process without writing frames, tracks or eye positions to disk.
PyAV is an optional research dependency, never loaded by the app.

Use --edge 640 --adaptive --small-face to compare a sustained approach
with a brief lean, no change, covered eyes and two people in the frame.
The projected size in pixels is a test condition, not a distance in cm.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import io
import itertools
import json
import math
from pathlib import Path
import statistics
import subprocess
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / ".cache" / "reading-research" / "blink28" / "eyeblink8.zip"
ZIP_SHA = "856cb82f3437f3c0d94633027cb74cf74186920ca5926aeebb630d715eba9295"
GROUPS = {"first": (1, 2, 3, 4), "second": (8, 9, 10, 11), "smoke": (9,)}


def frames(split: str, edge: int, *, small_face: bool, start_ms: int):
    import av
    import cv2
    cv2.setNumThreads(1)
    limit = 57 if small_face else 30 if split == "smoke" else None
    with DATA.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != ZIP_SHA:
            raise ValueError("Use the published EyeBlink8 archive")
    with zipfile.ZipFile(DATA) as archive:
        for clip in GROUPS[split]:
            video, = (n for n in archive.namelist()
                      if n.startswith(f"eyeblink8/{clip}/") and n.endswith(".avi"))
            source = video[:-4]
            labels = archive.read(source + ".tag").decode("latin1").splitlines()
            tag = {int(row[0]): row for line in labels if line[:1].isdigit()
                   for row in [line.split(":")]}
            clock = {int(i): 1000 * float(t) for i, t in
                     (line.split() for line in archive.read(source + ".txt").splitlines() if line.strip())}
            start = min(clock.values())
            previous = -1
            next_time = 0.0
            count = 0
            with av.open(io.BytesIO(archive.read(video)), format="avi") as movie:
                movie.streams.video[0].codec_context.thread_count = 1
                for index, frame in enumerate(movie.decode(video=0)):
                    # Some files have a few additional unannotated frames.
                    if index not in tag or index not in clock:
                        continue
                    now = clock[index] - start - start_ms
                    if now < next_time or now <= previous:
                        continue
                    previous = now
                    next_time = 400 * (1 + int(now / 400))
                    row = tag[index]
                    visible = row[2] == row[4] == row[6] == "X"
                    x1, y1, x2, y2 = (int(row[k]) for k in (11, 12, 17, 18))
                    span = math.hypot(x2-x1, y2-y1)
                    if not (0 <= x1 < x2 < 640 and 0 <= y1 < 480 and 0 <= y2 < 480):
                        visible = False
                    raw = frame.to_ndarray(format="bgr24")
                    if raw.shape != (480, 640, 3):
                        raise ValueError("Unexpected source geometry")
                    small = raw if edge == 640 else cv2.resize(raw, (edge, edge * 3 // 4), interpolation=cv2.INTER_LINEAR)
                    metadata = dict(clip=clip, frame=index, t=round(now, 2),
                                    visible=visible, blink=int(row[1]) >= 0,
                                    closed=row[3] == row[5] == "C",
                                    scale=span / 640, tilt=math.degrees(math.atan2(y2-y1, x2-x1)))
                    yield metadata, small, (x1, y1, x2, y2)
                    count += 1
                    if count == limit:
                        break
            if count < (57 if small_face else 30):
                raise ValueError("Video ended unexpectedly")


def small_faces(stream):
    """Keep natural motion. One scale per clip preserves frame-to-frame changes."""
    import cv2
    import numpy as np

    for clip, group in itertools.groupby(stream, key=lambda frame: frame[0]["clip"]):
        sequence = list(group)
        if len(sequence) != 57 or not all(item[0]["visible"] for item in sequence):
            raise ValueError("A continuous labelled reference is required")
        base = statistics.median(item[0]["scale"] for item in sequence[:12])
        # 26 pixels across the two outer eye corners at a 640-pixel frame width.
        factor = 26 / (640 * base)
        for mode in ("steady", "brief", "held", "cover", "pair"):
            for meta, source, (x1, y1, x2, y2) in sequence:
                elapsed = meta["t"] - 5200
                near = elapsed >= 0 and (mode == "held" or (mode == "brief" and elapsed < 2400))
                zoom = factor * (1 + 0.56 * min(1, elapsed / 1200) if near else 1)
                w, h = round(640 * zoom), round(480 * zoom)
                if w > 640 or h > 480 or (mode == "pair" and w > 320):
                    raise ValueError("Test scene would clip the source")
                resized = cv2.resize(source, (w, h), interpolation=cv2.INTER_AREA)
                field = np.full((480, 640, 3), 133, dtype=np.uint8)
                x, y = (640 - w) // 2, (480 - h) // 2
                masked = elapsed >= 0 and mode in {"cover", "pair"}
                if masked and mode == "pair":
                    field[y:y+h, :w] = resized
                    field[y:y+h, -w:] = resized[:, ::-1]
                else:
                    field[y:y+h, x:x+w] = resized
                    if masked:
                        margin = 0.18 * meta["scale"] * 640
                        left, right = int(x + (x1 - margin) * w / 640), int(x + (x2 + margin) * w / 640)
                        top = int(y + (min(y1, y2) - margin) * h / 480)
                        bottom = int(y + (max(y1, y2) + 0.2 * meta["scale"] * 640) * h / 480)
                        field[top:bottom, left:right] = (113, 117, 117)
                yield {**meta, "clip": f"{clip}-26-{mode}", "visible": not masked,
                       "scale": meta["scale"] * w / 640}, field


def samples(split: str, edge: int, *, small_face: bool = False, start_ms: int = 0):
    import cv2

    stream = frames(split, edge, small_face=small_face, start_ms=start_ms)
    cases = small_faces(stream) if small_face else ((meta, raw) for meta, raw, _ in stream)
    for meta, raw in cases:
        ok, png = cv2.imencode(".png", raw, [cv2.IMWRITE_PNG_COMPRESSION, 1])
        if not ok:
            raise RuntimeError("Frame encoding failed")
        yield {**meta, "image": base64.b64encode(png).decode("ascii")}


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--split", choices=GROUPS, required=True)
    parser.add_argument("--edge", type=int, choices=(320, 384, 448, 640), default=320)
    parser.add_argument("--baseline", action="store_true")
    parser.add_argument("--adaptive", action="store_true",
                        help="Replay the live size policy from the native 640 px source")
    parser.add_argument("--small-face", action="store_true",
                        help="Use five controlled 26 px motion and obstruction cases per video")
    parser.add_argument("--start-ms", type=int, choices=(0, 60000), default=0,
                        help="Second, non-overlapping segment for --small-face")
    args = parser.parse_args()
    if args.adaptive and (args.edge != 640 or args.baseline):
        parser.error("--adaptive requires the current reader and --edge 640")
    if args.small_face and not args.adaptive:
        parser.error("--small-face requires --edge 640 --adaptive")
    if args.start_ms and not args.small_face:
        parser.error("--start-ms requires --small-face")
    js = ROOT / "frontend" / "scripts" / "benchmark-reading-blinks.mjs"
    command = ["node", str(js), args.split, str(args.edge), ZIP_SHA]
    if args.baseline:
        command.append("--baseline")
    if args.adaptive:
        command.append("--adaptive")
    if args.small_face:
        command.extend(["--small-face", str(args.start_ms)])
    with subprocess.Popen(command, cwd=ROOT, stdin=subprocess.PIPE) as child:
        assert child.stdin is not None
        try:
            for item in samples(args.split, args.edge, small_face=args.small_face, start_ms=args.start_ms):
                child.stdin.write((json.dumps(item) + "\n").encode("ascii"))
        finally:
            child.stdin.close()
        if child.wait() != 0:
            raise SystemExit("Browser evaluation failed")


if __name__ == "__main__":
    run()
