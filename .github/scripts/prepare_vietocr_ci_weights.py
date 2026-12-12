"""Stage the locked Original VietOCR checkpoint for the real-engine CI gate."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
from urllib.parse import urlsplit


LOCK = Path(__file__).resolve().parents[2] / "ai" / "vietocr_v2" / "original_artifact.json"
MIRROR = (
    "https://huggingface.co/doanhm/vgg_transformer/resolve/"
    "4de5b0429954fdac3dee3173978c062b3bc4d534/vgg_transformer.pth"
)


def _matches_checkpoint(path: Path, size: int, sha256: str) -> bool:
    if not path.is_file() or path.stat().st_size != size:
        return False
    with path.open("rb") as weights:
        return hashlib.file_digest(weights, "sha256").hexdigest() == sha256


def prepare_checkpoint(cache_dir: Path) -> None:
    manifest = json.loads(LOCK.read_text(encoding="utf-8"))
    size = manifest["checkpoint"]["bytes"]
    sha256 = manifest["checkpoint"]["sha256"]
    cache_dir.mkdir(parents=True, exist_ok=True)
    weights = cache_dir / "vgg_transformer.pth"
    if _matches_checkpoint(weights, size, sha256):
        print("Verified the cached VietOCR Original checkpoint", flush=True)
        return

    # The mirror supplies identical bytes. Verify the repository lock before the OCR gate loads them.
    with tempfile.TemporaryDirectory(prefix="download-", dir=cache_dir) as staging:
        candidate = Path(staging) / weights.name
        for source in (manifest["upstream"]["checkpoint_url"], MIRROR):
            host = urlsplit(source).hostname
            result = subprocess.run(
                [
                    "curl", "--disable", "--proto", "=https", "--proto-redir", "=https",
                    "--location", "--fail", "--silent", "--show-error",
                    "--connect-timeout", "12", "--max-time", "210",
                    "--max-filesize", str(size), "--output", str(candidate), source,
                ],
                check=False,
            )
            if result.returncode == 0 and _matches_checkpoint(candidate, size, sha256):
                candidate.replace(weights)
                print(f"Verified the VietOCR Original checkpoint from {host}", flush=True)
                return
            print(f"Could not obtain the locked VietOCR checkpoint from {host}", flush=True)
            candidate.unlink(missing_ok=True)
    raise SystemExit("Unable to stage the VietOCR checkpoint that matches the repository lock")


if __name__ == "__main__":
    prepare_checkpoint(Path(os.environ["VIREAD_OCR_MODEL_CACHE_DIR"]))
