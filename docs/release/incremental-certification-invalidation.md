# Replaying certification invalidation

[`certification-invalidation.mjs`](../../scripts/release/certification-invalidation.mjs)
replays six isolated edits against a committed feature snapshot containing the
verifier, policy and harness. It reads the actual production input files and uses
the exported `makePlan` implementation. Run it with the pinned release Node
runtime:

```sh
node scripts/release/certification-invalidation.mjs \
  --repository "$CHECKOUT" --base-sha "$BASE_COMMIT" --output "$NEW_REPORT"
```

`BASE_COMMIT` must be a full commit SHA. The harness and verifier bytes must match
that commit, and the output path must be new. A temporary index and isolated
object database hold each synthetic commit; the original object database is a
read-only alternate. The harness does not check out a revision, update a branch
or write the real index. It checks that HEAD, local refs, index bytes and worktree
status remain unchanged before writing the requested report. Synthetic objects
are removed when the process exits.

## Independent expectations

The expected dependency changes are specified in the harness independently of
the computed plans:

| Isolated edit | Actual input | Workspace contract input changes | Native input changes |
| --- | --- | --- | --- |
| Web title | `src/app/page.tsx` | No | No |
| Worker refusal message | `finnor-os/apps/worker/src/handlers/release-probe.ts` | No | No |
| Shared schema | `finnor-os/apps/api/lib/workspace-config.ts` | Yes | No |
| Generated schema alone | `scripts/generated/workspace-contract.ts` | Yes | No |
| Rust compiler archive checksum | `finnor-os/scripts/project-z/z4/toolchain-pins.json` | No | Yes |
| Shared Node runtime pin | `infra/deployment/release-toolchain.json` | Yes | Yes |

The shared and generated schema cases each add `certification_probe` to the real
`WorkspaceSurfaceSchema` independently. They intentionally leave the other side
unchanged. The compiler-pin cases mutate pins for invalidation observation; they
do not install or qualify the changed toolchains.

The other nine policy components conservatively bind the whole repository and
therefore change for all six edits. Security, readiness and deployment readback
continue to require fresh execution. Any component with an unproven dependency
closure continues to require a rerun even when its repository inputs are
unchanged. Native compilation remains in that category.

Each report retains the base commit/tree, deterministic synthetic commit/tree,
precise mutation, before/after file digests, full component plans, expired input
paths, changed executable-input fields, disposition reasons and independent
oracle observations. It distinguishes an input digest changing from proven
reusable evidence expiring. If the selected Node executable is not the pinned
runtime or its executable closure cannot be established, the workspace check
also remains unproven.

This report establishes invalidation behavior only. It runs no production check,
build or deployment, observes no trusted cache hit, and provides no CPU reduction
claim. The cost ledger and installed-origin readback require their own execution
evidence.

## Observed replay

The [retained six-case report](evidence/incremental-certification/invalidation.json)
was produced from source commit
`a2b3a6b4b5f1bb08369f7f5c3dbcf0ed4261573f`, tree
`7e7d320fba43f63d36e1a32b9586fe047a9a1622`, on Linux x64 with Node `v22.22.3`.
The recorded executable closure was proven for the audited workspace reader.
All **66 component dependency and disposition comparisons passed**, covering all
11 policy components in each of the six isolated cases. HEAD, branch refs, real
index bytes and worktree status remained unchanged across the replay.

| Observed case | Changed component inputs | Unchanged component inputs | Previously reusable evidence that expires |
| --- | ---: | --- | --- |
| Web title | 9 of 11 | Workspace contract; native Z4 | None |
| Worker refusal message | 9 of 11 | Workspace contract; native Z4 | None |
| Shared workspace schema | 10 of 11 | Native Z4 | Workspace contract |
| Generated workspace schema | 10 of 11 | Native Z4 | Workspace contract |
| Native compiler pin | 10 of 11 | Workspace contract | None; native evidence was already unproven |
| Shared Node runtime pin | 11 of 11 | None | Workspace contract |

For web-only and worker-only edits, the workspace check remains eligible to
verify trusted evidence. Native inputs also remain unchanged, but native builds
still require a rerun because the executable dependency closure is unproven.
Changing the generated schema invalidates the workspace check while preserving
native content inputs. Changing the Rust compiler pin invalidates native content
inputs while preserving the workspace check's inputs.

Changing the shared Node pin expires prior workspace evidence and makes its new
closure unproven under the observed executable, which still identifies the
original pinned version. This case correctly records
`RERUN_UNPROVEN_CLOSURE`. The changed pin was not installed or qualified. Security,
readiness and deployment-readback components remained `RUN_FRESH` in all six
cases. These observations demonstrate the invalidation boundary; they do not
establish that any component was reused or that a release was certified.
