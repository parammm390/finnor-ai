# Recovery from declared loss to verified employee operation

## Status and evidence boundary

This document describes the implementation at commit `2078a55d90da2b207685801194090b3f2a780f8e` and its disposable verification. The requested endpoint is an employee signing in, reopening authorized original Work and its exact artifact versions, completing the selected governed jobs through every configured worker class, and serving an independently checked request through an opened traffic gate.

**The full controlled restoration rehearsal passed; the 100× performance target was not met.** All 20 pairs, 40 replacement trials, and 30 recorded fault checks passed at the frozen measured revision. Logical p95 was **32.382 s** and prepared-image p95 was **32.103 s**: **1.008714074×**, a **0.863879%** reduction. Every trial included the actual browser, authorized Work, both exact artifact versions, all four configured worker classes, native receipts, normal runtime secrets, and verified local ingress. These are small-fixture shared-host measurements, not a production RTO or a demonstrated 100× improvement. The completed raw report is `docs/recovery/evidence/replayed/recovery-report.json`; no historical cohort is pooled into these results.

Two new regression runs have completed against real disposable PostgreSQL: data integrity, **16 passed, 0 failed, 0 skipped**, and dispatch integrity, **42 passed, 0 failed, 0 skipped**. Their archive extraction paths are `docs/recovery/evidence/data-integrity/data-integrity-report.json` and `docs/recovery/evidence/dispatch-integrity/dispatch-integrity-report.json`. The focused TypeScript check reports **24 declared roots, 3,849 resolved program files, and zero diagnostics in the declared roots**; its native JSON and log are under `docs/recovery/evidence/typecheck/`. These are completed qualification results, not a replacement for the timing cohort or a claim that the entire repository passed typechecking. Raw evidence is delivered in the separate archive described below, rather than as committed report files in the source repository.

### Historical observation and the lost evidence

An earlier 20-pair execution was observed to pass its controlled functional checks and report `NOT_MET` for the 100× target. Its raw reports, browser evidence, and logs were lost when the execution workspace reset. That observation is retained here as history, with no reconstructed logs or reused timing values. It is not part of the new cohort, is not pooled into its percentiles, and cannot serve as the reviewable evidence for the final result.

An earlier execution also exposed a genuine concurrent PostgreSQL ACL-provisioning race. Different recovery domains modified the same authority schema/function/table ACL catalog rows while provisioning restricted roles; domain ownership locks did not serialize those shared catalog updates. The implementation now takes a transaction-scoped advisory lock before provisioning, with role creation, immutable credential binding, and grants in the same transaction. The newly executed dispatch suite includes concurrent provisioning across domains and rollback after a later binding failure. The old failure log is unavailable; the current implementation and new regression output are available. See [the provisioning owner](../packages/db/recovery-authority.ts) and [its regression cases](../tests/integration/recovery-authority.test.ts).

## What changed from the database-only drill

The entry point remains [restore-drill-from-backup.ts](../scripts/restore-drill-from-backup.ts). Its `--disposable` path invokes the [full rehearsal controller](../scripts/recovery/run-disposable.mts). The explicit `--database-only` compatibility path retains the historical GitHub-backup smoke drill and labels employee operation, receipts, and worker recovery unverified. The retired `backup_db` job has not been reactivated.

The full path adds four connected responsibilities:

1. [Exact logical capture and restore](../packages/db/backup.ts), including one database snapshot, schema checks, lossless values, allocator watermarks, and independent restored-state verification.
2. A [signed recovery bundle](../packages/db/recovery-manifest.ts) that binds the selected database cut to exact artifacts, protected receipt files, immutable credential references, identity inventory/configuration, an independently retained dispatch authority, and an optional prepared database image.
3. A [durable ownership authority](../packages/db/recovery-authority.ts), integrated into the existing queue and native provider dispatch boundary, that survives application rollback and retains evidence of uncertain effects.
4. Fresh replacement runtimes that exercise normal secret bootstrap, actual authentication and product routes, the real frontend, four worker-class processes, and an actual loopback ingress gate.

This is a controlled restoration rehearsal. It does not provision a production backup scheduler, a hosted recovery service, or a production load-balancer cutover. The [production runbook](backup-restore-runbook.md), [employee/source contract](recovery-stack-contract.md), and [ownership contract](recovery-ownership.md) explain the adjacent deployment obligations.

## The measured employee endpoint

For each method, the target PostgreSQL data directory starts empty. The source application database is crashed while a write transaction is open. Both method clocks start at the same declaration immediately before that crash is completed. A successful sample must then reach all of the following conditions:

1. The selected signed source bundle verifies, the surviving authority's actual PostgreSQL system identifier matches its pin, and a compare-and-swap takeover revokes the original ownership epoch.
2. A new target is provisioned and restored. An independent database reader compares its catalog, every backed-up table value, foreign-key relationships, and sequence state with the selected dump. Application and worker role posture is checked against the source's recorded posture.
3. A fresh replacement process loads fixture credentials through the ordinary AWS Secrets Manager SDK path. It reconstructs protected receipt files, reopens the actual ledger, checks the independent witness, and verifies ordinary and sealed content.
4. Four fresh worker processes load their own managed credentials, claim their original restored jobs through the real queue, execute one existing handler per class, and remain alive for readiness probes. The employee Work's original deadline remains unchanged.
5. The original pre-loss session is accepted without extending its expiry. The employee also completes a new password sign-in through the real product LoginForm and Supabase client protocol, opens the original authorized Work, and opens/downloads both the historical cited artifact version and the later current version. Downloaded bytes must match the independently held pre-loss SHA-256 values and sizes.
6. The actual frontend and API remain live while a separate controller probes the closed ingress and receives HTTP 503. The controller binds the completed verification evidence to the current authority owner, instructs the ingress proxy to admit traffic, then checks the employee's original Work through that proxy: authenticated HTTP 200 with the original Work ID and deadline, and unauthenticated HTTP 401.

The recorded end timestamp is taken after the authenticated and unauthenticated ingress probes. The child subsequently confirms that all four workers are still alive before teardown; that confirmation and clean worker exits are required for a sample to remain PASS. They are in the separately reported interval after the verified-operation timestamp, rather than silently added to the recorded endpoint.

The browser uses the real [LoginForm](../../src/components/centropy/lib/LoginForm.tsx), [Work page](../../src/app/centropy/desk/work/page.tsx), [ArtifactCanvas](../../src/components/centropy/canvas/ArtifactCanvas.tsx), and `/api/centropy/*` proxy. The API fixture mounts existing product handlers; it does not substitute business responses. The [employee verifier](../scripts/recovery/employee-verification.mts) checks the original conversation relationship, a wrong password, a corrupted token, an unrelated employee in the same tenant, and a foreign tenant. The unrelated employee's Work response must match the response for missing Work. Product API 5xx responses fail browser verification.

