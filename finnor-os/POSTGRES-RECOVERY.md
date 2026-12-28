# FINNOR PostgreSQL recovery without a new subscription

## What stopped the release

[Release 52218857804](https://github.com/parammm390/finnor-ai/actions/runs/52218857804) passed post-merge certification. The production Supabase Auth settings request returned HTTP 402. An independent request identified `exceed_egress_quota`. The WorkOS sign-in route still redirected to the expected callback. GitHub skipped deployment and recorded `not_delivered`. Keep the release checks intact.

The production contract selects Supabase PostgreSQL through the shared pooler. The web app uses WorkOS in production, while build validation, backend credentials and protected target validation still reference Supabase. Changing a connection string alone cannot move this deployment.

## First recovery window

1. Select the production project alone in Usage. Compare daily [shared pooler, database API, auth, storage and realtime traffic](https://supabase.com/docs/guides/platform/manage-your-usage/egress). Separate other projects before attributing any byte totals. Compare idle days with release and customer activity. Check log sources independently.
2. If shared pooler traffic dominates, run [the read-only sample](scripts/recovery/traffic-sample.sql) twice ten minutes apart on the same project. It requires the existing pg_stat_statements extension. Compare calls per second and rows by statement ID where counters were not reset. Entries can be evicted. Rows and calls cannot establish transfer volume. Inspect high-volume request paths locally without publishing SQL or customer data.
3. The measured empty class-worker transaction fell from 265 to 154 response bytes on a warmed local node-postgres connection. This includes BEGIN, the cutover read, a prepared empty claim and COMMIT. It excludes networking overhead, other queries and actual job delivery. At 3.5 empty polls per second for 30 days the saving would be about 1.01 GB. Measure production before forecasting.
4. Once the service returns, verify the project with the approved browser configuration, test authenticated reads and verify the active release and backup before resuming release operations. Confirm the live-provider and Microsoft 365 checks requested in [#373](https://github.com/parammm390/finnor-ai/pull/373). Do not infer successful delivery from a successful PR.

## Run PostgreSQL on an existing Linux development machine

Use Node 22.22.3 and the locked backend dependencies. From finnor-os run the following commands.

```sh
npm ci
node --import=tsx scripts/local-postgres.mts --check
node --import=tsx scripts/local-postgres.mts
```

The first check creates a private persistent cluster at ~/.finnor-local-postgres, applies the local migration path, seeds development data, verifies a restricted application read, then stops. The last command keeps it running on loopback port 55438 until Ctrl-C. To select it in a separate development shell use `set -a; . "$HOME/.finnor-local-postgres/runtime.env"; set +a`. Keep that directory private. Never copy the development URL into production. This is a database service only. Redis, workers, sign-in and third-party services remain separate. The local migration mode omits provider-managed extension creation. Production data was never imported.

## Read-only production checks

Run the [host survey](../infra/aws/finnor-virginia-origin/check-postgres-host.py) from this checkout on the approved Virginia host with Python 3 and an existing read-only AWS session. It checks instance and account identity, reports EBS attributes and subtracts the release memory requirement from the observed available memory. It does not stop workers. Capture peak use, swap, disk I/O, CPU credit behavior and deployment overlap before sizing PostgreSQL. Confirm the device backing the proposed data directory, its encryption, retention, space for WAL and restore, an independent backup destination and the actual billing terms. A Free plan flag or a single memory observation cannot prove zero incremental cost.

Run the [inventory](../infra/aws/finnor-virginia-origin/postgres-inventory.sql) using an authorized read-only connection. It reports metadata for the entire database. Inspect any inaccessible relations, views, sequences, foreign tables, large objects, roles and extensions. Confirm ownership of each schema before copying it. Include public leads, checkpoint data and job history. Reconcile Auth identities and external Storage objects separately. The inventory cannot certify data equality. Keep all results private.

Reserve the database name `finnor_production` for the origin. The fixture guard rejects this name, including connections over a local tunnel. The active release still requires the current managed endpoint. A host-only target requires an authenticated protected migration path from the release workflow, matching TLS and role checks, a replacement for the leads API, and evidence of live WorkOS authentication before retiring managed-provider dependencies. Never expose PostgreSQL publicly to the runner.

## Before any live move

A self-hosted database needs durable storage, backups on another system, private connectivity, monitoring, maintenance and an outage plan. Use an existing host only after checking available headroom, storage and transfer charges. This Cloud workspace is temporary. A hosted free tier can also exhaust its quota. [Neon Free](https://neon.com/pricing) lists 5 GB of public transfer per project.

A live migration requires an authorized source or verified backup, a durable target and a cutover window. Inventory schemas outside finnor_os, provider extensions, roles, grants, RLS, independent recovery authority, identity mappings and external files separately. Rehearse with matching PostgreSQL versions and verify counts and constraints. Preserve the old database as rollback, fence writes and workers, reconcile the final changes, then verify runtime roles, sign-in, tenant isolation, workers and delivery before admitting writes. After new writes, reconcile data before reversing direction. No automated cutover is included.

To reproduce the local restore drill, run `node --import=tsx scripts/recovery/verify-data-integrity.mts --output /tmp/finnor-recovery-check` from finnor-os with a fresh output directory.
