# Production backup and recovery contract

This document records what FINNOR can prove, not what a provider plan might offer.

## Current architecture

- The canonical database is PostgreSQL on Supabase.
- The former `backup_db` worker job is retired by the active compute contract and
  retirement migrations. Do not reactivate it or claim its historical six-hour
  schedule is a current backup service.
- `packages/db/backup.ts` captures every supported ordinary `finnor_os` table
  under one read-only repeatable-read row snapshot. Version 2 binds those values
  and database-backed artifact bytes to a catalog fingerprint. Sequence
  watermarks are non-MVCC observations sampled after the row reads.
  Schema/migration installation, global roles, other databases or schemas, and
  external recovery sources require their own provisioning or recovery owners.
  This capture function is not a deployed backup scheduler or independently
  durable storage.
- Supabase physical backups/PITR are authoritative only after the read-only Management
  API preflight verifies the production project.

Run the safe preflight:

```bash
npm run recovery:preflight
```

It requires `SUPABASE_PROJECT_REF`, `SUPABASE_ACCESS_TOKEN`, and an isolated
`FINNOR_RESTORE_TARGET_DATABASE_URL`. It lists backup capability and available restore
points but never starts a restore. Missing legitimate configuration is reported as
`BLOCKED-CONFIG`, never PASS.

## RPO and RTO

FINNOR does not currently claim a demonstrated production RPO or RTO. A six-hour
scheduler interval is not an RPO, and a small local restore duration is not a
production RTO. Phase 6 must measure both using the actual production backup source,
production-scale data, an isolated restore target, and the full traffic/configuration
cutover procedure.

## Restore procedure

1. Freeze or divert writes and record the incident, release, and migration identifiers.
2. Use Supabase Database Backups to select a completed backup or valid PITR point.
3. Restore to a new/isolated project for a drill. Never test by overwriting production.
4. Reapply non-database configuration: Auth settings/API keys, Realtime settings,
   extensions, network restrictions, worker/API/console environment, and managed
   secret access. Database backups do not restore Storage object bytes.
5. Verify migration head, tenant RLS with the non-owner application role, cross-tenant
   rejection, append-only audit triggers, queue leases, release parity, and critical
   P0–P5 journeys.
6. Only after validation, perform an authorized connection/traffic cutover. Record the
   measured restore and cutover times.

Supabase in-place restore causes downtime and can lose writes after the selected point;
it is an incident action requiring explicit human authorization. The Phase 5 preflight
does not call the restore endpoint.

## Rehearsed employee recovery endpoint

With Node 22 and its matching native dependencies, run from `finnor-os`:

```bash
node --import=tsx scripts/restore-drill-from-backup.ts --disposable --samples 20 --output docs/recovery/evidence/local
```

This owns new loopback PostgreSQL clusters, fixture identities and provider
credentials. It captures a signed dependency bundle, crashes the source
application PostgreSQL process during an open write transaction, and restores
two genuinely empty targets from the same point.
Every measured pair shares the actual loss declaration and checkpoint age. Both
arms verify every backed-up ordinary `finnor_os` table value, native protected
receipts, managed secret
bootstrap, original signed identity, actual browser sign-in, authorized Work,
exact cited/current artifact downloads, and real handlers in every configured
worker class. The independent authority records readiness only after those checks.
Worker coverage consists of one existing handler in each of four fresh held
class-runtime processes. It does not exercise the complete production
scheduler/provider-polling entrypoints or every business handler.

After verification, the controller proves the loopback ingress returns 503,
records the readiness digest, opens the proxy, and checks authenticated Work
access and anonymous rejection while the serving stack remains live. This is an
actual local admission test; it does not switch production ingress. The timer
ends after those traffic probes. The subsequent worker liveness confirmation and
clean exits are required for PASS but occur after that timestamp.

The fast arm copies an offline whole-cluster image prepared from the independently
verified logical restore. Preparation and storage cost are reported separately.
It requires the exact PostgreSQL binary/platform and is not a Supabase physical
restore implementation. The fixture uses the real ledger/witness protocol with
disposable keys; it does not establish a reviewed protected deployment domain.

See [recovery-rehearsal.md](recovery-rehearsal.md) for measurement boundaries,
retained evidence, reproduction, and the current result status;
[recovery-stack-contract.md](recovery-stack-contract.md) for source ownership
and the employee endpoint, and [recovery-ownership.md](recovery-ownership.md) for
the independent fence, original-worker enrollment, restricted credentials and
uncertain-effect reconciliation requirements. `--routes-only` is a deliberately
partial qualification and cannot establish the requested browser p95.

## Historical GitHub backup compatibility

`npx tsx scripts/restore-drill-from-backup.ts --database-only` downloads an explicitly
configured historical GitHub backup, migrates and restores a throwaway database,
runs a structural smoke check, and drops that database. It requires
`BACKUP_GITHUB_TOKEN`, `BACKUP_GITHUB_REPO` and a non-production `DATABASE_URL`.
Its output explicitly says that employee operation, receipts and worker recovery
were not verified. It does not prove an active backup job, Supabase PITR, complete
external source recovery, production-scale timing or traffic cutover.

## Migration rollback posture

Migration `0090_phase5_production_connection_reliability.sql` is additive and supports
old workers during a rolling rollout. Once Phase 5 writes new connection/lease state,
the database migration is not rolled back destructively. Application regressions use
an application rollback only when the compatibility check passes; schema defects use a
forward fix. Never delete migration history or drop Phase 5 columns during an incident.
