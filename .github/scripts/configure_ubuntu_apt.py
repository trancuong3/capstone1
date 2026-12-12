"""Use direct, signed Ubuntu archives on disposable GitHub-hosted runners."""

import argparse
from collections.abc import Iterator
import os
from pathlib import Path
import re
import subprocess
from urllib.error import URLError
from urllib.request import urlopen


ARCHIVE = "https://archive.ubuntu.com/ubuntu/"
SECURITY = "https://security.ubuntu.com/ubuntu/"
# Registered Ubuntu archive mirrors; APT still verifies Ubuntu's signing key.
# Prefer CDN-backed HTTPS mirrors over archive.ubuntu.com:443, which frequently
# drops parallel HTTPS apt-get connections on GitHub-hosted runners.
# https://launchpad.net/ubuntu/+archivemirrors
ARCHIVE_MIRRORS = (
    "https://mirrors.kernel.org/ubuntu/",
    "https://mirror.math.princeton.edu/pub/ubuntu/",
    ARCHIVE,
)
SOURCE_URI = re.compile(
    r"(?<!\S)(?:mirror\+file:/etc/apt/apt-mirrors(?:-security)?\.txt"
    r"|https?://(?:azure\.archive|archive|security)\.ubuntu\.com/ubuntu/?"
    + "".join("|" + re.escape(uri.rstrip("/")) + "/?" for uri in ARCHIVE_MIRRORS if uri != ARCHIVE)
    + r")(?=\s|$)"
)
NETWORK_OPTIONS = (
    'Acquire::ForceIPv4 "true";\n'
    'Acquire::Retries "3";\n'
    'Acquire::http::Timeout "30";\n'
    'Acquire::https::Timeout "30";\n'
    'APT::Update::Error-Mode "any";\n'
)


def probe_release(url: str) -> None:
    with urlopen(url, timeout=10) as response:
        if response.status != 200 or not response.geturl().startswith("https://"):
            raise ValueError("Archive probe did not return HTTPS success")
        prefix = response.read(8192)
        if not prefix.startswith(b"-----BEGIN PGP SIGNED MESSAGE-----") or b"Origin: Ubuntu" not in prefix:
            raise ValueError("Archive probe did not return Ubuntu InRelease metadata")


def available_archives(
    codename: str, probe=probe_release, start_index: int = 0
) -> Iterator[str]:
    if not re.fullmatch(r"[a-z][a-z0-9]*", codename):
        raise ValueError("Invalid Ubuntu codename")
    offset = start_index % len(ARCHIVE_MIRRORS)
    ordered_mirrors = ARCHIVE_MIRRORS[offset:] + ARCHIVE_MIRRORS[:offset]
    for archive in ordered_mirrors:
        try:
            for suite in (codename, f"{codename}-updates", f"{codename}-backports", f"{codename}-security"):
                probe(f"{archive}dists/{suite}/InRelease")
        except (OSError, URLError, ValueError) as error:
            print(f"Ubuntu archive unavailable: {archive} ({type(error).__name__})", flush=True)
            continue
        yield archive


def select_archive(codename: str, probe=probe_release, start_index: int = 0) -> str:
    archive = next(available_archives(codename, probe, start_index), None)
    if archive is None:
        raise RuntimeError("No Ubuntu archive passed HTTPS checks for all required suites")
    print(f"Selected Ubuntu archive: {archive}", flush=True)
    return archive


def direct_archives(source: str, archive: str = ARCHIVE, security: str = SECURITY) -> str:
    def replace(match: re.Match[str]) -> str:
        uri = match.group(0)
        return security if "security" in uri else archive

    return SOURCE_URI.sub(replace, source)