The client-facing gate in this rehearsal is a real loopback HTTP proxy. Direct internal verification happens while that gate is closed. `openRecoveryTraffic` alone records administrative readiness evidence; it does not operate a reverse proxy. The controller/child handshake provides the actual local admission action. No production DNS, routing, ingress, or customer traffic is changed.

## Recovery sources and their owners

The application database is one source among several. A successful database restore cannot substitute for a missing identity, key, exact artifact, receipt history, or ownership service.

| Source | What the rehearsal restores or retains | Verification before local admission | Remaining deployment obligation |
| --- | --- | --- | --- |
| Application PostgreSQL | Ordinary `finnor_os` tables, including original Work/input identities, authority and deadline fields, events, jobs, effect metadata, and database-backed artifact bytes | Exact database dump/catalog verification, independent full value comparison, foreign keys, sequences, runtime role posture, and product authorization | Select and retain a real production recovery point; provision its supported schema, extensions, roles, and connections |
| Exact artifact versions | Both versions of one generated DOCX, including its non-head cited version; all selected artifact bytes are stored in PostgreSQL | Bundle checks version/content metadata agreement and hashes; actual metadata routes and browser downloads verify both exact versions | External object bytes require their own versioned storage owner and a functioning exact-version reader |
| Protected receipt store | Original journal, head, content files, policy, release, and reviewer-root binding; one ordinary and one sealed reference | File inventory/digests, actual ledger signature/chain/release checks, exact returned references, head agreement, and sealed-content decryptability | Independently retained protected storage and reviewed deployment protection; PostgreSQL projections cannot recreate the receipts |
| Monotonic receipt witness | A separately running witness survives application database loss and replacement | Actual witness protocol must agree with the restored ledger; an unavailable witness refuses restore readiness | Failure isolation, durable retention, and protection outside the application's real loss domain |
| Credential store | Ledger signing/decryption versions are preserved; replacement connection strings are newly provisioned configuration | Real SDK/bootstrap requests, observed immutable version IDs, native ledger key validation and sealed-content decryption, and denial fault | Production IAM/KMS, recovery of retained secret versions, access policies, rotation, and service bindings |
| Identity provider | One independently retained fixture IdP keeps its issuer, ES256 signing key, account inventory, and sessions | Public JWKS digest and identity/configuration inventory bound by the signed recovery manifest, actual password sign-in, token verification, database identity mapping, and the original pre-loss session | Hosted WorkOS/Supabase continuity, callback origins, key rotation, MFA/SSO, and provider disaster recovery |
| Dispatch authority | A separate PostgreSQL cluster retains ownership epochs, fixed runtime credential bindings, job/Work/effect admissions, and observations | Live storage identity check, CAS takeover, restricted-credential checks, queue/provider admission, and rejection of original credentials | A durable service outside the actual application loss domain; it must never roll back with the application dump |
| External provider truth | A retained authenticated loopback provider holds the accepted operation in the separate provider-loss scenario | Independent GET readback binds the original operation and request hash; native reconciliation records the verified result | Adapter-specific readback and idempotency behavior, provider retention, and real external-service access |
| Schema, release, and installed runtime | Pinned source/migrations, a common production frontend build, PostgreSQL binary/platform binding, installed dependencies, and provisioned runtime roles | Schema fingerprint, source-content manifest before/after measurement, frontend build ID/digest and copied bytes, image binary/hash checks, live role checks | Real artifact retention/distribution, compatible engines, global roles, infrastructure, network policy, and release installation |

The signed bundle has an exact required source set: database dump, optional prepared-image descriptor, protected receipt manifest/files, external-artifact inventory, immutable secret references, identity source, and independent authority identity. An explicitly empty external-artifact inventory is still checked. The bundle signature is bound to an operator-selected backup identity and release under a pinned Ed25519 key; a valid signature for a different selected recovery point is insufficient.

The frontend build digest, installed dependency contents, live role posture, witness responses, provider observations, and ingress results are separate verification evidence. They are not all standalone signed fields of the recovery-source manifest. The manifest binds the selected release/source digest and its enumerated recovery sources; that signature must not be described as authentication of every installed binary or subsequent live observation.

The fixture creates the backup signing key and retains its public pin separately for verification. This exercises authentication of the selected source set; it does not qualify a production backup-signing root or its custody. A signed manifest is also not a traffic permit. Live identity, secrets, ledger/witness, authority, role, database, runtime, and ingress checks still have to succeed.

### External object storage is an explicit limitation

The source-bundle verifier can require original external artifact bytes and compare their storage references and hashes with database metadata. The current product exact-version reader supports the PostgreSQL content backend and rejects the external backend as unavailable. The measured fixture therefore uses database-backed bytes. Supplying an object reference or a remote latest file would not meet this endpoint, and this run does not demonstrate restoration from Supabase Storage or another object store.

## What the database recovery point means

### One row snapshot, with explicit schema and allocator qualifications

Version 2 capture uses one `READ ONLY REPEATABLE READ` transaction. The PostgreSQL MVCC snapshot defines which committed transactions are included. `capturedAt` is its observed acquisition time; `generatedAt` is later. The recorded WAL LSN is an observation, not an independently replayable PITR boundary or proof that all writes through that LSN are in the logical snapshot.

The snapshot is obtained before waiting for the shared migration advisory lock. A wait does not refresh or relabel the recovery point. The capture coordinates with the migration owner and takes table `ACCESS SHARE` locks to prevent incompatible DDL/TRUNCATE during table reads. If concurrent schema changes make the earlier cut unreadable, capture fails instead of combining schema/data revisions. Normal row writes may continue.

Every ordinary table in the supported `finnor_os` schema is enumerated, including empty tables. The catalog binds columns, defaults/generated/identity expressions, constraints, indexes, triggers, RLS policies, functions, views, extensions, owners/ACLs, database locale information, and sequence definitions. Foreign, partitioned, inherited tables and materialized views are refused until they have an explicit recovery owner. `row_security=off` causes insufficient backup authority to fail rather than silently producing an RLS-filtered subset; it does not grant bypass rights.

Values are read as PostgreSQL wire text. Exact microseconds, large numeric/JSON integers, arrays, bytea, and nulls do not pass through lossy JavaScript value conversion. Per-table digests include complete row values and multiplicity, independent of returned row order. These checks establish the represented current database state. They are not an append-only history of every client operation that ever produced that state.

**Sequences are not MVCC data.** Their `last_value`/`is_called` watermarks are sampled after table reads and can be ahead of the row snapshot. Restore preserves that sampled state, including gaps reflected by the observed allocation watermarks. Allocations made afterward are outside this record. This mechanism does not reconstruct those later allocations, alter the sequence's increment/cycle policy, or provide a global allocator fence. A sequence watermark is not a transaction commit boundary.

