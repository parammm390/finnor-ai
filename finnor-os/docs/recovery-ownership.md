# Replacement ownership and uncertain effects

The replacement ownership database is a separate recovery source. Never include
`finnor_recovery_authority` in an application database image or restore it to an
older recovery point during a stack takeover. Its production service must survive
the application's declared loss domain. The disposable rehearsal uses its own
PostgreSQL instance; that is a fixture, not proof of a production service's failure
isolation or retention policy.

## What is enforced

`packages/db/recovery-authority.ts` implements a compare-and-swap stack epoch and
durable admission records. The actual queue calls it before a handler starts in
every configured workload class. `markProviderRequestMayHaveLeft` calls it again
at the existing provider dispatch boundary, retaining the native effect, lease,
retry-window, and deadline checks after the external admission wait. The supported marker callers include the tool registry,
artifact provider operations, integration-subscription maintenance, and capital
and identification provider adapters.

An authority transaction takes a shared lock on the current owner row, validates
the stack and epoch, and commits a reservation before returning dispatch
permission. Takeover updates that owner row, so it orders after preceding
reservations and before subsequent admissions. The reservation is durable; losing
a connection or waiting out a lease never deletes it or creates replay permission.

The job key is the original canonical job UUID. Its digest binds the tenant, job
type, class, protocol, parsed payload, exact PostgreSQL `payload::text`, and
resolved Work identities. Native queue claims obtain that text in the owning
`UPDATE ... RETURNING`, before JavaScript can round large JSONB numbers. The
ledger retains the admitted job identity, contract, payload, resolved Work scope,
and exact accepted-at/run-at schedule metadata, including that lossless payload
text. Provider
admissions use the canonical semantic key `(tenant, owner type, owner key,
operation key)` and bind the exact request hash, provider, integration, and target.
Their independently stored metadata includes original native operation, attempt,
invocation, and provider-idempotency identities and the original expiry.

For Work identities resolved through the supported canonical references, the
Work guard prevents a replacement from avoiding an old admission by creating a
different job or action ID for that Work. Queue scope is resolved from
canonical Work, action, instruction, workflow-step/run, workforce-assignment, and
computer-run references. Provider scope is resolved from its native action or
computer-run owner. Unrecognized payload conventions remain outside this
automatic Work-scope resolution until their owning path is explicitly integrated;
an unrecognized payload is not evidence that Work is independent.

| Situation | Result |
| --- | --- |
| Old process resumes before admitting a new job/effect | Its revoked epoch is rejected. |
| Old request was admitted before takeover but can still arrive at its provider | Its admission survives. The replacement cannot issue the same operation. |
| Replacement creates a new job/action for previously admitted Work | It is held with `RECOVERY_WORK_RECONCILIATION_REQUIRED`. |
| A known-safe handler failure is recorded in the same surviving timeline | The native retry policy may run another delivery. Its prior delivery remains in history. |
| A database copy contains an older version of that job | The different epoch cannot reuse the same-timeline retry permit. |
| Provider readback currently reports absence | The observation is recorded; it does not authorize a repeat while an old request can still arrive. |
| Authority service is unavailable | No handler/effect dispatch is admitted. |
| Authority rejects a job after its local queue claim | The delivery is recorded; uncertainty is quarantined and infrastructure failure is returned to the queue without consuming a business attempt. No completion is invented. |

Previously admitted Work is held across epochs until its history is reconciled.
`authorizeRecoveredWorkContinuations` provides one deliberately narrow automatic
case: every prior job reservation must be completed, with its exact job and
delivery completion records in the protected recovery point; every prior provider
invocation must have its exact acknowledged operation/attempt/invocation and
independently verified result in that same point. The helper validates the dump
against the protected digest and independently compares the replacement database
with every backed-up value. While it certifies continuation it holds the owner
row to exclude new admissions, and it refuses to run after traffic opens.
Continuation compares the dump's exact payload text with the admitted text.
Legacy synthetic reservations without a lossless payload binding remain held;
matching parsed JavaScript objects alone cannot prove equality of large numbers.

The authorization is appended to `work_continuations`, bound to Work, new epoch,
and exact dump digest. It does not overwrite the original Work guard or release
any old job/effect identity. A newly authorized continuation can perform new work;
replaying the previously completed job remains blocked. A completion reported
after the cut with missing local records, an unknown delivery, or an effect
without independent verification remains held. A safe failed attempt in earlier
history is conservatively held by this initial implementation even if a later
retry completed. Resuming those cases requires a separate native reconciliation
protocol; there is no generic "clear the guard" or "observed absent" escape hatch.
Read-only employee access is separately verified by the restoration gate.

