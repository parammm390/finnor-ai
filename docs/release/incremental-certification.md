# Incremental release certification

## Scope and current result

The production release graph still certifies the merged SHA before packaging or
production authority. It now retains a machine-verifiable certificate, verifies
the inclusion of component evidence, seals the exact frontend archive and runtime
image identities, and checks those seals at deployment boundaries.

This change does **not establish the requested 100× total runner CPU reduction**.
The only currently reusable check is the small, deterministic workspace-contract
reader. The native build and every broader test/build whose complete dependency
closure is unproven still run. Security, readiness, phase qualification and live
deployment readback retain their fresh release gates. The cost ledger explicitly
refuses to infer total runner CPU from job elapsed time or partial child-process
measurements.

See [the cost report](incremental-certification-costs.md),
[native closure limits](incremental-native-closure.md), and the receipts under
`docs/release/evidence/incremental-certification/` for the observed scope. A local
disposable-origin receipt and a successful protected production certificate are
different qualifications.

## What is bound

`infra/deployment/incremental-certification.json` is the reviewed policy.
`scripts/release/incremental-certification.mjs` is its verifier and command owner.
The input identity of a component includes its policy, verifier and workflow
controls, source inputs, executable modes, architecture, executable/runtime
identity, compiler configuration and sanitized environment. Relevant generated
schemas, locks, fixtures and compiler settings are source inputs rather than
optional cache hints. Unknown read dependencies force a fresh run.

The workspace-contract generator is sealed by its reviewed SHA-256. Its complete
application read set is its own script, the API workspace configuration, and the
generated contract. It imports only Node builtins, opens two explicit files, and
does not launch a subprocess or use a third-party package. The verifier binds the
running Node executable, loaded executable files, runtime compiler configuration,
kernel, architecture and explicit locale/timezone environment. The reader disables
external OpenSSL configuration, native addons and global module lookup through
bound Node arguments; inherited `NODE_OPTIONS` and loader variables are absent.
A changed recipe
does not inherit the old closure proof. Unsupported executable inventory or a
different pinned Node version makes the check nonreusable. Before and after
execution, actual working bytes and modes must equal the committed inventory;
Git status alone is insufficient.

The other source/test closures conservatively include the full Git tree. This
binds all repository locks, generated inputs, fixtures and configurations, but it
does not prove external provider/service state or executable reads. Those checks
remain fresh. Root frontend files are also traced into the API package; a path
named “web” is not by itself an independence proof.

The Z4 receipt additionally records a recursive native source closure, ancestor
Cargo configuration, lockfiles, Rust archive pins, compiler settings and observed
executable hashes. Its system linker/library and dependency build-script read
closures remain unproven. The exact-SHA installer is preserved and refuses a
prior release artifact even when the native content identity is unchanged.

## Content, evidence and inclusion

Three objects serve different purposes:

| Object | Identity and meaning |
| --- | --- |
| Component result | Digest of the actual checked output or built bytes. It can remain unchanged across releases. |
| Component evidence | Input closure digest, output digest, content identity, result and original producer/source. Original evidence is never rewritten to claim a later SHA. |
| Release inclusion | A new statement tying that verified evidence to the current merged source commit, full tree and current workflow run/attempt. |

An input digest is not authentication. Reuse requires an immutable artifact from
a successful push to the protected `main` branch of the same repository through
`production-release.yml`. The verifier checks the API's run and artifact metadata,
canonical repository/owner numeric identities from the committed production contract,
run attempt, source ancestry, exact archive digest and archive members. It also
reads the authenticated producer Git tree and verifies that the accepted policy,
verifier, workflows, recipe and audited inputs actually existed there. Claimed
hashes inside an artifact alone do not establish the producer implementation.

A reused result retains its original evidence and receives a new authenticated
inclusion. Subsequent successful producers may endorse that immutable evidence
again. This keeps repeated warm reuse possible without changing the original
source identity or depending forever on the first archive's retention period.
The lookup has an eight-second total network budget and considers at most three
successful runs. Missing, expired, corrupt, untrusted, changed or unavailable
evidence runs the real check. It never changes a required gate to success.

Archive reading rejects unexpected or duplicate members, symlinks, oversized
members and path traversal. The GitHub bearer token is never forwarded to the
signed object-storage redirect. No cache key or user-supplied `proven: true` flag
can authorize a skip.

## Production integration

`source-checks.yml` computes the plan, runs the verifier controls, executes or
verifiably reuses the workspace-contract check, and uploads its evidence.
The remaining existing checks continue unchanged. The source workflow exposes
the exact component artifact name to `post-merge-certification`.