def configure(apt_directory: Path, archive: str = ARCHIVE) -> list[Path]:
    if archive not in ARCHIVE_MIRRORS:
        raise ValueError("Archive must be an approved HTTPS Ubuntu mirror")
    sources = [apt_directory / "sources.list"]
    source_directory = apt_directory / "sources.list.d"
    if source_directory.is_dir():
        sources.extend(sorted(source_directory.glob("*.list")))
        sources.extend(sorted(source_directory.glob("*.sources")))

    updates = []
    recognized = False
    for path in sources:
        if not path.is_file():
            continue
        original = path.read_text(encoding="utf-8")
        recognized = recognized or SOURCE_URI.search(original) is not None
        rewritten = direct_archives(original, archive, archive)
        if rewritten != original:
            updates.append((path, rewritten))

    if not recognized:
        raise RuntimeError("No supported Ubuntu archive source found; refusing to continue")

    for path, rewritten in updates:
        path.write_text(rewritten, encoding="utf-8")
    # Keep the mirror-list path safe too if a runner tool restores its source URI.
    for filename in ("apt-mirrors.txt", "apt-mirrors-security.txt"):
        mirror_list = apt_directory / filename
        if mirror_list.is_file():
            mirror_list.write_text(archive + "\n", encoding="utf-8")
    options = apt_directory / "apt.conf.d" / "99-viread-ci-network"
    options.parent.mkdir(parents=True, exist_ok=True)
    options.write_text(NETWORK_OPTIONS, encoding="utf-8")
    return [path for path, _ in updates]


def install_packages(
    apt_directory: Path, codename: str, packages: list[str], start_index: int = 0
) -> None:
    env = {**os.environ, "DEBIAN_FRONTEND": "noninteractive"}
    apt = ["timeout", "--kill-after=15s", "4m", "apt-get"]
    # Hosted Ubuntu 24.04 also configures unrelated vendor feeds. Only the
    # Ubuntu archive is needed for these packages. Keep this override local
    # to these apt-get invocations and preserve the runner's keyring settings.
    ubuntu_sources = apt_directory / "sources.list.d" / "ubuntu.sources"
    if ubuntu_sources.is_file() and SOURCE_URI.search(ubuntu_sources.read_text(encoding="utf-8")):
        apt.extend(["-o", f"Dir::Etc::sourcelist={ubuntu_sources}", "-o", "Dir::Etc::sourceparts=-"])
    for archive in available_archives(codename, start_index=start_index):
        print(f"Installing Ubuntu packages from {archive}", flush=True)
        configure(apt_directory, archive)
        try:
            # InRelease có thể tải được trong khi các tệp .deb bị timeout.
            # Luôn cập nhật chỉ mục của mirror mới trước khi thử cài lại.
            subprocess.run([*apt, "update"], env=env, check=True)
            subprocess.run(
                [*apt, "install", "-y", "--no-install-recommends", *packages],
                env=env,
                check=True,
            )
        except subprocess.CalledProcessError as error:
            print(
                f"::warning::APT failed on {archive} (exit {error.returncode}); "
                "trying the next Ubuntu mirror",
                flush=True,
            )
            continue
        return
    raise SystemExit("Unable to install required Ubuntu packages from the configured mirrors")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Configure direct HTTPS Ubuntu APT archives.")
    parser.add_argument("--start-index", type=int, default=0, help="Rotate preferred mirror list by offset.")
    parser.add_argument("--install", nargs="+", metavar="PACKAGE", help="Update APT and install packages with mirror fallback.")
    args = parser.parse_args()
    release = dict(
        line.split("=", 1)
        for line in Path("/etc/os-release").read_text(encoding="utf-8").splitlines()
        if "=" in line
    )
    if release.get("ID", "").strip('"') != "ubuntu":
        raise RuntimeError("This CI helper requires an Ubuntu runner")
    codename = release["VERSION_CODENAME"].strip('"')
    apt_directory = Path("/etc/apt")
    if args.install:
        install_packages(apt_directory, codename, args.install, args.start_index)
    else:
        archive = select_archive(codename, start_index=args.start_index)
        changed = configure(apt_directory, archive)
        print(f"Configured direct HTTPS Ubuntu archives; {len(changed)} source files updated")
        print("APT retries/timeouts are bounded; incomplete index updates remain fatal")
