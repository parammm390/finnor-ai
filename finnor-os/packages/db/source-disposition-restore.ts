import pg from "pg";
import type { DatabaseDump } from "./backup";
import { assertSnapshotRightsCurrent } from "./source-disposition-restore-rights";
import { assertSnapshotMigrationCoverage, assertSnapshotRecoveryCurrent } from "./source-disposition-restore-recovery";
import { verifySourceSnapshotSeal } from "./source-snapshot-seal";

type Row = Record<string, unknown>;
export interface DispositionRestoreOptions { sourceAuthorityDatabaseUrl: string }
export interface DispositionRestoreMetrics {
  authorityRowsRead: number;
  targetSchemaRowsRead: number;
  eventsReplayed: number;
  tombstonesApplied: number;
  sourceRowsUpdated: number;
  realtimeCursorsReset: number;
  operationalDeltasDeleted: number;
}
interface TenantAuthority {
  tenantId: string;
  revision: string;
  events: Row[];
  tombstones: Row[];
  policies: Row[];
  classes: Row[];
  holds: Row[];
  changedHolds: Array<{ resourceType: string; resourceId: string }>;
}

/** The live authority stays fenced until the target commits. An old backup cannot
 * certify its own freshness. Unavailable authority, missing journal tail, changed
 * rights or a missing new source version all refuse admission before publication.
 * This is a logical-restore seam; it does not provision an external journal store. */
