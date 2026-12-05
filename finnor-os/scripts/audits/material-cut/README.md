# Material cuts for policy learning and system identification

The signed Company Brain dispatcher authenticates the employee before routing to the X4 or X5 handler. Each handler still holds its original admission lease and 20-second database deadline. Operation-specific Work, consent, authority, and provider deadlines remain enforced at their original owners. Fixture requests use the same route handler and restricted PostgreSQL application role. The audit does not dispatch physical experiments or train models.

## Lock order

```mermaid
flowchart TD
  L[Legacy owner] --> X[Exclusive tenant gate]
  S[Scoped owner] --> R[Shared tenant gate]
  R --> K[Sorted owner keys]
  K --> V[Owner and authority checks]
  X --> V
  V --> C[Commit exact records]
```

The outer gate uses the existing `v3-material-cut` bigint advisory key. The owner keys use the separate PostgreSQL two-integer advisory namespace. The scoped owner acquires the whole plan in physical key order, with exclusive access winning duplicate keys. Independent plans can proceed concurrently. Shared readers are compatible with each other. A writer excludes readers and writers of the same key. Legacy writers and readers still take the exclusive gate. Hash collisions between owner keys conservatively serialize operations.

The quiescent point for reading mutable facts is after that plan has been acquired. The X4 parent can supply its original consent ID before the owner locks because the binding is immutable and parent insertion still takes the exclusive tenant gate. All business reads then run at `READ COMMITTED`, so a transaction that waited sees its predecessor's committed facts. The key covers the predicate even when no row matches. The database releases both lock levels on commit and rollback.

## Operation inventory

| Signed operation | Facts and rights read at the owner | Inserts, absence and aggregate rules | Admission |
| --- | --- | --- | --- |
| `learning-consent` | X3 allocation, owner, root authorization, action grant, consent and application expiry | Owner-wide idempotency across applications, exact digest, previously absent claim and new consent ID | Shared gate, exclusive claim and consent ID |
| `learning-revoke-consent` | Immutable consent, original owner, X3 allocation, root and current action authority | Insert the unique revocation, or recognize its exact replay and reject another reason or key | Exclusive consent key, including an absent revocation |
| `learning-submit` | Root and Work authorization, current consent and original source owner, application deadline, latest Work input and runtime sources | Unique owner request, one compilation per Work even when the Work has no compilation, original limits, queue job and `SUBMITTED` event | Exclusive claim and Work allocation, shared source consents. New Work intake uses its original exclusive gate |
| `learning-cancel`, `learning-invalidate`, `learning-retry` | Parent ownership, root and Work authority, generation, retained counters and original retry deadline | Absent control receipt, exact replay digest, all pending uses and evaluations including an empty set, generation, event, optional retry job | Exclusive compilation key and parent row |
| `learning-execute` | Release and assignment, application and native record version, runtime and Work cut, all source consents and accepted evidence, current target operation grant | One original use per caller/key, max-use counter, exact checkpoint and policy, job, receipt | Exclusive tenant gate |
| `learning-evaluate` | Independent evaluator, release, source evidence and Work currentness, disjoint use partitions | One evaluation per evaluator/key, assignment digest, job, receipt | Exclusive tenant gate |
| `learning-retrain` | Owner, original allocation and Work, current accepted experience across applications, limits | Absent retrain receipt, invalidate all pending uses/evaluations, preserve attempts and deadline, add next-generation training job | Exclusive tenant gate |
| `learning-rollback` | Owner, exact older release and live consent, Work, evidence and runtime | Absent rollback receipt, rebind parent release head, write receipt without restoring rights or external effects | Exclusive tenant gate |
| `learning-register-assignment` | Parent owner separation, exact release, native replicas and records, live approvers and evidence | Assignment receipt, absence of an invocation for the selected record/assignment, every replica participates in the digest | Exclusive tenant gate |
| `learning-s8-propose` | Native release, current rights, independent policy and source pins, complete proof before and after transport | Absent proposal event, external proposal, exact native event and idempotency | Exclusive tenant gate for existing owner transactions |
| `identification-consent` | Deal grant, all active actors, original expiry, role and application version for the exact provider targets | Owner-wide idempotency across deals, immutable grant digest | Exclusive claim and consent ID. All targets are checked from one host bindings read |
| `identification-revoke-consent` | Original rights issuer and current grant | Revocation tombstone even if cohort empty, update every original parent bound to the consent, preserve terminal cancellation, write revocation events | Exclusive consent key |
| `identification-submit` | Deal, Work, active Work input, workstream and investment case membership, consent and live source and replica bindings | One identification per Work and exact owner key, P4 revisions, authority decision, Work occupation, original allocation, job and event | Shared consent in preflight. Work intake and final allocation take the exclusive gate |
| `identification-replicate` | Parent, distinct eligible principal, current consents, active deal and Work, pinned runtime/provider targets and dependencies | Exact expected model, absent replica claim, `REPLICATING` state, job and event | Shared consent, exclusive parent key |
| `identification-cancel`, `identification-invalidate`, `identification-retry` | Parent owner, current grant, control receipt, original limits. Retry also checks active deal, Work, consent, provider targets and P4 revisions | Exact replay, absent result/invalidations, preserve terminal state and counters, generation change and optional discovery job | Shared consent, exclusive parent key |
| `identification-use` | Original decision principal, current model, absent invalidation and unfinished replica, exact instruments, observations, finding and provider receipts | Unique use, S5 charge, queued or immediate canonical WAIT decision and effect/evidence custody, event | Exclusive tenant gate |
| `identification-s8-propose` | Exact model and selected immutable evidence, consent, independent service policy and source pins, before and after external proposal | Exact preregistration and finalized proposal events, including missing candidates | Exclusive tenant gate for existing owner transactions |

