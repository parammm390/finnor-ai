"""Build locked Z4 test assets once; refuse mismatched artifacts before installing.

This prepares existing native CI processes. It grants no runtime/effect admission
and makes no byte-reproducibility, proof-security or phase-completion claim.
"""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

from reconstruct import (DEFAULT_RUST_TARGET, RUST_TARGETS, canonical, digest_bytes,
                         digest_file, git, native_build_identity, pinned_rust)

NATIVE = "finnor-os/packages/epistemic-runtime/native/z4-execution-proof"
RECIPE = "finnor-os/scripts/project-z/z4"
RECIPES = [f"{RECIPE}/{name}" for name in
           ("ci-native.py", "reconstruct.py", "install-rust.py", "toolchain-pins.json")]
MEMBERS = {"receipt.json", "build-identity.json", "z4-proof", "z4-field-falsifier"}
QUALIFICATION = "COMPILED_NATIVE_ASSET_INSTALLATION_ONLY_NOT_PHASE_OR_SECURITY_ACCEPTANCE"
BUILD_SETTINGS = {
    "profile": "release", "bins": True, "frozen": True, "offline": True,
    "cargoBuildJobs": "2", "rayonNumThreads": "2", "language": "C.UTF-8",
    "rustFlags": "--remap-path-prefix=<native>=/finnor-z4-reconstruction",
}
# These are outputs, never inputs. Everything else committed below the native
# root is included, including future nested Rust modules, build.rs, generated
# schemas, fixture/data files and compiler configuration.
NATIVE_OUTPUTS = {f"{NATIVE}/build-identity.json"}
UNPROVEN_NATIVE_INPUTS = [
    "system-linker-and-transitive-libraries",
    "dependency-build-script-filesystem-and-executable-reads",
]


def require(condition, code):
    if not condition:
        raise ValueError(code)


def read_json(path):
    require(path.is_file() and not path.is_symlink() and path.stat().st_size <= 65536,
            "Z4_CI_METADATA_BOUND_OR_TYPE")
    return json.loads(path.read_text())


def source_file(repository, relative):
    require(not repository.is_symlink(), "Z4_CI_SOURCE_FILE_TYPE")
    parts = Path(relative).parts
    require(parts and not Path(relative).is_absolute() and ".." not in parts,
            "Z4_CI_SOURCE_FILE_TYPE")
    path = repository
    for index, part in enumerate(parts):
        path = path / part
        require(not path.is_symlink(), "Z4_CI_SOURCE_FILE_TYPE")
        require(path.is_file() if index == len(parts) - 1 else path.is_dir(),
                "Z4_CI_SOURCE_FILE_TYPE")
    return path


def source_identity(repository, expected):
    require(re.fullmatch(r"[0-9a-f]{40}", expected) is not None, "Z4_CI_FULL_SOURCE_SHA_REQUIRED")
    require(git(repository, "rev-parse", "HEAD") == expected, "Z4_CI_SOURCE_HEAD_MISMATCH")
    entries = committed_inputs(repository)
    # Build the committed inputs, rather than label an uncommitted repair as HEAD.
    for item in entries:
        relative = item["path"]
        path = source_file(repository, relative)
        require((bool(path.stat().st_mode & 0o111)) == (item["mode"] == "100755"),
                "Z4_CI_SOURCE_MODE_CHANGED")
        committed = subprocess.run(["git", "-C", str(repository), "show", f"HEAD:{relative}"],
                                   capture_output=True, check=True).stdout
        require(digest_bytes(committed) == digest_file(path), "Z4_CI_SOURCE_DIRTY")
    return {"sourceCommit": expected, "sourceTree": git(repository, "rev-parse", "HEAD^{tree}"),
            "recipeSha256": digest_bytes(canonical([
                {"path": path, "sha256": digest_file(repository / path)} for path in RECIPES]))}