Capture does not compare a sequence's sampled position with the minimum or maximum values in its owned column. Explicit ID inserts ahead of that position, cycling sequences, and concurrent backward `setval` changes are not certified safe by these checks. They establish exact restoration of the observed state; collision safety for those cases needs separate validation.

### Restore and independent verification

The logical arm first provisions a new cluster, database, migrations, and restricted application/worker roles. The dump contains a schema fingerprint, not an executable replacement for every schema/global-role provisioning step. Restore refuses a catalog mismatch.

Table replacement runs in one transaction under the migration lock. Triggers are locally suppressed during insertion to avoid inventing new immutable history or derived writes from old rows. The implementation independently checks foreign keys rather than assuming that re-enabling triggers validates existing rows. Generated values are recomputed and compared with the saved values. Sequence restart uses transactional `ALTER SEQUENCE ... RESTART`, with temporary cache handling to preserve the saved allocation state. A failed restore rolls back the replacement.

The restore's own checks are followed by `verifyRestoredDatabase` through a separate connection. Both recovery methods receive that second full catalog/value/foreign-key/sequence comparison before worker mutation or traffic admission. The source and restored runtime role attributes/memberships are also compared; global PostgreSQL role definitions are not claimed to come from the logical application dump.

The implementation materializes the dump, JSON encoding, and compressed representation in coordinator memory. This run does not establish production-scale streaming, memory bounds for a large installation, WAL replay, or managed Supabase physical restore performance. Version 1 dumps remain readable for emergency compatibility and are explicitly `legacy-unverified`; they cannot regain precision or snapshot consistency their original format did not record.

### How the cross-source cut is assembled

The fixture first commits and closes the receipt ledger, retaining its exact checkpoint and content. It resolves the immutable receipt credentials through the normal secret path, then writes the receipt checkpoint and reference digests into canonical Work events. The subsequent database snapshot therefore includes those bindings. The artifact versions, Work, and pending jobs were also committed before capture. The independently retained IdP inventory is matched against active database identities.

This construction establishes a consistent, quiesced fixture cut across the selected sources. It is not a distributed atomic snapshot of concurrently changing databases, object stores, secret stores, identity systems, and providers. A production capture must coordinate those owners and record later appends or operations without silently labeling them part of the older cut.

## Acknowledgments, pending Work, and receipts

The reconciliation denominator is every captured value in the supported ordinary `finnor_os` tables, plus independently recorded fixture acknowledgments for the original Work/input/instruction, both artifact versions and their byte hashes, four original pending job identities/classes, and the protected receipt reference identities. Original Work and provider identities and deadlines are retained. This is exact snapshot-state and listed fixture-acknowledgment reconciliation, not a claim to possess an otherwise unobserved production client-acknowledgment log. Full table equality is checked before recovered handlers make their expected projection, event, and retention changes; those subsequent outcomes have their own checks.

One user `display_name` update is acknowledged after capture. Each replacement must contain the older value from the selected snapshot. On original-database reappearance, the acknowledged later value must still exist there. Its report disposition is outside the selected recovery point and requires a surviving source log or client reconciliation; the runner does not replay it automatically or describe it as recovered by the old backup.

For every timed pair, another user update is left uncommitted when the source is crashed. Reopening the source must show its original value, and both replacements must match the snapshot. That write was never acknowledged and is accounted for separately from the committed post-cut mutation.

Protected receipt recovery copies original files and reopens the existing `ExperienceLedger`; it does not manufacture new receipts from restored database rows. The selected ordinary and sealed references must return the same content and receipt results, with the original checkpoint. These two reference registrations exercise the native protected ledger and encrypted content. They do not establish an S6 receipt for every possible production business operation or make the same-user disposable fixture a `REVIEWED_PROTECTED_DOMAIN`.

## Durable ownership and external uncertainty

The independent authority is never included in either restored application image. Every relevant original/replacement runtime must be enrolled with a stable recovery domain, unique stack identity, epoch, and restricted authority login. The runtime login is immutably bound to its domain/stack/epoch through an admin-controlled mapping. Changing environment strings cannot grant an old login the replacement's authority.

Each comparison arm uses its own authority domain and its own fixed original/replacement credentials. This lets two disposable experiments restore the same cut without competing for a single installation owner. CAS takeover and original-credential rejection apply within each domain. The two-arm experiment does not grant two production replacements permission to dispatch one installation's Work; a real installation must retain its one stable domain across takeover.

The existing queue requests admission before invoking a handler. The canonical provider possible-egress marker requests admission again before physical dispatch, while retaining native effect/lease/retry-window/deadline checks. An admission transaction orders against takeover through the owner row and durably records the reservation before returning permission. An old request admitted before takeover may still arrive at its provider; the surviving reservation blocks a replacement from issuing the same operation.

Job reservations bind original job identity, tenant, class, retry contract, resolved Work scope, and exact PostgreSQL `payload::text`, in addition to parsed payload. This preserves distinctions between JSONB integers that JavaScript would round to the same Number. Provider reservations bind the semantic owner/operation key, exact request hash, provider/integration/target, native operation/attempt/invocation identity, and original expiry. For canonically resolved Work identities, Work-level guards prevent bypass by creating a new job or action for already admitted Work. Unrecognized payload conventions remain outside that automatic Work-scope resolution until their owning path is explicitly integrated.

Restricted runtime credentials cannot advance ownership epochs, change their role binding, erase history, or impersonate a successor. Authority unavailability and partial configuration fail closed. Complete absence retains legacy behavior unless fencing is required, so old unupgraded workers and adapters that bypass the canonical marker are not automatically protected. A real installation must enroll every relevant dispatcher and revoke or isolate legacy egress before claiming this guarantee.

The implementation supports a deliberately narrow continuation of previously admitted Work: every prior job must be exactly completed in the protected cut, every prior provider effect must have its exact acknowledged and independently verified records there, and the replacement database must match every backed-up value. A continuation is bound to Work, new epoch, and dump digest before traffic opens; it does not release the old job/effect identity for replay. Completed-after-cut, uncertain, mismatched, or incompletely verified histories remain held. General automatic recovery of every earlier failed/retried workflow is not claimed.

### Provider acceptance without local certainty

The separate [provider-loss rehearsal](../scripts/recovery/ownership-loss-verification.mts) runs an explicit fault handler through the real queue and native provider protocol. Its default case captures the original native `running` operation and `request_may_have_left` invocation before external acceptance. The authenticated fixture provider then accepts one POST and stops the original worker with `SIGSTOP` before that worker can persist a local acknowledgment or unknown-outcome transition.

Recovery uses a fresh empty PostgreSQL target and the earlier exact snapshot. The native running lease expires on its original fixture schedule; the runner does not shorten its stored deadline or extend a provider retry window. Blind native replay is refused. A fresh replacement independently issues GET to the retained provider and checks the original operation identity, exact request, and request hash. The authority records that observation, and the native owner reconciles the operation to `succeeded` / `reconciled` / `verified`.

