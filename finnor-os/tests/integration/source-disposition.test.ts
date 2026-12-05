import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, configureTenantVertical, lockSourceDispositionTx, readOperationalDeltas, readSourceVersionConsumers, receiveWork, withTenant, withTenantTransaction } from "@finnor/db";
import { ingestArtifact, interpret, type ArtifactActor } from "@finnor/artifacts";
import { appendDocumentVersion, setDocumentVersionHead } from "@finnor/data-platform";
import {
  buildMemorySnapshot, DeterministicLocalEmbedder, ingestMemory, querySemantic,
  querySemanticDocumentVersion, revalidateSemanticHits, writeSemantic, type EmbeddingProvider,
} from "@finnor/memory";
import { migrate } from "../../packages/db/migrate";
import { dumpAllTables, restoreAllTables, type DatabaseDump } from "../../packages/db/backup";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import { browserHttpFixture } from "../../scripts/v2/browser-http-fixture.mjs";
import { purgeTenantRetention } from "../../apps/worker/src/handlers/purge-retention";
import { ingestReceiptById } from "../../packages/workflow-runtime/src/memory-ingest";
import { receiveInboxEvent } from "../../packages/workflow-runtime/src/inbox";

const SOURCE_URL = process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL;
const available = await (async () => {
  if (!SOURCE_URL) return false;
  assertDisposableDatabaseTarget(SOURCE_URL, "source disposition integration");
  const client = new pg.Client({ connectionString: SOURCE_URL, connectionTimeoutMillis: 2_000 });
  try { await client.connect(); return true; } catch { return false; } finally { await client.end().catch(() => undefined); }
})();
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const jsonSha256 = (value: unknown) => sha256(Buffer.from(JSON.stringify(value)));
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function appUrl(source = SOURCE_URL!): string {
  const url = new URL(source); url.username = "finnor_app"; url.password = "finnor_app"; return url.toString();
}
function databaseUrl(database: string): string {
  const url = new URL(SOURCE_URL!); url.pathname = `/${database}`; return url.toString();
}