export async function openDispositionRestoreAuthority(
  target: pg.Client, dump: DatabaseDump, options?: DispositionRestoreOptions,
) {
  const installed = (await target.query("SELECT to_regclass('finnor_os.source_disposition_epochs') AS relation")).rows[0]?.relation;
  if (!installed) return null;
  if (!options?.sourceAuthorityDatabaseUrl) throw new Error("RESTORE_CURRENT_DISPOSITION_AUTHORITY_REQUIRED");
  if (!Object.hasOwn(dump.tables, "source_disposition_epochs") || !Object.hasOwn(dump.tables, "source_version_consumers")) {
    throw new Error("RESTORE_SOURCE_LINEAGE_SNAPSHOT_REQUIRED");
  }
  const source = new pg.Client({ connectionString: options.sourceAuthorityDatabaseUrl, connectionTimeoutMillis: 5_000 });
  await source.connect();
  const metrics: DispositionRestoreMetrics = { authorityRowsRead: 0, targetSchemaRowsRead: 0, eventsReplayed: 0, tombstonesApplied: 0, sourceRowsUpdated: 0, realtimeCursorsReset: 0, operationalDeltasDeleted: 0 };
  const tenants: TenantAuthority[] = [];
  try {
    // Connection addresses are not database identity: TCP and Unix sockets (or
    // another listener) can reach the same target. Maintenance authority must
    // read the canonical cluster/database pair; there is no address fallback.
    const identity = async (client: pg.Client) => {
      try {
        const result = await client.query<{ cluster_id: string; database_oid: string }>(`SELECT
          c.system_identifier::text AS cluster_id,d.oid::text AS database_oid
          FROM pg_catalog.pg_control_system() c CROSS JOIN pg_catalog.pg_database d
          WHERE d.datname=pg_catalog.current_database()`);
        const row = result.rows[0];
        if (result.rowCount !== 1 || !row || !/^[0-9]+$/.test(row.cluster_id) || !/^[0-9]+$/.test(row.database_oid)) {
          throw new Error("DATABASE_IDENTITY_UNAVAILABLE");
        }
        return row;
      } catch { throw new Error("RESTORE_DATABASE_IDENTITY_UNAVAILABLE"); }
    };
    const targetIdentity = await identity(target), sourceIdentity = await identity(source);
    if (targetIdentity.cluster_id === sourceIdentity.cluster_id && targetIdentity.database_oid === sourceIdentity.database_oid) {
      throw new Error("RESTORE_AUTHORITY_MUST_BE_INDEPENDENT_OF_TARGET");
    }
    await source.query("BEGIN");
    await source.query("SET LOCAL statement_timeout=10000");
    await verifySourceSnapshotSeal(source, dump);
    metrics.authorityRowsRead++;
    const tenantIds = [...new Set((dump.tables.tenants ?? []).map(row => String(row.id)))].sort();
    // Locks come first; subsequent READ COMMITTED queries see any writer that won.
    for (const tenantId of tenantIds) {
      await source.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      await source.query("SELECT finnor_os.lock_source_disposition($1,false)", [tenantId]);
    }
    metrics.targetSchemaRowsRead += (await assertSnapshotMigrationCoverage(target, dump)).rowsVisited;
    metrics.authorityRowsRead += (await assertSnapshotMigrationCoverage(source, dump)).rowsVisited;
    metrics.authorityRowsRead += (await assertSnapshotRightsCurrent(source, dump, tenantIds)).rowsVisited;
    metrics.authorityRowsRead += (await assertSnapshotRecoveryCurrent(source, dump, tenantIds)).rowsVisited;
    for (const tenantId of tenantIds) {
      await source.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      if ((await source.query("SELECT id FROM finnor_os.tenants WHERE id=$1", [tenantId])).rowCount !== 1) {
        throw new Error("RESTORE_TENANT_AUTHORITY_UNAVAILABLE");
      }
      const before = String(dump.tables.source_disposition_epochs!.find(row => row.tenant_id === tenantId)?.revision ?? "0");
      const revision = String((await source.query("SELECT revision::text FROM finnor_os.source_disposition_epochs WHERE tenant_id=$1", [tenantId])).rows[0]?.revision ?? "0");
      if (BigInt(revision) < BigInt(before)) throw new Error("RESTORE_DISPOSITION_AUTHORITY_BEHIND_SNAPSHOT");
      const events = (await source.query("SELECT to_jsonb(e)||jsonb_build_object('revision',revision::text) AS row FROM finnor_os.source_disposition_events e WHERE tenant_id=$1 AND revision>$2 ORDER BY revision", [tenantId, before])).rows.map(r => r.row as Row);
      let next = BigInt(before);
      for (const event of events) {
        if (BigInt(String(event.revision)) !== ++next) throw new Error("RESTORE_DISPOSITION_JOURNAL_GAP");
      }
      if (next !== BigInt(revision)) throw new Error("RESTORE_DISPOSITION_JOURNAL_GAP");
      const tombstones = (await source.query("SELECT to_jsonb(t)||jsonb_build_object('revision',revision::text) AS row FROM finnor_os.retention_disposition_tombstones t WHERE tenant_id=$1 AND revision>$2 ORDER BY revision,resource_type,resource_id", [tenantId, before])).rows.map(r => r.row as Row);
      const policies = (await source.query("SELECT to_jsonb(p) AS row FROM finnor_os.tenant_data_retention_policies p WHERE tenant_id=$1", [tenantId])).rows.map(r => r.row as Row);
      const classes = (await source.query("SELECT to_jsonb(p) AS row FROM finnor_os.tenant_retention_policies p WHERE tenant_id=$1", [tenantId])).rows.map(r => r.row as Row);
      const changedHolds = [...new Map(events.filter(e => e.kind === "retention_hold").map(e => {
        const p = e.payload as { resourceType: string; resourceId: string };
        return [`${p.resourceType}:${p.resourceId}`, p] as const;
      })).values()];
      const holds: Row[] = [];
      for (const item of changedHolds) {
        holds.push(...(await source.query("SELECT to_jsonb(h) AS row FROM finnor_os.data_retention_holds h WHERE tenant_id=$1 AND resource_type=$2 AND resource_id=$3", [tenantId, item.resourceType, item.resourceId])).rows.map(r => r.row as Row));
      }
      metrics.authorityRowsRead += 2 + events.length + tombstones.length + policies.length + classes.length + holds.length;
      tenants.push({ tenantId, revision, events, tombstones, policies, classes, holds, changedHolds });
    }
    return {
      metrics,
      async apply() {
        // The restore transaction has replica mode enabled. Overlay exact known
        // dispositions before re-enabling triggers and admitting normal reads.
        for (const tenant of tenants) {
          const { tenantId } = tenant;
          const retentionCutoffs: string[] = [];
          for (const event of tenant.events) {
            const payload = event.payload as Row;
            if (event.kind === "document_archive") {
              const r = await target.query("UPDATE finnor_os.documents SET archived_at=$3::timestamptz WHERE tenant_id=$1 AND id=$2", [tenantId, event.document_id, payload.archivedAt]);
              metrics.sourceRowsUpdated += r.rowCount ?? 0;
            } else if (event.kind === "document_head") {
              if (event.version_id !== null) {
                const known = await target.query("SELECT id FROM finnor_os.document_versions WHERE tenant_id=$1 AND document_id=$2 AND id=$3", [tenantId, event.document_id, event.version_id]);
                if (known.rowCount !== 1) throw new Error("RESTORE_CURRENT_SOURCE_VERSION_MISSING");
                await target.query(`INSERT INTO finnor_os.document_version_heads(tenant_id,document_id,kind,head_key,version_id)
                  VALUES($1,$2,'current','default',$3) ON CONFLICT(tenant_id,document_id,kind,head_key)
                  DO UPDATE SET version_id=EXCLUDED.version_id,updated_at=$4`, [tenantId, event.document_id, event.version_id, event.effective_at]);
              } else await target.query("DELETE FROM finnor_os.document_version_heads WHERE tenant_id=$1 AND document_id=$2 AND kind='current' AND head_key='default'", [tenantId, event.document_id]);
            } else if (event.kind === "retention_purge") {
              if (typeof payload.cutoffAt !== "string" || !payload.cutoffAt) throw new Error("RESTORE_RETENTION_CUTOFF_REQUIRED");
              retentionCutoffs.push(payload.cutoffAt);
            }
            await insertRows(target, "source_disposition_events", [event]);
            metrics.eventsReplayed++;
          }
          // Policy and holds are metadata, not evidence authorization. An active
          // hold preserves existing bytes; it never restores already erased bytes.
          await target.query("DELETE FROM finnor_os.tenant_data_retention_policies WHERE tenant_id=$1", [tenantId]);
          await insertRows(target, "tenant_data_retention_policies", tenant.policies);
          await target.query("DELETE FROM finnor_os.tenant_retention_policies WHERE tenant_id=$1", [tenantId]);
          await insertRows(target, "tenant_retention_policies", tenant.classes);
          for (const item of tenant.changedHolds) await target.query("DELETE FROM finnor_os.data_retention_holds WHERE tenant_id=$1 AND resource_type=$2 AND resource_id=$3", [tenantId, item.resourceType, item.resourceId]);
          await insertRows(target, "data_retention_holds", tenant.holds);
          for (const tombstone of tenant.tombstones) {
            await applyTombstone(target, tombstone);
            await insertRows(target, "retention_disposition_tombstones", [tombstone]);
            metrics.tombstonesApplied++;
          }
          // Invalidations have no resource UUID. Replay their existing indexed
          // time-window owner using the exact original purge clock, once for the
          // most restrictive observed cutoff. A new cursor scope alone would
          // still leave physically disposed old deltas readable after restore.
          if (retentionCutoffs.length) {
            await target.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
            const deleted = await target.query<{ deleted: string }>(`SELECT finnor_os.purge_operational_deltas($1,
              (SELECT max(value::timestamptz) FROM unnest($2::text[]) AS value) - interval '168 hours') AS deleted`,
            [tenantId, retentionCutoffs]);
            metrics.operationalDeltasDeleted += Number(deleted.rows[0]?.deleted ?? 0);
          }
          await target.query(`INSERT INTO finnor_os.source_disposition_epochs(tenant_id,revision) VALUES($1,$2)
            ON CONFLICT(tenant_id) DO UPDATE SET revision=EXCLUDED.revision,updated_at=clock_timestamp()`, [tenantId, tenant.revision]);
          // A pre-recovery browser may hold a cursor beyond the snapshot's old
          // high-water mark. New scope makes that cursor explicitly invalid;
          // it cannot silently wait for a rewound counter to catch up.
          const reset = await target.query(`UPDATE finnor_os.tenant_operational_delta_cursors
            SET scope=gen_random_uuid(),updated_at=clock_timestamp() WHERE tenant_id=$1`, [tenantId]);
          metrics.realtimeCursorsReset += reset.rowCount ?? 0;
        }
      },
      async close() { await source.query("ROLLBACK").finally(() => source.end()); },
    };
  } catch (error) {
    await source.query("ROLLBACK").catch(() => undefined);
    await source.end();
    throw error;
  }
}

