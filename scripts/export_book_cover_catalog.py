"""Refresh title clues and palettes for an independently deployable frontend."""

import json
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

from app.services.book_cover_direction import preview_catalog


if __name__ == "__main__":
    target = ROOT / "frontend" / "lib" / "books" / "cover-catalog.json"
    catalog = preview_catalog()
    artwork = ROOT / "frontend" / "public" / "images" / "book-covers"
    for scene in catalog["palettes"]:
        if not (artwork / f"{scene}.webp").is_file():
            raise FileNotFoundError(f"Missing book cover artwork for {scene}")
    # Match the frontend's JSON formatting so a fresh export passes its CI gate.
    prettier = ROOT / "frontend/node_modules/prettier/bin/prettier.cjs"
    if not prettier.is_file():
        raise SystemExit("Install frontend dependencies with npm ci before exporting.")
    formatted = subprocess.run(
        ["node", str(prettier), "--stdin-filepath", str(target)],
        input=json.dumps(catalog, ensure_ascii=False).encode("utf-8"),
        cwd=ROOT / "frontend",
        stdout=subprocess.PIPE,
        check=True,
    )
    target.write_bytes(formatted.stdout)
