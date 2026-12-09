import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { once } from "node:events";
import pg from "pg";
import { ingestArtifact } from "@finnor/artifacts/service";
import { closePool, configureTenantVertical } from "@finnor/db";
import { artifactActor } from "../../apps/api/lib/artifacts";
import { requireContext } from "../../apps/api/lib/auth";
import { browserHttpFixture } from "../v2/browser-http-fixture.mts";

const fixtures = resolve(process.argv[2]!);
const out = resolve(process.argv[3]!);
const adminUrl = new URL(process.env.FINNOR_S6_ADMIN_DATABASE_URL!);
assert.equal(adminUrl.hostname, "127.0.0.1");
assert.equal(new URL(process.env.DATABASE_URL!).username, "finnor_app");
assert.equal(process.env.NODE_ENV, "test");
const admin = new pg.Client({ connectionString: adminUrl.href });
const trace: Array<{ stage: string; format: string; startMs: number; endMs: number; rss: number; cpuUs: number }> = [];
const start = performance.now();
async function stage<T>(stage: string, format: string, fn: () => Promise<T>) {
  const startMs = performance.now() - start;
  const cpu = process.cpuUsage();
  try {
    return await fn();
  } finally {
    const used = process.cpuUsage(cpu);
    trace.push({ stage, format, startMs, endMs: performance.now() - start, rss: process.memoryUsage.rss(), cpuUs: used.user + used.system });
  }
}

function completion(child: ChildProcess) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, fail) => {
    child.once("error", fail);
    child.once("close", (code, signal) => done({ code, signal }));
  });
}