The original invocation history remains intact, and provider settlement does not invent completion of the whole job: the restored job stays quarantined. The original worker was resumed with its original credential, and a new provider dispatch was refused. The completed report records one accepted POST and one independent GET.

An acknowledgment from the old worker is evidence, not independent settlement. A failed readback preserves uncertainty. An absent provider record does not authorize a new dispatch while an old request may still arrive. This protocol does not claim universal exactly-once external effects.

This fault uses mounted-file fixture credentials, a controlled HTTP provider, a fixture administrative application connection, and restricted authority credentials. It runs after the paired timing cohort and has its own phases/report. It is not included in each browser p95 sample and does not open traffic. The main timing cohort uses the AWS SDK secret backend and restricted application/worker database logins.

## Worker-class coverage

The runner compares its selected class inventory with the actual [deployment contract](../../infra/deployment/production.contract.json). It starts one fresh held process for each configured class, each with concurrency one, normal managed-secret bootstrap, the existing `JobQueue`, and the existing handler contract.

| Class | Selected existing handler | Independently checked outcome |
| --- | --- | --- |
| `REALTIME` | `release_probe` | Original job completes with its delivery record and the selected release identity |
| `INTERACTIVE` | `reconciliation` | Original job completes and exactly one fixture integration event is durably present |
| `BACKGROUND` | `project_read_models` | Original job completes and the expected activity/reliability projections exist |
| `HEAVY` | `purge_retention` | Original job completes, the expired historical fixture is removed, and the held historical fixture remains |

Every selected job must have one completed delivery, and the original employee Work deadline must be byte-for-byte preserved and still in the future. The four process IDs must be distinct. Liveness probes read the completed original job through each held process before admission and after the independent traffic probe; cleanup waits for their exits.

These jobs are accepted before the recovery point and completed by replacement workers within the measured readiness interval. The browser verifies the recovered employee Work and artifacts; it does not submit four new jobs after sign-in. Both the recovered pending-job outcomes and the employee's verified operation are required before admission.

These are bounded class-runtime fixtures using real queue/handler behavior. They are not the full production worker entrypoint's scheduler/provider polling surface and do not cover every job type. The `reconciliation` handler's durable integration event is separate from the native external-provider acceptance/readback fault; it must not be presented as that fault's independent settlement.

## Authentication, secrets, and the frontend artifact

The IdP fixture speaks the Supabase password/token/JWKS protocol on loopback. The product SDK performs the sign-in and the product verifier checks signed claims and resolves the employee/tenant through the database. The provider remains alive across the source crash and both arms. Its manifest records public key/configuration digests and the identity inventory. A session acquired before loss is privately passed to each replacement for verification; reports retain nonsecret identity/expiry metadata and a digest, not the bearer token. Browser login is a separate fresh session.

The replacement runtime and each class process invoke `ensureSecretsLoaded` using the ordinary AWS SDK path with fixture credentials. Inherited values for mapped secrets are removed before child launch. Observed provider version IDs are recorded. The preserved receipt signing/encryption credentials must keep their immutable versions; new database URLs and authority logins are classified as replacement connection configuration. A different connection string is never mislabeled as the original secret version. A denied signing secret must prevent fresh replacement readiness.

Before declared loss, `next build --webpack` creates one common production frontend artifact. Every sample checks that build ID, Node version, and artifact digest, copies the artifact into an empty private runtime directory, verifies the copied bytes, then starts a fresh `next start` process and Chromium context. Runtime-generated Next files remain in the private directory. The common prepared artifact is checked again and is never itself started. Immutable installed dependencies and public assets are mounted from the common checkout.

The artifact digest covers the server/client production payload; the declared mutable build cache, development, diagnostics, trace, lock, and recovery-marker entries are outside that payload. This is not a new artifact definition chosen after a mismatching sample. Per-sample copy and verification are inside the elapsed interval. The original production build is separately reported preparation overhead.

The existing `ordinary_disposable` frontend profile permits the exact fixture IdP origin in CSP. Authentication is not bypassed. An explicit [offline font fixture](../scripts/recovery/offline-font-fixture.cjs) substitutes repository Satoshi bytes for Google font downloads. The actual application components, API handlers, identity checks, and artifact downloads remain exercised. Hosted font delivery, Internet latency, hosted IdP behavior, and production CSP configuration are outside the claim.

## The two methods and timing boundaries

### Comparable methods

**Logical:** initialize an empty PostgreSQL cluster, create the database, apply pinned migrations, configure roles, restore the exact logical dump, and independently verify it.

**Prepared image:** before loss, perform that same logical restore into a staging cluster, independently verify it, shut it down cleanly, and seal the whole offline data directory with file hashes/modes and the exact PostgreSQL binary/platform/architecture. After loss, copy it into an empty target directory, verify every copied file, start PostgreSQL, and perform the same independent database verification and employee/runtime endpoint.

The prepared image is derived from the same dump, not a later or warmer data cut. Its preparation time and bytes are reported separately. This is an offline whole-cluster copy, not live-PGDATA copying, a managed Supabase backup/PITR implementation, or a format portable across arbitrary PostgreSQL builds.

### What is inside the clock

Both methods begin at the same actual declared loss before source-crash completion. Both use the same snapshot, timestamp-derived recovery-point age, configured target limits, IdP, common frontend payload, and selected verification workload. Their restores run concurrently; launch order alternates across pairs. The recovery point is reused across the cohort, so its age increases between pairs while remaining exactly equal within each pair.

| Report phase | Included work |
| --- | --- |
| `sourceVerificationMs` | Signed bundle checks and live surviving-authority storage identity |
| `fenceMs` | CAS takeover, restricted runtime-role provisioning, and original-owner rejection |
| `emptyTargetProvisionMs` | Empty target creation and startup; the prepared-image arm also copies and hashes its database image here |
| `schemaAndDataRestoreMs` | Logical database creation, migrations, role configuration, and transactional data restore; the prepared image already contains this prepared state |
| `independentDatabaseVerificationMs` | Separate full catalog, table-value, foreign-key, and sequence verification |
| `freshSecretsReceiptsRuntimeAndEmployeeMs` | Secret fixture/bootstrap, receipt reconstruction and verification, fresh worker/API/frontend/browser startup, original-session and fresh-login checks, Work/artifact checks, readiness, and the independent ingress probes |

Total elapsed also includes measured coordination outside those phase brackets, such as source-crash completion, runtime-role/readback checks, and controller scheduling. Phase means plus the measured residual explain the mean total. Phase p95 values cannot be added to reconstruct an end-to-end p95.

`cleanupAfterVerifiedOperationMs` records the subsequent runtime completion/teardown interval observed by the parent. It does not include every later cleanup operation: target PostgreSQL stop, secret fixture close, pair-directory deletion, and original-database restart occur afterward. Those operations cannot be relabeled part of the recorded verified-operation endpoint.