## Credentials and provisioning

Administrative credentials initialize the external database, activate an owner,
provision its worker login, and open the traffic evidence flag. They do not belong
in worker secrets. Use `provisionRecoveryWorkerRole(adminUrl, owner, roleName,
password)` to obtain a dedicated runtime URL. The role has `NOSUPERUSER`,
`NOCREATEDB`, `NOCREATEROLE`, `NOINHERIT`, and `NOBYPASSRLS`. Its immutable binding
is `(database login, domain, stack, epoch)`, held in an admin-only table.

A security-definer predicate has a fixed `pg_catalog` search path and binds RLS to
`session_user`, not caller-supplied settings. Workers can read their domain, insert
current-epoch admissions, advance a current job's retry pointer, and append their
own delivery outcome. They cannot change an epoch, modify a role binding, delete
or truncate history, or impersonate the successor by passing a new stack and
epoch in code. An old worker may still append its own acknowledgement after
takeover; that acknowledgement is evidence, not an independent settlement.

Set all of these in each original/replacement worker and any API process capable
of canonical consequential dispatch:

```
FINNOR_RECOVERY_FENCE_REQUIRED=1
FINNOR_RECOVERY_DOMAIN_ID=<same stable domain for original and replacement>
FINNOR_RECOVERY_STACK_ID=<this stack's unique identity>
FINNOR_RECOVERY_EPOCH=<administratively activated decimal epoch>
FINNOR_RECOVERY_AUTHORITY_DATABASE_URL=<restricted runtime credential>
```

The authority URL must enter via the ordinary `ensureSecretsLoaded` path. The
ownership-loss helper uses fixture credentials through `SECRETS_PROVIDER=mounted-files`.
Production can use the existing managed secret provider. Do not store credential
values in the backup, manifest, admission payload, timing report, or source tree.

Partial configuration always fails closed. Complete absence retains the legacy
deployment behavior unless `FINNOR_RECOVERY_FENCE_REQUIRED=1`; therefore an old
unupgraded process is **not** covered by this protocol. Before qualifying a
deployment, verify that every relevant original worker/API instance has the
fence, and revoke or isolate the egress of legacy and direct adapters that bypass
the canonical provider marker. The presence of this module is not proof of that
installed condition.

## Readback and traffic

`reconcileRecoveryDispatch` executes an independent readback callback, rechecks
current ownership, and records source identity, exact observation evidence, and a
digest. A caller must perform a read from the owning system; an original worker
acknowledgement must not be relabeled independent verification. A readback error
leaves the original uncertainty intact. No helper refreshes a provider retry TTL
or the obligation's original deadline.

`openRecoveryTraffic` stores the completed verification report digest and current
owner's readiness flag. It is an administrative evidence operation, **not** a
reverse proxy or application ingress control. The rehearsal and deployment must
actually keep ingress closed until database, exact artifacts, protected receipts,
identity/authorization, secrets, pending Work, authority, and configured workers
have passed their owning checks.

The implemented disposable rehearsal holds a real loopback proxy closed until
the controller/child admission handshake. It checks HTTP 503 before admission,
then authenticated Work access and anonymous rejection through the opened proxy
while the serving stack remains live. The recorded endpoint follows those
traffic probes; a subsequent four-worker liveness check is required for PASS.
This local proxy exercise does not establish production load-balancer control.

## Verification

`tests/integration/recovery-authority.test.ts` exercises real PostgreSQL admission
races, compare-and-swap takeover, payload/protocol mismatch, old-worker return,
same-timeline retries, new-job/new-action bypass attempts, restricted-role SQL
attacks, and a disposable HTTP provider that commits a POST then destroys its
response. Independent GET readback resolves that fixture while the physical POST
count remains one. The test has no live provider credentials. It does not qualify
production IAM, network egress revocation, provider idempotency guarantees, or an
unrecognized provider adapter.

`scripts/recovery/ownership-loss-verification.mts` extends the provider fault to
an actual stopped old worker process and a fresh replacement PostgreSQL target.
Its default boundary captures a consistent point containing the native
`running` / `request_may_have_left` records, then lets the provider accept one
POST and stops the worker before it can persist an acknowledgement or unknown
outcome. It restores and verifies the exact snapshot, independently reads back
the provider record, reconciles the native operation, and resumes the old process
to prove a new provider dispatch is refused. The original invocation history is
preserved, and provider settlement does not fabricate whole-job completion. The
handler is an explicit fault fixture using the real queue and provider protocol;
it is not coverage of every production business handler.
