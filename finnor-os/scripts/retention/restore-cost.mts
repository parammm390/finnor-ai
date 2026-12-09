/** Full logical recovery accounting against the same frozen retention corpus.
 * SOURCE_DB and TARGET_DB must already exist with candidate migrations. */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import pg from "pg";
import { closePool } from "@finnor/db";
import { DeterministicLocalEmbedder, querySemantic, querySemanticDocumentVersion } from "@finnor/memory";
import { dumpAllTables, restoreAllTables, type DatabaseDump } from "../../packages/db/backup";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import { purgeTenantRetention } from "../../apps/worker/src/handlers/purge-retention";

const [sourceName, targetName, output, scaleText = "1"] = process.argv.slice(2);
const base = process.env.DATABASE_URL;
assertDisposableDatabaseTarget(base, "retention recovery cost");
if (!base || !output || ![sourceName, targetName].every(name => /^finnor_retention_cost_[a-z0-9_]+$/.test(name ?? "")) || sourceName === targetName) throw new Error("Two owned disposable recovery databases required");
const scale = Number(scaleText); if (![1, 100].includes(scale)) throw new Error("Scale must be 1 or 100");
const urlFor = (name: string) => { const url = new URL(base); url.pathname = `/${name}`; return url.toString(); };
const sourceUrl = urlFor(sourceName!), targetUrl = urlFor(targetName!);
const tenantId = "11111111-3333-4333-8333-111111111111";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const tagged = (url: string, label: string) => {
  const result = new URL(url); result.searchParams.set("application_name", `retention_restore_${label}_${scale}`);
  result.searchParams.set("options", "-c auto_explain.log_min_duration=0 -c auto_explain.log_analyze=on -c auto_explain.log_buffers=on -c auto_explain.log_wal=on -c auto_explain.log_nested_statements=on -c auto_explain.log_format=json -c auto_explain.log_timing=off -c auto_explain.sample_rate=1 -c auto_explain.log_parameter_max_length=0");
  return result.toString();
};
async function connect(url: string) { const client = new pg.Client({ connectionString: url }); await client.connect(); return client; }
async function exactReadback(client: pg.Client) {
  const started = performance.now(), counts: Record<string, number> = {}, digests: Record<string, string> = {};
  for (const [name, sql] of Object.entries({
    jobs: "SELECT id::text,payload,status,completed_at::text FROM finnor_os.jobs WHERE payload->>'tenantId'=$1 ORDER BY id",
    artifacts: "SELECT id::text,run_id::text,kind,mime_type,size_bytes,sha256,storage_ref,content,metadata,created_at::text FROM finnor_os.computer_artifacts WHERE tenant_id=$1 ORDER BY id",
    versions: "SELECT v.id::text,v.document_id::text,v.byte_sha256,encode(c.bytes,'hex') AS bytes FROM finnor_os.document_versions v JOIN finnor_os.document_version_contents c ON c.tenant_id=v.tenant_id AND c.version_id=v.id WHERE v.tenant_id=$1 ORDER BY v.id",
    chunks: "SELECT id::text,document_id::text,document_version_id::text,chunk,content_hash,superseded_at::text FROM finnor_os.embeddings WHERE tenant_id=$1 ORDER BY id",
    holds: "SELECT id::text,resource_type,resource_id::text,reason,released_at::text FROM finnor_os.data_retention_holds WHERE tenant_id=$1 ORDER BY id",
    receipts: "SELECT id::text,work_id::text,evidence FROM finnor_os.decision_receipts WHERE tenant_id=$1 ORDER BY id",
    documents: "SELECT id::text,archived_at::text FROM finnor_os.documents WHERE tenant_id=$1 ORDER BY id",
  })) {
    const rows = (await client.query(sql, [tenantId])).rows; counts[name] = rows.length; digests[name] = hash(rows);
  }
  return { counts, digests, rowsRead: Object.values(counts).reduce((a, b) => a + b, 0), ms: performance.now() - started };
}
const source = await connect(sourceUrl), target = await connect(targetUrl);
try {
  const versions = (await source.query("SELECT id::text,document_id::text FROM finnor_os.document_versions WHERE tenant_id=$1 ORDER BY id", [tenantId])).rows;
  if (versions.length !== 2) throw new Error("Expected the two exact frozen source versions");
  const affected = versions[0]!, retained = versions[1]!;
  const query = (await source.query("SELECT chunk FROM finnor_os.embeddings WHERE tenant_id=$1 ORDER BY id", [tenantId])).rows.map(row => row.chunk).join("\n");
  const snapshotStarted = performance.now();
  const original = await dumpAllTables(tagged(sourceUrl, "snapshot"));
  const serialized = JSON.stringify(original), snapshot: DatabaseDump = JSON.parse(serialized);
  const snapshotMs = performance.now() - snapshotStarted;
  const snapshotRows = Object.values(snapshot.tables).reduce((n, rows) => n + rows.length, 0);
  const snapshotBytes = Buffer.byteLength(serialized);
  await source.query("UPDATE finnor_os.documents SET archived_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [tenantId, affected.document_id]);
  await closePool(); process.env.DATABASE_URL = sourceUrl;
  const purgeResult = await purgeTenantRetention(tenantId); await closePool();
  const expected = await exactReadback(source);
  const before = (await target.query("SELECT pg_current_wal_insert_lsn()::text lsn,pg_database_size(current_database())::text bytes")).rows[0];
  await target.query("SELECT pg_stat_reset()");
  const start = performance.now();
  const result = await restoreAllTables(tagged(targetUrl, "target"), snapshot, { sourceAuthorityDatabaseUrl: tagged(sourceUrl, "authority") });
  const restoreMs = performance.now() - start;
  await target.query("SELECT pg_stat_clear_snapshot()");
  const mutationRows = (await target.query("SELECT coalesce(sum(n_tup_ins+n_tup_upd+n_tup_del),0)::text AS rows FROM pg_stat_user_tables WHERE schemaname='finnor_os'")).rows[0].rows;
  const after = (await target.query("SELECT pg_current_wal_insert_lsn()::text lsn,pg_database_size(current_database())::text bytes,(SELECT sum(pg_relation_size(indexrelid))::text FROM pg_stat_user_indexes WHERE schemaname='finnor_os') index_bytes")).rows[0];
  const walBytes = (await target.query("SELECT pg_wal_lsn_diff($1,$2)::text bytes", [after.lsn, before.lsn])).rows[0].bytes;
  const actual = await exactReadback(target);
  if (JSON.stringify(expected.digests) !== JSON.stringify(actual.digests)) throw new Error("Restored retained readback differed from current source");
  const app = new URL(targetUrl); app.username = "finnor_app"; app.password = "finnor_app";
  await closePool(); process.env.DATABASE_URL = app.toString();
  const embedder = new DeterministicLocalEmbedder();
  const current = await querySemantic(tenantId, query, 100, embedder);
  const history = await querySemanticDocumentVersion(tenantId, affected.document_id, affected.id, query, 100, embedder);
  if (current.some(hit => hit.documentId === affected.document_id) || !current.some(hit => hit.documentId === retained.document_id) || history.length === 0) throw new Error("Restored current/historical source rule differs");
  await mkdir(dirname(resolve(output)), { recursive: true });
  await writeFile(output, JSON.stringify({ schema: "finnor.retention-restore-cost.v1", scale, affected, retained, snapshotRows, snapshotBytes, snapshotMs, restoreMs, result, mutationRows, walBytes, before, after, purgeResult, expected, actual,
    readback: { currentVersionIds: [...new Set(current.map(hit => hit.documentVersionId))], historicalVersionIds: [...new Set(history.map(hit => hit.documentVersionId))] },
    accounting: "Snapshot row scans, serialization and seal hashing; full restoredRows; actual target mutation rows/index bytes/WAL; authority/filter EXPLAIN traces; exhaustive retained source and target readback are all separate charged components. No behavior-equivalent pre-change baseline recovery exists." }, null, 2) + "\n");
  console.log(JSON.stringify({ scale, snapshotRows, snapshotBytes, restoreMs, restoredRows: result.restoredRows, exactRetainedReadback: true }));
} finally { await source.end(); await target.end(); await closePool(); }
