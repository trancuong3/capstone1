#!/usr/bin/env python3
"""Compatibility entry point for the ViRead Android icon generator."""
from __future__ import annotations

import subprocess
from pathlib import Path


def main() -> int:
    script = Path(__file__).with_suffix(".cjs")
    return subprocess.run(["node", str(script)], check=False).returncode


if __name__ == "__main__":
    raise SystemExit(main())