### Resources and statistical limits

Both targets use `max_connections=24`, `shared_buffers=64MB`, `fsync=on`, and `full_page_writes=on`; each replacement has four worker-class processes, one API process, one frontend process, and one browser context. The workload selects one job per class with concurrency one. The fixture runs on a shared host with **no reserved CPU or RAM quotas** and no cache-flushing claim. Equal configured limits are not proof of independently reserved equal hardware. Paired concurrency also creates shared-host contention.

Evidence checkpoint compression and upload also ran on that shared host during the cohort, after five and eleven completed pairs. The existing source dump and receipt bytes were copied after ten pairs, and the original receipt-verifier dependency files were retained after eighteen pairs. This activity had no separate CPU or RAM reservation. No heavy tests or compilers ran alongside the timed restores. Its causal effect on individual timings was not measured; all twenty pairs remain in the results.

The completed new cohort has 20 pairs and 20 observations per method, with zero failed or excluded trials. The runner retains a failed trial and fails the cohort rather than silently deleting it; that did not occur in this completed cohort. Preparation attempts and the lost historical cohort are not mixed into its statistics.

The estimator is nearest rank: sort the method's observations and select `ceil(0.95 × N)`. At N=20, p95 is the 19th observation; p50 is the 10th. The speedup is **logical p95 ÷ prepared-image p95**, not the p95 of pairwise ratios. The 100× threshold requires candidate p95 at most logical p95 divided by 100. Twenty local pairs are an engineering sample, not a production SLO confidence bound.

### Backup and preparation overhead

The report exposes logical capture wall time, JSON and gzip byte counts, coordinator process user/system CPU, an observed WAL-byte delta, before/during-backup read-probe latency, prepared-image time/bytes/files, and common frontend build preparation.

The boundaries matter. `logicalCaptureMs` and coordinator CPU stop before JSON serialization, compression, and backup-file writing, after the capture and concurrent probe have drained. They are not the end-to-end durable backup publication duration and do not measure PostgreSQL CPU. The WAL delta is an observation, not a causal attribution of all generated WAL to backup. The 100 baseline probes and concurrent probes execute a `COUNT` read; they do not measure application writer latency, write throughput, lock impact under production load, or background-vacuum cost. Production backup overhead remains unmeasured.

Image preparation includes building, logically restoring, independently verifying, cleanly stopping, and sealing its staging cluster. Frontend production build preparation is separately visible. Neither can be omitted when evaluating the operational cost of making the faster restoration path available before loss.

## Fault coverage and required outcomes

The completed report records all 30 fault checks as PASS. The following table groups those recorded checks by injection and states the acceptance condition. Twenty records are repeated source-write-loss/original-reappearance pairs; the separate scenarios are not included in each browser p95 sample.

| Injection | Required outcome | Relationship to timing cohort |
| --- | --- | --- |
| Source `SIGQUIT` during an uncommitted user write | Uncommitted value absent; selected cut exact in both replacements; original post-cut acknowledged value survives original reappearance | One actual crash per timed pair |
| Original database and fixed authority credentials return | Original epoch rejected despite original database availability | Checked after both arms of every pair |
| Provider accepts POST before original worker persists outcome | Earlier native uncertain state restored; no blind redispatch; independent GET settles native operation; original worker resumes but cannot dispatch again | Separate provider-loss report after the cohort |
| Restore backend terminated during real INSERT activity | Whole replacement rolls back to the target's exact previous state; a retry verifies exactly; traffic readiness is not granted | Separate restore fault |
| Invalid bundle signature; missing receipt, identity, secret reference, or wrong authority identity | Bundle refused before target restore mutation | Preparation qualification |
| Corrupted prepared-image byte | Copied-file checksum failure before PostgreSQL starts | Preparation qualification |
| Independent witness unavailable | Native ledger restoration cannot establish readiness | Separate source-dependency fault |
| Managed signing-secret access denied | Fresh child fails ordinary secret bootstrap before readiness; inherited mapped values cannot hide the denial | Separate source-dependency fault |

The regression suites extend these cases with snapshot concurrency, precision, corrupted data, orphaned relationships, RLS-filtered backup refusal, signed-source substitutions, receipt-chain/content mismatch, worker takeover/dispatch races, exact payload binding, Work-identity bypass attempts, safe same-timeline retry, continuation restrictions, restricted-role attacks, SIGTERM during admission, and lost provider response readback. These cases observe real disposable PostgreSQL or the actual native protocol owner; they are not mocked call-order assertions.

## Completed cohort results

**The controlled restoration endpoint passed; the 100× performance target was not met.** This section uses only the new completed cohort at the published measured revision. It contains all 20 pairs and 40 passing trials, with no failed or excluded trials. All 30 recorded fault checks passed. The retained earlier observation is not pooled into these results.

The run was recorded from **06 December 2026, 02:02:10.282 to 02:18:38.715 IST**. The native timestamps are `2026-12-05T20:32:10.282Z` through `2026-12-05T20:48:38.715Z` in UTC. These timestamps cover the whole controller run, including preparation and separate faults, rather than one recovery interval.

### End-to-end timing and target

| Method | Trials | Minimum | p50 | p95 | Maximum | Mean |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Logical | 20 | 29.248 s | 30.684 s | 32.382 s | 37.209 s | 31.069 s |
| Prepared image | 20 | 24.392 s | 27.768 s | 32.103 s | 32.227 s | 27.903 s |

The ratio of method p95 values is **1.008714074×**: logical `32382.440404000 ms` divided by prepared image `32102.695143000 ms`. The observed p95 reduction is **0.863879%**, or **0.279745 s**. A 100× result against this measured baseline would require candidate p95 at or below **0.323824 s**; the actual candidate p95 was **32.102695 s**. The report therefore records `target100x.status = NOT_MET`.

The image arm was faster in **20 of 20** individual pairs, with mean paired time saved of **3.165990 s**. That pairwise result does not replace the requested ratio of method p95 values. Nearest-rank p95 selects observation 19 of 20 after sorting each method independently. The maximum and every individual observation remain visible below.

Checkpoint age ranged from **11.645 to 808.422 seconds**, exactly equal between the two arms of each pair. The same snapshot was reused across pairs, so the age increased as the cohort progressed. Configured PostgreSQL/process limits matched; CPU/RAM were not independently reserved, and host caches were not flushed.

### Every measured pair

All entries below are seconds, rounded to three decimals. The CSV and JSON preserve the recorded precision. Positive saved time means the prepared-image arm reached the same endpoint first.