describe.skipIf(!available)("versioned source disposition through real consumers", () => {
  const tenantId = randomUUID(), ownerId = randomUUID(), otherId = randomUUID();
  const actor: ArtifactActor = { tenantId, userId: ownerId, employeeId: ownerId, role: "owner" };
  const embedder = new DeterministicLocalEmbedder();
  const observed: Record<string, unknown> = {};
  let admin: pg.Client;
  let http: Awaited<ReturnType<typeof browserHttpFixture>>;
  const originalDatabase = process.env.DATABASE_URL;

  beforeAll(async () => {
    process.env.DATABASE_URL = SOURCE_URL;
    await migrate(SOURCE_URL);
    admin = new pg.Client({ connectionString: SOURCE_URL }); await admin.connect();
    await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app' NOSUPERUSER NOBYPASSRLS");
    await admin.query("ALTER ROLE finnor_worker LOGIN PASSWORD 'finnor_worker' NOSUPERUSER NOBYPASSRLS");
    await admin.query("SET app.test_vertical_mode='explicit'");
    await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'Source disposition corpus')", [tenantId, randomUUID()]);
    await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES
      ($1,$3,$4,'owner','active','Disposition owner'),($2,$3,$5,'owner','active','Other owner')`,
    [ownerId, otherId, tenantId, `${ownerId}@disposition.test.invalid`, `${otherId}@disposition.test.invalid`]);
    await closePool(); process.env.DATABASE_URL = appUrl();
    await configureTenantVertical({ tenantId, verticalKey: "private_equity", expectedVersion: 0, createdBy: ownerId, sourceSystem: "test:source-disposition" });
    http = await browserHttpFixture(admin, tenantId, ownerId, otherId);
  }, 120_000);

  afterAll(async () => {
    await http?.close(); await closePool(); await admin?.end();
    if (originalDatabase === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = originalDatabase;
    const destination = process.env.FINNOR_RETENTION_READBACK_FILE;
    if (destination) {
      await mkdir(dirname(resolve(destination)), { recursive: true });
      await writeFile(destination, JSON.stringify({ schema: "finnor.source-surface-readback.v1", tenantId,
        scope: "Independent reads made by the actual signed route handlers, semantic owner and PostgreSQL stores in the source integration suite. Overall test status is in the separate Vitest receipt.", observed }, null, 2) + "\n");
    }
  });

  async function source(file = "office-document.docx") {
    const bytes = await readFile(resolve(import.meta.dirname, "../artifact-corpus", file));
    const artifact = await ingestArtifact(actor, { title: file, bytes, origin: "manual_upload" });
    // Use the existing artifact corpus, with the same actual IR payload that the
    // materialization worker gives memory; no synthetic claimed source content.
    const text = artifact.ir.nodes.map(node => `${node.kind} ${node.id}\n${JSON.stringify(node.data)}`).join("\n\n");
    const written = await ingestMemory({ tenantId, sourceDocId: `artifact:${artifact.documentId}`,
      documentId: artifact.documentId, documentVersionId: artifact.version.id, text,
      sourceKind: "artifact_document_version", provenance: { semanticHash: artifact.ir.semanticHash } });
    expect(written).toBeGreaterThan(0);
    return { ...artifact, bytes, text };
  }
  const archive = (documentId: string) => admin.query(
    "UPDATE finnor_os.documents SET archived_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [tenantId, documentId],
  );
  const current = (query = "document paragraph") => querySemantic(tenantId, query, 100, embedder);
  async function purgeAsWorker() {
    const url = new URL(SOURCE_URL!); url.username = "finnor_worker"; url.password = "finnor_worker";
    await closePool(); process.env.DATABASE_URL = url.toString();
    try { return await purgeTenantRetention(tenantId); }
    finally { await closePool(); process.env.DATABASE_URL = appUrl(); }
  }
  async function download(documentId: string, versionId: string) {
    const response = await http.readResponse(`documents/${documentId}`, { versionId });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    return Buffer.from(await response.arrayBuffer());
  }

  it("recomputes a mixed-source result while preserving exact history, caches and Work receipt evidence", async () => {
    const a = await source(), b = await source("office-header-footer.docx");
    const query = a.text + "\n" + b.text;
    const before = (await current(query)).filter(hit => [a.documentId, b.documentId].includes(hit.documentId ?? ""));
    expect(new Set(before.map(hit => hit.documentId))).toEqual(new Set([a.documentId, b.documentId]));
    const originalB = before.filter(hit => hit.documentId === b.documentId);
    const cacheBefore = (await admin.query(`SELECT c.content_hash,c.model,c.embedding FROM finnor_os.embedding_cache c
      WHERE c.tenant_id=$1 AND c.content_hash IN(SELECT content_hash FROM finnor_os.embeddings WHERE tenant_id=$1 AND document_id=$2)
      ORDER BY c.content_hash,c.model`, [tenantId, a.documentId])).rows;
    expect(cacheBefore.length).toBeGreaterThan(0);
    const work = await receiveWork({ tenantId, userId: ownerId, instruction: "Review the exact retained document source", channel: "console",
      activeContext: { sources: [{ documentId: a.documentId, documentVersionId: a.version.id }] } });
    const evidence = [{ source: `document:${a.documentId}`, ref: a.version.id, documentId: a.documentId, documentVersionId: a.version.id,
      byteSha256: sha256(a.bytes), timestamp: new Date().toISOString() }];
    const receiptId = randomUUID();
    const receiptResult = { output: { sourceDocumentId: a.documentId, sourceVersionId: a.version.id, retainedSourceQuote: a.text } };
    await admin.query(`INSERT INTO finnor_os.decision_receipts(id,tenant_id,work_id,objective,evidence,actual_result,finalized_at)
      VALUES($1,$2,$3,'Historical source citation, no completion claim',$4::jsonb,$5::jsonb,now())`,
    [receiptId, tenantId, work.workId, JSON.stringify(evidence), JSON.stringify(receiptResult)]);
    expect(await ingestReceiptById(tenantId, receiptId)).toBeGreaterThan(0);
    const receiptMemory = (await admin.query(`SELECT id,source_doc_id,document_id,document_version_id,chunk,content_hash,source_kind,provenance
      FROM finnor_os.embeddings WHERE tenant_id=$1 AND source_doc_id=$2 ORDER BY id`, [tenantId, `receipt:${receiptId}`])).rows;
    expect(receiptMemory.every(row => row.source_kind === "decision_receipt" && row.provenance.receiptId === receiptId && row.document_id === null)).toBe(true);
    const receiptCache = (await admin.query(`SELECT c.content_hash,c.model,c.embedding FROM finnor_os.embedding_cache c
      JOIN finnor_os.embeddings e ON e.tenant_id=c.tenant_id AND e.content_hash=c.content_hash
      WHERE e.tenant_id=$1 AND e.source_doc_id=$2 ORDER BY c.content_hash,c.model`, [tenantId, `receipt:${receiptId}`])).rows;
    const held = await admin.query(`INSERT INTO finnor_os.jobs(type,payload,status,completed_at)
      VALUES('test',jsonb_build_object('tenantId',$1::text,'sourceVersionId',$2::text),'completed',now()-interval '100 days') RETURNING id`, [tenantId, a.version.id]);
    const heldJobId = held.rows[0]!.id;
    await admin.query("INSERT INTO finnor_os.data_retention_holds(tenant_id,resource_type,resource_id,reason) VALUES($1,'job',$2,'Active investigation of the exact source')", [tenantId, heldJobId]);
    const heldBefore = (await admin.query("SELECT to_jsonb(j) AS value FROM finnor_os.jobs j WHERE id=$1", [heldJobId])).rows[0]!.value;

    expect(await download(a.documentId, a.version.id)).toEqual(a.bytes);
    const irBeforeResponse = await http.readResponse(`documents/${a.documentId}/artifact/ir/${a.version.id}`, { limit: "200" });
    expect(irBeforeResponse.status).toBe(200);
    const irBefore = await irBeforeResponse.json();
    expect(irBefore.nodes).toEqual(a.ir.nodes);
    const artifactBefore = await http.readResponse(`documents/${a.documentId}/artifact`, { versionId: a.version.id });
    expect(artifactBefore.status).toBe(200);
    expect((await artifactBefore.json()).semantic.semanticHash).toBe(a.ir.semanticHash);
    await archive(a.documentId);
    const after = (await current(query)).filter(hit => [a.documentId, b.documentId].includes(hit.documentId ?? ""));
    const retained = (hits: typeof before) => hits.map(({ id, chunk, contentHash, documentId, documentVersionId }) => ({ id, chunk, contentHash, documentId, documentVersionId }));
    expect(retained(after)).toEqual(retained(originalB));
    const revalidated = await revalidateSemanticHits(tenantId, before);
    expect(revalidated).toEqual(originalB);
    const snapshot = await buildMemorySnapshot({ tenantId, semanticQuery: query, semanticLimit: 10 });
    expect(snapshot.semantic.some(hit => hit.documentId === a.documentId)).toBe(false);
    expect(snapshot.semantic.some(hit => hit.documentId === b.documentId)).toBe(true);
    const history = await querySemanticDocumentVersion(tenantId, a.documentId, a.version.id, a.text, 100, embedder);
    expect(history.map(hit => hit.id).sort()).toEqual(before.filter(hit => hit.documentId === a.documentId).map(hit => hit.id).sort());
    const historicalBytes = await download(a.documentId, a.version.id);
    expect(historicalBytes).toEqual(a.bytes);
    const irAfterResponse = await http.readResponse(`documents/${a.documentId}/artifact/ir/${a.version.id}`, { limit: "200" });
    const irAfter = await irAfterResponse.json();
    expect(irAfterResponse.status).toBe(200); expect(irAfter).toEqual(irBefore);
    const artifactAfter = await http.readResponse(`documents/${a.documentId}/artifact`, { versionId: a.version.id });
    expect(artifactAfter.status).toBe(200);
    expect((await artifactAfter.json()).semantic.semanticHash).toBe(a.ir.semanticHash);
    const receipt = await http.read(`receipts/${receiptId}`);
    expect(receipt.status).toBe(200); expect(receipt.body.receipt.evidence).toEqual(evidence);
    // Receipt memory is historical tenant memory under the existing policy. Its
    // indirect source lineage is doc/version -> typed receipt -> receipt chunks.
    expect((await current(`Historical source citation ${a.text}`)).some(hit => hit.sourceDocId === `receipt:${receiptId}` && hit.sourceKind === "decision_receipt")).toBe(true);
    expect((await admin.query(`SELECT id,source_doc_id,document_id,document_version_id,chunk,content_hash,source_kind,provenance
      FROM finnor_os.embeddings WHERE tenant_id=$1 AND source_doc_id=$2 ORDER BY id`, [tenantId, `receipt:${receiptId}`])).rows).toEqual(receiptMemory);
    expect((await admin.query(`SELECT c.content_hash,c.model,c.embedding FROM finnor_os.embedding_cache c
      JOIN finnor_os.embeddings e ON e.tenant_id=c.tenant_id AND e.content_hash=c.content_hash
      WHERE e.tenant_id=$1 AND e.source_doc_id=$2 ORDER BY c.content_hash,c.model`, [tenantId, `receipt:${receiptId}`])).rows).toEqual(receiptCache);
    const peerReceipt = await http.read(`receipts/${receiptId}`, "other");
    expect(peerReceipt.status).toBe(404);
    const workRead = await http.read(`works/${work.workId}`);
    expect(workRead.status).toBe(200);
    expect(JSON.stringify(workRead.body)).toContain(a.version.id);
    await purgeAsWorker();
    const heldAfter = (await admin.query("SELECT to_jsonb(j) AS value FROM finnor_os.jobs j WHERE id=$1", [heldJobId])).rows[0]!.value;
    expect(heldAfter).toEqual(heldBefore);
    const activeHold = (await admin.query("SELECT to_jsonb(h) AS value FROM finnor_os.data_retention_holds h WHERE tenant_id=$1 AND resource_type='job' AND resource_id=$2 AND released_at IS NULL", [tenantId, heldJobId])).rows;
    expect(activeHold).toHaveLength(1);
    const cacheAfter = (await admin.query(`SELECT c.content_hash,c.model,c.embedding FROM finnor_os.embedding_cache c
      WHERE c.tenant_id=$1 AND c.content_hash IN(SELECT content_hash FROM finnor_os.embeddings WHERE tenant_id=$1 AND document_id=$2)
      ORDER BY c.content_hash,c.model`, [tenantId, a.documentId])).rows;
    expect(cacheAfter).toEqual(cacheBefore);
    const consumers = await readSourceVersionConsumers(tenantId, a.documentId, a.version.id);
    expect(consumers.length).toBeGreaterThan(0);
    const kinds = new Set(consumers.map(row => String(row.consumer_kind)));
    for (const kind of ["memory_chunk", "embedding_cache", "artifact_bytes", "artifact_ir", "decision_receipt"]) expect(kinds).toContain(kind);
    expect(consumers.some(row => row.consumer_kind === "decision_receipt" && row.consumer_id === receiptId)).toBe(true);
    expect(await readSourceVersionConsumers(randomUUID(), a.documentId, a.version.id)).toEqual([]);
    await expect(withTenantTransaction(tenantId, {}, async (_db, client) => client.query(
      "UPDATE finnor_os.source_rights_epochs SET revision=0 WHERE tenant_id=$1", [tenantId],
    ))).rejects.toMatchObject({ code: "42501" });
    await expect(withTenantTransaction(tenantId, {}, async (_db, client) => client.query(
      "INSERT INTO finnor_os.source_disposition_events(tenant_id,revision,kind,payload) VALUES($1,999999,'retention_purge','{}')", [tenantId],
    ))).rejects.toMatchObject({ code: "42501" });
    await expect(withTenantTransaction(tenantId, {}, async (_db, client) => client.query(
      "SELECT finnor_os.record_source_disposition($1,'document_archive',NULL,NULL,'{}')", [tenantId],
    ))).rejects.toMatchObject({ code: "42501" });

    await admin.query("UPDATE finnor_os.users SET status='suspended' WHERE tenant_id=$1 AND id=$2", [tenantId, ownerId]);
    let suspendedReads: { nativeStatus: number; receiptStatus: number } | undefined;
    try {
      const denied = await http.readResponse(`documents/${a.documentId}`, { versionId: a.version.id });
      expect([401, 403]).toContain(denied.status);
      const deniedReceipt = await http.read(`receipts/${receiptId}`);
      expect([401, 403, 404]).toContain(deniedReceipt.status);
      suspendedReads = { nativeStatus: denied.status, receiptStatus: deniedReceipt.status };
    } finally { await admin.query("UPDATE finnor_os.users SET status='active' WHERE tenant_id=$1 AND id=$2", [tenantId, ownerId]); }
    const compactHits = (hits: typeof before) => hits.map(({ id, documentId, documentVersionId, contentHash, chunk }) => ({ id, documentId, documentVersionId, contentHash, chunkSha256: jsonSha256(chunk) }));
    observed.surfaces = {
      archivedSource: { documentId: a.documentId, versionId: a.version.id, originalByteSha256: sha256(a.bytes) },
      eligibleSource: { documentId: b.documentId, versionId: b.version.id, originalByteSha256: sha256(b.bytes) },
      retrieval: { before: compactHits(before), after: compactHits(after), cachedAfter: compactHits(revalidated), snapshotAfter: compactHits(snapshot.semantic) },
      historical: { hits: compactHits(history), downloadedByteSha256: sha256(historicalBytes), irNodesBeforeSha256: jsonSha256(irBefore.nodes), irNodesAfterSha256: jsonSha256(irAfter.nodes), semanticHash: a.ir.semanticHash },
      caches: { sourceRows: cacheAfter.length, sourceBeforeSha256: jsonSha256(cacheBefore), sourceAfterSha256: jsonSha256(cacheAfter), receiptRows: receiptCache.length, receiptSha256: jsonSha256(receiptCache) },
      work: { id: work.workId, status: workRead.status, body: workRead.body },
      receipt: { id: receiptId, ownerStatus: receipt.status, peerStatus: peerReceipt.status, evidence: receipt.body.receipt.evidence, historicalTenantMemory: receiptMemory },
      activeHold: { hold: activeHold[0]!.value, heldRowBefore: heldBefore, heldRowAfter: heldAfter },
      consumers, suspendedReads,
    };
  });

  it("replaying an older exact version does not supersede current-version chunks", async () => {
    const a = await source();
    const secondBytes = await readFile(resolve(import.meta.dirname, "../artifact-corpus/office-header-footer.docx"));
    const next = await withTenant(tenantId, async db => {
      const version = await appendDocumentVersion(db, { tenantId, documentId: a.documentId, bytes: secondBytes,
        origin: "provider_observation", actor: ownerId, parentVersionId: a.version.id, format: "docx",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
      await setDocumentVersionHead(db, { tenantId, documentId: a.documentId, kind: "current", key: "default",
        versionId: version.id, expectedVersionId: a.version.id });
      return version;
    });
    const currentIR = await interpret(secondBytes, { fileName: "office-header-footer.docx" });
    const currentText = currentIR.nodes.map(node => `${node.kind} ${node.id}\n${JSON.stringify(node.data)}`).join("\n\n");
    await writeSemantic(tenantId, `artifact:${a.documentId}`, [{ chunk: currentText, documentId: a.documentId, documentVersionId: next.id }], embedder);
    const before = (await current(currentText)).filter(hit => hit.documentId === a.documentId);
    expect(before.map(hit => hit.documentVersionId)).toEqual([next.id]);
    await ingestMemory({ tenantId, sourceDocId: `artifact:${a.documentId}`, documentId: a.documentId,
      documentVersionId: a.version.id, text: a.text, sourceKind: "artifact_document_version" });
    const after = (await current(currentText)).filter(hit => hit.documentId === a.documentId);
    expect(after.map(hit => ({ id: hit.id, chunk: hit.chunk, version: hit.documentVersionId })))
      .toEqual(before.map(hit => ({ id: hit.id, chunk: hit.chunk, version: hit.documentVersionId })));
    expect((await querySemanticDocumentVersion(tenantId, a.documentId, a.version.id, a.text, 100, embedder)).length).toBeGreaterThan(0);
  });

  it("serializes an in-flight source read with the disposition commit and fences late ingestion", async () => {
    const a = await source();
    const entered = deferred(), release = deferred();
    const reader = withTenantTransaction(tenantId, {}, async (_db, client) => {
      await lockSourceDispositionTx(client, tenantId, "read");
      const row = (await client.query("SELECT archived_at FROM finnor_os.documents WHERE tenant_id=$1 AND id=$2", [tenantId, a.documentId])).rows[0];
      expect(row.archived_at).toBeNull(); entered.resolve(); await release.promise;
      return row;
    });
    await entered.promise;
    let writerDone = false;
    const writer = archive(a.documentId).then(() => { writerDone = true; });
    const observer = new pg.Client({ connectionString: SOURCE_URL }); await observer.connect();
    try {
      const deadline = Date.now() + 4_000;
      let blocked = false;
      while (!blocked && Date.now() < deadline) {
        blocked = Boolean((await observer.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'UPDATE finnor_os.documents SET archived_at%'")).rowCount);
        if (!blocked) await wait(20);
      }
      expect(blocked).toBe(true); expect(writerDone).toBe(false);
    } finally { release.resolve(); await reader; await writer; await observer.end(); }
    expect((await current()).some(hit => hit.documentId === a.documentId)).toBe(false);

    const b = await source("office-header-footer.docx");
    const started = deferred(), finish = deferred();
    const slow: EmbeddingProvider = { name: `disposition-blocked-${randomUUID()}`, async embed(text) { started.resolve(); await finish.promise; return embedder.embed(text); } };
    const node = b.ir.nodes.find(item => item.kind === "paragraph") ?? b.ir.nodes[0]!;
    const pending = writeSemantic(tenantId, `late:${b.documentId}`, [{ chunk: JSON.stringify(node.data), documentId: b.documentId, documentVersionId: b.version.id }], slow);
    await started.promise; await archive(b.documentId); finish.resolve(); expect(await pending).toBe(0);
    expect((await current()).some(hit => hit.documentId === b.documentId)).toBe(false);
    expect((await querySemanticDocumentVersion(tenantId, b.documentId, b.version.id, b.text, 100, embedder)).length).toBeGreaterThan(0);
  });

  it("fresh read processes cannot restore archived evidence to current retrieval", async () => {
    const a = await source(); await archive(a.documentId);
    const run = () => new Promise<Record<string, unknown>>((resolveRun, reject) => {
      const child = spawn(process.execPath, ["--import=tsx", "scripts/retention/source-readback.mts", tenantId, a.documentId, a.version.id],
        { cwd: resolve(import.meta.dirname, "../.."), env: { ...process.env, NODE_ENV: "test", LOG_LEVEL: "silent" }, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = "";
      child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
      child.once("error", reject); child.once("close", code => {
        if (code !== 0) reject(new Error(`Fresh read process exited ${code}: ${stderr}`));
        else { try { resolveRun(JSON.parse(stdout.trim().split("\n").at(-1)!)); } catch (error) { reject(error); } }
      });
    });
    const first = await run(), restarted = await run();
    expect(first.pid).not.toBe(restarted.pid);
    for (const readback of [first, restarted]) {
      expect(readback.current).toEqual([]);
      expect((readback.historical as unknown[]).length).toBeGreaterThan(0);
      expect(readback.bytesSha256).toBe(sha256(a.bytes));
    }
    observed.freshProcessReads = { first, restarted };
  });

  it("filters a pre-change snapshot through current source authority before restoring visibility", async () => {
    const a = await source(), b = await source("office-header-footer.docx");
    const targetName = `finnor_disposition_restore_${randomUUID().replaceAll("-", "_")}`;
    const target = databaseUrl(targetName);
    await admin.query(`CREATE DATABASE ${targetName}`);
    const targetAdmin = new pg.Client({ connectionString: target }); await targetAdmin.connect();
    try {
      // Match the ordinary local role's initial default privileges; subsequent
      // migrations retain every explicit read-only restriction and revocation.
      await targetAdmin.query("CREATE SCHEMA finnor_os; GRANT USAGE ON SCHEMA finnor_os TO finnor_app; ALTER DEFAULT PRIVILEGES IN SCHEMA finnor_os GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO finnor_app");
      await migrate(target);
      const jobId = randomUUID(), heldId = randomUUID();
      await admin.query(`INSERT INTO finnor_os.jobs(id,type,payload,status,completed_at) VALUES
        ($1,'test',jsonb_build_object('tenantId',$3::text),'completed',now()-interval '100 days'),
        ($2,'test',jsonb_build_object('tenantId',$3::text,'marker','{"type":"Buffer","data":[0,1,255]}'::jsonb),'completed','2020-01-02 03:04:05.123456+00')`, [jobId, heldId, tenantId]);
      await admin.query("INSERT INTO finnor_os.data_retention_holds(tenant_id,resource_type,resource_id,reason) VALUES($1,'job',$2,'Active snapshot investigation')", [tenantId, heldId]);
      const heldBefore = (await admin.query("SELECT completed_at::text,payload FROM finnor_os.jobs WHERE id=$1", [heldId])).rows[0];
      const received = await receiveInboxEvent({ tenantId, provider: "retention-disposition-fixture", eventId: randomUUID(),
        payload: { observation: "Unmatched provider evidence must remain reconcilable", sequence: 17 } });
      expect(received.status).toBe("unmatched");
      await admin.query("UPDATE finnor_os.inbox_events SET received_at='2020-01-02 03:04:05.123456+00' WHERE tenant_id=$1 AND id=$2", [tenantId, received.inboxEventId]);
      await admin.query("UPDATE finnor_os.reconciliation_cases SET created_at='2020-01-02 03:04:05.123456+00' WHERE tenant_id=$1 AND related_inbox_event_id=$2", [tenantId, received.inboxEventId]);
      const readReconciliation = async (client: pg.Client) => ({
        inbox: (await client.query("SELECT to_jsonb(i) AS row FROM finnor_os.inbox_events i WHERE tenant_id=$1 AND id=$2", [tenantId, received.inboxEventId])).rows,
        cases: (await client.query("SELECT to_jsonb(r) AS row FROM finnor_os.reconciliation_cases r WHERE tenant_id=$1 AND related_inbox_event_id=$2 ORDER BY id", [tenantId, received.inboxEventId])).rows,
      });
      const reconciliationBefore = await readReconciliation(admin);
      expect(reconciliationBefore.inbox).toHaveLength(1); expect(reconciliationBefore.cases).toHaveLength(1);
      await readOperationalDeltas(tenantId);
      const recentSeq = BigInt((await admin.query("UPDATE finnor_os.tenant_operational_delta_cursors SET last_seq=last_seq+2 WHERE tenant_id=$1 RETURNING last_seq::text", [tenantId])).rows[0].last_seq);
      const oldSeq = recentSeq - 1n;
      await admin.query(`INSERT INTO finnor_os.operational_deltas(tenant_id,seq,change_type,occurred_at) VALUES
        ($1,$2,'source_probe.insert',clock_timestamp()-interval '8 days'),($1,$3,'source_probe.insert',clock_timestamp())`,
      [tenantId, oldSeq.toString(), recentSeq.toString()]);
      const recentDelta = (await admin.query("SELECT to_jsonb(d) AS row FROM finnor_os.operational_deltas d WHERE tenant_id=$1 AND seq=$2", [tenantId, recentSeq.toString()])).rows[0].row;
      const beforeDumpCursor = (await readOperationalDeltas(tenantId)).cursor;
      // This is the serialized recovery material, not an in-memory Buffer-only round trip.
      const snapshot: DatabaseDump = JSON.parse(JSON.stringify(await dumpAllTables(SOURCE_URL!)));
      await expect(restoreAllTables(SOURCE_URL!, snapshot, { sourceAuthorityDatabaseUrl: SOURCE_URL! }))
        .rejects.toThrow("RESTORE_AUTHORITY_MUST_BE_INDEPENDENT_OF_TARGET");
      // PostgreSQL installations can grant this function through PUBLIC. Test
      // actual missing maintenance rights without assuming that default ACL.
      const identityRole = `finnor_identity_probe_${randomUUID().replaceAll("-", "")}`, identityPassword = randomUUID();
      const priorPublicExecute = (await admin.query<{ allowed: boolean }>(`SELECT EXISTS(
        SELECT 1 FROM pg_catalog.pg_proc p,
          LATERAL pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
        WHERE p.oid='pg_catalog.pg_control_system()'::regprocedure
          AND a.grantee=0 AND a.privilege_type='EXECUTE') AS allowed`)).rows[0]!.allowed;
      await admin.query(`CREATE ROLE ${identityRole} LOGIN PASSWORD '${identityPassword}' NOSUPERUSER NOBYPASSRLS NOINHERIT`);
      try {
        await admin.query("REVOKE EXECUTE ON FUNCTION pg_catalog.pg_control_system() FROM PUBLIC");
        expect((await admin.query("SELECT has_function_privilege($1,'pg_catalog.pg_control_system()','EXECUTE') AS allowed", [identityRole])).rows[0].allowed).toBe(false);
        const deniedUrl = new URL(SOURCE_URL!); deniedUrl.username = identityRole; deniedUrl.password = identityPassword;
        await expect(restoreAllTables(target, snapshot, { sourceAuthorityDatabaseUrl: deniedUrl.toString() }))
          .rejects.toThrow("RESTORE_DATABASE_IDENTITY_UNAVAILABLE");
      } finally {
        try { if (priorPublicExecute) await admin.query("GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO PUBLIC"); }
        finally { await admin.query(`DROP ROLE ${identityRole}`); }
      }
      const endpoint = (await admin.query<{ directories: string; port: string; address: string | null }>(`SELECT
        current_setting('unix_socket_directories') AS directories,current_setting('port') AS port,
        inet_server_addr()::text AS address`)).rows[0]!;
      let tcpUnixAliasRejected = false;
      for (const directory of endpoint.directories.split(",").map(value => value.trim().replace(/^'(.*)'$/, "$1"))) {
        if (!endpoint.address || !directory.startsWith("/")) continue;
        const socket = await stat(resolve(directory, `.s.PGSQL.${endpoint.port}`)).catch(() => null);
        if (!socket?.isSocket()) continue;
        const socketUrl = new URL(SOURCE_URL!);
        socketUrl.searchParams.set("host", directory); socketUrl.searchParams.set("port", endpoint.port);
        socketUrl.searchParams.set("sslmode", "disable");
        const socketClient = new pg.Client({ connectionString: socketUrl.toString(), connectionTimeoutMillis: 2_000 });
        try {
          await socketClient.connect();
          expect((await socketClient.query("SELECT inet_server_addr() AS address")).rows[0].address).toBeNull();
          await expect(restoreAllTables(SOURCE_URL!, snapshot, { sourceAuthorityDatabaseUrl: socketUrl.toString() }))
            .rejects.toThrow("RESTORE_AUTHORITY_MUST_BE_INDEPENDENT_OF_TARGET");
          tcpUnixAliasRejected = true;
          break;
        } finally { await socketClient.end(); }
      }
      let alternateTcpAliasRejected = false;
      const aliasHost = process.env.FINNOR_RESTORE_ALIAS_HOST;
      if (aliasHost) {
        const aliasUrl = new URL(SOURCE_URL!); aliasUrl.hostname = aliasHost;
        aliasUrl.searchParams.delete("host");
        const aliasClient = new pg.Client({ connectionString: aliasUrl.toString(), connectionTimeoutMillis: 2_000 });
        try {
          await aliasClient.connect();
          const address = (await aliasClient.query("SELECT inet_server_addr()::text AS address")).rows[0].address;
          expect(address).not.toBeNull(); expect(address).not.toBe(endpoint.address);
          await expect(restoreAllTables(SOURCE_URL!, snapshot, { sourceAuthorityDatabaseUrl: aliasUrl.toString() }))
            .rejects.toThrow("RESTORE_AUTHORITY_MUST_BE_INDEPENDENT_OF_TARGET");
          alternateTcpAliasRejected = true;
        } finally { await aliasClient.end(); }
      }
      observed.restoreAuthorityIdentity = { sameUrlRejected: true, insufficientMaintenancePrivilegesRejected: true,
        priorPublicIdentityExecution: priorPublicExecute, tcpUnixAliasRejected, alternateTcpAliasRejected,
        ...(tcpUnixAliasRejected ? {} : { socketCheck: "No locally available TCP/Unix socket pair" }) };
      await archive(a.documentId); await purgeAsWorker();
      const beforeRestoreCursor = (await readOperationalDeltas(tenantId)).cursor;
      expect((await admin.query("SELECT id FROM finnor_os.jobs WHERE id=$1", [jobId])).rowCount).toBe(0);
      expect(await readReconciliation(admin)).toEqual(reconciliationBefore);
      expect((await admin.query("SELECT seq FROM finnor_os.operational_deltas WHERE tenant_id=$1 AND seq=$2", [tenantId, oldSeq.toString()])).rowCount).toBe(0);
      await expect(restoreAllTables(target, snapshot)).rejects.toThrow(/authority/i);
      const altered: DatabaseDump = JSON.parse(JSON.stringify(snapshot));
      altered.tables.jobs!.find(row => row.id === heldId)!.payload = { tenantId, marker: "altered snapshot" };
      await expect(restoreAllTables(target, altered, { sourceAuthorityDatabaseUrl: SOURCE_URL! }))
        .rejects.toThrow("RESTORE_SNAPSHOT_INTEGRITY_REQUIRED");
      const restoreResult = await restoreAllTables(target, snapshot, { sourceAuthorityDatabaseUrl: SOURCE_URL! });
      expect((await targetAdmin.query("SELECT archived_at FROM finnor_os.documents WHERE id=$1", [a.documentId])).rows[0].archived_at).not.toBeNull();
      expect((await targetAdmin.query("SELECT id FROM finnor_os.jobs WHERE id=$1", [jobId])).rowCount).toBe(0);
      expect((await targetAdmin.query("SELECT id FROM finnor_os.jobs WHERE id=$1", [heldId])).rowCount).toBe(1);
      expect((await targetAdmin.query("SELECT completed_at::text,payload FROM finnor_os.jobs WHERE id=$1", [heldId])).rows[0]).toEqual(heldBefore);
      expect(await readReconciliation(targetAdmin)).toEqual(reconciliationBefore);
      expect((await targetAdmin.query("SELECT seq FROM finnor_os.operational_deltas WHERE tenant_id=$1 AND seq=$2", [tenantId, oldSeq.toString()])).rowCount).toBe(0);
      expect((await targetAdmin.query("SELECT to_jsonb(d) AS row FROM finnor_os.operational_deltas d WHERE tenant_id=$1 AND seq=$2", [tenantId, recentSeq.toString()])).rows[0].row).toEqual(recentDelta);
      await closePool(); process.env.DATABASE_URL = appUrl(target);
      try {
        const hits = (await current(a.text + "\n" + b.text)).filter(hit => [a.documentId, b.documentId].includes(hit.documentId ?? ""));
        expect(new Set(hits.map(hit => hit.documentId))).toEqual(new Set([b.documentId]));
        const restoredHistory = await querySemanticDocumentVersion(tenantId, a.documentId, a.version.id, a.text, 100, embedder);
        expect(restoredHistory.length).toBeGreaterThan(0);
        const restoredBytes = await download(a.documentId, a.version.id);
        expect(restoredBytes).toEqual(a.bytes);
        const staleCursorStatuses: number[] = [];
        for (const stale of [beforeDumpCursor, beforeRestoreCursor]) {
          await expect(readOperationalDeltas(tenantId, stale)).rejects.toMatchObject({ code: "scope_mismatch" });
          const status = (await http.readResponse("operational-deltas", { cursor: stale })).status;
          expect(status).toBe(409); staleCursorStatuses.push(status);
        }
        const currentPage = await readOperationalDeltas(tenantId);
        expect(currentPage.cursor.split(":")[0]).not.toBe(beforeDumpCursor.split(":")[0]);
        expect((await http.read("operational-deltas")).body.cursor).toBe(currentPage.cursor);
        const actionId = randomUUID();
        await targetAdmin.query("INSERT INTO finnor_os.domain_actions(id,tenant_id,action_type,payload,status) VALUES($1,$2,'delta_test','{}','draft')", [actionId, tenantId]);
        const fresh = await readOperationalDeltas(tenantId, currentPage.cursor);
        expect(fresh.deltas.some(delta => delta.entityRefs.some(ref => ref.entityType === "domain_action" && ref.entityId === actionId))).toBe(true);
        observed.snapshotRecovery = {
          archivedSource: { documentId: a.documentId, versionId: a.version.id }, eligibleSource: { documentId: b.documentId, versionId: b.version.id },
          restoreResult, current: hits.map(({ id, documentId, documentVersionId, contentHash }) => ({ id, documentId, documentVersionId, contentHash })),
          historical: restoredHistory.map(({ id, documentId, documentVersionId, contentHash }) => ({ id, documentId, documentVersionId, contentHash })),
          originalByteSha256: sha256(a.bytes), restoredByteSha256: sha256(restoredBytes), heldExactTimestampAndJson: heldBefore,
          reconciliation: await readReconciliation(targetAdmin), staleCursorStatuses,
          oldScope: beforeDumpCursor.split(":")[0], restoredScope: currentPage.cursor.split(":")[0],
          freshMutationId: actionId, observedFreshDeltas: fresh.deltas, retainedRecentDelta: recentDelta,
          expiredDeltaRows: (await targetAdmin.query("SELECT seq FROM finnor_os.operational_deltas WHERE tenant_id=$1 AND seq=$2", [tenantId, oldSeq.toString()])).rows,
        };
      } finally { await closePool(); process.env.DATABASE_URL = appUrl(); }
    } finally {
      await targetAdmin.end(); await admin.query(`DROP DATABASE IF EXISTS ${targetName} WITH (FORCE)`);
    }
  }, 180_000);

  it("refuses old snapshot rights after Work participant revocation or employee suspension", async () => {
    const work = await receiveWork({ tenantId, userId: otherId, instruction: "Retain the current authorized Work participants", channel: "console" });
    await admin.query("UPDATE finnor_os.works SET assigned_to=$3 WHERE tenant_id=$1 AND id=$2", [tenantId, work.workId, ownerId]);
    expect((await http.read(`works/${work.workId}`)).status).toBe(200);
    const targetName = `finnor_disposition_rights_${randomUUID().replaceAll("-", "_")}`;
    const target = databaseUrl(targetName);
    await admin.query(`CREATE DATABASE ${targetName}`);
    const targetAdmin = new pg.Client({ connectionString: target }); await targetAdmin.connect();
    try {
      await targetAdmin.query("CREATE SCHEMA finnor_os; GRANT USAGE ON SCHEMA finnor_os TO finnor_app; ALTER DEFAULT PRIVILEGES IN SCHEMA finnor_os GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO finnor_app");
      await migrate(target);
      const snapshot = await dumpAllTables(SOURCE_URL!);
      const authorityBefore = (await admin.query("SELECT revision::text FROM finnor_os.authority_states WHERE tenant_id=$1", [tenantId])).rows;
      await admin.query("UPDATE finnor_os.works SET assigned_to=NULL WHERE tenant_id=$1 AND id=$2", [tenantId, work.workId]);
      expect((await http.read(`works/${work.workId}`)).status).toBe(404);
      expect((await http.read(`works/${work.workId}`, "other")).status).toBe(200);
      expect((await admin.query("SELECT revision::text FROM finnor_os.authority_states WHERE tenant_id=$1", [tenantId])).rows).toEqual(authorityBefore);
      await expect(restoreAllTables(target, snapshot, { sourceAuthorityDatabaseUrl: SOURCE_URL! }))
        .rejects.toMatchObject({ code: "RESTORE_CURRENT_RIGHTS_REQUIRED", reason: "current_rights_changed" });
      expect((await targetAdmin.query("SELECT count(*)::int AS n FROM finnor_os.works")).rows[0].n).toBe(0);
      const afterReassignment = await dumpAllTables(SOURCE_URL!);
      await admin.query("UPDATE finnor_os.users SET status='suspended' WHERE tenant_id=$1 AND id=$2", [tenantId, otherId]);
      expect([401, 403, 404]).toContain((await http.read(`works/${work.workId}`, "other")).status);
      await expect(restoreAllTables(target, afterReassignment, { sourceAuthorityDatabaseUrl: SOURCE_URL! }))
        .rejects.toMatchObject({ code: "RESTORE_CURRENT_RIGHTS_REQUIRED", reason: "current_rights_changed" });
      expect((await targetAdmin.query("SELECT count(*)::int AS n FROM finnor_os.users")).rows[0].n).toBe(0);
    } finally {
      await admin.query("UPDATE finnor_os.users SET status='active' WHERE tenant_id=$1 AND id=$2", [tenantId, otherId]);
      await targetAdmin.end(); await admin.query(`DROP DATABASE IF EXISTS ${targetName} WITH (FORCE)`);
    }
  }, 180_000);
});
