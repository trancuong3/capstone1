"""FastAPI entry point for the Vercel recovery deployment."""

import os
from pathlib import Path
import sys

import certifi

sys.path.insert(0, str(Path(__file__).resolve().parent / "backend"))
os.environ.setdefault("DATABASE_SSL_ROOT_CERT", certifi.where())

from app.sever import app  # noqa: E402, F401