## Readers, revisions and compatibility

- `learning-list` shares the Work allocation key with insertion. `learning-experience` holds all selected consent keys before it reads any X3 evidence. The native resolver checks exact release and Work input digests, origin assignment and approval authority, record membership, all native events through the selected cut, later events, source heads, relation versions, and exact consent. X3 application rows are shared-locked in scoped readers. Native X3 writers take the legacy tenant gate. The experiment compares two independently installed X3 applications while a previously absent revocation is waiting to insert.
- `identification-targets` acquires the shared tenant gate. `identification-history` and `identification-experiment` hold the parent and its consent before reading. `learning-read`, `learning-admission`, `identification-read`, `identification-list`, `identification-admission`, and the two native S8 proof resolvers retain their exclusive read transactions. They can enumerate dependencies and aggregate owner records without a scoped transaction committing halfway through the read.
- X4 stores `rights:tenant` and `work-inputs:<Work UUID>` at original allocation. Retry and replication verify the saved vector, including logical revision zero for absent rows. The SQL V3 trigger fences `p4_source_revisions` before updates and insertions. A scoped validation only reads those keys and never creates a zero placeholder. The legacy paths keep their existing locking behavior. X5 instead verifies the Work input ID and digest plus the exact release, current consent, native experience, runtime and authority facts.
- `authority_states` and the active employee are share-locked. A scoped transaction can reuse the same principal's role and grant facts while the locks exclude changes. It still evaluates each capability and resource and rechecks the earliest scheduled activation or expiry before commit. The probe holds a Work row across a scheduled deny and checks that the attempted allocation rolls back. Authority and integration writers remain legacy. The V3 statement fence runs before tuple locks for tenant-context statements, and its row fence covers administrative writers. Source scope and reference changes use their existing revision and authority triggers. X4 validates both pinned target metadata and lifetime from the private disposable host settings.
- Other existing tenants and owners use the same gate through `owner-context.closingTx`, canonical Work intake and completion, source/document writes, IC evidence actions, and closing publication and provider egress. SQL-triggered writes to authority, Work inputs, P4 revisions and evidence still take the original exclusive key. No migration or old-key change is required during a rolling deployment.

## Broad-fence counterexamples

| Remaining path | What would break if it used only the parent key or upgraded a shared gate |
| --- | --- |
| X4 final submit, canonical Work intake, X4 worker egress/publication, and business source/authority writers | Two sessions share the tenant gate and each touches a V3-fenced table such as `authority_decisions`, `p4_source_revisions`, or `users`. Both wait to upgrade to exclusive. The audit forces the wait cycle on the installed users trigger and observes PostgreSQL `40P01` with both test transactions rolled back. |
| X4 decision use and its refusal-to-WAIT branch | A replica assignment, model invalidation, current source version or operation can change while a request computes `current` and decides whether to emit a canonical proceed/WAIT record. Its full read and canonical decision write are one legacy transaction. |
| X4 full read and S8 owner stages | A revoked consent or newly unfinished replica between model selection and lineage read can make the emitted model, proof and status disagree. The existing full reader and each owner stage exclude that change. |
| X4 list | A per-parent fence cannot cover an initially empty root/Work membership predicate or discover its consent membership. Creation retains the exclusive gate. |
| X5 execute, evaluate, retrain, rollback, register-assignment and S8 owner stages | A release contains cross-application dependencies. While its compilation row is locked, a different owner can insert the first revocation for one of those consents, correct an accepted native record, or change an approver's grant. Parent-only locking can leave the next job, release decision, or assignment with an incompatible witness. These paths retain the full fence until their transitive access plans are enrolled. |
| X5 worker train/serve/evaluate, full read and native S8 proof | A terminal use or an evaluation can be appended after the aggregate query while a release guard sees a different rights/evidence cut. Original workers also bind physical claim and generation fences. The full legacy snapshot excludes local commits for the duration of each owner transaction. |
| Firm-wide closing and authority revision invariants | A new grant, source version or Work input can change a known-empty eligibility predicate between checking and publication. The SQL and owner fences still serialize that change with publication. |

## Replaying the evidence

Use Node 22 and the repository's installed dependencies. Run the same audit scripts in the candidate and a worktree pinned to `df81c1dbc073de7e28fd7e02e628c6b218d3e02c`. The disposable baseline uses the audit's same PostgreSQL startup helper so both profiles have identical settings. Set `TSX_TSCONFIG_PATH` to the worktree's `finnor-os/tsconfig.json` and run this from its root.

```bash
FINNOR_MATERIAL_PROBES=1 node --import ./finnor-os/node_modules/tsx/dist/loader.mjs \
  finnor-os/scripts/audits/material-cut/replay.mts /absolute/path/to/evidence
```

The independent trace has four fixed request streams. The overlap trace uses matched pairs of conflicting claims plus canonical denial updates at a fixed wave cadence. The low-volume prefix supplies single-request latency. The audit keeps refused attempts, checks all new successes and durable event/job timestamps against a serial history, and records lock edges, PostgreSQL rollback/deadlock counters, and WAL LSN deltas. Deliberate diagnostic blockers and the rolled-back negative upgrade are outside the measured load profiles.