After every existing prerequisite succeeds, `post-merge-certification` checks the
selected source SHA and phase profile, downloads the current source-gate evidence,
and assembles `finnor.incremental-release-certification.v1`. It binds the source
commit and tree, current repository/run/attempt, complete plan digest, component
evidence/inclusion and each original gate result. It records an issuance and
expiry window. This certificate proves source-gate completion; it does not claim
that packaging or deployment has already happened.

Frontend and runtime builders download that certificate from the same required
job, verify it, and retain the existing build and image smoke checks. Package
seals bind certificate digest, source/tree, kind, architecture and the actual
archive SHA-256 or immutable image reference/image ID. Staging and activation
verify those seals before obtaining production mutation authority. A package
seal is an inclusion proof from the trusted builder; its architecture and
embedded release metadata are also checked by the original build/smoke owners.
Live deployment acceptance still requires the website, API and worker's real
observed outcome to report the precise SHA.

GitHub job results and same-run artifact transport are the trust boundary for
workflow consumers. Merely setting `GITHUB_*` variables on a local machine does
not authenticate a certificate. External users should use the authenticated
verification command below rather than treating a successful offline parse as
release authority.

Certificates also bind the exact run attempt. A failed-job-only retry cannot
consume a certificate issued by an earlier attempt, even at the same source SHA.
Rerun the full release workflow to obtain a new certificate and fresh security
and readiness results. Supporting partial retries would require authenticated
evidence from the earlier attempt; weakening the attempt comparison is not an
equivalent recovery path.

## Commands

Run from a clean checkout of the exact source, with the pinned release Node.
Place output directories outside the checkout so they do not become untracked
inputs. Shell variables below are caller-provided paths or observed full SHAs.

```sh
node scripts/release/incremental-certification.mjs plan \
  --sha "$SOURCE_SHA" --baseline-sha "$BASELINE_SHA" --output "$PLAN"

node scripts/release/incremental-certification.mjs run-check \
  --component workspace-contract --sha "$SOURCE_SHA" --output "$NEW_EVIDENCE_DIR"

node scripts/release/incremental-certification.mjs verify-certificate \
  --sha "$SOURCE_SHA" --certificate "$CERTIFICATE"

# GH_TOKEN grants read-only access to the repository's Actions evidence.
# RUN_ID and ARTIFACT_ID must identify the actual successful release producer.
node scripts/release/incremental-certification.mjs verify-published-certificate \
  --sha "$SOURCE_SHA" --certificate "$CERTIFICATE" \
  --run-id "$RUN_ID" --artifact-id "$ARTIFACT_ID"

node scripts/release/incremental-certification.mjs verify-package \
  --sha "$SOURCE_SHA" --certificate "$CERTIFICATE" --seal "$PACKAGE_SEAL" \
  --kind frontend --architecture linux-arm64 --artifact "$FRONTEND_ARCHIVE"
```

`verify-certificate` checks committed source, structure, component evidence and
freshness but explicitly requires authenticated transport. The published variant
checks the protected-main producer and exact GitHub archive digest and compares
the downloaded certificate bytes with the supplied file. `--require-github-context`
additionally constrains workflow consumers to their current run/attempt; it does
not replace authenticated transport for an external caller.

The invalidation harness creates isolated synthetic commits without changing
the checkout, branch, index or original Git object database. Its report names the
exact expired components and changed inputs for web, worker, shared contract,
generated schema and compiler-pin changes. These are invalidation proofs, not
claims that the mutated programs passed tests.

## Verification and remaining acceptance work

Run the focused controls:

```sh
node --test scripts/release/incremental-certification.test.mjs
python3 -B finnor-os/scripts/project-z/z4/test_ci_native.py
node --test scripts/release/certification-benchmark.test.mjs
node --test scripts/release/ci-process.e2e.test.mjs
node scripts/release/verify-ci-workflows.mjs
```

The controls exercise output corruption, invalid provenance, modified producer
implementation, repeated reuse, generated-input/toolchain invalidation,
unproven closures, freshness and phase gates, exact source identity, certificate
substitution, image/package substitution and working files hidden from Git
status. The native fixture tests are labelled synthetic and do not claim a real
Rust build.

A complete performance acceptance run still needs the real production gates and
certified packaging on the same candidate SHA, both clean full and warm
incremental, with exclusive runner CPU intervals that include service startup,
installs, all cache transfer, assembly and verification. Every failed attempt and
retry stays in the ledger. The maximum permitted warm/full CPU ratio is 0.01; missing
coverage or missing trusted packaging produces an incomplete result, never a
100× claim. Native reuse additionally needs a proven hermetic system/toolchain
closure before it may be enabled.
