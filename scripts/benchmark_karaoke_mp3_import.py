"""Measure the offline upload engine against the project's frozen ELLA recordings.

Run with the backend Python environment. Each original MP3 passes through the
production stem, free transcription and draft mapping code. The reference text
is opened after inference. No network, child audio or publication is involved.
"""
import argparse
import asyncio
import hashlib
import json
from pathlib import Path
import shutil
import sys
import tempfile
import time
from types import SimpleNamespace
from uuid import uuid4

from benchmark_karaoke_recognizer import edit_distance, tokens

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
from app.providers.karaoke_local_aligner_client import KaraokeEngineError, LocalKaraokeClient
from app.services.karaoke_alignment import AlignmentRejected, lyrics_from_transcription, map_alignment_to_lyrics


def checked_file(root, relative, digest):
    path = (root / relative.replace("\\", "/")).resolve(strict=True)
    if not path.is_relative_to(root) or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError("Corpus entry differs from its frozen manifest")
    return path


async def measure(client, source, reference):
    start = time.monotonic()
    recognized = []
    result = {"outcome": "DRAFT", "timed_pairs": 0, "flagged_lines": 0}
    with tempfile.TemporaryDirectory(prefix="karaoke-corpus-") as temp:
        work = Path(temp)
        audio = work / "source.mp3"
        shutil.copyfile(source, audio)
        cancel = asyncio.Event()
        try:
            stems = await client.separate(audio, work, cancel)
            evidence = await client.transcribe(stems.vocal, work, cancel)
            recognized = tokens(evidence.recognized_text)
            text = lyrics_from_transcription(evidence, hashlib.sha256(stems.vocal.read_bytes()).hexdigest())
            mapped = map_alignment_to_lyrics(text, evidence, duration_ms=stems.duration_ms,
                                             job_id=uuid4(), offset_ms=stems.timeline_offset_ms, free_transcription=True)
            result["timed_pairs"] = sum(u["start_ms"] is not None and u["end_ms"] is not None
                                        for line in mapped["lyrics"]["lines"] for u in line["syllables"])
            result["flagged_lines"] = len(mapped["quality_report"]["flags"])
        except (KaraokeEngineError, AlignmentRejected) as error:
            result["outcome"] = error.code
    lines = json.loads(reference().read_text(encoding="utf-8-sig"))["lines"] if reference else []
    expected = tokens(" ".join(line["text"] for line in lines))
    return dict(**result, expected=len(expected), recognized=len(recognized),
                word_edits=edit_distance(expected, recognized), seconds=round(time.monotonic() - start, 1))


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--ai-root", type=Path, required=True)
    parser.add_argument("--engine-python", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("--instrumental-control", type=Path)
    args = parser.parse_args()
    base = args.manifest.resolve(strict=True).parent
    manifest = json.loads(args.manifest.read_text(encoding="utf-8-sig"))
    models = args.ai_root.resolve(strict=True) / "models"
    client = LocalKaraokeClient(SimpleNamespace(
        python_path=str(args.engine_python.resolve(strict=True)),
        engine_script=str(ROOT / "ai/karaoke_processing/runner.py"),
        model_path=str(models / "alignment"), stem_model_path=str(models / "stems"),
        provider_timeout_seconds=300))
    report = {"corpus": manifest["corpus_id"], "manifest_sha256": hashlib.sha256(
        args.manifest.read_bytes()).hexdigest(), "tracks": []}
    for entry in manifest["tracks"]:
        audio = next(a for a in entry["assets"] if a["file"].lower().endswith(".mp3"))
        source = checked_file(base, audio["file"], audio["sha256"])
        metrics = await measure(client, source, lambda: checked_file(base, entry["lyrics_file"], entry["lyrics_sha256"]))
        report["tracks"].append(dict(app=entry["app"], split=entry["split"], **metrics))
        print(entry["app"], metrics["outcome"], flush=True)
        args.report.write_text(json.dumps(report, indent=2), encoding="utf8")
    if args.instrumental_control:
        report["instrumental_control"] = await measure(client, args.instrumental_control, None)
        args.report.write_text(json.dumps(report, indent=2), encoding="utf8")


if __name__ == "__main__":
    asyncio.run(main())
