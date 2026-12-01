"""Load the existing ViRead FastAPI application on Vercel."""

import os
import sys
from pathlib import Path

# The backend uses absolute imports under the app package.
sys.path.insert(0, str(Path(__file__).resolve().parent / "backend"))

os.environ.setdefault("VIREAD_WEB_DISABLE_HEAVY_WORKERS", "true")
os.environ.setdefault("VIREAD_ENABLE_LIGHTWEIGHT_WORKERS", "false")
os.environ.setdefault("VIREAD_OCR_MODE", "remote_worker")

from app.sever import app as app  # noqa: E402
