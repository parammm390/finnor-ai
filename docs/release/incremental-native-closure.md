# Native Z4 evidence and release inclusion

The Z4 installer still binds the release's **full commit SHA, Git tree, recipe
digest and exact artifact bytes**. Native content identity is now recorded
separately, but the current builder's dependency closure is not proven. Native
builds therefore continue to run. No native cache hit, native speedup or successful
cross-SHA installation is established by this change.

## What is bound

[`ci-native.py`](../../finnor-os/scripts/project-z/z4/ci-native.py) exports a
`closure` command and adds a component record to newly prepared v1 receipts:

```sh
python3 -B finnor-os/scripts/project-z/z4/ci-native.py closure \
  --repository "$GITHUB_WORKSPACE" --expected-sha "$SOURCE_SHA" \
  --target x86_64-unknown-linux-gnu
```

The returned `inputClosureSha256` hashes canonical, sorted-key JSON of `closure`.
It includes the target architecture, every committed native input except the
generated build-identity output, the four build recipes, ancestor Cargo
configuration, Git executable modes, Cargo lock, Rust archive pins and explicit
compiler settings. The recursive inventory includes future nested Rust modules,
`build.rs`, generated schemas and fixture/data files. Missing, changed, symlinked
or untracked inputs are refused, including ignored untracked build scripts.

Preparation records SHA-256 hashes of the observed `rustc`, `cargo`, Python, C
compiler, linker and archiver executable bytes. The component identity binds those
observations and the native input digest to the output binary and identity
digests. It contains no release SHA or repository tree. A web-only commit can
therefore leave the component identity unchanged while changing the exact release
identity.

The existing `finnor.z4.native-build.v1` runtime identity is unchanged. It retains
its original top-level Rust source inventory and consumer contract. The additional
component envelope covers the broader repository input inventory; it does not
silently reinterpret that runtime schema. Original v1 receipts without the new
fields still require all original exact-source and artifact checks. They cannot
be promoted to reusable evidence.

## Why reuse currently refuses

The pinned Rust downloads do not prove the host linker's transitive libraries or
all filesystem and executable reads by dependency build scripts. The descriptor
therefore explicitly reports:

```json
{
  "dependencyClosureProven": false,
  "unprovenInputs": [
    "system-linker-and-transitive-libraries",
    "dependency-build-script-filesystem-and-executable-reads"
  ]
}
```

Fresh compilation remains permitted under the existing production contract.
Cross-SHA reuse requires a future builder to establish the missing closure. A
proof's `closureProven: true` flag cannot override the independently computed
descriptor. No environment variable or command-line switch bypasses this refusal.

## Fresh inclusion contract

The `rebind` interface accepts a `finnor.component-inclusion.v1` proof and a
separately supplied `--trusted-inclusion-sha256`. That expected digest must come
from authenticated release-verifier output, outside the component archive. An
adjacent checksum file or self-reported producer JSON provides no trust.

The proof binds the new source commit, tree, recipe, native input digest and
architecture to the original receipt SHA-256 and source commit. It lists each
artifact member's path and SHA-256; an optional mode uses four-digit octal text
such as `0500`. Its provenance fields identify the repository, workflow, run,
attempt, artifact ID and immutable artifact digest. The release verifier owns
authentication of that provenance. The native verifier independently checks the
proof digest, source inputs, output bytes, native identity and closure before any
write. An eventual permitted rebound receipt preserves the original build
origin and component identity under its fresh release inclusion.

With today's descriptor, the final dependency-closure check always refuses with
`Z4_CI_UNPROVEN_DEPENDENCY_CLOSURE`. The ordinary `prepare` and `install` path
remains the executable production path.

## Observed controls

Run the focused boundary controls with:

```sh
python3 -B finnor-os/scripts/project-z/z4/test_ci_native.py
```

The 16 controls use a disposable Git repository and explicitly synthetic ELF
fixtures. They test exact-source installation, compatibility of original v1
receipts, and stable content across a web edit while old-SHA installation and
unproven rebinding refuse. Native generated-schema, compiler archive-pin, nested
module, executable-mode and ancestor Cargo configuration changes invalidate the
appropriate input identity. Ignored untracked build scripts, the wrong
architecture, changed output bytes, altered component metadata, an untrusted
proof digest, a proof for another SHA and an artifact changed after proof creation
are rejected before writing installed files or a rebound artifact.
Source and recipe directory symlinks are also refused before following them.

These are verifier controls, not compiled-prover evidence. This task did not run
a Rust build or the built-native `ci-assets-e2e.mjs` flow. The existing CI owner
continues to run that real artifact validation after preparation.
