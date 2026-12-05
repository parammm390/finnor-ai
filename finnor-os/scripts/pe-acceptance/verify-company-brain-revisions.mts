import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { closePool, configureTenantVertical, getPool, receiveWork, withTenantTransaction } from "@finnor/db";
import { createDocument, recordDocumentContent } from "@finnor/data-platform";
import {
  attachCanonicalDocument, attachWorkToDealGraph, createDeal, loadCompanyBrainProjection,
  type CompanyBrainNode, type CompanyBrainProjection, type CompanyBrainTraverseResult, type PeMutationContext,
} from "@finnor/private-equity";
import { migrate } from "../../packages/db/migrate";
import { createBeliefView } from "../../packages/epistemic-runtime/src/belief-view";

const output = process.argv[2] ?? "";
const repetitions = Number(process.env.FINNOR_BRAIN_REPETITIONS ?? 7);
const historyMultipliers = process.env.FINNOR_BRAIN_HISTORY_MULTIPLIER === undefined
  ? [1, 100] : [Number(process.env.FINNOR_BRAIN_HISTORY_MULTIPLIER)];
assert(output.startsWith("/") && process.platform === "linux" && process.env.NODE_ENV === "test");
assert(Number.isInteger(repetitions) && repetitions > 0);
assert(historyMultipliers.every(multiplier => multiplier === 1 || multiplier === 100));
const directory = await mkdtemp(join(tmpdir(), "finnor-brain-revisions-"));
const cluster = join(directory, "cluster");
const listener = createServer();
await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
const port = (listener.address() as { port: number }).port;
await new Promise<void>(resolve => listener.close(() => resolve()));
const postgres = new EmbeddedPostgres({
  databaseDir: cluster, port, user: "brain_admin", password: "disposable-local",
  createPostgresUser: process.getuid?.() === 0, persistent: false, onLog: () => {},
  postgresFlags: [
    "-c", "listen_addresses=127.0.0.1", "-c", "unix_socket_directories=", "-c", "track_commit_timestamp=on",
    "-c", "max_parallel_workers=0", "-c", "max_connections=20", "-c", "jit=off", "-c", "autovacuum=off",
  ],
});
const database = (name: string, role = "brain_admin") => `postgres://${role}:disposable-local@127.0.0.1:${port}/${name}`;
Object.assign(process.env, {
  AUTH_DEV_BYPASS: "0", FINNOR_AUTH_PROVIDER: "supabase", FINNOR_TEST_MANAGED_EXTENSIONS: "omit",
  RATE_LIMIT_PER_MINUTE: "10000", RATE_LIMIT_IP_PER_MINUTE: "10000", FINNOR_DB_POOL_MAX: "1", FINNOR_DB_IDLE_TIMEOUT_MS: "60000",
  SUPABASE_URL: "https://centropy-fixture.test", SUPABASE_SERVICE_ROLE_KEY: "local-jwks-fixture",
});
const keys = await generateKeyPair("ES256");
const jwk = { ...await exportJWK(keys.publicKey), alg: "ES256", use: "sig", kid: "centropy-fixture" };
const receiptKey = generateKeyPairSync("ed25519");
let jwksCalls = 0;