def committed_inputs(repository):
    """Closed inventory of repository inputs, independent of release identity.

    Cargo reads .cargo/config from the working directory and its ancestors. Bind
    those directories as well; missing/deleted configuration changes the list.
    A dirty/untracked input is refused instead of certified as committed source.
    This proves the repository part only. Host and dependency build-script reads
    are explicitly unproven until a hermetic builder establishes their closure.
    """
    native = Path(NATIVE)
    scopes = [NATIVE, *RECIPES]
    scopes.extend(str(parent / ".cargo") for parent in [native, *native.parents])
    raw = subprocess.run(["git", "-C", str(repository), "ls-tree", "-rz", "HEAD", "--", *scopes],
                         check=True, capture_output=True).stdout
    entries = []
    for record in raw.split(b"\0"):
        if not record:
            continue
        metadata, name = record.split(b"\t", 1)
        mode, kind, _object = metadata.decode().split(" ")
        relative = name.decode("utf-8")
        if relative in NATIVE_OUTPUTS:
            continue
        require(kind == "blob" and mode in {"100644", "100755"}, "Z4_CI_SOURCE_FILE_TYPE")
        path = source_file(repository, relative)
        entries.append({"path": relative, "mode": mode, "sha256": digest_file(path)})
    require(set(RECIPES).issubset({item["path"] for item in entries}), "Z4_CI_RECIPE_MISSING")
    # Do not accidentally compile an untracked nested module or build script.
    untracked = subprocess.run(["git", "-C", str(repository), "ls-files", "--others",
                                "-z", "--", *scopes],
                               check=True, capture_output=True).stdout
    output_directories = {f"{NATIVE}/{name}/" for name in
                          ("target", ".cargo-home", ".toolchain", "bin")}
    unexpected = [path.decode("utf-8") for path in untracked.split(b"\0") if path]
    require(not any(path not in NATIVE_OUTPUTS
                    and not any(path.startswith(prefix) for prefix in output_directories)
                    for path in unexpected), "Z4_CI_UNTRACKED_BUILD_INPUT")
    return sorted(entries, key=lambda item: item["path"])


def input_closure(repository, expected, target):
    source = source_identity(repository, expected)
    entries = committed_inputs(repository)
    pins = pinned_rust(repository / RECIPE / "toolchain-pins.json", target)
    closure = {"schema": "finnor.z4.native-inputs.v1", "target": target,
               "files": entries, "settings": BUILD_SETTINGS, "rustPins": pins,
               "dependencyClosureProven": False,
               "unprovenInputs": UNPROVEN_NATIVE_INPUTS}
    return source, closure, digest_bytes(canonical(closure))


def executable_inputs(compiler):
    observed = {"rustc": compiler / "rustc", "cargo": compiler / "cargo",
                "python": Path(sys.executable)}
    for name in ("cc", "ld", "ar"):
        executable = shutil.which(name, path="/usr/bin:/bin")
        if executable:
            observed[name] = Path(executable)
    # Hash executed bytes, not executable names/version strings. These direct
    # observations deliberately do not claim their transitive closure is proven.
    return {name: {"sha256": digest_file(path.resolve())}
            for name, path in sorted(observed.items())}


def content_identity(closure_digest, identity, executables):
    return {"schema": "finnor.z4.native-component.v1",
            "inputClosureSha256": closure_digest,
            "target": identity["target"], "executableInputs": executables,
            "dependencyClosureProven": False, "unprovenInputs": UNPROVEN_NATIVE_INPUTS,
            "outputs": {"buildIdentitySha256": digest_bytes(canonical(identity)),
                        "binarySha256": identity["binarySha256"],
                        "diagnosticBinarySha256": identity["diagnosticBinarySha256"]}}


def inspect_closure(a):
    source, closure, closure_digest = input_closure(a.repository, a.expected_sha, a.target)
    print(json.dumps({"status": "RERUN_REQUIRED", **source,
                      "inputClosureSha256": closure_digest, "closure": closure,
                      "qualification": QUALIFICATION}, sort_keys=True))


