import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type pg from "pg";

export const RELEASE_SHA = "a".repeat(40);
export const MIGRATION_HEAD = "0207_compute_telemetry_aggregate.sql";
export const TENANT_ID = "00000000-0000-4000-8000-000000000001";
export const migrationUrl = new URL("../../packages/db/migrations/0207_compute_telemetry_aggregate.sql", import.meta.url);
export const classNames = ["REALTIME", "INTERACTIVE", "BACKGROUND", "HEAVY"] as const;
export type ClassName = typeof classNames[number];
export const classTypes: Record<ClassName, string> = {
  REALTIME: "release_probe", INTERACTIVE: "process_instruction", BACKGROUND: "learning_digest", HEAVY: "purge_retention",
};

/** A focused, disposable schema of the source owners. It uses the actual scope-3
 * classification, claim fencing, fairness, indexes and control tables from the
 * historical migration, followed by the actual new migration without edits.
 * It does not certify unrelated application migrations, AWS or business handlers.
 */
export async function createOwnerFixture(client: pg.Client, maintained = true) {
  const scope3 = await readFile(new URL("../../packages/db/migrations/0138_scope3_compute_plane.sql", import.meta.url), "utf8");
  const heartbeats = await readFile(new URL("../../packages/db/migrations/0090_phase5_production_connection_reliability.sql", import.meta.url), "utf8");
  const heartbeatTable = heartbeats.match(/CREATE TABLE IF NOT EXISTS finnor_os\.service_release_heartbeats \([\s\S]*?\n\);/);
  const scope3OwnerSql = scope3.split("-- Phase 8 runs after the four-class cutover is finalized.")[0];
  if (!heartbeatTable || !scope3OwnerSql?.includes("END $scope3_permissions$;")) throw new Error("Source-owner fixture extraction boundary changed");
  await client.query(`
    CREATE SCHEMA finnor_os;
    SET search_path=finnor_os,public;
    CREATE TABLE tenants(id uuid PRIMARY KEY,name text NOT NULL);
    CREATE TABLE jobs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),type text NOT NULL,payload jsonb NOT NULL DEFAULT '{}',
      status text NOT NULL DEFAULT 'queued' CHECK(status IN('queued','running','completed','failed','dead_letter','quarantined')),
      attempts integer NOT NULL DEFAULT 0,max_attempts integer NOT NULL DEFAULT 3,
      run_at timestamptz NOT NULL DEFAULT now(),last_error text,idempotency_key text UNIQUE,
      lane text NOT NULL DEFAULT 'batch',priority integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),started_at timestamptz,completed_at timestamptz,
      lease_owner text,lease_expires_at timestamptz,lease_heartbeat_at timestamptz,
      tenant_id uuid REFERENCES tenants(id),protocol_version integer NOT NULL DEFAULT 1,
      retry_safety text NOT NULL DEFAULT 'pure',claim_token uuid,claim_fence bigint NOT NULL DEFAULT 0
    );
    CREATE INDEX jobs_status_run_at_idx ON jobs(status,run_at);
    CREATE INDEX jobs_expired_lease_idx ON jobs(lease_expires_at) WHERE status='running';
    CREATE INDEX jobs_claim_compatibility_idx ON jobs(type,protocol_version,status,run_at) WHERE status='queued';
    CREATE INDEX jobs_tenant_status_idx ON jobs(tenant_id,status,run_at) WHERE tenant_id IS NOT NULL;
    CREATE TABLE job_delivery_attempts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      outcome text NOT NULL CHECK(outcome IN('claimed','running','completed','known_failed','lease_lost','reconciliation_required','dead_lettered')));
    CREATE TABLE worker_heartbeat(id text PRIMARY KEY,last_beat_at timestamptz NOT NULL DEFAULT now(),meta jsonb NOT NULL DEFAULT '{}');
    ${heartbeatTable[0]}
    CREATE INDEX service_release_heartbeats_fresh_idx ON service_release_heartbeats(service,last_beat_at DESC);
  `);
  await client.query(scope3OwnerSql);
  await client.query(`INSERT INTO tenants(id,name) VALUES($1,'Telemetry owner fixture');
    `, [TENANT_ID]);
  await client.query(`UPDATE compute_plane_cutover SET state='authoritative',accepted_job_epoch=3,
      minimum_claim_epoch=3,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,
      activated_release_sha=$1,activated_at=clock_timestamp()`, [RELEASE_SHA]);
  await client.query("SET finnor.compute_epoch='3'");
  if (maintained) await installAggregate(client);
  return { kind: "focused-source-owner-schema", scope3SourceSha256: sha256(scope3),
    heartbeatSourceSha256: sha256(heartbeats), omitted: ["unrelated business tables and triggers", "application handlers", "managed AWS deployment"] };
}

