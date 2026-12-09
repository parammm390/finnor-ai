"""Install only pinned official components into an exclusively owned prefix."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
import urllib.request

from reconstruct import DEFAULT_RUST_TARGET, RUST_TARGETS, pinned_rust

BASE = "https://static.rust-lang.org/dist/"


def fetch_component(prefix, version, target, pin):
    component = pin["component"]
    name = f"{component}-{version}-{target}"
    archive = prefix / f"{name}.tar.xz"
    url = BASE + archive.name
    with urllib.request.urlopen(url + ".sha256", timeout=60) as response:
        expected = response.read(4096).decode().split()[0]
    if pin["url"] != url or pin["sha256"] != expected:
        raise ValueError("official checksum does not match the sealed component pin")
    with urllib.request.urlopen(url, timeout=180) as response, archive.open("xb") as output:
        count = 0
        while chunk := response.read(1024 * 1024):
            count += len(chunk)
            if count > 256 * 1024 * 1024:
                raise ValueError("component byte bound")
            output.write(chunk)
    with archive.open("rb") as downloaded:
        actual = hashlib.file_digest(downloaded, "sha256").hexdigest()
    if actual != expected:
        raise ValueError("official component hash mismatch")
    return name, archive, {"component": component, "url": url, "sha256": actual, "bytes": count}


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--prefix", type=Path, required=True)
    p.add_argument("--target", choices=RUST_TARGETS, default=DEFAULT_RUST_TARGET)
    a = p.parse_args()
    prefix = a.prefix
    if not prefix.is_absolute() or prefix.exists():
        raise ValueError("A new absolute owned prefix is required")
    prefix.mkdir(mode=0o700, parents=True)
    pins = pinned_rust(Path(__file__).resolve().parent / "toolchain-pins.json", a.target)
    pinned = {item["component"]: item for item in pins["components"]}
    # Downloads share no destination. Begin installation only after every
    # component on disk matches both its official checksum and the sealed pin.
    with ThreadPoolExecutor(max_workers=3) as downloads:
        futures = [downloads.submit(fetch_component, prefix, pins["version"], a.target, pinned[component])
                   for component in ("rustc", "rust-std", "cargo")]
        verified = [future.result() for future in futures]

    receipt = []
    for name, archive, component_receipt in verified:
        with tarfile.open(archive) as t:
            t.extractall(prefix, filter="data")
        subprocess.run([str(prefix/name/"install.sh"), "--disable-ldconfig",
                        "--prefix="+str(prefix/"installed")], check=True,
                       cwd=prefix, timeout=180)
        receipt.append(component_receipt)
        shutil.rmtree(prefix/name)
    body = {"version": pins["version"], "target": a.target, "components": receipt}
    (prefix/"receipt.json").write_text(json.dumps(body, indent=2)+"\n")
    print(json.dumps(body))


if __name__ == "__main__": main()
