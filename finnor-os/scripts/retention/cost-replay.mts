/** Paired disposable replay. The driver clones a populated pinned source DB so
 * baseline and candidate receive identical retained rows and affected identities. */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { closePool, configureTenantVertical, getPool } from "@finnor/db";
import { ingestArtifact } from "@finnor/artifacts";
import { ingestMemory } from "@finnor/memory";
import { purgeTenantRetention } from "../../apps/worker/src/handlers/purge-retention";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import pg from "pg";

const [phase, output, tag = "retention_cost", scaleText = "1"] = process.argv.slice(2);
const url = process.env.DATABASE_URL;
assertDisposableDatabaseTarget(url, "retention cost replay");
if (!url || !/^\/finnor_retention_cost_[a-z0-9_]+$/.test(new URL(url).pathname)) throw new Error("Use an owned finnor_retention_cost_* database");
if (!output || !["seed", "run", "extend", "grow"].includes(phase ?? "") || !/^[a-z0-9_]+$/.test(tag)) throw new Error("Invalid replay arguments");
const scale = Number(scaleText);
if (![1, 100].includes(scale)) throw new Error("Expected paired 1 or 100 scale");
const tenantId = "11111111-3333-4333-8333-111111111111";
const userId = "22222222-3333-4333-8333-222222222222";
const client = new pg.Client({ connectionString: url }); await client.connect();
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
async function costs() {
  const { rows } = await client.query(`SELECT pg_current_wal_insert_lsn()::text AS wal_lsn,
    pg_database_size(current_database())::text AS database_bytes,
    (SELECT coalesce(sum(pg_relation_size(indexrelid)),0)::text FROM pg_stat_user_indexes WHERE schemaname='finnor_os') AS index_bytes`);
  return rows[0];
}
async function readback() {
  const started = performance.now();
  const jobs = (await client.query(`SELECT id::text,payload,status,completed_at::text FROM finnor_os.jobs WHERE payload->>'tenantId'=$1 ORDER BY id`, [tenantId])).rows;
  const held = (await client.query("SELECT resource_type,resource_id::text,reason,released_at FROM finnor_os.data_retention_holds WHERE tenant_id=$1 ORDER BY id", [tenantId])).rows;
  const sources = (await client.query(`SELECT v.id::text,v.document_id::text,v.byte_sha256,encode(c.bytes,'hex') AS archive_hex
    FROM finnor_os.document_versions v JOIN finnor_os.document_version_contents c ON c.tenant_id=v.tenant_id AND c.version_id=v.id
    WHERE v.tenant_id=$1 ORDER BY v.id`, [tenantId])).rows;
  const chunks = (await client.query(`SELECT id::text,source_doc_id,document_id::text,document_version_id::text,chunk,content_hash,superseded_at
    FROM finnor_os.embeddings WHERE tenant_id=$1 ORDER BY id`, [tenantId])).rows;
  const artifacts = (await client.query(`SELECT id::text,run_id::text,kind,mime_type,size_bytes,sha256,storage_ref,content,metadata,created_at::text
    FROM finnor_os.computer_artifacts WHERE tenant_id=$1 ORDER BY id`, [tenantId])).rows;
  return { rowsRead: jobs.length + held.length + sources.length + chunks.length + artifacts.length,
    artifacts: { rows: artifacts.length, digest: hash(artifacts), affected: artifacts.filter(row => row.metadata.corpus === "affected").map(row => ({
      ...row, content: row.content === null ? null : { byteLength: row.content.length, sha256: createHash("sha256").update(row.content).digest("hex") },
    })) },
    jobs: { rows: jobs.length, digest: hash(jobs), affected: jobs.filter(row => row.payload.corpus === "affected") },
    held, sourceDigest: hash(sources), sourceVersions: sources.map(({ id, document_id, byte_sha256 }) => ({ id, document_id, byte_sha256 })),
    chunkDigest: hash(chunks), chunkRows: chunks.length, ms: performance.now() - started };
}
try {
  let report: Record<string, unknown>;
  if (phase === "seed") {
    await client.query("SET app.test_vertical_mode='explicit'");
    await client.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,'retention-cost-corpus','Retention cost corpus')", [tenantId]);
    await client.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,'retention-cost@test.invalid','owner','active')", [userId, tenantId]);
    await configureTenantVertical({ tenantId, verticalKey: "private_equity", expectedVersion: 0, createdBy: userId, sourceSystem: "test:retention-cost" });
    const sources = [];
    for (const file of ["office-document.docx", "office-header-footer.docx"]) {
      const bytes = await readFile(resolve(import.meta.dirname, "../../tests/artifact-corpus", file));
      const artifact = await ingestArtifact({ tenantId, userId, role: "owner" }, { title: file, bytes, origin: "manual_upload" });
      const text = artifact.ir.nodes.map(node => `${node.kind} ${node.id}\n${JSON.stringify(node.data)}`).join("\n\n");
      await ingestMemory({ tenantId, sourceDocId: `artifact:${artifact.documentId}`, documentId: artifact.documentId,
        documentVersionId: artifact.version.id, text, sourceKind: "artifact_document_version" });
      sources.push({ documentId: artifact.documentId, versionId: artifact.version.id });
    }
    const before = await costs(), started = performance.now();
    await client.query(`INSERT INTO finnor_os.jobs(id,type,payload,status,completed_at)
      SELECT md5('retention-unrelated-'||g)::uuid,'test',jsonb_build_object('tenantId',$1::text,'corpus','unrelated_retained','ordinal',g),
        'completed',clock_timestamp()-interval '1 day' FROM generate_series(1,$2::integer) g`, [tenantId, 1_000 * scale]);
    await client.query(`INSERT INTO finnor_os.jobs(id,type,payload,status,completed_at)
      SELECT md5('retention-affected-'||g)::uuid,'test',jsonb_build_object('tenantId',$1::text,'corpus','affected','ordinal',g,'sourceVersionId',$2::text),
        'completed',clock_timestamp()-interval '120 days' FROM generate_series(1,9) g`, [tenantId, sources[0]!.versionId]);
    await client.query(`INSERT INTO finnor_os.data_retention_holds(id,tenant_id,resource_type,resource_id,reason)
      VALUES(md5('retention-held')::uuid,$1,'job',md5('retention-affected-9')::uuid,'Active source investigation')`, [tenantId]);
    await client.query("ANALYZE finnor_os.jobs; ANALYZE finnor_os.data_retention_holds; ANALYZE finnor_os.embeddings");
    const after = await costs();
    report = { schema: "finnor.retention-cost.v1", phase, scale, tenantId, sources, unrelatedRows: 1_000 * scale,
      eligibleRows: 8, heldRows: 1, seedMs: performance.now() - started,
      seedWalBytes: (await client.query("SELECT pg_wal_lsn_diff($1,$2)::text AS bytes", [after.wal_lsn, before.wal_lsn])).rows[0]!.bytes,
      before, after, retained: await readback() };
  } else if (phase === "extend") {
    const before = await costs(), started = performance.now();
    await client.query("BEGIN");
    await client.query(`INSERT INTO finnor_os.application_accounts(id,tenant_id,account_key,application,provider,display_name)
      VALUES(md5('retention-account')::uuid,$1,'retention-source','document_store','fixture','Retained source reader')`, [tenantId]);
    await client.query(`INSERT INTO finnor_os.auth_profiles(id,tenant_id,auth_profile_ref,principal_type,principal_id,application_account_id,purpose,credential_provider,credential_ref)
      VALUES(md5('retention-profile')::uuid,$1::uuid,'retention-source','employee',$2,md5('retention-account')::uuid,'computer_task','aws-secrets-manager','finnor/tenants/'||($1::uuid)::text||'/retention/source')`, [tenantId, userId]);
    await client.query(`INSERT INTO finnor_os.domain_actions(id,tenant_id,action_type,payload,status,initiated_by)
      VALUES(md5('retention-action')::uuid,$1,'computer_task','{}','draft',$2),
        (md5('retention-history-action')::uuid,$1,'computer_task','{}','draft',$2)`, [tenantId, userId]);
    await client.query(`INSERT INTO finnor_os.computer_runs(id,tenant_id,domain_action_id,actor_id,application_account_id,auth_profile_id,auth_profile_ref,application,provider,status,mode,task,target,limits,finished_at)
      VALUES(md5('retention-run')::uuid,$1,md5('retention-action')::uuid,$2,md5('retention-account')::uuid,md5('retention-profile')::uuid,'retention-source','document_store','fixture','blocked','READ_ONLY','Read affected source','{}','{}',now()),
        (md5('retention-history-run')::uuid,$1,md5('retention-history-action')::uuid,$2,md5('retention-account')::uuid,md5('retention-profile')::uuid,'retention-source','document_store','fixture','blocked','READ_ONLY','Read unrelated retained source','{}','{}',now())`, [tenantId, userId]);
    const versions = (await client.query("SELECT id::text,document_id::text FROM finnor_os.document_versions WHERE tenant_id=$1 ORDER BY id", [tenantId])).rows;
    if (versions.length !== 2) throw new Error("Expected independent affected and retained sources");
    const source = versions[0]!, historicalSource = versions[1]!;
    const bytes = (await client.query("SELECT bytes FROM finnor_os.document_version_contents WHERE tenant_id=$1 AND version_id=$2", [tenantId, source.id])).rows[0]!.bytes;
    const historicalBytes = (await client.query("SELECT bytes FROM finnor_os.document_version_contents WHERE tenant_id=$1 AND version_id=$2", [tenantId, historicalSource.id])).rows[0]!.bytes;
    const digest = createHash("sha256").update(bytes).digest("hex");
    const historicalDigest = createHash("sha256").update(historicalBytes).digest("hex");
    if (digest === historicalDigest) throw new Error("Unrelated retained source must have distinct bytes");
    await client.query(`INSERT INTO finnor_os.computer_artifacts(id,tenant_id,run_id,kind,mime_type,size_bytes,sha256,content,storage_ref,metadata,created_at)
      SELECT md5('retention-artifact-history-'||g)::uuid,$1,md5('retention-history-run')::uuid,'download','application/vnd.openxmlformats-officedocument.wordprocessingml.document',$2,$3,NULL,NULL,
        jsonb_build_object('corpus','unrelated_retained','ordinal',g,'documentId',$5::text,'documentVersionId',$6::text),clock_timestamp()-interval '120 days'
      FROM generate_series(1,$4::integer) g`, [tenantId, historicalBytes.length, historicalDigest, 1_000 * scale, historicalSource.document_id, historicalSource.id]);
    await client.query(`INSERT INTO finnor_os.computer_artifacts(id,tenant_id,run_id,kind,mime_type,size_bytes,sha256,content,storage_ref,metadata,created_at)
      SELECT md5('retention-artifact-affected-'||g)::uuid,$1,md5('retention-run')::uuid,'download','application/vnd.openxmlformats-officedocument.wordprocessingml.document',$2,$3,$4,'disposable/source/'||g,
        jsonb_build_object('corpus','affected','ordinal',g,'documentId',$5::text,'documentVersionId',$6::text),clock_timestamp()-interval '120 days'
      FROM generate_series(1,8) g`, [tenantId, bytes.length, digest, bytes, source.document_id, source.id]);
    await client.query("COMMIT");
    await client.query("ANALYZE finnor_os.computer_artifacts; ANALYZE finnor_os.computer_runs");
    const after = await costs();
    report = { schema: "finnor.retention-cost.v1", phase, scale, tenantId, unrelatedRows: 1_000 * scale,
      eligibleArtifactRows: 8, affectedSource: source, unrelatedSource: historicalSource, affectedSourceHash: digest, unrelatedSourceHash: historicalDigest,
      seedMs: performance.now() - started, before, after,
      seedWalBytes: (await client.query("SELECT pg_wal_lsn_diff($1,$2)::text AS bytes", [after.wal_lsn, before.wal_lsn])).rows[0]!.bytes,
      retained: await readback() };
  } else if (phase === "grow") {
    if (scale !== 100) throw new Error("Grow only the shared 1x clone to 100x");
    const before = await costs(), started = performance.now();
    const counts = (await client.query(`SELECT
      (SELECT count(*)::int FROM finnor_os.jobs WHERE payload->>'tenantId'=$1 AND payload->>'corpus'='unrelated_retained') AS jobs,
      (SELECT count(*)::int FROM finnor_os.computer_artifacts WHERE tenant_id=$1::uuid AND metadata->>'corpus'='unrelated_retained') AS artifacts`, [tenantId])).rows[0];
    if (counts.jobs !== 1_000 || counts.artifacts !== 1_000) throw new Error("Grow requires the untouched shared 1x corpus");
    // Bounded ordinary INSERT transactions retain all FK and delta triggers.
    // Only unrelated history grows; affected source/version IDs and timestamps
    // are inherited unchanged from the same original seed database.
    for (let first = 1_001; first <= 100_000; first += 1_000) {
      const last = Math.min(first + 999, 100_000);
      await client.query("BEGIN");
      await client.query(`INSERT INTO finnor_os.jobs(id,type,payload,status,completed_at)
        SELECT md5('retention-unrelated-'||g)::uuid,'test',jsonb_build_object('tenantId',$1::text,'corpus','unrelated_retained','ordinal',g),
          'completed',clock_timestamp()-interval '1 day' FROM generate_series($2::integer,$3::integer) g`, [tenantId, first, last]);
      await client.query(`INSERT INTO finnor_os.computer_artifacts(id,tenant_id,run_id,kind,mime_type,size_bytes,sha256,content,storage_ref,metadata,created_at)
        SELECT md5('retention-artifact-history-'||g)::uuid,a.tenant_id,a.run_id,a.kind,a.mime_type,a.size_bytes,a.sha256,NULL,NULL,
          a.metadata||jsonb_build_object('ordinal',g),clock_timestamp()-interval '120 days'
        FROM finnor_os.computer_artifacts a CROSS JOIN generate_series($1::integer,$2::integer) g
        WHERE a.tenant_id=$3 AND a.id=md5('retention-artifact-history-1')::uuid`, [first, last, tenantId]);
      await client.query("COMMIT");
    }
    await client.query("ANALYZE finnor_os.jobs; ANALYZE finnor_os.computer_artifacts; ANALYZE finnor_os.operational_deltas");
    const after = await costs();
    report = { schema: "finnor.retention-cost.v1", phase, scale, tenantId, unrelatedJobs: 100_000, unrelatedArtifacts: 100_000,
      seedMs: performance.now() - started, before, after,
      seedWalBytes: (await client.query("SELECT pg_wal_lsn_diff($1,$2)::text AS bytes", [after.wal_lsn, before.wal_lsn])).rows[0]!.bytes,
      retained: await readback() };
  } else {
    await client.query("SELECT pg_stat_reset()");
    const before = await costs();
    // All sessions created by the ordinary handler inherit these options. Nested
    // function/trigger plans include downstream lineage and recovery probes.
    const measured = new URL(url);
    measured.searchParams.set("application_name", tag);
    measured.searchParams.set("options", "-c auto_explain.log_min_duration=0 -c auto_explain.log_analyze=on -c auto_explain.log_buffers=on -c auto_explain.log_wal=on -c auto_explain.log_nested_statements=on -c auto_explain.log_format=json -c auto_explain.log_timing=off -c auto_explain.sample_rate=1");
    await closePool(); process.env.DATABASE_URL = measured.toString();
    const started = performance.now(); const result = await purgeTenantRetention(tenantId); const elapsed = performance.now() - started;
    await getPool().query("SELECT pg_stat_force_next_flush()");
    await closePool(); process.env.DATABASE_URL = url;
    const after = await costs();
    await client.query("SELECT pg_stat_clear_snapshot()");
    const purgeTableStats = (await client.query("SELECT relname,seq_scan,seq_tup_read,idx_scan,idx_tup_fetch,n_tup_ins,n_tup_upd,n_tup_del FROM pg_stat_user_tables WHERE schemaname='finnor_os' AND (seq_scan>0 OR idx_scan>0 OR n_tup_ins>0 OR n_tup_upd>0 OR n_tup_del>0) ORDER BY relname")).rows;
    const state = await readback();
    if (result.jobsDeleted !== 8 || state.jobs.rows !== 1_000 * scale + 1 || state.jobs.affected.length !== 1 || (state.artifacts.rows > 0 && (result.computerArtifactContentsScrubbed !== 8 || state.artifacts.affected.some(row => row.content !== null || row.storage_ref !== null)))) throw new Error("Disposition readback differed from frozen expected corpus");
    report = { schema: "finnor.retention-cost.v1", phase, scale, tenantId, tag, postgres: (await client.query("SHOW server_version")).rows[0],
      measurementRole: (await client.query("SELECT current_user AS name,rolsuper AS superuser,rolbypassrls AS bypass_rls FROM pg_roles WHERE rolname=current_user")).rows[0],
      result, purgeMs: elapsed, before, after,
      purgeWalBytes: (await client.query("SELECT pg_wal_lsn_diff($1,$2)::text AS bytes", [after.wal_lsn, before.wal_lsn])).rows[0]!.bytes,
      purgeTableStats,
      retained: state };
  }
  await mkdir(dirname(resolve(output)), { recursive: true }); await writeFile(output, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ phase, scale, tag, output }));
} finally { await client.end(); await closePool(); }