export async function installAggregate(client: pg.Client) {
  const sql = await readFile(migrationUrl, "utf8");
  await client.query("BEGIN");
  try { await client.query(sql); await client.query("COMMIT"); }
  catch (error) { await client.query("ROLLBACK"); throw error; }
  return sha256(sql);
}

export async function insertJob(client: pg.Client, input: {
  id?: string; workloadClass?: ClassName; runAt: string; status?: string; protocolVersion?: number;
  payload?: Record<string, unknown>;
}) {
  const workloadClass = input.workloadClass ?? "INTERACTIVE";
  const result = await client.query<{ id: string }>(`INSERT INTO jobs(id,tenant_id,type,payload,run_at,status,protocol_version)
    VALUES(coalesce($1::uuid,gen_random_uuid()),$2,$3,$4,$5,$6,$7) RETURNING id`,
  [input.id ?? null,workloadClass === "REALTIME" ? null : TENANT_ID,classTypes[workloadClass],input.payload ?? {},input.runAt,input.status ?? "queued",input.protocolVersion ?? 1]);
  return result.rows[0]!.id;
}

export async function heartbeat(client: pg.Client, input: {
  id: string; workloadClass: ClassName; at: string; releaseSha?: string; migrationHead?: string;
  draining?: boolean; connections?: number; serviceAt?: string; taskArn?: string | null;
}) {
  const meta = { serviceClass: input.workloadClass, draining: input.draining ?? false,
    activeSseConnections: input.connections ?? 0, taskArn: input.taskArn === undefined ? `fixture-task:${input.id}` : input.taskArn };
  await client.query(`INSERT INTO worker_heartbeat(id,last_beat_at,meta) VALUES($1,$2,$3)
    ON CONFLICT(id) DO UPDATE SET last_beat_at=EXCLUDED.last_beat_at,meta=EXCLUDED.meta`, [input.id,input.at,meta]);
  await client.query(`INSERT INTO service_release_heartbeats(service,instance_id,release_sha,build_id,version,release_source,
      migration_head,environment,last_beat_at) VALUES($1,$2,$3,'fixture','fixture','fixture',$4,'disposable-test',$5)
      ON CONFLICT(service,instance_id) DO UPDATE SET release_sha=EXCLUDED.release_sha,migration_head=EXCLUDED.migration_head,
        last_beat_at=EXCLUDED.last_beat_at`,
  [`compute-${input.workloadClass.toLowerCase()}`,input.id,input.releaseSha ?? RELEASE_SHA,input.migrationHead ?? MIGRATION_HEAD,input.serviceAt ?? input.at]);
}

export async function actualClaimSql() {
  const source = await readFile(new URL("../../apps/worker/src/queue.ts", import.meta.url), "utf8");
  const sql = /export const CLASS_CLAIM_SQL = `([\s\S]*?)`;/m.exec(source)?.[1];
  if (!sql || sql.includes("${")) throw new Error("Canonical claim SQL is no longer a plain literal; update the owner fixture");
  return { sql, sourceSha256: sha256(source), querySha256: sha256(sql) };
}

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export const migrationPath = fileURLToPath(migrationUrl);