def atomic_file(path, data, mode):
    require(not path.is_symlink(), "Z4_CI_INSTALL_SYMLINK")
    fd, name = tempfile.mkstemp(prefix=".z4-ci-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fchmod(stream.fileno(), mode)
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def prepare(a):
    source, closure, closure_digest = input_closure(a.repository, a.expected_sha, a.target)
    require(a.output.is_absolute() and not a.output.exists(), "Z4_CI_NEW_OUTPUT_REQUIRED")
    require(a.work.is_absolute() and not a.work.exists(), "Z4_CI_NEW_WORK_REQUIRED")
    a.work.mkdir(mode=0o700, parents=True)
    a.output.mkdir(mode=0o700, parents=True)
    native = a.repository / NATIVE
    pins = pinned_rust(a.repository / RECIPE / "toolchain-pins.json", a.target)
    toolchain = a.toolchain_root or a.work / "rust"
    if not a.toolchain_root:
        subprocess.run([sys.executable, "-B", str(a.repository / RECIPE / "install-rust.py"),
                        "--prefix", str(toolchain), "--target", a.target], check=True, timeout=1200)
    toolchain_receipt = read_json(toolchain / "receipt.json")
    require(toolchain_receipt["version"] == pins["version"]
            and toolchain_receipt["target"] == pins["target"]
            and [{k: c[k] for k in ("component", "url", "sha256")}
                 for c in toolchain_receipt["components"]] == pins["components"],
            "Z4_CI_TOOLCHAIN_RECEIPT_MISMATCH")
    # Recheck the original downloaded bytes, including when using a local owned cache.
    for item in pins["components"]:
        archive = toolchain / item["url"].rsplit("/", 1)[1]
        require(digest_file(archive) == item["sha256"], "Z4_CI_TOOLCHAIN_ARCHIVE_CHANGED")
    compiler = toolchain / "installed/bin"
    env = {"PATH": str(compiler) + ":/usr/bin:/bin", "HOME": str(a.work),
           "CARGO_HOME": str(a.work / "cargo-home"), "CARGO_NET_GIT_FETCH_WITH_CLI": "true",
           "CARGO_BUILD_JOBS": "2", "RAYON_NUM_THREADS": "2", "LANG": "C.UTF-8",
           "RUSTFLAGS": f"--remap-path-prefix={native}=/finnor-z4-reconstruction"}
    compiler_info = subprocess.run([str(compiler / "rustc"), "--version", "--verbose"], env=env,
                                   check=True, capture_output=True, text=True).stdout.splitlines()
    require(f"host: {a.target}" in compiler_info, "Z4_CI_COMPILER_TARGET_MISMATCH")
    rustc = compiler_info[0]
    require(rustc.startswith(f"rustc {pins['version']} "), "Z4_CI_COMPILER_VERSION_MISMATCH")
    vendor = a.work / "vendor"
    config = a.work / "vendor.toml"
    # Public dependency transport may require the host's proxy. Never inherit
    # product/database credentials, Git credential helpers or the complete host env.
    transport = {**env, **{key: os.environ[key] for key in
        ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
         "http_proxy", "https_proxy", "all_proxy", "no_proxy") if key in os.environ}}
    with config.open("xb") as out, (a.work / "vendor.log").open("xb") as log:
        subprocess.run([str(compiler / "cargo"), "vendor", "--locked", str(vendor)],
                       cwd=native, env=transport, stdout=out, stderr=log, check=True, timeout=1200)
    env["CARGO_NET_OFFLINE"] = "true"
    with (a.work / "build.log").open("xb") as log:
        subprocess.run([str(compiler / "cargo"), "build", "--frozen", "--release", "--bins",
                        "--target-dir", str(a.work / "target"), "--config", str(config)],
                       cwd=native, env=env, stdout=log, stderr=subprocess.STDOUT,
                       check=True, timeout=2400)
    require(source_identity(a.repository, a.expected_sha) == source, "Z4_CI_BUILD_SOURCE_MOVED")
    proof = a.work / "target/release/finnor-z4-execution-proof"
    diagnostic = a.work / "target/release/z4-field-falsifier"
    identity = native_build_identity(native, proof, diagnostic, rustc, a.target)
    component = content_identity(closure_digest, identity, executable_inputs(compiler))
    for name, path in (("z4-proof", proof), ("z4-field-falsifier", diagnostic)):
        require(0 < path.stat().st_size <= 64 * 1024**2, "Z4_CI_BINARY_BOUND")
        atomic_file(a.output / name, path.read_bytes(), 0o500)
    identity_bytes = (json.dumps(identity, indent=2) + "\n").encode()
    atomic_file(a.output / "build-identity.json", identity_bytes, 0o600)
    receipt = {"schema": "finnor.z4.ci-assets.v1", **source,
               "identitySha256": digest_bytes(identity_bytes),
               "binarySha256": identity["binarySha256"],
               "diagnosticBinarySha256": identity["diagnosticBinarySha256"],
               "toolchainReceiptSha256": digest_file(toolchain / "receipt.json"),
               "compilerSha256": digest_file(compiler / "rustc"),
               "cargoSha256": digest_file(compiler / "cargo"),
               "component": component,
               "componentSha256": digest_bytes(canonical(component)),
               "inputClosure": closure,
               "buildMode": "cargo-vendor-locked-then-build-frozen-offline",
               "qualification": QUALIFICATION}
    atomic_file(a.output / "receipt.json", (json.dumps(receipt, indent=2) + "\n").encode(), 0o600)
    print(json.dumps({"status": "PREPARED", **receipt}))