| Pair | Checkpoint age, both arms | Logical | Prepared image | Logical minus image |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 11.645 | 32.382 | 32.227 | 0.155 |
| 2 | 55.664 | 30.170 | 28.098 | 2.072 |
| 3 | 96.589 | 30.684 | 30.469 | 0.214 |
| 4 | 138.059 | 31.924 | 28.463 | 3.461 |
| 5 | 180.614 | 29.248 | 26.171 | 3.077 |
| 6 | 220.355 | 31.453 | 26.842 | 4.611 |
| 7 | 262.444 | 32.085 | 27.768 | 4.316 |
| 8 | 305.328 | 32.002 | 26.508 | 5.494 |
| 9 | 348.078 | 30.741 | 28.257 | 2.484 |
| 10 | 389.324 | 29.303 | 24.392 | 4.911 |
| 11 | 429.757 | 37.209 | 32.103 | 5.106 |
| 12 | 477.682 | 29.714 | 28.422 | 1.292 |
| 13 | 518.140 | 31.306 | 29.825 | 1.480 |
| 14 | 560.098 | 31.437 | 28.172 | 3.265 |
| 15 | 602.153 | 30.242 | 25.594 | 4.648 |
| 16 | 643.174 | 30.486 | 26.716 | 3.771 |
| 17 | 684.111 | 30.050 | 25.600 | 4.449 |
| 18 | 724.827 | 31.520 | 29.257 | 2.264 |
| 19 | 767.385 | 29.871 | 27.472 | 2.399 |
| 20 | 808.422 | 29.545 | 25.695 | 3.850 |

### Mean phase durations

These are means across each method’s 20 observations. The two provision/restore fields are combined so the image’s actual copy, checksum verification, and PostgreSQL startup remain visible. Phase means and the coordination residual add to the unrounded mean total; individually rounded cells can differ slightly. They are not additive p95 estimates.

| Measured work | Logical mean | Prepared-image mean |
| --- | ---: | ---: |
| Source verification | 0.254 s | 0.247 s |
| Ownership fence and restricted-role provisioning | 0.040 s | 0.354 s |
| Empty-target provision plus schema/data restoration | 8.354 s | 3.956 s |
| Independent database verification | 1.913 s | 1.944 s |
| Fresh secrets, receipts, runtimes, employee, and admission | 20.377 s | 21.274 s |
| Other coordination inside the measured endpoint | 0.131 s | 0.127 s |
| **Total mean** | **31.069 s** | **27.903 s** |

The prepared image reduced combined provision/restoration mean from **8.353804 s** to **3.956460 s**. Its raw `schemaAndDataRestoreMs` field is a no-op because the restored schema/data already reside in the prepared image; the real copy/hash/start work is inside `emptyTargetProvisionMs`. Calling image restoration “zero milliseconds” would omit that work.

The common fresh-runtime, receipt, secret, employee, and admission phase still averaged more than 20 seconds in both arms. In this fixture, the database preparation reduction was insufficient to produce the requested end-to-end p95 improvement. The phase averages describe where time was spent; they do not establish a causal performance result for a different workload or hosting platform.

The separately recorded runtime teardown interval averaged **10.110154 s** for logical and **10.109639 s** for the image. It is outside the verified-operation endpoint, includes the required final liveness/cleanup completion, and excludes subsequent secret-service, target PostgreSQL, directory, and original-restart cleanup.

### Backup and preparation measurements

| Reported quantity | Observed value | Measurement boundary |
| --- | ---: | --- |
| Logical capture | 1.113936 s | Capture and concurrent probe drain; excludes later JSON serialization, gzip, and file publication |
| Logical JSON bytes | 5,282,173 | Encoded selected dump |
| Compressed dump bytes | 482,296 | Retained `database.json.gz` |
| Coordinator user CPU | 794,984 microseconds | Coordinator process only, through capture/probe drain |
| Coordinator system CPU | 73,635 microseconds | Same interval; not PostgreSQL CPU |
| Coordinator CPU total | 868,619 microseconds | User plus system CPU |
| Observed WAL growth | 10,744 bytes | Before/after observation, not causal backup attribution |
| Baseline read-probe p95 | 0.277376 ms / 100 reads | `COUNT` queries before capture |
| During-capture read-probe p95 | 2.401623 ms / 159 reads | Concurrent `COUNT` queries; not a writer-throughput measurement |
| Read-probe p95 ratio | 8.658366× | During capture divided by baseline |
| Prepared-image creation | 9.368720 s | Before declared loss: provision, migrate, restore, verify, stop, and seal |
| Prepared-image storage | 148,039,159 bytes / 4,993 files | Offline whole cluster; physical image bytes are not in the evidence archive |
| Common production frontend build | 98.742267 s | Before declared loss; common to both methods |
| Frontend production payload | 51,920,682 bytes / 814 files | Same digest/build in all samples; per-target copy is inside recovery time |

The read-probe increase is observable in this small fixture. It is not a measured application-write penalty. PostgreSQL CPU, production writer latency/throughput, large-data memory use, remote archive transfer, and durable backup-publication latency remain unmeasured. Image and frontend preparation are real advance costs and are reported separately rather than omitted from the tradeoff.

### Data, identity, pending-job, and receipt reconciliation

| Checked item | Completed result |
| --- | --- |
| Database values before worker mutation | All 40 targets matched **619 tables and 654 rows** in the selected cut |
| Independent database relationships/allocators | **1,627 foreign keys and 18 sampled sequence states** checked per target |
| Exact artifacts | Two original versions, 1,086 bytes each; both historical cited and later current versions verified in every browser run |
| Employee identity and access | Original pre-loss session verified in all 40 replacements, plus fresh password/browser login, original Work/conversation, unrelated-employee and foreign-tenant denials, and tampered-token rejection |
| Pending jobs | The same four original pending job identities completed once in each independently restored target, through four distinct class processes: 160 class-process executions across 40 targets |
| Runtime credentials | Six mapped secret/configuration names observed per target through the AWS SDK path; the two receipt credentials retained their immutable versions |
| Protected receipts | Two original references, one ordinary and one sealed; exact checkpoint and content verified per target; 4 original files totaling 4,276 bytes retained |
| Traffic | 40 closed-gate 503 checks, then authenticated original Work 200 and anonymous 401; four-worker liveness and clean exits required for every trial |
| Acknowledged after the cut | One accepted user update remained outside the restored point and survived on the returning original; it was explicitly recorded for source/client reconciliation |
| Interrupted unacknowledged writes | One open write per pair: all 20 rolled back on original restart and were absent from the exact restored point |

The selected recovery point is snapshot `1062:1062:`, captured at `2026-12-05 20:33:56.080025+00` UTC. Its logical dump digest is `30b881f0e8716e38f946f89f5a8a53e9dd6ebb9d09fbe779768339178be9f6bb`. The original Work is `392bd3ba-6f95-4576-8e38-e930a129e864`, with unchanged deadline `2026-12-05T22:32:16.483Z`. All checks completed before that deadline.