type Scope = { ctx: PeMutationContext; signedToken: string; workId: string };
type Contents = CompanyBrainProjection | CompanyBrainTraverseResult;
type Mode = "full" | "maintained";
type Operation = "projection" | "evidence-lineage";
const entries: unknown[] = [];
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const pinnedBase = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const ticksPerSecond = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
let kernelClock: "schedstat" | "stat" | undefined;
function readCpu() {
  const pid = readFileSync(join(cluster, "postmaster.pid"), "utf8").split("\n")[0]!;
  const databaseCpu = new Map<string, number>();
  for (const id of readdirSync("/proc").filter(entry => /^\d+$/.test(entry))) {
    try {
      const stat = readFileSync(`/proc/${id}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (id !== pid && fields[1] !== pid) continue;
      if (kernelClock === undefined) {
        try { readFileSync(`/proc/${id}/schedstat`); kernelClock = "schedstat"; }
        catch { kernelClock = "stat"; }
      }
      const cpu = kernelClock === "schedstat" ? Number(readFileSync(`/proc/${id}/schedstat`, "utf8").split(" ")[0])
        : (Number(fields[11]) + Number(fields[12])) * (1e9 / ticksPerSecond);
      databaseCpu.set(id, cpu);
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  assert(databaseCpu.has(pid) && databaseCpu.size > 2, "PostgreSQL process CPU counters unavailable");
  return { databaseCpu };
}

function cpuSince(before: ReturnType<typeof readCpu>, applicationMs: number) {
  const after = readCpu();
  const departed = [...before.databaseCpu.keys()].filter(pid => !after.databaseCpu.has(pid));
  assert.equal(departed.length, 0, "A PostgreSQL process exited during CPU measurement");
  const databaseMs = [...after.databaseCpu].reduce((sum, [pid, cpu]) => sum + cpu - (before.databaseCpu.get(pid) ?? 0), 0) / 1e6;
  return { applicationMs, databaseMs, totalMs: applicationMs + databaseMs };
}

function atCut<T>(value: T, cut: string): T {
  return JSON.parse(JSON.stringify(value, (_key, v) => v === cut ? "@response-cut" : v)) as T;
}

function comparator(body: Contents) {
  if ("root" in body) {
    const { beliefView, ...graph } = body;
    return atCut({
      ...graph, claims: beliefView?.claims, coverage: beliefView?.coverage, rightsRevision: beliefView?.rights.revision,
    }, body.asOf);
  }
  return atCut(body, body.nodes[0]?.asOf ?? "");
}

async function beginCommit(admin: pg.Client, change: () => Promise<unknown>) {
  await admin.query("BEGIN");
  try {
    const xid = (await admin.query<{ xid: string }>("SELECT pg_current_xact_id()::text AS xid")).rows[0]!.xid;
    await change();
    await admin.query("COMMIT");
    return xid;
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}

async function prepare(admin: pg.Client, multiplier: number) {
  const tenantId = randomUUID();
  const actors = [randomUUID(), randomUUID()];
  await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES ($1,$2,'Company Brain CPU fixture')", [tenantId, tenantId]);
  const scopes: Scope[] = [];
  for (const userId of actors) {
    const email = `${userId}@centropy-fixture.test`;
    await admin.query("INSERT INTO finnor_os.users (id,tenant_id,email,role,status) VALUES ($1,$2,$3,'owner','active')", [userId, tenantId, email]);
    const signedToken = await new SignJWT({ email, role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: jwk.kid }).setSubject(userId).setIssuedAt().setExpirationTime("30m").sign(keys.privateKey);
    scopes.push({ ctx: { auth: { tenantId, userId, employeeId: userId, role: "owner" } }, signedToken, workId: "" });
  }
  const ctx = scopes[0]!.ctx;
  await configureTenantVertical({ tenantId, verticalKey: "private_equity", expectedVersion: 0, createdBy: actors[0]!, sourceSystem: "fixture:brain" });
  const companies = (await admin.query<{ id: string }>(
    `INSERT INTO finnor_os.external_organizations(tenant_id,organization_key,name,kind)
       SELECT $1,'fixture-'||g,'Fixture company '||g,'other' FROM generate_series(1,12) g RETURNING id::text`, [tenantId])).rows;
  const deal = await createDeal(ctx, { targetOrganizationId: companies[0]!.id, name: "Cited Deal", dealLeadEmployeeId: actors[0]!,
    signedLoiAt: new Date("2026-10-01T00:00:00Z"), targetClosingAt: new Date("2030-01-01T00:00:00Z") });
  const root = { entityType: "pe_deal" as const, entityId: String(deal.row.id) };
  for (const scope of scopes) {
    const work = await receiveWork({ tenantId, userId: scope.ctx.auth.userId, channel: "text",
      instruction: `Private work ${scope.ctx.auth.userId}` });
    scope.workId = work.workId;
    await attachWorkToDealGraph(ctx, { dealId: root.entityId, workId: work.workId,
      entities: [{ ...root, relationship: "about" }] });
  }
  const documents: string[] = [];
  for (const title of ["Cited memo", "Cited appendix", "New attachment"]) {
    documents.push(await withTenantTransaction(tenantId, { userId: actors[0]! }, async db => {
      const { documentId } = await createDocument(db, { tenantId, kind: "memo", title });
      await recordDocumentContent(db, { tenantId, documentId, bytes: Buffer.from(title), contentType: "text/plain" });
      return documentId;
    }));
  }
  const attach = (documentId: string) => attachCanonicalDocument(ctx, { dealId: root.entityId, entity: root, documentId, linkRole: "source" });
  for (const documentId of documents.slice(0, 2)) await attach(documentId);

  const count = async () => (await admin.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM finnor_os.canonical_entity_versions WHERE tenant_id=$1", [tenantId])).rows[0]!.n;
  const baseRows = await count();
  if (multiplier > 1) {
    // Change retained, disconnected Company records via their real capture
    // triggers, giving both lanes the same live Deal and the same history size.
    const retained = companies.slice(1).map(row => row.id);
    const target = baseRows * (multiplier - 1);
    for (let i = 0; i < target; i++) {
      await admin.query("UPDATE finnor_os.external_organizations SET name=$2 WHERE tenant_id=$1 AND id=$3",
        [tenantId, `Retained Company edit ${i}`, retained[i % retained.length]]);
    }
  }
  const historyRows = await count();
  assert.equal(historyRows, baseRows * multiplier);
  await admin.query("ANALYZE finnor_os.canonical_entity_versions");
  return { tenantId, scopes, root, documents, attach, baseRows, historyRows };
}

function replayProcess() {
  const server = spawn(process.execPath, ["--import=tsx", fileURLToPath(new URL("./company-brain-replay-endpoint.mts", import.meta.url))], {
    env: { ...process.env, FINNOR_BRAIN_ORACLE_KEY: JSON.stringify(jwk) },
  });
  server.stderr.pipe(process.stderr);
  const answers = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  let keyRequests = 0;
  return {
    async read(operation: Operation, body: string, token: string, mode: Mode) {
      server.stdin.write(JSON.stringify({ operation, body, token, mode,
        ipLimit: process.env.RATE_LIMIT_IP_PER_MINUTE, tenantLimit: process.env.RATE_LIMIT_PER_MINUTE }) + "\n");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const reply = await Promise.race([answers.next(), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Signed replay readback timed out")), 25_000);
      })]).finally(() => clearTimeout(timer));
      assert(!reply.done, "Signed endpoint stopped before returning a readback");
      const row = JSON.parse(reply.value) as {
        status: number; raw: string; appCpuMs: number; readMs: number; completedAtMs: number; maintenance: unknown[]; jwksCalls: number;
      };
      jwksCalls += row.jwksCalls - keyRequests;
      keyRequests = row.jwksCalls;
      return row;
    },
    async close() {
      if (server.exitCode !== null) return;
      const exit = new Promise<void>(resolve => server.once("close", () => resolve()));
      server.stdin.end();
      const stop = setTimeout(() => server.kill(), 2000);
      try { await exit; } finally { clearTimeout(stop); }
    },
  };
}

async function runLane(dbName: string, multiplier: number, mode: Mode, f: Awaited<ReturnType<typeof prepare>>) {
  const admin = new pg.Client({ connectionString: database(dbName) });
  let app: ReturnType<typeof replayProcess> | undefined;
  let oracle: ReturnType<typeof replayProcess> | undefined;
  await admin.connect();
  try {
    await admin.query("SELECT set_config('app.tenant_id',$1,false)", [f.tenantId]);
    // The short loopback form exercises the app's one-slot shared-pool policy.
    process.env.DATABASE_URL = `${database(dbName, "finnor_app").replace("127.0.0.1", "127.1")}?sslmode=disable`;
    assert.equal(getPool().options.max, 1);
    let activeMode: Mode = mode;
    const use = (selected: Mode) => {
      activeMode = selected;
      process.env.FINNOR_COMPANY_BRAIN_REVISION_STORE = selected === "full" ? "off" : "on";
    };
    use(mode);
    app = replayProcess();
    oracle = replayProcess();
    const bodyFor = (operation: Operation, temporal?: { validAt: string; knowledgeAt: string }) => (
      { root: f.root, ...temporal, ...(operation === "evidence-lineage" ? { ref: {
        namespace: "private_equity", owner: "@finnor/private-equity", type: "pe_deal", id: f.root.entityId,
      } } : {}) });
    const signed = async (operation: Operation, scope: Scope, temporal?: { validAt: string; knowledgeAt: string }) => {
      const { jwksCalls: _, ...response } = await app!.read(operation, JSON.stringify(bodyFor(operation, temporal)), scope.signedToken, activeMode);
      return { operation, actor: scope.ctx.auth.userId, ...response,
        get body() { return JSON.parse(response.raw) as Contents; } };
    };
    const readBoth = async () => {
      const responses: Awaited<ReturnType<typeof signed>>[] = [];
      for (const scope of f.scopes) {
        responses.push(await signed("projection", scope), await signed("evidence-lineage", scope));
      }
      return responses;
    };
    const requireSuccess = (responses: Awaited<ReturnType<typeof readBoth>>) => {
      for (const res of responses) assert.equal(res.status, 200, `${res.operation}: ${res.raw.slice(0, 500)}`);
    };
    requireSuccess(await readBoth());
    requireSuccess(await readBoth());
    async function canonical(operation: Operation, scope: Scope) {
      const row = await oracle!.read(operation, JSON.stringify(bodyFor(operation)), scope.signedToken, "full");
      assert.equal(row.status, 200, row.raw.slice(0, 500));
      return { ...row, body: JSON.parse(row.raw) as Contents };
    }
    await canonical("projection", f.scopes[0]!);
    const [cited, appendix, incoming] = f.documents as [string, string, string];
    const early = new Date().toISOString();

    async function edit(document: string, value: string) {
      const bytes = Buffer.from(value);
      return beginCommit(admin, () => admin.query(
        "UPDATE finnor_os.document_contents SET bytes=$3,size_bytes=$4 WHERE tenant_id=$1 AND document_id=$2",
        [f.tenantId, document, bytes, bytes.length]));
    }

    for (let warmup = 1; warmup <= 3; warmup++) {
      await edit(cited, `Warm replay ${warmup}`);
      requireSuccess(await readBoth());
    }

    async function observe(scenario: string, commitOrder: string[], deliveries = commitOrder) {
      use(mode);
      const before = readCpu();
      const observed = await readBoth();
      const cpu = cpuSince(before, observed.reduce((sum, response) => sum + response.appCpuMs, 0));
      requireSuccess(observed);
      const expected: Awaited<ReturnType<typeof canonical>>[] = [];
      for (const scope of f.scopes) expected.push(await canonical("projection", scope), await canonical("evidence-lineage", scope));
      const commits = (await admin.query<{ xid: string; at: Date }>(
        "SELECT id AS xid, pg_xact_commit_timestamp(id::xid) AS at FROM unnest($1::text[]) AS id", [commitOrder])).rows;
      const latest = Math.max(...commits.map(row => row.at.getTime()));
      const versions = (await admin.query<{ id: string; version: string; hash: string }>(
        `SELECT d.id::text AS id,h.version_id::text AS version,v.byte_sha256 AS hash
         FROM finnor_os.pe_document_links l JOIN finnor_os.documents d ON d.id=l.document_id AND d.tenant_id=l.tenant_id
         JOIN finnor_os.document_version_heads h ON h.document_id=d.id AND h.tenant_id=d.tenant_id AND h.kind='current' AND h.head_key='default'
         JOIN finnor_os.document_versions v ON v.id=h.version_id AND v.tenant_id=h.tenant_id
         WHERE l.tenant_id=$1 AND l.deal_id=$2 AND l.archived_at IS NULL ORDER BY d.id`, [f.tenantId, f.root.entityId])).rows;
      const rawReceipts = observed.map((row, index) => {
        assert.deepEqual(comparator(row.body), comparator(expected[index]!.body), `${scenario}, ${row.operation}`);
        if ("root" in row.body && row.body.beliefView) {
          const view = row.body.beliefView;
          const oracleView = createBeliefView({
            tenantId: view.tenantId, principalId: view.principalId, root: view.root, validAt: view.validAt, knowledgeAt: view.knowledgeAt,
            rightsRevision: view.rights.revision, rightsEvaluatedAt: view.rights.evaluatedAt, claims: view.claims, coverage: view.coverage,
            sourceCuts: view.sourceCuts, dependencyRefs: view.experience.event.dependencyRefs,
          });
          assert.equal(view.contentDigest, oracleView.contentDigest);
          assert.equal(view.experience.event.eventId, oracleView.experience.event.eventId);
        }
        const citations = row.body.nodes.filter(node => node.ref.type === "document");
        const expectedIds = [...new Set(versions.map(version => version.id))].sort();
        assert.deepEqual(citations.map(node => node.ref.id).sort(), expectedIds);
        for (const citation of citations) {
          const version = versions.find(v => v.id === citation.ref.id)!;
          assert.equal(citation.inspectionTarget.kind === "document" && citation.inspectionTarget.documentVersionId, version.version);
          assert.equal(citation.facts.find(fact => fact.key === "contentHash")?.value, version.hash);
        }
        if (row.operation === "projection") {
          const own = f.scopes.find(scope => scope.ctx.auth.userId === row.actor)!.workId;
          assert.deepEqual(row.body.nodes.filter(node => node.ref.type === "work").map(node => node.ref.id), [own]);
        }
        const { raw, body, ...measurement } = row;
        const receipt = { mode, multiplier, scenario, ...measurement, commitToReadMs: row.completedAtMs - latest,
          rawSha256: sha(raw), canonicalRawSha256: sha(expected[index]!.raw),
          citations: citations.map((node: CompanyBrainNode) => ({ ref: node.ref, target: node.inspectionTarget, provenance: node.provenanceRefs })) };
        const bytes = Buffer.from(JSON.stringify(receipt));
        const signature = sign(null, bytes, receiptKey.privateKey);
        assert(verify(null, bytes, receiptKey.publicKey, signature));
        return { receipt, signature: signature.toString("base64"), response: raw, canonicalResponse: expected[index]!.raw };
      });
      if (mode === "maintained") {
        const updates = observed.flatMap(row => row.maintenance) as Array<{ path: string; written?: number; removed?: number }>;
        const incremental = updates.filter(update => update.path === "incremental");
        if (scenario.startsWith("edit-")) {
          assert.equal(updates.filter(update => update.path === "current-cut-advanced").length, 2, JSON.stringify(updates));
          assert.equal(updates.filter(update => update.path === "current-cut-reused").length, 2, JSON.stringify(updates));
        }
        if (scenario === "edge-removed") assert(incremental.some(update => update.removed === 2), JSON.stringify(updates));
        if (scenario === "edge-inserted") assert(incremental.some(update => update.written === 3), JSON.stringify(updates));
        if (scenario === "reverse-delivery-newer-first") assert.equal(updates.filter(update => update.path === "current-cut-advanced").length, 2, JSON.stringify(updates));
        if (scenario === "reverse-delivery-older-last") assert(updates.every(update => update.path === "current-cut-reused"), JSON.stringify(updates));
      }
      entries.push({ mode, multiplier, scenario, cpu, commits, deliveries, rawReceipts });
      if (scenario.startsWith("edit-")) console.log(JSON.stringify({ mode, multiplier, scenario, cpu }));
      use(mode);
    }

    for (let trial = 0; trial < repetitions; trial++) {
      await observe(`edit-${trial + 1}`, [await edit(cited, `Revised memo ${trial + 1}`)]);
    }
    const remove = await beginCommit(admin, () => admin.query(
      "UPDATE finnor_os.pe_document_links SET archived_at=clock_timestamp(),updated_at=clock_timestamp(),version=version+1 WHERE tenant_id=$1 AND deal_id=$2 AND document_id=$3",
      [f.tenantId, f.root.entityId, appendix]));
    await observe("edge-removed", [remove]);
    await f.attach(incoming);
    const insert = (await admin.query<{ xid: string }>(
      "SELECT xmin::text AS xid FROM finnor_os.pe_document_links WHERE tenant_id=$1 AND document_id=$2",
      [f.tenantId, incoming])).rows[0]!.xid;
    await observe("edge-inserted", [insert]);
    const earlier = await edit(incoming, "Earlier source delivery");
    const later = await edit(cited, "Later source delivery");
    await observe("reverse-delivery-newer-first", [earlier, later], [later]);
    await observe("reverse-delivery-older-last", [earlier, later], [earlier]);

    const historical = { validAt: early, knowledgeAt: new Date().toISOString() };
    const history = await signed("projection", f.scopes[0]!, historical);
    assert.equal(history.status, 200, history.raw.slice(0, 500));
    assert("root" in history.body && history.body.beliefView);
    assert.equal(history.body.beliefView.validAt, historical.validAt);
    assert.equal(history.body.beliefView.knowledgeAt, historical.knowledgeAt);
    assert.notEqual(historical.validAt, historical.knowledgeAt);
    assert(history.body.nodes.filter(node => node.ref.type === "document").every(node => !node.provenanceRefs.some(ref => ref.table === "document_version_heads")));
    assert.deepEqual(history.maintenance, []);
    const priorCut = await signed("projection", f.scopes[0]!, { validAt: historical.knowledgeAt, knowledgeAt: early });
    assert.equal(priorCut.status, 200, priorCut.raw.slice(0, 500));
    const documentIds = (body: Contents) => body.nodes.filter(node => node.ref.type === "document").map(node => node.ref.id).sort();
    assert.deepEqual(documentIds(priorCut.body), [cited, appendix].sort());
    assert.deepEqual(documentIds(history.body), [cited, incoming].sort());
    const bounded = await loadCompanyBrainProjection(f.scopes[0]!.ctx, { root: f.root, maxNodes: 1, maxEdges: 1 });
    assert.equal(bounded.nodes.length, 1);
    assert(bounded.bounds.truncated);
    if (mode === "maintained") {
      const heads = (await admin.query<{ manifest: string }>(
        "SELECT manifest FROM finnor_os.company_brain_graph_heads WHERE tenant_id=$1", [f.tenantId])).rows;
      assert.equal(heads.length, 2);
      for (const head of heads) {
        const manifest = JSON.parse(head.manifest);
        for (const id of [cited, incoming]) assert(manifest.authorization.resources.some((resource: { type: string; id: string }) => resource.type === "document" && resource.id === id));
      }
      await admin.query("UPDATE finnor_os.company_brain_graph_fragments SET body=body||' ' WHERE tenant_id=$1 AND fragment_key='base'", [f.tenantId]);
      const repaired = await signed("projection", f.scopes[0]!);
      assert.equal(repaired.status, 200);
      assert(repaired.maintenance.some(update => (update as { path?: string }).path === "seed"));
      const version = repaired.body.nodes.find(node => node.ref.type === "document" && node.ref.id === cited)
        ?.provenanceRefs.find(source => source.table === "document_version_heads")?.revisionId;
      assert(version);
      const reverse = (await admin.query<{ body: string }>(
        "SELECT body FROM finnor_os.company_brain_graph_fragments WHERE tenant_id=$1 AND subject=$2 AND dependencies @> ARRAY[$3]::text[]",
        [f.tenantId, f.scopes[0]!.ctx.auth.userId, `source:document_version_heads:${cited}@${version}`])).rows;
      assert.equal(reverse.length, 1);
      assert.deepEqual(JSON.parse(reverse[0]!.body).reverse[`source:document_version_heads:${cited}@${version}`], [`node:core:document:${cited}:`]);

      const sourceValue = "Document edit during publisher rollback";
      const committed = await edit(cited, sourceValue);
      const snapshot = async () => (await admin.query(
        `SELECT h.revision,f.fingerprint,c.document_cut FROM finnor_os.company_brain_graph_heads h
         JOIN finnor_os.company_brain_graph_fragments f USING (tenant_id,subject,projection_key)
         LEFT JOIN finnor_os.company_brain_deal_cuts c USING (tenant_id,subject,projection_key)
         WHERE h.tenant_id=$1 ORDER BY h.subject,f.fragment_key`, [f.tenantId])).rows;
      const previous = await snapshot();
      await admin.query(`CREATE FUNCTION public.brain_test_interrupt() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'fixture interrupted before advancing Company Brain pointer'; END $$;
        CREATE TRIGGER brain_test_interrupt BEFORE UPDATE ON finnor_os.company_brain_graph_heads
          FOR EACH ROW EXECUTE FUNCTION public.brain_test_interrupt();
        CREATE TRIGGER brain_test_interrupt BEFORE UPDATE ON finnor_os.company_brain_deal_cuts
          FOR EACH ROW EXECUTE FUNCTION public.brain_test_interrupt()`);
      try {
        const fallback = await signed("projection", f.scopes[0]!);
        assert.equal(fallback.status, 200);
        assert(fallback.maintenance.some(update => (update as { reason?: string }).reason === "revision-unavailable"));
        assert.equal(fallback.body.nodes.find(node => node.ref.type === "document" && node.ref.id === cited)
          ?.facts.find(fact => fact.key === "contentHash")?.value, sha(sourceValue));
        assert.deepEqual(await snapshot(), previous);
        entries.push({ mode, multiplier, scenario: "publisher-rollback", committed, status: fallback.status, diagnostics: fallback.maintenance });
      } finally {
        await admin.query("DROP TRIGGER brain_test_interrupt ON finnor_os.company_brain_deal_cuts; DROP TRIGGER brain_test_interrupt ON finnor_os.company_brain_graph_heads; DROP FUNCTION public.brain_test_interrupt()");
      }
      const resumed = await signed("projection", f.scopes[0]!);
      assert.equal(resumed.status, 200);
      assert(resumed.maintenance.some(update => (update as { path?: string }).path === "current-cut-advanced"));

      const scope = f.scopes[0]!;
      const counters = async () => (await admin.query<{ tenant: number; ip: number }>(
        `SELECT coalesce(sum(count) FILTER (WHERE bucket_key=$1),0)::int AS tenant,
                coalesce(sum(count) FILTER (WHERE bucket_key='ip:unknown'),0)::int AS ip
         FROM finnor_os.api_rate_limits`, [`tenant:${f.tenantId}`])).rows[0]!;
      const beforeLimit = await counters();
      process.env.RATE_LIMIT_IP_PER_MINUTE = "0";
      try {
        assert.equal((await signed("projection", scope)).status, 429);
      } finally {
        process.env.RATE_LIMIT_IP_PER_MINUTE = "10000";
      }
      assert.deepEqual(await counters(), { tenant: beforeLimit.tenant, ip: beforeLimit.ip + 1 });
      const beforeTenantLimit = await counters();
      process.env.RATE_LIMIT_PER_MINUTE = "0";
      try {
        assert.equal((await signed("projection", scope)).status, 429);
      } finally {
        process.env.RATE_LIMIT_PER_MINUTE = "10000";
      }
      assert.deepEqual(await counters(), { tenant: beforeTenantLimit.tenant + 1, ip: beforeTenantLimit.ip + 1 });
      const [tokenHeader, tokenPayload, tokenSignature] = scope.signedToken.split(".");
      const corrupted = `${tokenHeader}.${tokenPayload}.${tokenSignature![0] === "A" ? "B" : "A"}${tokenSignature!.slice(1)}`;
      const beforeInvalid = await counters();
      assert.equal((await signed("projection", { ...scope, signedToken: corrupted })).status, 401);
      assert.deepEqual(await counters(), { tenant: beforeInvalid.tenant, ip: beforeInvalid.ip + 1 });

      const future = (await admin.query<{ created_at: Date }>(
        "UPDATE finnor_os.documents SET created_at=clock_timestamp()+interval '4 seconds' WHERE tenant_id=$1 AND id=$2 RETURNING created_at",
        [f.tenantId, incoming])).rows[0]!.created_at;
      const omitted = await signed("projection", scope);
      assert.equal(omitted.status, 200);
      assert.deepEqual(documentIds(omitted.body), [cited]);
      const reuseBeforeBoundary = await signed("projection", scope);
      assert(reuseBeforeBoundary.maintenance.some(update => (update as { path?: string }).path === "current-cut-advanced"));
      await new Promise(resolve => setTimeout(resolve, Math.max(0, future.getTime() - Date.now()) + 20));
      const afterBoundary = await signed("projection", scope);
      assert.equal(afterBoundary.status, 200);
      assert.deepEqual(documentIds(afterBoundary.body), [cited, incoming].sort());
      assert.deepEqual(comparator(afterBoundary.body), comparator((await canonical("projection", scope)).body));
      entries.push({ mode, multiplier, scenario: "cut-expiration-without-source-commit", boundary: future.toISOString(),
        before: documentIds(reuseBeforeBoundary.body), after: documentIds(afterBoundary.body),
        quotaAndSignature: { ipDenied: 429, tenantDenied: 429, badSignature: 401 } });
    }
    const deniedRole = (await admin.query<{ id: string }>(
      "INSERT INTO finnor_os.employee_roles(tenant_id,key,name) VALUES($1,'brain-test-deny','Brain test deny') RETURNING id", [f.tenantId])).rows[0]!.id;
    await admin.query(
      "INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id) VALUES($1,$2,$3)",
      [f.tenantId, f.scopes[1]!.ctx.auth.userId, deniedRole]);
    await admin.query(
      "INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect) VALUES($1,$2,'query:pe_world_state','document_version','deny')",
      [f.tenantId, deniedRole]);
    const revoked = await readBoth();
    use("full");
    const canonicalRevoked = await readBoth();
    assert.deepEqual(revoked.map(row => row.status), [200, 200, 404, 404]);
    assert.deepEqual(revoked.map(row => row.status), canonicalRevoked.map(row => row.status));
    assert.deepEqual(revoked.slice(2).map(row => row.body), canonicalRevoked.slice(2).map(row => row.body));
    use(mode);
    await admin.query("UPDATE finnor_os.users SET status='suspended' WHERE id=$1", [f.scopes[1]!.ctx.auth.userId]);
    const denied = await signed("projection", f.scopes[1]!);
    use("full");
    const expectedDenial = await signed("projection", f.scopes[1]!);
    assert.equal(denied.status, 403);
    assert.equal(denied.status, expectedDenial.status);
    assert.deepEqual(denied.body, expectedDenial.body);
    entries.push({ mode, multiplier, baseRows: f.baseRows, historyRows: f.historyRows, historical,
      historicalStatus: history.status, bounded: bounded.bounds, revokedStatuses: revoked.map(row => row.status), suspendedStatus: denied.status });
  } finally {
    await Promise.all([app?.close(), oracle?.close()]);
    await closePool();
    await admin.end();
  }
}

let success = false;
let failure: string | undefined;
try {
  await postgres.initialise();
  await postgres.start();
  await postgres.createDatabase("brain_template");
  await migrate(database("brain_template"));
  const admin = new pg.Client({ connectionString: database("postgres") });
  await admin.connect();
  try {
    await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'disposable-local'");
    for (const multiplier of historyMultipliers) {
      const seedName = `brain_${multiplier}_seed`;
      await admin.query(`CREATE DATABASE ${seedName} TEMPLATE brain_template`);
      const seed = new pg.Client({ connectionString: database(seedName) });
      await seed.connect();
      let fixture: Awaited<ReturnType<typeof prepare>>;
      try {
        process.env.DATABASE_URL = database(seedName);
        fixture = await prepare(seed, multiplier);
      } finally {
        await closePool();
        await seed.end();
      }
      const modes: Mode[] = multiplier === 1 ? ["full", "maintained"] : ["maintained", "full"];
      for (const mode of modes) {
        const name = `brain_${multiplier}_${mode}`;
        await admin.query(`CREATE DATABASE ${name} TEMPLATE ${seedName}`);
        await runLane(name, multiplier, mode, fixture);
        console.log(JSON.stringify({ multiplier, mode, status: "passed" }));
      }
    }
  } finally {
    await admin.end();
  }
  success = true;
} catch (error) {
  failure = (error as Error).stack;
  console.error(error);
} finally {
  await postgres.stop().catch(() => undefined);
  await rm(directory, { recursive: true, force: true });
  await writeFile(output, JSON.stringify({
    schema: "centropy.company-brain.paired-trace.v1", status: success ? "pass" : "fail", failure, pinnedBase,
    repetitions, runtime: process.version, jwksCalls, kernelClock, ticksPerSecond,
    signedReceiptPublicKey: receiptKey.publicKey.export({ type: "spki", format: "pem" }),
    entries,
  }, null, 2) + "\n", { flag: "wx" });
}
process.exit(success ? 0 : 1);