def install(a):
    source = source_identity(a.repository, a.expected_sha)
    require(a.artifact.is_absolute() and a.artifact.is_dir() and not a.artifact.is_symlink(),
            "Z4_CI_ARTIFACT_DIRECTORY")
    require({p.name for p in a.artifact.iterdir()} == MEMBERS, "Z4_CI_ARTIFACT_MEMBERS")
    for path in a.artifact.iterdir():
        require(path.is_file() and not path.is_symlink() and 0 < path.stat().st_size <= 64 * 1024**2,
                "Z4_CI_ARTIFACT_FILE_TYPE_OR_BOUND")
    receipt = read_json(a.artifact / "receipt.json")
    identity = read_json(a.artifact / "build-identity.json")
    require(receipt["schema"] == "finnor.z4.ci-assets.v1"
            and receipt["qualification"] == QUALIFICATION, "Z4_CI_RECEIPT_SCHEMA")
    require(all(receipt[key] == value for key, value in source.items()), "Z4_CI_ARTIFACT_SOURCE_MISMATCH")
    require(digest_file(a.artifact / "build-identity.json") == receipt["identitySha256"],
            "Z4_CI_ARTIFACT_IDENTITY_CHANGED")
    pins = pinned_rust(a.repository / RECIPE / "toolchain-pins.json", a.target)
    require(identity["rustc"].startswith(f"rustc {pins['version']} "), "Z4_CI_COMPILER_VERSION_MISMATCH")
    expected = native_build_identity(a.repository / NATIVE, a.artifact / "z4-proof",
                                     a.artifact / "z4-field-falsifier", identity["rustc"], a.target)
    require(identity == expected and receipt["binarySha256"] == identity["binarySha256"]
            and receipt["diagnosticBinarySha256"] == identity["diagnosticBinarySha256"],
            "Z4_CI_ARTIFACT_NATIVE_IDENTITY_MISMATCH")
    # New producers retain a content identity separate from the exact release
    # inclusion above. Old receipts still follow the original exact-SHA path.
    # Neither format authorizes cross-SHA reuse of an unproven build closure.
    if "component" in receipt:
        _, closure, closure_digest = input_closure(a.repository, a.expected_sha, a.target)
        component = receipt["component"]
        require(receipt["inputClosure"] == closure
                and component == content_identity(closure_digest, identity, component["executableInputs"])
                and receipt["componentSha256"] == digest_bytes(canonical(component)),
                "Z4_CI_ARTIFACT_COMPONENT_MISMATCH")
        require(component["executableInputs"]["rustc"]["sha256"] == receipt["compilerSha256"]
                and component["executableInputs"]["cargo"]["sha256"] == receipt["cargoSha256"],
                "Z4_CI_ARTIFACT_EXECUTABLE_MISMATCH")
    native = a.repository / NATIVE
    require(not native.is_symlink() and not (native / "bin").is_symlink(), "Z4_CI_INSTALL_SYMLINK")
    destinations = [(a.artifact / name, native / "bin" / name, 0o500)
                    for name in ("z4-proof", "z4-field-falsifier")]
    identity_dir = native / "bin" if a.image_context else native
    destinations.append((a.artifact / "build-identity.json", identity_dir / "build-identity.json", 0o600))
    # Preparation is allowed only in a fresh checkout, or idempotently for this exact build.
    for src, dst, _ in destinations:
        require(not dst.is_symlink(), "Z4_CI_INSTALL_SYMLINK")
        if dst.parent.name == "bin" and dst.exists():
            require(dst.is_file() and digest_file(dst) == digest_file(src), "Z4_CI_EXISTING_BINARY_DIFFERS")
    # All validations precede the first write. Runtime identity also rejects partial crash installs.
    (native / "bin").mkdir(mode=0o700, exist_ok=True)
    for src, dst, mode in destinations:
        atomic_file(dst, src.read_bytes(), mode)
    print(json.dumps({"status": "INSTALLED", **source, "binarySha256": identity["binarySha256"],
                      "qualification": QUALIFICATION}))