| Artifact role | Exact version ID | Bytes | SHA-256 |
| --- | --- | ---: | --- |
| Cited historical version | `9c1f69ba-4f93-4c29-bd73-68d15be877fe` | 1086 | `fd2259837d53d696ee9c86dab8cd0d3e1d3c4ea27aff5d72666dea501b9dc9f3` |
| Later current version | `7c62585d-6349-46ce-b9f1-1580f71ebce2` | 1086 | `b99d5eea287e30793efd5e930194211ed981a43d4136e28aece9cc609631dbfb` |

The receipt sequence remained **2**, with checkpoint `4f4dee0fa2fa7ad9cc215ca744257de19af3b8974e57eda77fb29df1c00ab604`. Runtime restoration verified exact ordinary and sealed results against the retained witness. Offline verification separately authenticated the stored files/signatures and ordinary plaintext preimage; it did not repeat sealed decryption or a fresh witness query.

### Separate provider-loss result and faults

The native provider fault passed in a separate empty-target restoration containing **619 tables and 660 rows**, with 1,627 foreign-key checks and 18 sequence states. Its earlier uncertainty cut is distinct from the shared main-cohort cut. The reported loss-to-verified-settlement interval was **11.710386 s**; the helper records it after the original-worker refusal check. Total scenario time was **15.049067 s**, including its pre-loss preparation/capture. This single fault scenario is outside the browser p95 cohort.

| Provider-fault phase | Time |
| --- | ---: |
| Native preparation before loss | 2.189 s |
| Capture the consistent uncertain point | 1.016 s |
| Dispatch to provider acceptance | 0.013 s |
| Ownership takeover | 0.031 s |
| Empty-target restore and verification | 9.079 s |
| Native readback and reconciliation | 2.339 s |
| Original-worker reappearance and refusal | 0.176 s |

The provider recorded **one accepted POST, one independent GET, and one external record**. The replacement operation became `succeeded` / `reconciled` / `verified`; the original invocation remained `request_may_have_left`, and the job remained `quarantined`. The original worker resumed but was refused at the native provider marker without an additional POST. Its original deadline was preserved.

The 30 passing fault records comprise 20 source-write-loss/original-reappearance pairs, five signed-source omission/corruption checks, and one each for image-byte corruption, restore interruption, unavailable witness, denied managed secret, and provider acceptance with lost local certainty. They are 30 recorded checks across the documented scenarios, not 30 different production failure classes.

### Verification evidence and provenance

The new data/dispatch runs passed **58 tests in total: 16 data-integrity and 42 dispatch-integrity cases, with zero failures and zero skipped**. The focused TypeScript program resolved 3,849 files and reported zero diagnostics in its 24 declared roots. These results do not imply a full-repository typecheck.

The Date-based page-cursor, call-order assertion, and machine-local-path diff guards also passed against the explicit PR base `df81c1dbc073` and measured revision `2078a55d90da2b207685801194090b3f2a780f8e`. Their initial attempts failed because the fresh checkout first lacked the expected base reference and then had shallow history; the archive retains those setup failures as well as the successful checks under `docs/recovery/evidence/validation/`.

The offline checker passed on its first full execution after the cohort. It checked **3,463 frozen source files**, the retained 619-table/654-row logical content, 18 sequence watermarks, two original artifact versions totaling 2,172 bytes, all four receipt-store files, the public release/head/two-receipt/historical-witness signatures, one ordinary plaintext preimage, one sealed-ciphertext hash, and all eight selected release-file bindings. It also checked all 40 saved readiness/runtime/browser sets, the regression reports, and focused compiler evidence. Its trust mode is `BUNDLED_KEY_INTERNAL_CONSISTENCY_ONLY`.

The analyzer also passed on its first execution, validated all 40 recorded endpoints, and produced the all-trial, matched-pair, stage, and endpoint CSVs plus timing/stage PNG/SVG figures under `docs/recovery/evidence/replayed/analysis/`. The plots include all observations and use phase means, not sums of phase percentiles. Neither post-run tool repeats the live recovery.

| Provenance item | Value |
| --- | --- |
| Measured runtime revision | `2078a55d90da2b207685801194090b3f2a780f8e` |
| Measured source-content digest; unchanged through run | `7782a9fe60129eb28215ba3736912006cec17f1f72d77014c10ca0612c991cc4` |
| Original raw report SHA-256 | `b126c0c3b758e642b6327665c31fc4a4523f1ca840c1d3bf51ac305d28b1c56e` |
| Derived analysis JSON SHA-256 | `ca58647eb881fe0651c59eb0d2ee7d724186e9d7316b7a53277ad696b9634ff6` |
| Offline-verification JSON SHA-256 | `a9c63b4768ed4a42ea760df6e09efd67c7bca797770e629d8586c6c5b0e2b81d` |
| Common frontend build / artifact digest | `finnor-2078a55d90da` / `398ec44e7becdef9892b33867ef8aa7d0f70cba026ef7f7ee7cd8dcdbbdff3f6` |

These hashes distinguish the completed current cohort from earlier observations. The signed manifest authenticates selected logical source content and its declared bindings. Runtime, timing, fault, and test reports are not themselves signed by that manifest; offline consistency checks do not independently attest that a physical signal, HTTP request, or process-liveness event occurred. Actual execution was observed in this controlled run, and its saved evidence is supplied with those limits.

## Retained evidence and offline verification