// Fixed table names from this module, never caller-controlled SQL identifiers.
async function insertRows(client: pg.Client, table: string, rows: Row[]) {
  for (const row of rows) {
    await client.query(`INSERT INTO finnor_os.${table} SELECT * FROM jsonb_populate_record(NULL::finnor_os.${table},$1::jsonb)`, [JSON.stringify(row)]);
  }
}

async function applyTombstone(client: pg.Client, row: Row) {
  const params = [row.tenant_id, row.resource_id];
  switch (row.resource_type) {
    case "call":
      await client.query("UPDATE finnor_os.calls SET transcript=NULL,from_number=NULL,to_number=NULL,recording_url=NULL,raw='{}' WHERE tenant_id=$1 AND id=$2", params); break;
    case "computer_artifact":
      await client.query("UPDATE finnor_os.computer_artifacts SET content=NULL,storage_ref=NULL WHERE tenant_id=$1 AND id=$2", params); break;
    case "message": await client.query("DELETE FROM finnor_os.messages WHERE tenant_id=$1 AND id=$2", params); break;
    case "job": {
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [row.tenant_id]);
      const references = await client.query(`SELECT id FROM finnor_os.jobs WHERE payload->>'tenantId'=$1::text AND id=$2
        AND finnor_os.retention_job_is_referenced($1::uuid,id)`, params);
      if (references.rowCount) throw new Error("RESTORE_DISPOSED_JOB_HAS_RETAINED_REFERENCES");
      await client.query("DELETE FROM finnor_os.jobs WHERE payload->>'tenantId'=$1::text AND id=$2", params); break;
    }
    case "model_record": await client.query("DELETE FROM finnor_os.llm_calls WHERE tenant_id=$1 AND id=$2", params); break;
    default: throw new Error("RESTORE_UNSUPPORTED_DISPOSITION_TOMBSTONE");
  }
}