def rebind(a):
    """Materialize an exact-SHA inclusion without relabelling a build's origin.

    The expected proof digest MUST come from the release verifier's authenticated
    result, outside the downloaded component artifact. A hash stored alongside
    cached JSON is not provenance. The general verifier checks the producing run,
    workflow, attempt, immutable artifact digest and policy. This local verifier
    independently checks all claimed bytes/inputs before any output write.

    Today's builder deliberately cannot reach the output branch: its native
    linker/dependency read closure is not proven. Keep that refusal until the
    owning builder can establish a hermetic executable closure.
    """
    source, closure, closure_digest = input_closure(a.repository, a.expected_sha, a.target)
    require(re.fullmatch(r"[0-9a-f]{64}", a.trusted_inclusion_sha256 or "") is not None,
            "Z4_CI_TRUSTED_INCLUSION_DIGEST_REQUIRED")
    require(a.inclusion.is_absolute()
            and digest_file(a.inclusion) == a.trusted_inclusion_sha256,
            "Z4_CI_INCLUSION_DIGEST_MISMATCH")
    proof = read_json(a.inclusion)
    require(proof["schema"] == "finnor.component-inclusion.v1"
            and proof["component"] == "z4-native", "Z4_CI_INCLUSION_SCHEMA")
    require(all(proof[key] == value for key, value in source.items())
            and proof["target"] == a.target
            and proof["componentInputDigest"] == closure_digest,
            "Z4_CI_INCLUSION_SOURCE_MISMATCH")
    provenance = proof["trustedProvenance"]
    require(isinstance(provenance, dict)
            and all(provenance.get(key) for key in
                    ("repository", "runId", "runAttempt", "workflowPath", "artifactId", "artifactDigest")),
            "Z4_CI_INCLUSION_PROVENANCE_REQUIRED")
    require(a.artifact.is_absolute() and a.artifact.is_dir() and not a.artifact.is_symlink(),
            "Z4_CI_ARTIFACT_DIRECTORY")
    require({p.name for p in a.artifact.iterdir()} == MEMBERS, "Z4_CI_ARTIFACT_MEMBERS")
    for path in a.artifact.iterdir():
        require(path.is_file() and not path.is_symlink() and 0 < path.stat().st_size <= 64 * 1024**2,
                "Z4_CI_ARTIFACT_FILE_TYPE_OR_BOUND")
    manifest = proof["artifactFiles"]
    require(isinstance(manifest, list) and len(manifest) == len(MEMBERS)
            and {item["path"] for item in manifest} == MEMBERS, "Z4_CI_INCLUSION_ARTIFACT_MEMBERS")
    for item in manifest:
        path = a.artifact / item["path"]
        require(item["sha256"] == digest_file(path), "Z4_CI_INCLUSION_ARTIFACT_CHANGED")
        if "mode" in item:
            require(item["mode"] == format(path.stat().st_mode & 0o777, "04o"),
                    "Z4_CI_INCLUSION_ARTIFACT_MODE_CHANGED")
    receipt = read_json(a.artifact / "receipt.json")
    identity = read_json(a.artifact / "build-identity.json")
    require(receipt["schema"] == "finnor.z4.ci-assets.v1"
            and receipt["qualification"] == QUALIFICATION, "Z4_CI_RECEIPT_SCHEMA")
    require(proof["originalEvidenceSha256"] == digest_file(a.artifact / "receipt.json")
            and proof["originalSourceCommit"] == receipt["sourceCommit"],
            "Z4_CI_INCLUSION_ORIGIN_MISMATCH")
    require(digest_file(a.artifact / "build-identity.json") == receipt["identitySha256"],
            "Z4_CI_ARTIFACT_IDENTITY_CHANGED")
    pins = pinned_rust(a.repository / RECIPE / "toolchain-pins.json", a.target)
    require(identity["rustc"].startswith(f"rustc {pins['version']} "), "Z4_CI_COMPILER_VERSION_MISMATCH")
    expected = native_build_identity(a.repository / NATIVE, a.artifact / "z4-proof",
                                     a.artifact / "z4-field-falsifier", identity["rustc"], a.target)
    require(identity == expected and receipt["binarySha256"] == identity["binarySha256"]
            and receipt["diagnosticBinarySha256"] == identity["diagnosticBinarySha256"],
            "Z4_CI_ARTIFACT_NATIVE_IDENTITY_MISMATCH")
    require(all(key in receipt for key in ("component", "inputClosure", "componentSha256")),
            "Z4_CI_UNPROVEN_DEPENDENCY_CLOSURE")
    component = receipt["component"]
    require(receipt["inputClosure"] == closure
            and receipt["recipeSha256"] == source["recipeSha256"]
            and component == content_identity(closure_digest, identity, component["executableInputs"])
            and receipt["componentSha256"] == digest_bytes(canonical(component)),
            "Z4_CI_ARTIFACT_COMPONENT_MISMATCH")
    require(component["executableInputs"]["rustc"]["sha256"] == receipt["compilerSha256"]
            and component["executableInputs"]["cargo"]["sha256"] == receipt["cargoSha256"],
            "Z4_CI_ARTIFACT_EXECUTABLE_MISMATCH")
    require(proof["closureProven"] is True
            and closure["dependencyClosureProven"] is True
            and component["dependencyClosureProven"] is True,
            "Z4_CI_UNPROVEN_DEPENDENCY_CLOSURE")
    require(a.output.is_absolute() and not a.output.exists(), "Z4_CI_NEW_OUTPUT_REQUIRED")
    require(source_identity(a.repository, a.expected_sha) == source, "Z4_CI_BUILD_SOURCE_MOVED")
    rebound = {**receipt, **source,
               "buildOrigin": receipt.get("buildOrigin", {
                   "sourceCommit": receipt["sourceCommit"], "sourceTree": receipt["sourceTree"],
                   "receiptSha256": digest_file(a.artifact / "receipt.json")}),
               "inclusion": proof, "inclusionSha256": a.trusted_inclusion_sha256}
    a.output.mkdir(mode=0o700, parents=True)
    for name in sorted(MEMBERS - {"receipt.json"}):
        atomic_file(a.output / name, (a.artifact / name).read_bytes(),
                    0o500 if name in {"z4-proof", "z4-field-falsifier"} else 0o600)
    atomic_file(a.output / "receipt.json", (json.dumps(rebound, indent=2) + "\n").encode(), 0o600)
    print(json.dumps({"status": "REBOUND", **source, "componentSha256": receipt["componentSha256"],
                      "inclusionSha256": a.trusted_inclusion_sha256, "qualification": QUALIFICATION}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("prepare", "install", "closure", "rebind"):
        command = commands.add_parser(name)
        command.add_argument("--repository", type=Path, required=True)
        command.add_argument("--expected-sha", required=True)
        command.add_argument("--target", choices=RUST_TARGETS, default=DEFAULT_RUST_TARGET)
        if name == "prepare":
            command.add_argument("--output", type=Path, required=True)
            command.add_argument("--work", type=Path, required=True)
            command.add_argument("--toolchain-root", type=Path)
        elif name == "install":
            command.add_argument("--artifact", type=Path, required=True)
            command.add_argument("--image-context", action="store_true",
                                 help="place the identity with the binaries in the ignored image inputs")
        elif name == "rebind":
            command.add_argument("--artifact", type=Path, required=True)
            command.add_argument("--output", type=Path, required=True)
            command.add_argument("--inclusion", type=Path, required=True)
            command.add_argument("--trusted-inclusion-sha256", required=True,
                                 help="digest from authenticated verifier output, never from cached JSON")
    args = parser.parse_args()
    require(args.repository.is_absolute(), "Z4_CI_ABSOLUTE_REPOSITORY_REQUIRED")
    {"prepare": prepare, "install": install, "closure": inspect_closure, "rebind": rebind}[args.command](args)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as error:
        # No arbitrary log/error payloads enter the shared receipt.
        code = str(error) if isinstance(error, ValueError) and re.fullmatch(r"Z4_[A-Z_]+", str(error)) else "Z4_CI_PREPARATION_FAILED"
        print(json.dumps({"status": "REFUSED", "code": code}), file=sys.stderr)
        sys.exit(1)
