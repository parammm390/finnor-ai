# Retained Work event history

Work appends write to `finnor_os.work_events`. The primary computes the next sequence from the greatest hot sequence and the archived high-water mark under the existing Work row lock. The archive stores complete event rows in immutable segments. The primary stores a tenant-scoped segment manifest and a sparse boundary per archived Work, including the native input receipts used by current-input authority queries.

| Caller | Read or write contract |
| --- | --- |
| Work aggregate, objective, retries, handoff, Company Brain and causal replay | Ascending Work sequence, the existing row ceiling and original event values |
| Activity | Forward keyset on the PostgreSQL microsecond instant and UUID, under the same signed tenant context |
| Employee Desk | Latest events and original evidence citations and corrections for currently visible Work |
| Work Cases and instruction traces | Existing scope and bounded sequence selection |
| Intake, transition, handoff, recovery, Objective, event fabric and phase-eight retirement | One logical append boundary, with both unique event keys checked across stores |
| Native current-input, authority and private-equity readers | Native intake identity and its original event sequence |
| Acceptance, Project Z, W and release SQL readers | The logical `work_event_history` view |
| Retention inventory, legal holds and backups | Published archive ownership, hold veto and paired recovery |

The writer and verifier use separate archive logins. The verifier reads back committed rows in PostgreSQL timestamp and ID order, checks each canonical value and SHA-256, and confirms that the configured runtime reader sees the same segment. Publication locks the Work owners and selected IDs, rechecks legal holds, compares the locked hot values, updates the append boundaries, and removes exactly the verified rows in one transaction. Verify the installed schema for referencing foreign keys before eviction. An interrupted copy leaves the hot history available. Retrying a committed segment uses its content-derived ID.

## Configure the disposable proof

Apply `0210_work_event_history.sql` through the normal migration path on the primary. That migration path applies `postz_zzzzzzz_work_event_history_release.sql` next. The checkpoint verifies the archive manifest, bounds, and sequence function. The next migration, `postz_zzzzzzz_work_event_history_release_rls.sql`, enables row-level security on the manifest and makes it accessible through the archive owner functions. Run `finnor-os/packages/db/work-event-archive.sql` on a separate PostgreSQL database. Set up the dblink extension in the primary's `finnor_work_history` schema and provision the foreign server `finnor_work_history_archive`. Map the archive connection function's owner to a login that can select segment metadata and execute the bounded archive read and key-check functions.

Grant the copier `USAGE` on the archive schema and `EXECUTE` only on `store_segment`. Grant the independent verifier `USAGE` and `SELECT` on the segment and event tables. Give the application no direct archive credentials or archive DML grants. Schema installation and verification work with an empty manifest and without any movement of hot history.

The CLI takes `WORK_HISTORY_ADMIN_URL`, `WORK_HISTORY_ARCHIVE_WRITER` and `WORK_HISTORY_ARCHIVE_READER` for separate disposable database connections. Set `WORK_HISTORY_TENANT_ID` and `WORK_HISTORY_BEFORE` for the tenant and cutoff to seal. Run each command from `finnor-os` with dependencies installed.

| Command | Purpose |
| --- | --- |
| `node --import=tsx scripts/work-history-proof.mts seal <evidence-dir>` | Copy and verify bounded segments before publishing and evicting each batch |
| `node --import=tsx scripts/work-history-proof.mts ledger <evidence-dir>` | Compare every PostgreSQL row from `WORK_HISTORY_BASE_URL` to hot and independently read archive rows and record both digests |
| `node --import=tsx scripts/work-history-proof.mts backup <evidence-dir>` | Capture a consistent logical primary dump and verify every referenced archive segment |
| `node --import=tsx scripts/work-history-proof.mts restore <evidence-dir>` | Verify and restore the archive before replacing rows in a populated disposable primary |
| `node --import=tsx scripts/work-history-proof.mts rehydrate <evidence-dir>` | Restore the exact rows to hot storage and remove the tenant's locators in the same primary commit |

For the signed synthetic fixture, run `node --import=tsx scripts/work-history-replay.mts signed "$PWD" <output-json> <canonical-json>` with `DATABASE_URL` set to the restricted application login. The command exercises the registered handlers with RSA bearer tokens, checks the recorded cursor strings and response bodies, and excludes the per-request causal replay clock from the comparison.

Measure primary storage with `pg_total_relation_size` for the hot table, manifest and append boundaries after physical space reclamation. Record archive and backup bytes separately. Reclaim pages only on the disposable proof database when running a blocking rewrite. Record elapsed restore time, protocol egress and read/append latency against the same retained identities.
