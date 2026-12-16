"""Rebuild the 16 kHz preview helper with rustc 1.95.0 and no Cargo or build scripts.

By default only verify the binary and license already in public/. Pass --build
to compile in a temporary directory, --fetch to fetch verified upstream inputs,
and --install to copy a successful, byte-identical build into public/.
"""
from __future__ import annotations

import argparse
import hashlib
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / ".cache/reading-research/earshot"
PUBLIC = ROOT / "frontend/public/wasm/earshot"
WASM = "earshot-2.0.0.wasm"
LICENSE = "LICENSE-MIT"
CRATE = "earshot-2.0.0.crate"
UPSTREAM = "6d3a4a0025cf94a20401bf55028755ad20b7b9a5"
INPUT = {
    CRATE: (
        f"https://static.crates.io/crates/earshot/{CRATE}",
        "0e25fc3bc3dc392046ff3341d3501200d669860a6c0904d3a55c663a8294f405",
    ),
    LICENSE: (
        f"https://raw.githubusercontent.com/pykeio/earshot/{UPSTREAM}/{LICENSE}",
        "e5f6595150dbac6fc41562928efd16df2786c000ee55614647249705d8746703",
    ),
}
BINARY_HASH = "bd9db07647fa10e9837cecec03a3da36d3585c8e8bba19e1bf7f3427b3807417"


def digest(file: Path):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def verify(folder: Path):
    for name, expected in [(LICENSE, INPUT[LICENSE][1]), (WASM, BINARY_HASH)]:
        if not (folder / name).is_file() or digest(folder / name) != expected:
            raise ValueError(f"Missing or unexpected {name}")
    print("Verified Earshot WASM and MIT license:", folder)


def prepare(download):
    CACHE.mkdir(exist_ok=True, parents=True)
    for name, (url, expected) in INPUT.items():
        file = CACHE / name
        if file.is_file() and digest(file) == expected:
            continue
        if not download:
            raise ValueError(f"Missing {name}, add --fetch")
        with urllib.request.urlopen(url, timeout=90) as response:
            data = response.read(1_000_000)
        if hashlib.sha256(data).hexdigest() != expected:
            raise ValueError(f"Invalid {name}")
        file.write_bytes(data)


def build(rustc, install):
    version = subprocess.check_output([rustc, "-V"], text=True)
    if not version.startswith("rustc 1.95.0 "):
        raise ValueError("Reproduction uses rustc 1.95.0 and wasm32-unknown-unknown")
    with tempfile.TemporaryDirectory(dir=CACHE) as directory:
        out = Path(directory)
        # Extract source bytes only. No paths or commands from the archive are run.
        with tarfile.open(CACHE / CRATE, "r|gz") as archive:
            for member in archive:
                if not member.isfile() or not member.name.startswith("earshot-2.0.0/src/"):
                    continue
                path = out / "crate" / member.name.removeprefix("earshot-2.0.0/")
                if not path.resolve().is_relative_to(out.resolve()) or member.size > 1_000_000:
                    raise ValueError("Invalid crate path or size")
                path.parent.mkdir(exist_ok=True, parents=True)
                path.write_bytes(archive.extractfile(member).read())
        options = [rustc, "--edition=2024", "--target=wasm32-unknown-unknown",
                   "-Copt-level=3", "-Cpanic=abort", "-Ccodegen-units=1",
                   "-Cstrip=symbols", "-Cembed-bitcode=yes"]
        subprocess.run([*options, "--crate-name", "earshot", "--crate-type=rlib",
                        str(Path("crate/src/lib.rs")), "-o", "libearshot.rlib"], cwd=out, check=True)
        subprocess.run([*options, "-Clto=fat", "--crate-name", "viread_vad", "--crate-type=cdylib",
                        "--extern", "earshot=libearshot.rlib", str(Path(__file__).resolve().with_name("earshot.rs")),
                        "-o", WASM], cwd=out, check=True)
        shutil.copyfile(CACHE / LICENSE, out / LICENSE)
        verify(out)
        if install:
            PUBLIC.mkdir(exist_ok=True, parents=True)
            for name in (WASM, LICENSE):
                shutil.copyfile(out / name, PUBLIC / name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rustc", default="rustc")
    parser.add_argument("--build", action="store_true")
    parser.add_argument("--fetch", action="store_true")
    parser.add_argument("--install", action="store_true")
    args = parser.parse_args()
    if (args.install or args.fetch) and not args.build:
        parser.error("Use --build with --install or --fetch")
    if args.build:
        prepare(args.fetch)
        compiler = shutil.which(args.rustc)
        if not compiler:
            parser.error("Cannot find the requested Rust compiler")
        build(str(Path(compiler).resolve()), args.install)
    verify(PUBLIC)