const tenant = randomUUID();
const owner = randomUUID();
const other = randomUUID();
const email = owner + "@test.invalid";
await mkdir(out, { mode: 0o700 });
await admin.connect();
await admin.query("SET app.test_vertical_mode='explicit'");
await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'Office evidence replay')", [tenant, "office-replay-" + tenant]);
await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES
 ($1,$3,$4,'owner','active','Office Owner'),($2,$3,$5,'participant','active','Replay Observer')`,
 [owner, other, tenant, email, other + "@test.invalid"]);
await configureTenantVertical({ tenantId: tenant, verticalKey: "private_equity", expectedVersion: 0, createdBy: owner, sourceSystem: "test:office-evidence" });
const fixture = await browserHttpFixture(admin, tenant, owner, other);
const record = (name: string, data: unknown) => writeFile(join(out, name), JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
try {
  const login = await fetch(fixture.authOrigin + "/auth/v1/token?grant_type=password", {
    method: "POST", body: JSON.stringify({ email, password: "local-disposable-no-authority" }),
  });
  assert.equal(login.status, 200);
  const { access_token: token } = await login.json();
  assert.equal(typeof token, "string");
  const actor = artifactActor(await requireContext(new Request(fixture.origin, { headers: { authorization: "Bearer " + token } })));
  assert.equal(actor.userId, owner);
  const disk = JSON.parse(await readFile(join(fixtures, "inputs.json"), "utf8"));
  const get = async (path: string, query: Record<string, string>) => {
    const response = await fixture.readResponse(path, query);
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload).slice(0, 500));
    return payload;
  };
  const post = async (path: string, body: unknown) => {
    const response = await fixture.request(path, body);
    assert(response.status === 200 || response.status === 201, JSON.stringify(response.body).slice(0, 500));
    return response.body;
  };
  const plans = [
    { format: "xlsx", range: "A100:A100", kind: "cell", oldText: "", replacement: "12345.678901234567890123" },
    { format: "docx", range: "", kind: "paragraph", oldText: "Northstar Components Investment Committee Memo", replacement: "Northstar Components | verified evidence" },
    { format: "pptx", range: "", kind: "shape", oldText: "Presentation Title Text", replacement: "Presentation Title | verified evidence" },
  ];
  const cited = await ingestArtifact(actor, {
    title: "Existing source.docx",
    bytes: await readFile(resolve("tests/artifact-corpus/office-document.docx")),
    origin: "manual_upload",
  });
  globalThis.gc?.();
  await record("idle.json", { pid: process.pid, uptime: process.uptime(), rss: process.memoryUsage.rss(), tenant });
  await new Promise(resolve => setTimeout(resolve, 400));
  const journeyStarted = performance.now();
  const accepted = await Promise.all(plans.map(plan => stage("read-input-and-ingest", plan.format, async () => {
    const bytes = await readFile(join(fixtures, "input." + plan.format));
    const saved = await ingestArtifact(actor, { title: "Frozen input." + plan.format, bytes, origin: "manual_upload" });
    assert.equal(saved.version.byte_sha256, disk[plan.format].sha256);
    return { ...plan, documentId: saved.documentId, original: saved.version.id, inputSha256: saved.version.byte_sha256, inputSemanticHash: saved.ir.semanticHash };
  })));
  let interruption: unknown = null;
  const edits = await Promise.all(accepted.map(item => (async () => {
    const path = "documents/" + item.documentId + "/artifact";
    const view = await stage("authorized-inspection", item.format, () => get(path, {
      versionId: item.original, view: "inspection", ...(item.range ? { range: item.range, section: "sheet:1", semanticHash: item.inputSemanticHash } : {}),
    }));
    assert.equal(view.semantic.semanticHash, item.inputSemanticHash);
    const anchor = view.inspection.first.nodes.find((node: { kind: string; data: { text?: string; address?: string } }) =>
      node.kind === item.kind && (item.range ? node.data.address === "A100" : node.data.text === item.oldText));
    assert(anchor, item.format + " fixture anchor");
    const query = { versionId: item.original, anchorId: anchor.id, anchorHash: anchor.hash };
    const draft = await stage("bind-cite-and-draft", item.format, async () => {
      const located = await get(path + "/ir/" + item.original, { view: "locate", semanticHash: item.inputSemanticHash, anchorId: anchor.id, anchorHash: anchor.hash });
      assert.equal(located.anchorHash, anchor.hash);
      await post(path + "/comments", { ...query, body: "Original authorized evidence" });
      await post(path + "/bindings", { ...query, targetKind: "document_version", targetId: cited.version.id });
      return post(path + "/drafts", { baseVersionId: item.original });
    });
    const operation = item.format === "xlsx"
      ? { type: "set_number", sheetId: "1", address: "A100", value: item.replacement, expectedHash: anchor.hash }
      : { type: "replace_text", anchor: anchor.id, expectedHash: anchor.hash, text: item.replacement };
    const patch = { draftKey: draft.draftKey, baseVersionId: item.original, operations: [operation] };
    const route = path + "/patches";
    const edit = await stage("verified-save", item.format, async () => {
      if (process.env.FINNOR_OFFICE_INTERRUPT === "1" && item.format === "xlsx") {
        // The actual save reaches PostgreSQL. A loopback proxy holds its
        // response so the initiating process can die before seeing the receipt.
        let committed!: (value: Awaited<ReturnType<typeof post>>) => void;
        let failed!: (reason?: unknown) => void;
        const observed = new Promise<Awaited<ReturnType<typeof post>>>((yes, no) => { committed = yes; failed = no; });
        const requestBody = JSON.stringify(patch);
        const barrier = createServer(async (request, _response) => {
          try {
            assert.equal(request.method, "POST");
            assert.equal(request.url, "/api/" + route);
            request.setEncoding("utf8");
            let body = "";
            for await (const chunk of request) {
              body += chunk;
              assert(body.length <= 1_048_576);
            }
            assert.equal(body, requestBody);
            const response = await fetch(fixture.origin + request.url, {
              method: request.method, body, signal: AbortSignal.timeout(15_000),
              headers: { authorization: request.headers.authorization ?? "", "content-type": "application/json" },
            });
            const result = await response.json();
            assert.equal(response.status, 201, JSON.stringify(result).slice(0, 500));
            committed(result);
          } catch (error) { failed(error); }
        });
        barrier.listen(0, "127.0.0.1");
        await once(barrier, "listening");
        const address = barrier.address();
        assert(address && typeof address !== "string");
        const client = spawn(process.execPath, ["--input-type=module", "-e", `
          let input = "";
          for await (const chunk of process.stdin) input += chunk;
          const request = JSON.parse(input);
          await fetch(process.argv[1], { ...request, signal: AbortSignal.timeout(15_000) });
        `, "http://127.0.0.1:" + address.port + "/api/" + route], { stdio: ["pipe", "ignore", "inherit"] });
        const exit = completion(client);
        client.stdin.end(JSON.stringify({
          method: "POST", body: requestBody, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        }));
        let committedSave;
        try {
          committedSave = await Promise.race([observed, exit.then(() => { throw new Error("Save client exited before commit"); })]);
        } finally {
          client.kill("SIGKILL");
          await exit;
          barrier.closeAllConnections();
          await new Promise<void>(done => barrier.close(() => done()));
        }
        assert.equal((await exit).signal, "SIGKILL");
        const recovered = await post(route, patch);
        assert.equal(recovered.replayed, true);
        assert.deepEqual(recovered.diff, committedSave.diff);
        assert.equal(recovered.versionId, committedSave.version.id);
        interruption = { client: await exit, original: committedSave.version.id, recovered: recovered.versionId, patch };
        return committedSave;
      }
      return post(route, patch);
    });
    const verified = await stage("verified-reopen", item.format, async () => {
      const versionId = edit.version.id;
      const reopened = await get(path, { versionId, view: "inspection", ...(item.range ? { range: item.range, section: "sheet:1", semanticHash: edit.semanticHash } : {}) });
      assert.equal(reopened.version.byte_sha256, edit.version.byte_sha256);
      assert.equal(reopened.semantic.semanticHash, edit.semanticHash);
      assert.equal(reopened.version.parent_version_id, item.original);
      const historical = await get(path + "/context", { versionId: item.original });
      assert(historical.comments.some((row: { anchor_hash: string }) => row.anchor_hash === anchor.hash));
      assert(historical.bindings.some((row: { anchor_hash: string }) => row.anchor_hash === anchor.hash));
      assert(historical.remaps.some((row: { source_anchor_hash: string; status: string }) => row.source_anchor_hash === anchor.hash && row.status === "exact"));
      return historical;
    });
    const repeat = await post(route, patch);
    assert.equal(repeat.replayed, true);
    assert.equal(repeat.versionId, edit.version.id);
    assert.deepEqual(repeat.diff, edit.diff);
    const committed = (await admin.query(`SELECT result_version_id,patch_hash,semantic_diff,status FROM finnor_os.artifact_operations
      WHERE tenant_id=$1 AND document_id=$2 AND base_version_id=$3`, [tenant, item.documentId, item.original])).rows;
    assert.equal(committed.length, 1);
    assert.equal(committed[0].result_version_id, edit.version.id);
    return { ...item, part: anchor.part, anchor: { id: anchor.id, hash: anchor.hash }, edited: edit.version.id, outputSha256: edit.version.byte_sha256, outputSemanticHash: edit.semanticHash, diff: edit.diff, committed, verified };
  })()));
  const verifier = await stage("independent-download-and-native-readback", "all", async () => {
    const child = spawn(process.env.FINNOR_OFFICE_PYTHON ?? "python3", [join(import.meta.dirname, "verify-downloads.py")], { stdio: ["pipe", "pipe", "inherit"] });
    const finished = completion(child);
    child.stdin.end(JSON.stringify({ origin: fixture.origin, token, out, artifacts: edits }));
    let stdout = "";
    for await (const chunk of child.stdout) stdout += chunk;
    assert.deepEqual(await finished, { code: 0, signal: null });
    return JSON.parse(stdout);
  });
  await stage("refuse-revoked-access", "all", async () => {
    await admin.query("UPDATE finnor_os.users SET status='suspended' WHERE id=$1", [owner]);
    for (const artifact of edits) {
      const base = "documents/" + artifact.documentId;
      const denied = await Promise.all([
        fixture.readResponse(base, { versionId: artifact.original }),
        fixture.readResponse(base + "/artifact", { view: "inspection", versionId: artifact.edited }),
        fixture.readResponse(base + "/artifact/ir/" + artifact.original, { view: "locate", semanticHash: artifact.inputSemanticHash, anchorId: artifact.anchor.id, anchorHash: artifact.anchor.hash }),
      ]);
      assert(denied.every(response => response.status === 403 || response.status === 404), denied.map(r => r.status).join(","));
    }
  });
  const elapsedMs = performance.now() - journeyStarted;
  await record("results.json", { edits, verifier, interruption, elapsedMs, http: fixture.observed });
} finally {
  await record("stages.json", trace);
  await fixture.close();
  await closePool();
  await admin.end();
}
