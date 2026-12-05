#!/usr/bin/env python3
"""Restore and verify the sealed Project Z replay prompts in this checkout."""

import json
import os
import runpy
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).absolute().parents[2]
ARCHIVE = "1730a3417a735fb6451a03b77426e2b915e3072e"
PACK = ROOT / "scope-z/prompts"
ASSEMBLER = PACK / "assemble.py"
BUILDER = ROOT / "scope-z/orchestration/build_execution_pack.py"
LOCK = "scope-z/locks/execution-pack.json"
PHASE_PROMPTS = tuple(f"seeds/z{phase}.seed.md" for phase in range(6))


def git(*args, check=True):
    return subprocess.run(
        ["git", "--no-replace-objects", "-C", str(ROOT), *args],
        env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
        capture_output=True,
        check=check,
        timeout=120,
    )


def require_revision(revision):
    if git("cat-file", "-e", f"{revision}^{{commit}}", check=False).returncode:
        try:
            git("fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head",
                "--depth=1", "origin", revision)
        except subprocess.CalledProcessError as error:
            detail = error.stderr.decode(errors="replace").strip()
            raise RuntimeError(f"Cannot fetch replay revision {revision} from origin: {detail}") from error
    git("cat-file", "-e", f"{revision}^{{commit}}")


def run_check(script, *args):
    subprocess.run(
        [sys.executable, str(script), *args],
        cwd=ROOT,
        env={**os.environ, "GIT_NO_REPLACE_OBJECTS": "1"},
        check=True,
        timeout=120,
    )


def restore():
    assembler = runpy.run_path(str(BUILDER))["reviewed_assembler"]()
    require_revision(ARCHIVE)
    with assembler.SafeTree(ROOT) as tree:
        lock_bytes = tree.read(LOCK)
        if lock_bytes != git("show", f"{ARCHIVE}:{LOCK}").stdout:
            raise RuntimeError("The current execution pack differs from the archived seal")
        lock = json.loads(lock_bytes)
        require_revision(lock["sourceBase"]["commit"])
        members = {member["path"]: member for member in lock["members"]}
        phase_paths = [f"scope-z/prompts/{path}" for path in PHASE_PROMPTS]
        role_paths = lock["roleSeeds"]
        archived = {}
        missing = set()
        for path in (*phase_paths, *role_paths):
            body = git("show", f"{ARCHIVE}:{path}").stdout
            if assembler.record(path, body) != members[path]:
                raise RuntimeError(f"Archived prompt differs from its seal: {path}")
            previous = tree.optional(path)
            if previous is None:
                missing.add(path)
            elif previous != body:
                raise RuntimeError(f"Refusing to replace edited replay prompt: {path}")
            archived[path] = body

    with assembler.SafeTree(PACK, writable=True) as pack:
        for path, root_path in zip(PHASE_PROMPTS, phase_paths, strict=True):
            pack.write(path, archived[root_path])

    run_check(ASSEMBLER, "check")
    if missing.intersection(role_paths):
        run_check(BUILDER)
    run_check(BUILDER, "--check")


if __name__ == "__main__":
    try:
        restore()
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(f"Project Z replay restore failed: {error}")