[Recovery evidence archive](https://chatgpt.com/library?file_id=libfile_dbb74a918d548191acf7decc5858ef20&account_id=82440718-b901-4eca-9ac5-86f8ce32a14e). The completed package contains the raw evidence, derived outputs, archive README, and validation logs: **6,126,632 bytes and 293 tar entries**. Its SHA-256 is **`3b7202c3618b6f22b17578bc2093ebf27e5ddafe611c6c85c701b4d96cb944bd`**. The full run, offline checker, and analyzer completed successfully. The source repository contains the implementation, this narrative, and the analysis/checker programs. Raw reports, source evidence, logs, screenshots, and derived tables/figures are delivered separately. Paths in this section describe that archive after extraction; they do not imply the raw files are committed to Git.

Actual bytes from the existing selected recovery point were retained before temporary-source cleanup under `docs/recovery/evidence/replayed/source-evidence/`:

- `database.json.gz`: the original selected logical dump, including database-backed artifact bytes.
- `receipts/protected/commitments.jsonl`, `receipts/protected/head.json`, and the two original `receipts/content/` files: four receipt-store files in total.
- `public-receipt-context.json`: the native policy, signed release, and reviewer public root needed to interpret the retained receipt source.
- `receipt-verifier-dependencies/fs-ext/`: the original `fs-ext.js`, `package.json`, and `build/Release/fs_ext.node` named by the receipt release, plus the dependency license. Together with the five committed ledger source files, these support checking all eight selected release-file bindings without requiring a fresh native build to reproduce the same bytes. This is an archived subset of the original runtime artifacts, not a self-contained application distribution.
- `retention.json`: copy provenance, the selected dump/checkpoint identities, and file sizes/digests. It records original dump/receipt copying after ten completed pairs from the already selected checkpoint, with the later verifier-dependency retention recorded separately. Neither step recaptured the data or changed its recovery point.

The offline checker passed after independently recomputing logical dump/table/artifact-source digests and verifying the original receipt journal, public signatures, and stored-content bindings. For sealed content it checked retained ciphertext integrity; successful decryption and agreement with the live monotonic witness were runtime checks and were not repeated offline. Private signing/decryption keys and the prepared physical image are not retained in the archive. The signature binds the logical content, while the gzip container hash is recorded in the unsigned retention manifest; compression and JSON whitespace serialization are not separately authenticated by the logical-content signature.

Browser downloads were read and hashed during execution against the pre-loss version identities, sizes, and digests. The browser evidence retains those results, screenshots, and logs, but not the temporary downloaded DOCX payload files. An offline check can hash the source artifact bytes in the retained logical dump and compare the recorded browser result; it cannot independently rehash an absent browser download. The evidence archive also cannot repeat a live witness interaction or reconstruct the complete replacement stack from public metadata alone.

The offline checker verifies saved evidence; the analyzer derives descriptive timing tables and plots. Neither reruns authentication, routes, workers, a provider, or restoration. Default signature checking uses the public key supplied with the archive and establishes bundled-key consistency, not independently trusted signer provenance. Separately trusted selection requires an externally supplied public key, backup identity, release commit, and source-content digest.

## Reproduce the verification

Use Node 22 with matching native dependencies. The reproduced qualification reports identify Node **22.23.5** and PostgreSQL **18.4**. Install the repository's locked root and `finnor-os` dependencies, including the supported embedded PostgreSQL platform package and a compatible Chromium. Do not redirect workspace imports to a different source checkout. `RECOVERY_CHROMIUM_EXECUTABLE` can select an installed browser without committing a machine-specific path.

From `finnor-os`, these commands repeat the focused qualifications into a new output tree:

```bash
node --import=tsx scripts/recovery/verify-data-integrity.mts --output docs/recovery/rerun/data-integrity
node --import=tsx scripts/recovery/verify-dispatch-integrity.mts --output docs/recovery/rerun/dispatch-integrity
node --max-old-space-size=3072 scripts/recovery/typecheck.mjs --output docs/recovery/rerun/typecheck
```

Repeat the full declared cohort into that new tree with:

```bash
node --import=tsx scripts/restore-drill-from-backup.ts --disposable --samples 20 --output docs/recovery/rerun/replayed
```

The delivered cohort used `docs/recovery/evidence/replayed/`; the qualifications used the corresponding `evidence/data-integrity/`, `evidence/dispatch-integrity/`, and `evidence/typecheck/` directories. The commands above use a different tree to preserve the delivered files. Choose another fresh output directory for each additional cohort. Do not concurrently change the measured application/runtime/migration/manifest source: the runner records relevant source content and fails if it changes during measurement. The browser is included by default. `--routes-only` is an explicitly partial qualification and leaves the requested browser p95 unproven. The standalone employee verifier is useful for integration diagnosis but is not the full loss experiment.

To examine the delivered evidence instead of rerunning the experiment, extract the completed archive into `finnor-os/docs/recovery/`. The resulting tree must contain `evidence/replayed/`, `evidence/data-integrity/`, `evidence/dispatch-integrity/`, and `evidence/typecheck/`. From `finnor-os`, after the cohort has completed, run:

```bash
node docs/recovery/verify-evidence.mjs --evidence docs/recovery/evidence/replayed --integrity-root docs/recovery/evidence --output docs/recovery/reverification/offline-verification.json
python3 docs/recovery/analyze-evidence.py --report docs/recovery/evidence/replayed/recovery-report.json --output docs/recovery/reverification/analysis
```

These commands write outside the extracted archive, preserving its delivered `EVIDENCE_INDEX`. The checker uses Node built-ins. Its original completed output is retained at `docs/recovery/evidence/replayed/offline-verification.json`; the command above writes a new report under `docs/recovery/reverification/`. Its optional external-trust mode requires all four arguments together: `--trusted-key`, `--expected-backup-id`, `--expected-release-commit`, and `--expected-source-sha256`. Supply those pins independently of the archive if independent selection trust is required. The last value selects the manifest's release/source-content digest, not the report's separate Git-diff digest.

The analyzer requires Python 3.10+ and matplotlib. It reads the completed 20-pair report and per-trial runtime/browser sidecars, refuses an incomplete cohort or reuse of output belonging to a different report, and writes JSON, CSV, PNG, and SVG. Its original completed outputs are retained under `docs/recovery/evidence/replayed/analysis/`; the command above writes new outputs under `docs/recovery/reverification/analysis/`. It calculates nearest-rank percentiles from the current cohort only. Both post-run programs passed for this delivered cohort; rerunning them checks the extracted evidence rather than repeating the live loss experiment.

All database clusters, keys, identities, provider operations, and mutable services in this runner are disposable loopback fixtures. The managed extension omission uses the existing non-production seam for exactly `pg_cron`, `pg_graphql`, `pg_net`, and `pgmq`; their hosted behavior is unverified. Successful completion removes owned temporary clusters and runtime secrets. The output reports retain nonsecret verification evidence; no fixture report should be promoted to a production readiness claim.

## What remains unproven for production

The completed rehearsal passed the selected controlled endpoint and the exercised dependency faults. It did not meet the requested 100× performance target. Production RPO/RTO, production data-volume scaling, writer overhead, independently reserved replacement resources, real host/region isolation, durable offsite backup storage, actual hosted identity/secret/object-provider disaster recovery, and production traffic switching remain unproven.

Its source-loss injection crashes an application PostgreSQL process; the controller, installed software, source archives, IdP, witness, dispatch authority, and fixture provider are deliberately retained on the same host. This is not a destructive test of losing that host. Recovering those retained services would require their own independently rehearsed recovery procedures without rolling back the authority or witness.

Only the selected Supabase-protocol employee flow, two database-backed artifact versions, two native protected references, four representative class handlers, and one native provider fault are exercised. Full hosted SSO/MFA, all business handlers/providers, every configured storage backend, every production protection boundary, and the long-running scheduler/polling surface remain outside that coverage.

Before applying the mechanism to an installation, its actual source owners, credential/version retention, identity continuity, protected receipt/witness durability, authority enrollment, legacy egress revocation, object-version availability, schema/extension compatibility, resource provisioning, acknowledgment log, and traffic control must be made concrete and verified there. The [production backup and recovery contract](backup-restore-runbook.md) continues to withhold a demonstrated production recovery claim until that work has run against the actual environment.
