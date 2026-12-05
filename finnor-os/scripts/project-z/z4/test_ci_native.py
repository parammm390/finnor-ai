"""Verifier boundary controls using synthetic ELF fixtures, never build evidence.

The expected outcomes are filesystem observations: exact-source installation,
unchanged content across a web commit, changed closure on schema/compiler edits,
and no destination write after rejection. These tests do not execute Rust or
qualify the native prover; existing ci-assets-e2e owns the built-binary check.
"""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest


HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
SPEC = importlib.util.spec_from_file_location("ci_native", HERE / "ci-native.py")
CI = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CI)


class NativeEvidenceBoundary(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="z4-input-closure-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.repository = self.root / "repository"
        self.repository.mkdir()
        self.native = self.repository / CI.NATIVE
        self.native.mkdir(parents=True)
        (self.native / "src").mkdir()
        for name, value in {
            "Cargo.toml": '[package]\nname="fixture"\nversion="0.1.0"\n',
            "Cargo.lock": "version = 4\n", "rust-toolchain.toml": '[toolchain]\nchannel="1.92.0"\n',
            "supervise.py": "# fixture supervisor\n", "src/main.rs": "fn main() {}\n",
            "src/request-schema.json": '{"type":"integer"}\n',
        }.items():
            (self.native / name).write_text(value)
        for relative in CI.RECIPES:
            target = self.repository / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(HERE / Path(relative).name, target)
        self.git("init", "-q")
        self.git("config", "user.name", "Native verifier fixture")
        self.git("config", "user.email", "native-verifier@example.invalid")
        self.commit()
        self.target = CI.DEFAULT_RUST_TARGET
        self.artifact = self.root / "artifact"
        self.artifact.mkdir()
        self.make_artifact()

    def git(self, *args):
        return subprocess.run(["git", "-C", str(self.repository), *args], check=True,
                              capture_output=True, text=True).stdout.strip()

    def commit(self):
        self.git("add", "--all")
        self.git("commit", "-qm", "verifier fixture")
        self.sha = self.git("rev-parse", "HEAD")

    def descriptor(self):
        return CI.input_closure(self.repository, self.sha, self.target)

    def make_artifact(self):
        # Enough bytes to exercise the installer's ELF target boundary. This is
        # explicitly synthetic and is never executed or counted as a build.
        for name, suffix in (("z4-proof", b"fixture-proof"),
                             ("z4-field-falsifier", b"fixture-falsifier")):
            header = bytearray(64)
            header[:6] = b"\x7fELF\x02\x01"
            header[18:20] = (62).to_bytes(2, "little")
            (self.artifact / name).write_bytes(header + suffix)
        source, closure, digest = self.descriptor()
        identity = CI.native_build_identity(self.native, self.artifact / "z4-proof",
                                             self.artifact / "z4-field-falsifier",
                                             "rustc 1.92.0 (fixture)", self.target)
        identity_bytes = (json.dumps(identity, indent=2) + "\n").encode()
        (self.artifact / "build-identity.json").write_bytes(identity_bytes)
        executables = {name: {"sha256": CI.digest_bytes(name.encode())}
                       for name in ("rustc", "cargo", "python", "cc", "ld", "ar")}
        component = CI.content_identity(digest, identity, executables)
        self.receipt = {"schema": "finnor.z4.ci-assets.v1", **source,
                        "identitySha256": CI.digest_bytes(identity_bytes),
                        "binarySha256": identity["binarySha256"],
                        "diagnosticBinarySha256": identity["diagnosticBinarySha256"],
                        "compilerSha256": executables["rustc"]["sha256"],
                        "cargoSha256": executables["cargo"]["sha256"],
                        "component": component,
                        "componentSha256": CI.digest_bytes(CI.canonical(component)),
                        "inputClosure": closure, "qualification": CI.QUALIFICATION}
        (self.artifact / "receipt.json").write_text(json.dumps(self.receipt) + "\n")

    def arguments(self, **overrides):
        values = {"repository": self.repository, "expected_sha": self.sha,
                  "target": self.target, "artifact": self.artifact, "image_context": True}
        return SimpleNamespace(**{**values, **overrides})

    def inclusion(self):
        source, _closure, digest = self.descriptor()
        return {"schema": "finnor.component-inclusion.v1", "component": "z4-native",
                **source, "target": self.target, "componentInputDigest": digest,
                "artifactFiles": [{"path": name, "sha256": CI.digest_file(self.artifact / name)}
                                  for name in sorted(CI.MEMBERS)],
                "originalEvidenceSha256": CI.digest_file(self.artifact / "receipt.json"),
                "originalSourceCommit": self.receipt["sourceCommit"], "closureProven": True,
                "trustedProvenance": {"repository": "fixture/fixture", "runId": 1,
                                      "runAttempt": 1, "workflowPath": "fixture.yml",
                                      "artifactId": 1, "artifactDigest": "sha256:" + "a" * 64}}

    def rebind_args(self, proof=None):
        path = self.root / "inclusion.json"
        path.write_text(json.dumps(proof or self.inclusion()) + "\n")
        return self.arguments(inclusion=path, trusted_inclusion_sha256=CI.digest_file(path),
                              output=self.root / "rebound")

    def assert_refused_without_write(self, code, function, args):
        with self.assertRaisesRegex(ValueError, code):
            function(args)
        self.assertFalse((self.native / "bin").exists())
        self.assertFalse((self.root / "rebound").exists())

    def test_exact_source_install_preserves_verified_output_bytes(self):
        with contextlib.redirect_stdout(io.StringIO()):
            CI.install(self.arguments())
        for name in ("z4-proof", "z4-field-falsifier", "build-identity.json"):
            self.assertEqual((self.native / "bin" / name).read_bytes(),
                             (self.artifact / name).read_bytes())

    def test_original_v1_receipt_keeps_the_exact_source_install_contract(self):
        for key in ("component", "inputClosure", "componentSha256"):
            self.receipt.pop(key)
        (self.artifact / "receipt.json").write_text(json.dumps(self.receipt) + "\n")
        with contextlib.redirect_stdout(io.StringIO()):
            CI.install(self.arguments())
        self.assertEqual((self.native / "bin/z4-proof").read_bytes(),
                         (self.artifact / "z4-proof").read_bytes())

    def test_original_v1_receipt_cannot_be_promoted_to_reusable_evidence(self):
        for key in ("component", "inputClosure", "componentSha256"):
            self.receipt.pop(key)
        (self.artifact / "receipt.json").write_text(json.dumps(self.receipt) + "\n")
        self.assert_refused_without_write("Z4_CI_UNPROVEN_DEPENDENCY_CLOSURE", CI.rebind,
                                           self.rebind_args())

    def test_web_edit_keeps_component_content_but_requires_new_inclusion(self):
        original_source, _closure, original_digest = self.descriptor()
        original_component = self.receipt["componentSha256"]
        (self.repository / "web.tsx").write_text("export const text = 'changed website'\n")
        self.commit()
        source, _closure, digest = self.descriptor()
        self.assertNotEqual(original_source["sourceCommit"], source["sourceCommit"])
        self.assertNotEqual(original_source["sourceTree"], source["sourceTree"])
        self.assertEqual(original_digest, digest)
        self.assertEqual(original_component, CI.digest_bytes(CI.canonical(self.receipt["component"])))
        self.assert_refused_without_write("Z4_CI_ARTIFACT_SOURCE_MISMATCH", CI.install, self.arguments())
        # Even externally trusted source equivalence cannot waive the known
        # system-tool closure gap. A self-reported true flag cannot unlock it.
        self.assert_refused_without_write("Z4_CI_UNPROVEN_DEPENDENCY_CLOSURE", CI.rebind,
                                           self.rebind_args())

    def test_generated_native_schema_changes_closure(self):
        _source, _closure, before = self.descriptor()
        (self.native / "src/request-schema.json").write_text('{"type":"string"}\n')
        self.commit()
        self.assertNotEqual(before, self.descriptor()[2])

    def test_native_compiler_archive_pin_changes_closure(self):
        _source, _closure, before = self.descriptor()
        pin_path = self.repository / CI.RECIPE / "toolchain-pins.json"
        pins = json.loads(pin_path.read_text())
        pins["rust"]["components"][0]["sha256"] = "0" * 64
        pin_path.write_text(json.dumps(pins) + "\n")
        self.commit()
        self.assertNotEqual(before, self.descriptor()[2])

    def test_nested_source_and_executable_mode_are_bound(self):
        _source, _closure, before = self.descriptor()
        directory = self.native / "src/nested"
        directory.mkdir()
        (directory / "generated.rs").write_text("pub const VALUE: i64 = 7;\n")
        self.commit()
        self.assertNotEqual(before, self.descriptor()[2])
        (self.native / "supervise.py").chmod(0o755)
        with self.assertRaisesRegex(ValueError, "Z4_CI_SOURCE_MODE_CHANGED"):
            self.descriptor()

    def test_ignored_untracked_build_script_is_not_silently_certified(self):
        (self.native / ".gitignore").write_text("build.rs\n")
        self.commit()
        (self.native / "build.rs").write_text("fn main() {}\n")
        with self.assertRaisesRegex(ValueError, "Z4_CI_UNTRACKED_BUILD_INPUT"):
            self.descriptor()

    def test_parent_cargo_configuration_invalidates_native_inputs(self):
        _source, _closure, before = self.descriptor()
        config = self.repository / ".cargo/config.toml"
        config.parent.mkdir()
        config.write_text('[build]\nrustflags=["-C", "opt-level=1"]\n')
        self.commit()
        self.assertNotEqual(before, self.descriptor()[2])

    def test_source_or_recipe_directory_symlink_is_not_a_committed_input(self):
        for index, directory in enumerate((self.native / "src", self.repository / CI.RECIPE)):
            with self.subTest(directory=directory.name):
                outside = self.root / f"outside-{index}"
                directory.rename(outside)
                directory.symlink_to(outside, target_is_directory=True)
                try:
                    with self.assertRaisesRegex(ValueError, "Z4_CI_SOURCE_FILE_TYPE"):
                        self.descriptor()
                finally:
                    directory.unlink()
                    outside.rename(directory)

    def test_wrong_architecture_refuses_before_installing(self):
        self.assert_refused_without_write("Z4_CI_BINARY_TARGET_MISMATCH", CI.install,
                                           self.arguments(target="aarch64-unknown-linux-gnu"))

    def test_changed_output_fails_before_installing(self):
        with (self.artifact / "z4-proof").open("ab") as stream:
            stream.write(b"changed-output")
        self.assert_refused_without_write("Z4_CI_ARTIFACT_NATIVE_IDENTITY_MISMATCH", CI.install,
                                           self.arguments())

    def test_changed_component_metadata_fails_before_installing(self):
        self.receipt["component"]["inputClosureSha256"] = "0" * 64
        self.receipt["componentSha256"] = CI.digest_bytes(CI.canonical(self.receipt["component"]))
        (self.artifact / "receipt.json").write_text(json.dumps(self.receipt) + "\n")
        self.assert_refused_without_write("Z4_CI_ARTIFACT_COMPONENT_MISMATCH", CI.install,
                                           self.arguments())

    def test_untrusted_inclusion_digest_cannot_authorize_rebinding(self):
        args = self.rebind_args()
        args.trusted_inclusion_sha256 = "0" * 64
        self.assert_refused_without_write("Z4_CI_INCLUSION_DIGEST_MISMATCH", CI.rebind, args)

    def test_trusted_proof_for_another_sha_cannot_authorize_rebinding(self):
        proof = self.inclusion()
        proof["sourceCommit"] = "0" * 40
        self.assert_refused_without_write("Z4_CI_INCLUSION_SOURCE_MISMATCH", CI.rebind,
                                           self.rebind_args(proof))

    def test_artifact_change_after_proof_cannot_authorize_rebinding(self):
        args = self.rebind_args()
        with (self.artifact / "z4-proof").open("ab") as stream:
            stream.write(b"changed-after-provenance-check")
        self.assert_refused_without_write("Z4_CI_INCLUSION_ARTIFACT_CHANGED", CI.rebind, args)


if __name__ == "__main__":
    unittest.main()
