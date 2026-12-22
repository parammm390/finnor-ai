import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closePool, configureTenantVertical, DOCUMENT_SOURCE_REVISION_EVENT, withTenant, withTenantTransaction } from "@finnor/db";
import {
  appendDocumentVersion,
  loadDocumentVersion,
  recordExternalReferenceAcknowledgement,
  setDocumentVersionHead,
} from "@finnor/data-platform";
import { MicrosoftDelegatedExcelTransport, MicrosoftDriveArtifactTransport, MicrosoftGraphClient, MicrosoftGraphError, type MicrosoftGraphMutationAudit } from "@finnor/provider-microsoft365";
import { ProviderAuthError } from "@finnor/security";
import * as security from "@finnor/security";
import { OfficePackage, writeZip, sha256 } from "@finnor/ooxml";
import { DeterministicLocalEmbedder, appendEvidenceVersion, createEvidenceSource, querySemantic, querySemanticDocumentVersion, writeSemantic } from "@finnor/memory";
import { createAssumption, createDeal, createInvestmentCase, type PeMutationContext } from "@finnor/private-equity";
import {
  addArtifactComment,
  addArtifactLineage,
  applyArtifactPatch,
  artifactContext,
  bindArtifact,
  compareArtifacts,
  createBlankArtifact,
  createBlankArtifactBytes,
  createDraft,
  getArtifact,
  ingestArtifact,
  instantiateArtifactTemplate,
  publishArtifact,
  publishNewArtifactToMicrosoft,
  queryArtifactIR,
  recalculateArtifactWorkbook,
  registerArtifactTemplate,
  reviewArtifact,
  type ArtifactActor,
} from "@finnor/artifacts";
import { migrate } from "../../packages/db/migrate";
import { GET as downloadDocument } from "../../apps/api/app/api/documents/[id]/route";
import { materializeArtifactVersion } from "../../apps/worker/src/handlers/materialize-artifact-version";

const SUPER_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const APP_URL = SUPER_URL.replace(/\/\/[^@]+@/, "//finnor_app:finnor_app@");
const CORPUS = resolve(import.meta.dirname, "../artifact-corpus");

async function canConnect(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2_000 });
  try { await client.connect(); return true; } catch { return false; } finally { await client.end().catch(() => undefined); }
}

const available = await canConnect(SUPER_URL);

function artifactError(code: string) {
  return expect.objectContaining({ code });
}

function metadata(bytes: Buffer, input: { driveId?: string; itemId?: string; name?: string; eTag?: string } = {}) {
  return {
    driveId: input.driveId ?? "drive-p3",
    itemId: input.itemId ?? "item-p3",
    id: input.itemId ?? "item-p3",
    name: input.name ?? "model.xlsx",
    size: bytes.length,
    eTag: input.eTag ?? '"etag-p3"',
    cTag: '"ctag-p3"',
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    providerVersionId: input.eTag ?? '"etag-p3"',
    lastModifiedDateTime: "2026-09-09T00:00:00.000Z",
    webUrl: "https://example.invalid/model.xlsx",
    sensitivityLabelPresent: false,
    raw: {},
  };
}

describe.skipIf(!available)("P3 Artifact OS persistence and provider truth", () => {
  let admin: pg.Client;
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const ownerA = randomUUID();
  const ownerB = randomUUID();
  const integrationId = randomUUID();
  const scopeId = randomUUID();
  const targetA = randomUUID();
  const actorA: ArtifactActor = { tenantId: tenantA, userId: ownerA, role: "owner", correlationId: randomUUID() };
  const actorB: ArtifactActor = { tenantId: tenantB, userId: ownerB, role: "owner" };
  const peA: PeMutationContext = {
    auth: { tenantId: tenantA, userId: ownerA, employeeId: ownerA, role: "owner" },
    provenance: { sourceSystem: "test:p3-artifacts", createdBy: ownerA },
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = SUPER_URL;
    await migrate(SUPER_URL);
    admin = new pg.Client({ connectionString: SUPER_URL });
    await admin.connect();
    await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app'");
    await admin.query("SET app.test_vertical_mode = 'explicit'");
    await admin.query(
      "INSERT INTO finnor_os.tenants(id,client_key,name) VALUES ($1,$2,'P3 Artifact A'),($3,$4,'P3 Artifact B')",
      [tenantA, `p3-artifact-a-${randomUUID()}`, tenantB, `p3-artifact-b-${randomUUID()}`],
    );
    await admin.query(
      `INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES
       ($1,$2,$3,'owner','active','P3 Owner A'),($4,$5,$6,'owner','active','P3 Owner B')`,
      [ownerA, tenantA, `p3-owner-a-${randomUUID()}@test.invalid`, ownerB, tenantB, `p3-owner-b-${randomUUID()}@test.invalid`],
    );
    await admin.query(
      "INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,'P3 Artifact Target','other')",
      [targetA, tenantA, `p3-artifact-target-${randomUUID()}`],
    );
    await admin.query(
      `INSERT INTO finnor_os.tenant_integrations(id,tenant_id,capability,binding,mode,credential_provider)
       VALUES ($1,$2,'documents','microsoft_graph','real','aws-iam-federated')`,
      [integrationId, tenantA],
    );
    await admin.query(
      `INSERT INTO finnor_os.integration_source_scopes(
         id,tenant_id,integration_id,provider,source_kind,provider_scope_type,provider_resource_id,
         scope_key,sync_strategy,recovery_strategy,required_permissions,effective_permissions,
         permission_verified_at,configuration,configured_by
       ) VALUES(
         $1,$2,$3,'microsoft_graph','sharepoint_drive','drive_subtree','drive-p3/root-p3',
         'drive:p3-artifacts','delta','EXACT_DELTA',ARRAY['Files.ReadWrite.Selected'],
         ARRAY['Files.ReadWrite.Selected'],now(),$4::jsonb,$5
       )`,
      [scopeId, tenantA, integrationId, JSON.stringify({ driveId: "drive-p3", rootItemId: "root-p3" }), ownerA],
    );
    process.env.DATABASE_URL = APP_URL;
    await closePool();
    await configureTenantVertical({ tenantId: tenantA, verticalKey: "private_equity", expectedVersion: 0, createdBy: ownerA, sourceSystem: "test:p3-artifacts" });
    await configureTenantVertical({ tenantId: tenantB, verticalKey: "private_equity", expectedVersion: 0, createdBy: ownerB, sourceSystem: "test:p3-artifacts" });
  }, 120_000);

  afterAll(async () => {
    await closePool();
    await admin?.end();
    process.env.DATABASE_URL = SUPER_URL;
  });

  it("freezes the offered bytes before an asynchronous ingest can observe a different workbook", async () => {
    const original = readFileSync(resolve(CORPUS, "lbo-style.xlsx"));
    const offered = Buffer.from(original);
    const pending = ingestArtifact(actorA, { title: "model.xlsx", bytes: offered, origin: "manual_upload" });
    offered.fill(0);
    const saved = await pending;
    const stored = await withTenant(tenantA, db => loadDocumentVersion(db, tenantA, saved.documentId, saved.version.id));
    expect(stored?.version.byte_sha256).toBe(sha256(original));
    expect(stored?.bytes.equals(original)).toBe(true);
  });

  it("rejects ambiguous coordinates, damaged streamed members and edits to signed packages", async () => {
    const { parseWorkbook } = await import("@finnor/spreadsheet-ir");
    const { readWorkbookLiteral } = await import("../../packages/artifacts/src/workbook-literal");
    const original = new OfficePackage(createBlankArtifactBytes("xlsx"));
    const sheet = "xl/worksheets/sheet1.xml";
    const source = (extra: string) => original.patch(new Map([[sheet, Buffer.from(original.text(sheet)
      .replace(/<sheetData>.*<\/sheetData>/, '<sheetData><row r="1"><c r="A1"><v>3200.000000000000000001</v></c>' +
        extra + '</row></sheetData>'))]]), [sheet]);
    const bytes = source("");
    const anchor = parseWorkbook(new OfficePackage(bytes)).nodes.find(n => n.id === "cell:1!A1")!;
    const pin = { digest: sha256(bytes), anchor: anchor.id, hash: anchor.hash, deadline: Date.now() + 5000 };
    const exact = await readWorkbookLiteral(bytes, pin);
    expect(exact.raw).toBe("3200.000000000000000001");
    expect(exact.raw).not.toBe(String(anchor.data.value));
    await expect(readWorkbookLiteral(bytes, { ...pin, digest: "0".repeat(64) })).rejects.toThrow("WORKBOOK_PIN_MISMATCH");
    await expect(readWorkbookLiteral(bytes, { ...pin, hash: "0".repeat(64) })).rejects.toThrow("WORKBOOK_ANCHOR_MISMATCH");
    expect(() => parseWorkbook(new OfficePackage(source('<c r="a1"><v>1</v></c>')))).toThrow("DUPLICATE_CELL_ADDRESS");
    const parts = new Map([...original.parts].map(([name, p]) => [name, p.bytes]));
    const opaque = Buffer.alloc(400_000);
    for (let i = 0; i < opaque.length; i++) opaque[i] = i % 251;
    parts.set("media/opaque.bin", opaque);
    parts.set("_xmlsignatures/sig.xml", Buffer.from("<Signature/>"));
    const signedBytes = writeZip(parts);
    const pkg = await OfficePackage.open(signedBytes, pin.deadline);
    expect(pkg.patch(new Map(), []).equals(signedBytes)).toBe(true);
    expect(() => pkg.patch(new Map([[sheet, Buffer.from("<sheet/>")]]), [sheet])).toThrow("SIGNED_PACKAGE_EDIT_UNSUPPORTED");
    const index = signedBytes.lastIndexOf("media/opaque.bin");
    signedBytes[index - 46 + 16] = signedBytes[index - 46 + 16]! ^ 1;
    const local = signedBytes.indexOf("media/opaque.bin");
    signedBytes[local - 30 + 14] = signedBytes[local - 30 + 14]! ^ 1;
    await expect(OfficePackage.open(signedBytes, pin.deadline)).rejects.toThrow("ZIP_CHECKSUM_MISMATCH");
    expect(() => pkg.patch(new Map(), [])).toThrow("PACKAGE_BYTES_CHANGED");
  });

  it("races signed Office saves with historical downloads and reads back the exact edits", async () => {
    const { browserHttpFixture } = await import("../../scripts/v2/browser-http-fixture.mjs");
    const signed = await browserHttpFixture(admin, tenantA, ownerA, ownerA);
    const pressure = process.env.FINNOR_OFFICE_PRESSURE === "1";
    const originals = ["lbo-style.xlsx", "investment-memo.docx", "feature-heavy.pptx"].map(title => {
      const bytes = readFileSync(resolve(CORPUS, title));
      if (!pressure) return { title, bytes };
      const parts = new Map([...new OfficePackage(bytes).parts].map(([k,p]) => [k, p.bytes]));
      const opaque = Buffer.alloc(2 * 1024 * 1024);
      for (let i = 0; i < opaque.length; i++) opaque[i] = i % 251;
      for (let n = 0; n < 8; n++) parts.set("custom/media" + n + ".bin", opaque);
      return { title, bytes: writeZip(parts) };
    });
    const samples: Array<{ at: number; rss: number; buffers: number }> = [];
    function sample() {
      const m = process.memoryUsage();
      samples.push({ at: Date.now(), rss: m.rss, buffers: m.arrayBuffers });
    }
    try {
      if (pressure) await wait(500);
      sample();
      const start = performance.now();
      const results = await Promise.allSettled(originals.map(async ({ title, bytes }) => {
        const source = await ingestArtifact(actorA, { title, bytes, origin: "manual_upload" });
        const path = "documents/" + source.documentId;
        const versionId = source.version.id;
        const download = async (id: string) => {
          const response = await signed.readResponse(path, { versionId: id });
          expect(response.status).toBe(200);
          expect(response.headers.get("cache-control")).toBe("private, no-store");
          return Buffer.from(await response.arrayBuffer());
        };
        const opened = await signed.readResponse(path + "/artifact/ir/" + versionId, { limit: "500" });
        expect(opened.status).toBe(200);
        const { nodes } = await opened.json() as { nodes: typeof source.ir.nodes };
        const workbook = title.endsWith(".xlsx");
        const kind = title.endsWith(".docx") ? "run" : "shape";
        const anchor = nodes.find(n => workbook ? n.id === "cell:2!D5" : n.kind === kind && n.data.editable && String(n.data.text).length > 3);
        if (!anchor) throw new Error("Expected Office anchor");
        const draft = await signed.request(path + "/artifact/drafts", { baseVersionId: versionId });
        expect(draft.status).toBe(201);
        const save = (amount: string) => signed.request(path + "/artifact/patches", {
          baseVersionId: versionId, draftKey: draft.body.draftKey, operations: [workbook
            ? { type: "set_number", sheetId: "2", address: "D5", value: amount, expectedHash: anchor.hash }
            : { type: "replace_text", anchor: anchor.id, text: amount, expectedHash: anchor.hash }],
        });
        sample();
        const [left, old1, right, old2] = await Promise.all([
          save("26.000000000000000001"), download(versionId), save("27.000000000000000002"), download(versionId),
        ]);
        expect([left, right].filter(r => r.status === 201)).toHaveLength(1);
        expect(old1.equals(bytes) && old2.equals(bytes)).toBe(true);
        const winner = left.status === 201 ? left : right;
        const amount = winner === left ? "26.000000000000000001" : "27.000000000000000002";
        const saved = await download(winner.body.version.id);
        expect(sha256(saved)).toBe(winner.body.version.byte_sha256);
        const out = process.env.FINNOR_P03_READBACK_DIR;
        if (out) {
          await writeFile(resolve(out, "old-" + title), old1);
          await writeFile(resolve(out, "edit-" + title), saved);
        }
        const pkg = new OfficePackage(saved);
        expect(pkg.text(anchor.part)).toContain(">" + amount + "<");
        for (const [part, hash] of Object.entries(source.ir.opaqueParts)) {
          expect(pkg.parts.get(part)?.hash).toBe(hash);
        }
        sample();
        const readbackMs = performance.now() - start;
        const first = await signed.readResponse(path + "/artifact/ir/" + winner.body.version.id, { id: anchor.id });
        expect(first.status).toBe(200);
        const reopen = await first.json();
        expect(reopen.semanticHash).toBe(winner.body.semanticHash);
        expect(reopen.nodes[0].id).toBe(anchor.id);
        if (workbook) expect(reopen.calculationStatus).toBe("stale");
        else expect(reopen.nodes[0].data.text).toBe(amount);
        return { title, conflict: winner === left ? right.status : left.status, readbackMs, throughFirstUseMs: performance.now() - start, input: bytes.length, output: saved.length };
      }));
      sample();
      if (process.env.FINNOR_OFFICE_MEASURE === "1") {
        console.log("OFFICE_RESULT " + JSON.stringify({ samples, requests: signed.observed.apiRequests.length,
          results: results.map(r => r.status === "fulfilled" ? r.value : { failed: true }) }));
      }
      for (const r of results) {
        if (r.status === "rejected") throw r.reason;
        expect(r.value.conflict).toBe(409);
      }
    } finally { await signed.close(); }
  }, 30_000);

  it("checks version identity, range and current rights on every historical stream", async () => {
    const { openVersionStream } = await import("../../packages/artifacts/src/version-stream");
    const pkg = new OfficePackage(createBlankArtifactBytes("xlsx"));
    const bytes = pkg.patch(new Map([["custom/opaque.bin", Buffer.from(Array.from({length: 6500}, () => randomUUID()).join(""))]]), ["custom/opaque.bin"]);
    expect(bytes.length).toBeGreaterThan(65_536);
    const saved = await ingestArtifact(actorA, { title: "sample.xlsx", bytes, origin: "manual_upload" });
    const abort = new AbortController();
    const request = { documentId: saved.documentId, versionId: saved.version.id, deadline: Date.now() + 20_000,
      byteBudget: bytes.length, signal: abort.signal };
    let allowed = true;
    const access = async () => allowed;
    await expect(openVersionStream(actorB, request, access)).resolves.toBeNull();
    await expect(openVersionStream(actorA, { ...request, byteBudget: bytes.length - 1 }, access)).rejects.toThrow("DOWNLOAD_BYTE_LIMIT");
    const open = async () => (await openVersionStream(actorA, request, access))!.body.getReader();
    const reader = await open();
    const first = await reader.read();
    expect(first.value?.byteLength).toBe(65_536);
    expect(Buffer.from(first.value!).equals(bytes.subarray(0,65_536))).toBe(true);
    allowed = false;
    await expect(reader.read()).rejects.toThrow("DOCUMENT_NOT_FOUND");
    await expect(open()).rejects.toThrow("DOCUMENT_NOT_FOUND");
    allowed = true;
    const cancelled = await open();
    await cancelled.read();
    await cancelled.cancel();
    expect((await cancelled.read()).done).toBe(true);
    const current = await openVersionStream(actorA, request, access);
    expect(current?.digest).toBe(sha256(bytes));
    expect(Buffer.from(await new Response(current!.body).arrayBuffer()).equals(bytes)).toBe(true);
    const stalled = openVersionStream(actorA, { ...request, deadline: Date.now() + 80 },
      async () => new Promise<boolean>(() => {}));
    await expect(stalled).rejects.toThrow("DOWNLOAD_EXPIRED");
    const transfer = (await openVersionStream(actorA, request, access))!;
    const sink = transfer.body.getReader();
    const prefix = Buffer.from((await sink.read()).value!);
    const cursor = transfer.pause();
    await expect(sink.read()).rejects.toThrow("DOWNLOAD_PAUSED");
    expect(cursor).toMatchObject({ offset: 65_536, prefix: sha256(prefix) });
    await expect(transfer.resume(actorB, cursor)).rejects.toThrow("DOWNLOAD_OWNER_MISMATCH");
    await expect(transfer.resume(actorA, { ...cursor, offset: 0 })).rejects.toThrow("DOWNLOAD_OWNER_MISMATCH");
    await expect(transfer.resume(actorA, { ...cursor, prefix: "0".repeat(64) })).rejects.toThrow("DOWNLOAD_OWNER_MISMATCH");
    const suffix = await transfer.resume(actorA, cursor);
    await expect(transfer.resume(actorA, cursor)).rejects.toThrow("DOWNLOAD_OWNER_MISMATCH");
    expect(Buffer.concat([prefix, Buffer.from(await new Response(suffix).arrayBuffer())]).equals(bytes)).toBe(true);
    const revoked = (await openVersionStream(actorA, request, access))!;
    await revoked.body.getReader().read();
    const ticket = revoked.pause();
    allowed = false;
    await expect(revoked.resume(actorA, ticket)).rejects.toThrow("DOCUMENT_NOT_FOUND");
    allowed = true;
    await expect(revoked.resume(actorA, ticket)).rejects.toThrow("DOWNLOAD_OWNER_MISMATCH");
    const interrupted = await open();
    await interrupted.read();
    abort.abort(new Error("request interrupted"));
    await expect(interrupted.read()).rejects.toThrow("request interrupted");
  });

  it("recovers interrupted Office uploads concurrently and reopens identical originals", async () => {
    const { beginDocumentUpload } = await import("../../packages/artifacts/src/document-stream");
    const { openVersionStream } = await import("../../packages/artifacts/src/version-stream");
    const deadline = Date.now() + 20_000;
    await Promise.all((["xlsx", "docx", "pptx"] as const).map(async (kind, index) => {
      const title = ["lbo-style.xlsx", "investment-memo.docx", "feature-heavy.pptx"][index]!;
      const bytes = readFileSync(resolve(CORPUS, title));
      const base = await createBlankArtifact(actorA, { kind, title });
      const documentId = base.documentId;
      const transfer = beginDocumentUpload(actorA, {
        documentId, expectedHead: base.version.id, title, workId: randomUUID(), attempt: randomUUID(),
        rightsRevision: 2, deadline, size: bytes.length, sha256: sha256(bytes), ioBudget: bytes.length * 2 + 512,
      }, async (actor, cut) => actor.userId === ownerA && cut.documentId === documentId);
      const pause = await transfer.receive(actorA, transfer.initial, (async function* () {
        yield bytes.subarray(0, 512);
        throw new Error("disconnect");
      })());
      expect(pause).toMatchObject({ interrupted: true, offset: 512 });
      const end = await transfer.receive(actorA, pause, (async function* () {
        for (let offset = 512; offset < bytes.length; offset += 65536) yield bytes.subarray(offset, offset + 65536);
      })());
      const saved = await transfer.publish(actorA, end);
      expect(transfer.stats()).toMatchObject({ retainedBytes: 0, closed: true, resumes: 1, read: bytes.length + 512, written: bytes.length });
      const download = await openVersionStream(actorA, { documentId, versionId: saved.version.id, deadline,
        signal: new AbortController().signal, byteBudget: bytes.length }, async (actor, id) => actor.userId === ownerA && id === documentId);
      const reopened = Buffer.from(await new Response(download!.body).arrayBuffer());
      expect(reopened.equals(bytes)).toBe(true);
    }));
  }, 25_000);

  it("resumes private upload once at the verified offset and rolls back loss of authority", async () => {
    const { beginDocumentUpload } = await import("../../packages/artifacts/src/document-stream");
    const base = await ingestArtifact(actorA, { title: "model.xlsx", origin: "manual_upload", bytes: createBlankArtifactBytes("xlsx") });
    const bytes = readFileSync(resolve(CORPUS, "lbo-style.xlsx"));
    const scope = { documentId: base.documentId, expectedHead: base.version.id, title: "model.xlsx",
      workId: randomUUID(), attempt: randomUUID(), rightsRevision: 2, deadline: Date.now() + 20_000,
      size: bytes.length, sha256: sha256(bytes), ioBudget: bytes.length * 2 + 500 };
    const full = async function* () { yield bytes; };
    const partial = async function* () { yield bytes.subarray(0,500); throw new Error("connection reset"); };
    const interrupted = beginDocumentUpload(actorA, scope, async () => true);
    const start = interrupted.initial;
    const next = await interrupted.receive(actorA, start, partial());
    expect(next).toMatchObject({ offset: 500, interrupted: true, prefix: sha256(bytes.subarray(0,500)) });
    await expect(interrupted.receive(actorB, next, full())).rejects.toThrow("UPLOAD_OWNER_MISMATCH");
    await expect(interrupted.receive(actorA, start, full())).rejects.toThrow("UPLOAD_OWNER_MISMATCH");
    await expect(interrupted.receive(actorA, { ...next, offset: 0 }, full())).rejects.toThrow("UPLOAD_OWNER_MISMATCH");
    const denied = beginDocumentUpload(actorA, scope, async (_, __, db) => !db);
    const held = await denied.receive(actorA, denied.initial, full());
    await expect(denied.publish(actorA, held)).rejects.toThrow("UPLOAD_DENIED");
    expect(denied.stats()).toMatchObject({ retainedBytes: 0, denied: 1 });
    const before = await getArtifact(actorA, base.documentId);
    expect(before.versions).toHaveLength(1);
    const last = await interrupted.receive(actorA, next, (async function* () { yield bytes.subarray(500); })());
    const done = await interrupted.publish(actorA, last);
    expect(done.version).toMatchObject({ byte_sha256: sha256(bytes), parent_version_id: base.version.id });
    expect(interrupted.stats()).toEqual({ read: bytes.length + 500, written: bytes.length, denied: 3, resumes: 1,
      interruptions: 1, closed: true, retainedBytes: 0 });
    await expect(interrupted.publish(actorA, last)).rejects.toThrow("UPLOAD_CLOSED");
    const stalled = beginDocumentUpload(actorA, { ...scope, deadline: Date.now() + 100 }, async () => true);
    const never = (async function* () { yield bytes.subarray(0, 10); await new Promise(() => {}); })();
    await expect(stalled.receive(actorA, stalled.initial, never)).rejects.toThrow("UPLOAD_EXPIRED");
    expect(stalled.stats()).toMatchObject({ closed: true, written: 10, retainedBytes: 0 });
    for (const fault of ["digest", "budget", "expiry"] as const) {
      const stage = beginDocumentUpload(actorA, { ...scope, attempt: randomUUID(),
        deadline: fault === "expiry" ? Date.now() + 80 : scope.deadline,
        ioBudget: fault === "budget" ? 2 * bytes.length : scope.ioBudget,
        sha256: fault === "digest" ? "0".repeat(64) : scope.sha256 }, async () => true);
      const cursor = await stage.receive(actorA, stage.initial, partial());
      if (fault === "expiry") {
        await wait(100);
        await expect(stage.receive(actorA, cursor, full())).rejects.toThrow("UPLOAD_EXPIRED");
      } else {
        const end = await stage.receive(actorA, cursor, (async function* () { yield bytes.subarray(500); })());
        await expect(stage.publish(actorA, end)).rejects.toThrow(fault === "digest" ? "UPLOAD_DIGEST_MISMATCH" : "UPLOAD_IO_LIMIT");
      }
      expect(stage.stats()).toMatchObject({ closed: true, retainedBytes: 0 });
    }
  });

  it("publishes a single exact value to three linked drafts or rolls back all heads and citations", async () => {
    const { editLinkedOfficeDrafts } = await import("@finnor/artifacts");
    async function target(title: string, kind: string) {
      const source = await ingestArtifact(actorA, { title, bytes: readFileSync(resolve(CORPUS, title)), origin: "manual_upload" });
      const node = source.ir.nodes.find(n => kind === "cell" ? n.id === "cell:2!D5" :
        n.kind === kind && n.data.editable && String(n.data.text).length > 3)!;
      const draft = await createDraft(actorA, source.documentId, source.version.id);
      return { documentId: source.documentId, draftKey: draft.draftKey, baseVersionId: source.version.id,
        anchor: node.id, expectedHash: node.hash };
    }
    const workbook = { ...await target("lbo-style.xlsx","cell"), sheetId: "2", address: "D5" };
    const memo = await target("investment-memo.docx","run");
    const deck = await target("feature-heavy.pptx","shape");
    const edit = { workbook, memo, deck, amount: "21.5000000000000000001", deadline: Date.now() + 20_000 };
    const eligible = async () => true;
    await expect(editLinkedOfficeDrafts(actorA, { ...edit, deck: { ...deck, expectedHash: "0".repeat(64) } }, eligible))
      .rejects.toThrow("STALE_ANCHOR");
    for (const target of [workbook, memo, deck]) expect((await getArtifact(actorA, target.documentId)).versions).toHaveLength(1);
    const result = await editLinkedOfficeDrafts(actorA, edit, eligible);
    const links = await admin.query("SELECT version_id,anchor_id,anchor_hash,target_anchor FROM finnor_os.artifact_bindings WHERE tenant_id=$1 AND target_id=$2 AND target_kind='document_version'", [tenantA, result.cell.versionId]);
    expect(links.rows).toHaveLength(2);
    for (const saved of [result.deck, result.memo]) {
      expect(links.rows).toContainEqual({ version_id: saved.versionId, anchor_id: saved.anchor, anchor_hash: saved.hash, target_anchor: workbook.anchor });
      expect((await getArtifact(actorA, saved.documentId, saved.versionId)).ir.nodes.find(n => n.id === saved.anchor)?.data.text).toBe(edit.amount);
    }
    expect((await getArtifact(actorA, workbook.documentId)).version.id).toBe(workbook.baseVersionId);
  });

  it.each(["comparable", "unequal"])("delivers a private retention challenge from a signed review and retracts dependent drafts on source loss (%s)", async (window) => {
    const { browserHttpFixture } = await import("../../scripts/v2/browser-http-fixture.mjs");
    const role = randomUUID(), peer = randomUUID();
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES($1,$2,$3,'owner','active','Other analyst')",
      [peer, tenantA, peer + "@test.invalid"]);
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Service diligence')", [role,tenantA,randomUUID()]);
    await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,'{\"kind\":\"tenant\"}')", [tenantA,ownerA,role]);
    await admin.query("INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required) VALUES($1,$2,'*','*','allow','high',false)",[tenantA,role]);
    const signed = await browserHttpFixture(admin, tenantA, ownerA, peer);
    const serviceCompany = randomUUID();
    await admin.query(
      "INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,'Service Company','other')",
      [serviceCompany, tenantA, "service-" + serviceCompany]);
    const root = { entityType: "external_organization", entityId: serviceCompany } as const;
    const table = async (name: string, header: string, rows: string[][]) => {
      const blank = new OfficePackage(createBlankArtifactBytes("xlsx"));
      const sheet = "xl/worksheets/sheet1.xml";
      const body = [header.split(" "), ...rows].map((fields,i) => '<row r="' + (i+1) + '">' +
        fields.map((v,j) => '<c r="' + String.fromCharCode(65+j) + (i+1) +
          (i && header.split(" ")[j]?.endsWith("Minor") ? '"><v>' + v + '</v></c>'
            : '" t="inlineStr"><is><t>' + v + '</t></is></c>')).join("") + '</row>').join("");
      const bytes = blank.patch(new Map([
        [blank.mainPart, Buffer.from(blank.text(blank.mainPart).replace('name="Sheet1"', 'name="' + name + '"'))],
        [sheet, Buffer.from('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + body + '</sheetData></worksheet>')],
      ]), [blank.mainPart,sheet]);
      const input = await ingestArtifact(actorA, { bytes, origin: "manual_upload", title: name + ".xlsx" });
      const cell = input.ir.nodes.find(n => n.id === "cell:1!A1")!;
      await bindArtifact(actorA, input.documentId, { versionId: input.version.id, anchorId: cell.id, anchorHash: cell.hash,
        targetKind: "canonical_entity", targetId: serviceCompany, targetEntityType: root.entityType });
      return input.documentId;
    };
    const review = async () => {
      const response = await signed.request("actions", {
        instruction: "Find financial discrepancies in this company's documents.",
        channel: "text", idempotencyKey: randomUUID(), activeContext: {
          version: 1, capturedAt: new Date().toISOString(), source: "text", selectedEntities: [], excludedEntities: [],
          businessRoot: root, surface: { id: "world", route: "/centropy", spatialState: "detail" }, filters: [],
        },
      });
      expect(response.status).toBe(201);
      return response.body.workId as string;
    };
    const create = (workId: string) => signed.request("artifacts", { kind: "retention", workId });
    const download = async (id: string, versionId: string, name: string) => {
      const response = await signed.readResponse("documents/" + id, { versionId });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const bytes = Buffer.from(await response.arrayBuffer());
      const receipt = await signed.readResponse("documents/" + id, {versionId, view:"version-access"});
      expect(await receipt.json()).toEqual({documentId:id, versionId, sha256:sha256(bytes)});
      if (process.env.FINNOR_P03_READBACK_DIR) await writeFile(resolve(process.env.FINNOR_P03_READBACK_DIR, name + ".xlsx"), bytes);
      return new OfficePackage(bytes).text("xl/worksheets/sheet1.xml");
    };
    try {
      const years = [["2023-01-01","2023-12-31"], ["2024-01-01","2024-12-31"]];
      const ids = Array.from({ length: 1000 }, (_,i) => ["A" + i%100,"C" + i%100]);
      const service = "account contract site invoice from through netMinor routeCostMinor";
      if (window === "unequal") {
        const month = ["2024-01-01", "2024-01-31"];
        await table("Opening", service, [["A","C","site","annual",...years[0]!,"120000","60000"]]);
        await table("Current", service + " origin", [["A","C","site","monthly",...month,"10000","5000","existing"]]);
        await table("Ledger", "entityId currency from through netMinor", [
          [serviceCompany,"USD",...years[0]!,"120000"], [serviceCompany,"USD",...month,"10000"],
        ]);
        const response = await create(await review());
        expect(response.status, JSON.stringify(response.body)).toBe(201);
        expect(response.body).toMatchObject({ comparablePeriods:false, contribution:null, priorContribution:null,
          billing: { opening:{variance:"0"}, current:{variance:"0"} } });
        const xml = await download(response.body.documentId, response.body.versionId, "unequal-windows");
        expect(xml).toContain("Incomparable service periods");
        expect(xml).not.toMatch(/D7-H7|lower fixed price|contribution fell/i);
        return;
      }
      await table("Opening", service, ids.map((id,i) => [...id, "S"+i, "I"+i, ...years[0]!, "1000000","700000"]));
      const loadCurrent = (cost:string) => table("Current", service + " origin", ids.map((id,i) =>
        [...id, (i<760?"S":"X")+i, "J"+i, ...years[1]!, i<20 || i>=990 ? "2000000":"1000000",cost,i<760?"existing":"unknown"]));
      const current = await loadCurrent("900000");
      await table("Renewals", "account contract renewed", ids.slice(0,100).map((id,i) => [...id, i<93?"yes":"no"]));
      await table("Ledger","entityId currency from through netMinor",years.map((period,i) =>
        [serviceCompany,"USD",...period,i?"1030000000":"1000000000"]));
      await table("Terms","entityId currency enterpriseMinor debtMinor cashMinor feesMinor contingentMinor",
        [[serviceCompany,"USD","4000000000","1000000000","200000000","50000000","500000000"]]);
      const first = await review();
      const before = await create(first);
      expect(before.status, JSON.stringify(before.body)).toBe(201);
      expect(before.body).toMatchObject({ renewed: 93, direct: 760, remapped: 0, unresolved: 240, contribution: "96000000" });
      expect(await download(before.body.documentId,before.body.versionId,"signed-opening")).toContain("240");
      expect(before.body.question).toContain("240 untraced");
      const media = ["memo","meeting","seller","deck"];
      const initialCopies: {documentId:string;versionId:string}[] = [];
      for (const medium of media) {
        const copy = await signed.request("artifacts",{kind:"retention",workId:first,medium});
        expect(copy.status).toBe(201);
        const {documentId,versionId} = copy.body;
        initialCopies.push({documentId,versionId});
        const download = await signed.readResponse("documents/"+documentId,{versionId});
        expect(download.status).toBe(200);
        const xml = new OfficePackage(Buffer.from(await download.arrayBuffer()))
          .text(medium==="deck"?"ppt/slides/slide1.xml":"word/document.xml");
        if (medium !== "seller") expect(xml).toContain("240 remain unresolved");
      }
      const crosswalk = await table("Crosswalk","before after effective",ids.slice(760,910).map((_,i) =>
        ["S"+(760+i),"X"+(760+i),"2024-01-01"]));
      expect((await create(first)).status).toBe(404);
      expect((await signed.readResponse("documents/"+before.body.documentId,{versionId:before.body.versionId})).status).toBe(404);
      for (const item of initialCopies)
        expect((await signed.readResponse("documents/"+item.documentId,{versionId:item.versionId})).status).toBe(404);
      const second = await review();
      const after = await create(second);
      expect(after.status, JSON.stringify(after.body)).toBe(201);
      expect(after.body).toMatchObject({ renewed: 93, direct: 760, remapped: 150, unresolved: 90, comparableNet: "780000000",
        contribution: before.body.contribution, priorContribution: "228000000", executable: false });
      const { documentId, versionId } = after.body;
      const path = "documents/" + documentId;
      expect((await create(second)).body).toMatchObject({documentId,versionId});
      expect((await signed.request("artifacts",{kind:"retention",workId:second,recipientId:peer})).status).toBe(400);
      expect((await signed.readResponse(path,{versionId},"other")).status).toBe(404);
      expect((await signed.request(path+"/artifact/bindings",{})).status).toBe(403);
      const original = await download(documentId,versionId,"signed-corrected");
      expect(original).toContain("90 untraced");
      expect(original).toContain("Opening:912");
      expect(original).toContain("Crosswalk:2");
      expect(original).toContain("No service row; check coverage");
      expect(original).toContain('location="Retention!A' + after.body.schedule + '"');
      expect(original).toContain("Deferred: max paid");
      const citation = await signed.readResponse(path+"/artifact",{versionId,view:"citation",anchorId:"cell:1!D15"});
      expect(await citation.json()).toMatchObject({documentId,versionId,byteSha256:after.body.sha256,node:{data:{value:"S910"}}});
      expect(after.body.valuation).toContain("fell");
      expect((await signed.read(path)).status).toBe(404);
      const companions: {documentId:string;versionId:string}[] = [];
      for (const medium of media) {
        const result = await signed.request("artifacts",{kind:"retention",workId:second,medium});
        expect(result.status,JSON.stringify(result.body)).toBe(201);
        expect(result.body.dependencyDigest).toBe(after.body.dependencyDigest);
        const {documentId:id,versionId:version,sha256:hash} = result.body;
        companions.push({documentId:id,versionId:version});
        const opened = await signed.readResponse("documents/"+id,{versionId:version});
        expect(opened.status).toBe(200);
        const bytes = Buffer.from(await opened.arrayBuffer());
        expect(sha256(bytes)).toBe(hash);
        const xml = new OfficePackage(bytes).text(medium==="deck"?"ppt/slides/slide1.xml":"word/document.xml");
        if (medium === "seller") {
          expect(xml).toContain("finance director");
          expect(xml).not.toMatch(/4000000000|4,000,000,000|40,000,000|at risk|Cut |contribution/i);
        } else {
          expect(xml).toContain("90 remain unresolved");
          expect(xml).toContain(after.body.dependencyDigest);
        }
        if (process.env.FINNOR_P03_READBACK_DIR) await writeFile(resolve(process.env.FINNOR_P03_READBACK_DIR,
          "signed-"+medium+(medium==="deck"?".pptx":".docx")),bytes);
      }
      expect(original).toContain("150");
      expect(original).toContain("D7-H7");
      const draft = await signed.request(path+"/artifact/drafts",{baseVersionId:versionId});
      expect(draft.status).toBe(201);
      const ir = await signed.readResponse(path+"/artifact/ir/"+versionId,{id:"cell:1!O15"});
      const [note] = (await ir.json()).nodes;
      const patch = {draftKey:draft.body.draftKey, baseVersionId:versionId, operations:[
        {type:"set_value",sheetId:"1",address:"O15",expectedHash:note.hash,value:"Request invoice and dispatch confirmation"},
      ]};
      const save = () => signed.request(path+"/artifact/patches",patch);
      const fault = "halt_save_" + randomUUID().replaceAll("-","");
      await admin.query(`CREATE FUNCTION finnor_os.${fault}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'interrupted before commit'; END; $$`);
      await admin.query(`CREATE TRIGGER ${fault} AFTER UPDATE ON finnor_os.document_version_heads
        FOR EACH ROW WHEN (NEW.document_id='${documentId}' AND NEW.kind='draft') EXECUTE FUNCTION finnor_os.${fault}()`);
      try {
        expect((await save()).status).toBe(500);
        const state = await admin.query("SELECT id FROM finnor_os.document_versions WHERE tenant_id=$1 AND document_id=$2",[tenantA,documentId]);
        expect(state.rows).toEqual([{id:versionId}]);
      } finally {
        await admin.query(`DROP TRIGGER ${fault} ON finnor_os.document_version_heads`);
        await admin.query(`DROP FUNCTION finnor_os.${fault}()`);
      }
      const accepted = await save();
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
      const replay = await save();
      expect(replay.body).toMatchObject({replayed:true,versionId:accepted.body.version.id});
      const edited = await download(documentId,replay.body.versionId,"signed-edited");
      expect(edited).toContain(patch.operations[0]!.value);
      expect(edited).toContain("D7-H7");
      expect(await download(documentId,versionId,"signed-history")).toBe(original);
      await admin.query("UPDATE finnor_os.documents SET archived_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[tenantA,crosswalk]);
      expect((await signed.readResponse(path,{versionId:replay.body.versionId})).status).toBe(404);
      expect((await signed.readResponse(path,{versionId})).status).toBe(404);
      expect((await signed.readResponse(path+"/artifact",{versionId,view:"citation",anchorId:"cell:1!D15"})).status).toBe(404);
      expect((await signed.readResponse(path+"/artifact/ir/"+versionId,{id:"cell:1!O15"})).status).toBe(404);
      expect((await save()).status).toBe(404);
      expect((await create(second)).status).toBe(404);
      for (const item of companions)
        expect((await signed.readResponse("documents/"+item.documentId,{versionId:item.versionId})).status).toBe(404);
      await admin.query("UPDATE finnor_os.documents SET archived_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[tenantA,current]);
      await loadCurrent("600000");
      const cheaper = await create(await review());
      expect(cheaper.body).toMatchObject({direct:760,remapped:0,unresolved:240,contribution:"324000000"});
      expect(cheaper.body.valuation).toContain("did not fall");
      expect(await download(cheaper.body.documentId,cheaper.body.versionId,"signed-cheaper")).toContain("did not fall");
      expect((await signed.request("artifacts",{kind:"xlsx",title:"Separate analysis.xlsx"})).status).toBe(201);
      if (process.env.FINNOR_OFFICE_MEASURE) console.log("RETENTION_RECEIPTS",JSON.stringify(signed.observed.apiRequests));
    } finally {
      await signed.close();
      await admin.query("UPDATE finnor_os.employee_role_assignments SET active=false WHERE tenant_id=$1 AND role_id=$2", [tenantA,role]);
    }
  }, 100_000);

  it("reconciles service identities without moving price or economics and reopens a native retention edit", async () => {
    const { prepareRetentionWorkpaper, assertRetentionCurrent } = await import("../../packages/private-equity/src/financial-evidence");
    type Cut = Parameters<typeof prepareRetentionWorkpaper>[0];
    const before = { from: "2023-01-01", through: "2023-12-31" };
    const after = { from: "2024-01-01", through: "2024-12-31" };
    const sites = Array.from({ length: 1000 }, (_, i) => ({
      account: "A" + (i % 100), contract: "C" + (i % 100), site: "S" + i, invoice: "I" + i,
      ...before, source: "opening", row: i + 2, net: "1000000", routeCost: "700000",
    }));
    const cut: Cut = {
      tenantId: tenantA, principalId: ownerA, workId: randomUUID(), inputId: randomUUID(),
      recipientId: randomUUID(), rightsRevision: 3, expires: Date.now() + 60_000, entityId: randomUUID(), currency: "USD",
      sources: ["opening", "current", "renewals", "ledger"].map(key => ({
        key, sheet: key, documentId: randomUUID(), versionId: randomUUID(), sha256: sha256(Buffer.from(key)),
        columns: "A:I", knownAt: "2025-01-01T00:00:00Z",
      })),
      opening: { ...before, rows: sites, ledger: { source: "ledger", row: 2, net: "1000000000" } },
      current: { ...after, ledger: { source: "ledger", row: 3, net: "1030000000" },
        rows: sites.map((r, i) => ({ ...r, ...after, source: "current", invoice: "J" + i,
          site: i < 760 ? r.site : "X" + i, net: i < 20 || i >= 990 ? "2000000" : "1000000",
          routeCost: "900000", origin: i < 760 ? "existing" : "unknown" })) },
      renewals: sites.slice(0, 100).map((r, i) => ({ account: r.account, contract: r.contract, source: "renewals",
        row: i + 2, renewed: i < 93 })), mappings: [],
    };
    const single: Cut = { ...cut, renewals: [],
      opening: { ...cut.opening, rows:[sites[0]!], ledger:{ ...cut.opening.ledger, net:"1000000" } },
      current: { ...cut.current, rows:[cut.current.rows[0]!], ledger:{ ...cut.current.ledger, net:"2000000" } } };
    const current = single.current.rows[0]!;
    const paper = (rows: Cut["current"]["rows"]) => prepareRetentionWorkpaper({ ...single, current:{...single.current, rows} });
    for (const origin of ["unknown","acquired","new"] as const)
      expect(paper([{...current,origin}])).toMatchObject({direct:0, unresolved:1, contribution:null});
    const first = { ...current, through:"2024-06-30", net:"1200000", routeCost:"500000" };
    const second = { ...current, from:"2024-07-01", row:3, invoice:"next", net:"800000", routeCost:"400000" };
    const whole = paper([second,first]);
    expect(whole).toMatchObject({direct:1, comparableNet:"2000000", contribution:"1100000", headline:"Matched contribution rose"});
    expect(new OfficePackage(whole.bytes).text("xl/worksheets/sheet1.xml")).toContain("next");
    for (const changed of [{from:"2024-06-30"},{from:"2024-07-02"},{contract:"another"},{origin:"unknown" as const}])
      expect(paper([first,{...second,...changed}])).toMatchObject({direct:0, contribution:null});
    const winter = { from:"2023-01-01", through:"2023-01-31" };
    const summer = { from:"2024-07-01", through:"2024-07-31" };
    expect(prepareRetentionWorkpaper({ ...single,
      opening:{ ...single.opening, ...winter, rows:[{...sites[0]!,...winter}] },
      current:{ ...single.current, ...summer, rows:[{...current,...summer}] },
    })).toMatchObject({ comparablePeriods:false, contribution:null });
    const original = prepareRetentionWorkpaper(cut);
    expect(original).toMatchObject({ accounts: 100, renewed: 93, direct: 760, remapped: 0, unresolved: 240,
      comparableNet: "780000000", contribution: "96000000", priorContribution: "228000000", executable: false,
      billing: { opening: { variance: "0" }, current: { variance: "0" } } });
    const revised = structuredClone(cut);
    revised.sources.push({ ...cut.sources[0]!, key: "crosswalk", sheet: "Changes", documentId: randomUUID(),
      versionId: randomUUID(), sha256: sha256(Buffer.from("dispatch")) });
    revised.mappings = sites.slice(760, 910).map((r, i) => ({ before: r.site, after: "X" + (760 + i),
      effective: after.from, source: "crosswalk", row: i + 2 }));
    expect(() => assertRetentionCurrent(original, revised, cut.recipientId)).toThrow("RETENTION_RECHECK_REQUIRED");
    const next = prepareRetentionWorkpaper(revised);
    expect(next).toMatchObject({ direct: 760, remapped: 150, unresolved: 90, comparableNet: original.comparableNet,
      contribution: original.contribution, valuation: original.valuation });
    expect(next.dependencyDigest).not.toBe(original.dependencyDigest);
    expect(() => assertRetentionCurrent(next, revised, ownerA)).toThrow("RETENTION_RECHECK_REQUIRED");
    const disputed = structuredClone(revised);
    disputed.mappings[0]!.after = disputed.mappings[1]!.after;
    disputed.mappings[2]!.effective = before.through;
    disputed.current.rows[763]!.origin = "acquired";
    disputed.current.rows[764]!.through = "2024-04-30";
    disputed.current.rows[1]!.routeCost = null;
    expect(prepareRetentionWorkpaper(disputed)).toMatchObject({ remapped: 145, unresolved: 95, contribution: null });
    disputed.mappings[0]!.row = disputed.mappings[1]!.row;
    expect(() => prepareRetentionWorkpaper(disputed)).toThrow("RETENTION_DUPLICATE_LOCATION");
    const credit = structuredClone(revised);
    credit.current.rows[999]!.origin = "new";
    credit.current.rows[999]!.net = "-100";
    expect(prepareRetentionWorkpaper(credit)).toMatchObject({
      billing: { current: { variance: "-2000100" } }, comparableNet: original.comparableNet,
    });
    expect(() => assertRetentionCurrent({ ...next, bytes: original.bytes }, revised, cut.recipientId)).toThrow("RETENTION_RECHECK_REQUIRED");
    assertRetentionCurrent(next, revised, cut.recipientId);
    const saved = await ingestArtifact(actorA, { title: "Retention.xlsx", bytes: next.bytes, origin: "manual_upload" });
    const note = saved.ir.nodes.find(n => n.id === "cell:1!O15")!;
    const draft = await createDraft(actorA, saved.documentId, saved.version.id);
    const edit = await applyArtifactPatch(actorA, saved.documentId, { draftKey: draft.draftKey, baseVersionId: saved.version.id,
      operations: [{ type: "set_value", sheetId: "1", address: "O15", expectedHash: note.hash, value: "Confirm dispatch" }] });
    if (edit.replayed) throw new Error("unexpected replay");
    const load = (version: string) => withTenant(tenantA, db => loadDocumentVersion(db, tenantA, saved.documentId, version));
    expect((await load(saved.version.id))!.bytes.equals(next.bytes)).toBe(true);
    const edited = (await load(edit.version.id))!.bytes;
    const out = process.env.FINNOR_P03_READBACK_DIR;
    if (out) {
      await writeFile(resolve(out, "original.xlsx"), original.bytes);
      await writeFile(resolve(out, "corrected.xlsx"), next.bytes);
      await writeFile(resolve(out, "edited.xlsx"), edited);
    }
    const sheet = new OfficePackage(edited).text("xl/worksheets/sheet1.xml");
    expect(sheet).toContain("Confirm dispatch");
    expect(sheet).toContain("<f>SUM(L15:L1014)</f>");
    expect(sheet).toContain("<f>B7-SUM(M15:M1014)</f>");
    expect(sheet).toContain("<f>D7-H7</f>");
    expect(sheet).toContain(next.dependencyDigest);
    expect(new OfficePackage(edited).text("xl/styles.xml")).toEqual(new OfficePackage(next.bytes).text("xl/styles.xml"));
  }, 90_000);

  it("publishes exact Office bytes only for the signed current Work input and document head", async () => {
    const { browserHttpFixture } = await import("../../scripts/v2/browser-http-fixture.mjs");
    const role = randomUUID();
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'File review')", [role,tenantA,randomUUID()]);
    await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,'{\"kind\":\"tenant\"}')", [tenantA,ownerA,role]);
    await admin.query("INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required) VALUES($1,$2,'*','*','allow','high',false)",[tenantA,role]);
    const peer = randomUUID();
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES($1,$2,$3,'owner','active','Other analyst')",
      [peer, tenantA, peer + "@test.invalid"]);
    const signed = await browserHttpFixture(admin, tenantA, ownerA, peer);
    try {
      const intake = await signed.request("actions", {
        instruction: "Find financial discrepancies in this company's documents.", channel: "text", idempotencyKey: randomUUID(),
        activeContext: { version: 1, capturedAt: new Date().toISOString(), source: "text", selectedEntities: [], excludedEntities: [],
          businessRoot: { entityType: "external_organization", entityId: targetA },
          surface: { id: "world", route: "/centropy", spatialState: "detail" }, filters: [] },
      });
      expect(intake.status, JSON.stringify(intake.body)).toBe(201);
      const workId = intake.body.workId;
      const inputId = intake.body.workInputId;
      expect(inputId).toBeTypeOf("string");
      const creation = await signed.request("artifacts", { kind: "xlsx", title: "Diligence.xlsx" });
      expect(creation.status).toBe(201);
      const blank = creation.body;
      const bytes = readFileSync(resolve(CORPUS, "lbo-style.xlsx"));
      const path = "documents/" + blank.documentId + "/artifact/upload";
      const pins = { workId, inputId, expectedHead: blank.version.id, sha256: sha256(bytes) };
      expect((await signed.upload(path, pins, bytes, "anonymous")).status).toBe(401);
      expect([403, 404]).toContain((await signed.upload(path, pins, bytes, "other")).status);
      expect((await signed.upload(path, { ...pins, inputId: randomUUID() }, bytes)).status).toBe(403);
      expect((await signed.upload(path, { ...pins, sha256: "0".repeat(64) }, bytes)).status).toBe(409);
      const response = await signed.upload(path, pins, bytes);
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(201);
      expect(result).toMatchObject({ workId, inputId, documentId: blank.documentId, version: { byte_sha256: pins.sha256 } });
      expect((await signed.upload(path, pins, bytes)).status).toBe(409);
      const download = await signed.readResponse("documents/" + blank.documentId, { versionId: result.version.id });
      expect(download.status).toBe(200);
      expect(Buffer.from(await download.arrayBuffer()).equals(bytes)).toBe(true);
    } finally {
      await signed.close();
      await admin.query("DELETE FROM finnor_os.employee_role_assignments WHERE tenant_id=$1 AND role_id=$2", [tenantA,role]);
    }
  }, 45_000);

  function registeredSheet(company: string) {
    const header = "entityId metricKey value periodStart periodEnd currencyCode frequency unit calendar consolidation instrument scale sign".split(" ");
    const cells = (row: number, fields: string[]) => '<row r="' + row + '">' + fields.map((v,i) => {
      const ref = String.fromCharCode(65+i) + row;
      return '<c r="' + ref + '"' + (i === 2 && row > 1 ? '><v>' + v + '</v>' : ' t="inlineStr"><is><t>' + v + '</t></is>') + '</c>';
    }).join("") + '</row>';
    const row = (n: number, metric: string, amount: string, scale = "1") => cells(n, [
      company, metric, amount, "2025-12-31", "2025-12-31", "USD", "instant", "currency",
      "GREGORIAN", "STANDALONE", "payables", scale, "AS_RECORDED",
    ]);
    const main = "xl/workbook.xml", sheet = "xl/worksheets/sheet1.xml";
    const blank = new OfficePackage(createBlankArtifactBytes("xlsx"));
    return { cells, header, row, main, sheet, blank };
  }

  // every valid source row remains addressable from the signed Work receipt.
  // Regression property
  it("preserves 321 financial rows and their source cells through ordinary intake", async () => {
    const { browserHttpFixture } = await import("../../scripts/v2/browser-http-fixture.mjs");
    const company = randomUUID(), role = randomUUID();
    await admin.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,'Large table','other')",
      [company, tenantA, randomUUID()]);
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Review')", [role,tenantA,randomUUID()]);
    await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,'{\"kind\":\"tenant\"}')", [tenantA,ownerA,role]);
    await admin.query("INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required) VALUES($1,$2,'*','*','allow','high',false)",[tenantA,role]);
    const signed = await browserHttpFixture(admin, tenantA, ownerA, ownerA);
    try {
      const root = { entityType: "external_organization", entityId: company } as const;
      const { cells, header, row, main, sheet, blank } = registeredSheet(company);
      const amounts = Array.from({ length: 321 }, (_, i) => i === 320 ? "99999" : "12");
      const rows = amounts.map((amount, i) => row(i + 2, "DueNow", amount)).join("");
      const bytes = blank.patch(new Map([
        [main, Buffer.from(blank.text(main).replace('name="Sheet1"', 'name="Financials"'))],
        [sheet, Buffer.from(blank.text(sheet).replace('ref="A1"', 'ref="A1:M322"').replace(/<sheetData>.*<\/sheetData>/,
          "<sheetData>" + cells(1,header) + rows + "</sheetData>"))],
      ]), [main,sheet]);
      const saved = await ingestArtifact(actorA, { bytes, origin: "manual_upload", title: "Financials.xlsx" });
      const anchor = saved.ir.nodes.find(n => n.id === "cell:1!C322")!;
      await bindArtifact(actorA, saved.documentId, { versionId: saved.version.id, anchorId: anchor.id, anchorHash: anchor.hash,
        targetKind: "canonical_entity", targetId: company, targetEntityType: root.entityType });
      const intake = await signed.request("actions", {
        instruction: "Identify conflicting financial figures across this company's documents. Show both values and their sources.",
        channel: "text", idempotencyKey: randomUUID(), activeContext: {
          version: 1, capturedAt: new Date().toISOString(), source: "text", selectedEntities: [], excludedEntities: [],
          businessRoot: root, surface: { id: "world", route: "/centropy", spatialState: "detail" }, filters: [],
        },
      });
      expect(intake.status, JSON.stringify(intake.body)).toBe(201);
      const date = "2025-12-31T00:00:00.000Z";
      const basis = { ...root, periodStart: date, periodEnd: date, unit: "currency", currencyCode: "USD", frequency: "instant",
        calendar: "GREGORIAN", consolidation: "STANDALONE", instrument: "payables", scale: "1", sign: "AS_RECORDED" };
      const response = await signed.readResponse("works/" + intake.body.workId, {
        view: "financial-evidence", metric: "DueNow", basis: JSON.stringify(basis),
      });
      expect(response.status).toBe(200);
      const { evidence } = await response.json();
      expect(evidence.facts).toHaveLength(amounts.length);
      expect(evidence.status).toBe("disputed");
      expect(evidence.executable).toBe(false);
      const byCell = new Map(evidence.facts.map((fact: { location: { cell: string }; value: string }) => [fact.location.cell, fact.value]));
      expect(amounts.map((_, index) => byCell.get("C" + (index + 2)))).toEqual(amounts);
      expect(evidence.facts.every((fact: { versionId: string }) => fact.versionId === saved.version.id)).toBe(true);
    } finally {
      await signed.close();
      await admin.query("UPDATE finnor_os.employee_role_assignments SET active=false WHERE tenant_id=$1 AND role_id=$2", [tenantA,role]);
    }
  }, 30_000);

  it("reopens the signed Work receipt and retracts a negative finding on an admitted amendment", async () => {
    const { browserHttpFixture } = await import("../../scripts/v2/browser-http-fixture.mjs");
    const { readWorkFinancialEvidence } = await import("../../packages/private-equity/src/document-financial-review");
    const { semanticHash } = await import("@finnor/ooxml");
    const { patchWorkbook } = await import("@finnor/spreadsheet-ir");
    const company = randomUUID(), role = randomUUID();
    await admin.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,'Test company','other')",
      [company, tenantA, randomUUID()]);
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Diligence review')", [role,tenantA,randomUUID()]);
    await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,'{\"kind\":\"tenant\"}')", [tenantA,ownerA,role]);
    await admin.query("INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required) VALUES($1,$2,'*','*','allow','high',false)",[tenantA,role]);
    const signed = await browserHttpFixture(admin, tenantA, ownerA, ownerA);
    try {
      const root = { entityType: "external_organization", entityId: company } as const;
      const { cells, header, row, main, sheet, blank } = registeredSheet(company);
      const v17 = blank.patch(new Map([
        [main, Buffer.from(blank.text(main).replace('name="Sheet1"', 'name="Financials"'))],
        [sheet, Buffer.from(blank.text(sheet).replace('ref="A1"', 'ref="A1:M3"').replace(/<sheetData>.*<\/sheetData>/,
          "<sheetData>" + cells(1,header) + row(2,"DueNow","0") + row(3,"Exception","1") + "</sheetData>"))],
      ]), [main,sheet]);
      const put = async (bytes: Buffer, parent?: { documentId: string; version: {id:string} }) => {
        const saved = await ingestArtifact(actorA, { bytes, origin: "manual_upload", title: "Financials.xlsx",
          documentId: parent?.documentId, parentVersionId: parent?.version.id, expectedHead: parent?.version.id });
        const anchor = saved.ir.nodes.find(n => n.id === "cell:1!C2")!;
        await bindArtifact(actorA, saved.documentId, { versionId: saved.version.id, anchorId: anchor.id, anchorHash: anchor.hash,
          targetKind: "canonical_entity", targetId: company, targetEntityType: root.entityType });
        return { ...saved, anchor };
      };
      const base = await put(v17);
      const ask = () => signed.request("actions", {
        instruction: "Identify conflicting financial figures across this company's documents. Show both values and their sources.",
        channel: "text", idempotencyKey: randomUUID(), activeContext: {
          version: 1, capturedAt: new Date().toISOString(), source: "text", selectedEntities: [], excludedEntities: [],
          businessRoot: root, surface: { id: "world", route: "/centropy", spatialState: "detail" }, filters: [],
        },
      });
      const intake = await ask();
      expect(intake.status, JSON.stringify(intake.body)).toBe(201);
      const workId = intake.body.workId;
      const original = await signed.read("works/" + workId);
      expect(original.body.work.documentReview).toMatchObject({ documentsReviewed: 1, coverage: "registered_sources" });
      const date = "2025-12-31T00:00:00.000Z";
      const basis = { ...root, periodStart: date, periodEnd: date, unit: "currency", currencyCode: "USD", frequency: "instant",
        calendar: "GREGORIAN", consolidation: "STANDALONE", instrument: "payables", scale: "1", sign: "AS_RECORDED" } as const;
      const deadline = Date.now() + 20_000;
      type Readers = NonNullable<Parameters<typeof readWorkFinancialEvidence>[3]>;
      const roster = (source: typeof base, numbers: number[], owner = "filing-register"): Readers => {
        const documents = [{ documentId: source.documentId, versionId: source.version.id, sha256: source.version.byte_sha256 }];
        return {
          authenticate: async s => ({ issuer: "custodian", scope: semanticHash(s), expires: deadline, documents }),
          enumerate: async s => ({ owner, scope: semanticHash(s), revision: source.version.id, asOf: Date.now(),
            expires: deadline, documents, complete: true, occurrences: numbers.map(n => "xlsx:" + source.version.id + ":" + n + ":value") }),
        };
      };
      const read = (metric: string, owners?: Readers) => readWorkFinancialEvidence(peA, workId, { metric, basis, deadline }, owners);
      expect((await read("Covenant")).status).toBe("missing");
      const signedFact = async (metric: string) => {
        const response = await signed.readResponse("works/" + workId, {
          view: "financial-evidence", metric, basis: JSON.stringify(basis),
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        return (await response.json()).evidence;
      };
      const initial = await signedFact("DueNow");
      expect(initial).toMatchObject({ status: "reported", reviewState: "as_reviewed",
        scope: { workId, principalId: ownerA, tenantId: tenantA, use: "diligence" },
        boundary: { complete: false }, executable: false, facts: [{ value: "0", versionId: base.version.id }] });
      const absent = await read("Covenant", roster(base, []));
      expect(absent).toMatchObject({ status: "absent_in_register", reviewState: "as_reviewed", executable: false });
      expect((await read("Exception", roster(base, [3], "custodian"))).singleOccurrence).toBe("unproven");
      expect((await read("Exception", roster(base, [3]))).singleOccurrence).toBe("supported");
      for (const owner of [" Custodian", "CUSTODIAN", ownerA.toUpperCase()]) {
        expect((await read("Exception", roster(base, [3], owner))).singleOccurrence).toBe("unproven");
      }
      const omitted = await read("Exception", roster(base, []));
      expect(omitted).toMatchObject({ authenticated: true, singleOccurrence: "unproven", boundary: { complete: false } });
      const old = await read("DueNow", roster(base, [2]));
      const session = { sessionId: randomUUID(), subject: randomUUID(), expiresAt: new Date(deadline).toISOString() };
      const shorter = deadline - 1000;
      await admin.query(`INSERT INTO finnor_os.auth_delivery_sessions
        (tenant_id,session_id,principal_id,subject,expires_at) VALUES($1,$2,$3,$4,$5)`,
        [tenantA, session.sessionId, ownerA, session.subject, new Date(shorter)]);
      const sessionRead = (owners?: Readers, authorityRevision = old.scope.rightsRevision) =>
        readWorkFinancialEvidence({ ...peA, auth: { ...peA.auth, deliverySession: session, authorityRevision } },
          workId, { metric: "DueNow", basis, deadline }, owners);
      expect((await sessionRead()).expires).toBe(shorter);
      await expect(sessionRead(undefined, old.scope.rightsRevision + 1)).rejects.toThrow();
      const revoking = roster(base, [2]);
      const beforeSignout = revoking.enumerate;
      revoking.enumerate = async scope => {
        await admin.query("UPDATE finnor_os.auth_delivery_sessions SET revoked_at=clock_timestamp() WHERE tenant_id=$1 AND session_id=$2",
          [tenantA, session.sessionId]);
        return beforeSignout(scope);
      };
      await expect(sessionRead(revoking)).rejects.toThrow();
      await expect(sessionRead()).rejects.toThrow();
      const second = await ask();
      expect(second.status).toBe(201);
      expect(second.body.workId).not.toBe(workId);
      const wrongScope = roster(base, []);
      const enumerate = wrongScope.enumerate;
      wrongScope.enumerate = s => enumerate({ ...s, workId });
      const crossWork = await readWorkFinancialEvidence(peA, second.body.workId, { metric: "Covenant", basis, deadline }, wrongScope);
      expect(crossWork).toMatchObject({ authenticated: true, status: "missing", boundary: { complete: false } });
      expect(old.facts[0]).toMatchObject({ value: "0", location: { sheet: "Financials", cell: "C2" }, versionId: base.version.id });
      const changed = new OfficePackage(patchWorkbook(new OfficePackage(v17), [
        { type: "set_number", sheetId: "1", address: "C2", value: "3", expectedHash: base.anchor.hash },
      ]));
      const v18 = changed.patch(new Map([[sheet,Buffer.from(changed.text(sheet).replace("A1:M3","A1:M10").replace("</sheetData>",
        row(4,"Covenant","100") + row(5,"Exception","2") + row(6,"Scale","3","1000") + row(7,"Reserve","0.100000000000000001") +
        row(8,"Flow0","-100") + row(9,"Flow1","230") + row(10,"Flow2","-132") + "</sheetData>"))]]), [sheet]);
      const outdated = roster(base, []);
      const cached = outdated.enumerate;
      outdated.enumerate = async s => ({ ...(await cached(s))!, asOf: 1 });
      expect((await read("Covenant", outdated)).status).toBe("missing");
      // Even independently authenticated replies are stale if the cut moves
      // while the coverage owner is enumerating the filing register.
      const concurrent = roster(base, []);
      let amended!: typeof base;
      concurrent.enumerate = async s => {
        amended = await put(v18, base);
        return cached(s);
      };
      await expect(read("Covenant", concurrent)).rejects.toThrow();
      expect(amended.version.byte_sha256).toBe(sha256(v18));
      const now = await read("DueNow", roster(amended, [2]));
      expect(now).toMatchObject({ reviewState: "superseded", reviewedDigest: old.reviewedDigest, executable: false });
      expect(now.facts[0]).toMatchObject({ value: "3", versionId: amended.version.id, supersedes: base.version.id, sha256: sha256(v18) });
      const covenant = await read("Covenant", roster(amended, [4]));
      expect(covenant.status).toBe("reported");
      expect(covenant.dependencyDigest).not.toBe(absent.dependencyDigest);
      expect((await read("Exception", roster(amended, [3])))).toMatchObject({ singleOccurrence: "refuted", status: "disputed", boundary: { complete: false } });
      expect((await read("Exception", roster(amended, [3,5]))).singleOccurrence).toBe("refuted");
      expect((await read("Scale", roster(amended, []))).status).toBe("missing");
      expect((await read("Reserve")).facts[0]?.value).toBe("0.100000000000000001");
      const { checkPeriodicReturnAmbiguity } = await import("../../packages/private-equity/src/financial-evidence");
      const flows = await Promise.all([0,1,2].map(async i => {
        const item = await read("Flow" + i, roster(amended, [8 + i]));
        expect(item.facts[0]?.location?.cell).toBe("C" + (8 + i));
        return item.facts[0]!.value;
      }));
      expect(checkPeriodicReturnAmbiguity(flows, ["0.1","0.10","0.2","0.15"])).toEqual({
        roots: ["0.1","0.2"], uniqueness: "refuted", selected: null,
      });
      expect(checkPeriodicReturnAmbiguity(flows, ["0.1","0.10"])).toMatchObject({ uniqueness: "unproven", selected: null });
      expect((await signed.read("works/" + workId)).body.work.documentReview).toEqual({ status: "stale" });
      const download = await signed.readResponse("documents/" + base.documentId, { versionId: base.version.id });
      expect(Buffer.from(await download.arrayBuffer()).equals(v17)).toBe(true);
      await expect(readWorkFinancialEvidence({ auth: actorB }, workId, { metric: "DueNow", basis, deadline })).rejects.toThrow();
      await expect(readWorkFinancialEvidence(peA, randomUUID(), { metric: "DueNow", basis, deadline })).rejects.toThrow();
      // An authenticated file is not evidence that every amendment was supplied.
      const stale = await read("Covenant", roster(base, []));
      expect(stale.boundary.complete).toBe(false);
      const amounts = [old, now].map(r => BigInt(r.facts[0]!.value));
      for (const [index, due] of amounts.entries()) {
        const minima = [60n,44n,39n,39n].map((nowCost, plan) => {
          const paths = ["early","late","absent"].map(collection => {
            const open = 180n-36n-due-nowCost;
            const early = open + (collection === "early" ? 62n : 0n);
            const fixed = early - (plan === 2 ? 6n : 0n);
            const late = fixed + (collection === "late" ? 62n : 0n);
            const close = late - (plan === 3 && collection !== "absent" ? 6n : 0n);
            return [open, early, fixed, late, close].reduce((a,b) => a < b ? a : b);
          });
          return paths.reduce((a,b) => a < b ? a : b);
        });
        expect(minima).toEqual(index === 0 ? [84n,100n,99n,105n] : [81n,97n,96n,102n]);
      }
      const replacement = await signedFact("DueNow");
      expect(replacement).toMatchObject({ reviewState: "superseded", reviewedDigest: initial.reviewedDigest,
        currentDigest: now.currentDigest, scope: { workId }, executable: false, facts: [{ value: "3",
          supersedes: base.version.id, sha256: sha256(v18), location: { sheet: "Financials", cell: "C2" } }] });
      const citation = await signed.readResponse("documents/" + base.documentId,
        { versionId: base.version.id, view: "version-access" });
      expect(await citation.json()).toEqual({ documentId: base.documentId, versionId: base.version.id, sha256: sha256(v17) });
      const { dependencyDigest, reviewBindingDigest, currentDigest, reviewedDigest, reviewState, ...preimage } = replacement;
      expect(dependencyDigest).toBe(semanticHash(preimage));
      expect(reviewBindingDigest).toBe(semanticHash({ dependencyDigest, reviewedDigest, currentDigest, reviewState }));
      expect(replacement.facts[0]).toMatchObject({ effective: { periodStart: date, periodEnd: date }, basis, raw: "3" });
      expect(replacement.facts[0].knownAt).toMatch(/T\d\d:\d\d:\d\d\.\d{6}Z$/);
      const scale = await signedFact("Scale");
      expect(scale.excluded).toMatchObject([{ location: { cell: "C6" }, raw: "3", value: "3000", basis: { scale: "1000" } }]);
      const originalDownload = await signed.readResponse("documents/" + base.documentId, { versionId: base.version.id });
      expect(Buffer.from(await originalDownload.arrayBuffer()).equals(v17)).toBe(true);

      // The workbook reader accepts case-insensitive cell coordinates.
      // A second payable on such a row must defeat the sole-payable premise
      // on the signed Work path too, even if a register omits that row.
      const third = new OfficePackage(v18);
      const late = row(11,"DueNow","4").replace(/r="([A-M])11"/g, (_, column: string) => 'r="' + column.toLowerCase() + '11"');
      const v19 = await put(third.patch(new Map([[sheet, Buffer.from(third.text(sheet)
        .replace("A1:M10","A1:M11").replace("</sheetData>",late + "</sheetData>"))]]), [sheet]), amended);
      const live = await signed.readResponse("works/" + workId, {
        view: "financial-evidence", metric: "DueNow", basis: JSON.stringify(basis),
      });
      expect(live.status).toBe(200);
      const { evidence } = await live.json();
      expect(evidence).toMatchObject({ status:"disputed", singleOccurrence:"refuted", executable:false,
        scope: { workId, tenantId: tenantA, principalId: ownerA }, reviewedDigest: old.reviewedDigest,
        reviewState:"superseded", boundary: { complete:false } });
      expect(evidence.facts).toMatchObject([
        { value:"3", location:{ sheet:"Financials",cell:"C2" }, versionId:v19.version.id },
        { value:"4", location:{ sheet:"Financials",cell:"C11" }, versionId:v19.version.id },
      ]);
      expect(await read("DueNow", roster(v19,[2]))).toMatchObject({
        status:"disputed", singleOccurrence:"refuted", boundary:{ complete:false },
      });
      // A whole interior row disappeared. Even a matching, independently
      // authenticated index of the remaining cells cannot explain that hole.
      const sparse = new OfficePackage(v18);
      const missing = await put(sparse.patch(new Map([[sheet, Buffer.from(
        sparse.text(sheet).replace(/<row r="4">.*?<\/row><row r="5">.*?<\/row>/, ""))]]), [sheet]), v19);
      const incomplete = await signedFact("Covenant");
      expect(incomplete.status).toBe("missing");
      expect(await read("Covenant", roster(missing, []))).toMatchObject({
        authenticated: true, boundary: { complete: false }, status: "missing" });
      expect(incomplete.boundary.ranges).toMatchObject([{ versionId: missing.version.id, sheet: "Financials",
        firstRow: 2, lastRow: 10, missing: [{ first: 4, last: 5 }] }]);
      expect(incomplete.boundary.gaps).toContain("The registered workbook has missing rows.");
      expect(await read("DueNow", roster(missing, [2]))).toMatchObject({ facts: [{ value: "3" }],
        status: "reported", singleOccurrence: "unproven", boundary: { complete: false } });
      // A damaged amount cannot erase another row's positive evidence.
      const damaged = await put(sparse.patch(new Map([[sheet, Buffer.from(
        sparse.text(sheet).replace('<c r="C4"><v>100</v></c>', ''))]]), [sheet]), missing);
      expect(await signedFact("DueNow")).toMatchObject({ facts: [{ value: "3" }], boundary: { complete: false } });
      expect(await read("Covenant", roster(damaged, []))).toMatchObject({ status: "missing", boundary: { complete: false } });
      expect(await signedFact("Exception")).toMatchObject({ status: "disputed", singleOccurrence: "refuted" });
      const measures = ["grossDebt", "nettedCash", "baseEbitda", "supportedAdditions", "eligibleCharges"];
      const amendment = measures.map((metric, i) => row(i + 11, metric, String(i + 1))).join("");
      const inputs = await put(sparse.patch(new Map([[sheet, Buffer.from(sparse.text(sheet)
        .replace("A1:M10", "A1:M15").replace("</sheetData>", amendment + "</sheetData>"))]]), [sheet]), damaged);
      const questions = await Promise.all(measures.map(metric => signedFact(metric)));
      expect(new Set(questions.map(r => r.currentDigest)).size).toBe(1);
      expect(new Set(questions.map(r => r.reviewBindingDigest)).size).toBe(measures.length);
      questions.forEach((r, i) => expect(r).toMatchObject({ scope: { question: { metric: measures[i], basis } },
        facts: [{ value: String(i + 1), versionId: inputs.version.id, location: { cell: "C" + (i + 11) } }],
        reviewBindingDigest: expect.stringMatching(/^[a-f0-9]{64}$/), executable: false }));
      await admin.query(`INSERT INTO finnor_os.role_authority_grants
        (tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
        VALUES($1,$2,'query:pe_world_state','document','deny','high',false)`, [tenantA,role]);
      const denied = await signed.readResponse("works/" + workId, {
        view: "financial-evidence", metric: "DueNow", basis: JSON.stringify(basis),
      });
      expect([403, 404]).toContain(denied.status);
      expect(await denied.text()).not.toContain(amended.version.id);
    } finally {
      await signed.close();
      await admin.query("UPDATE finnor_os.employee_role_assignments SET active=false WHERE tenant_id=$1 AND role_id=$2", [tenantA,role]);
    }
  }, 28_000);

  async function bindProviderDocument(label: string, bytes:Buffer = readFileSync(resolve(CORPUS, "lbo-style.xlsx"))) {
    const externalId = `drive-p3/item-${label}-${randomUUID()}`;
    const eTag = `"etag-${label}"`;
    const base = await ingestArtifact(actorA, {
      title: `${label}.xlsx`,
      bytes,
      origin: "provider_observation",
      sourceSystem: "microsoft_graph",
      sourceRef: externalId,
      providerEtag: eTag,
      providerVersionId: eTag,
      headKind: "current",
    });
    const externalRefId = await withTenant(tenantA, (db) => recordExternalReferenceAcknowledgement(db, {
      tenantId: tenantA,
      integrationId,
      provider: "microsoft_graph",
      canonicalEntity: "document",
      canonicalEntityId: base.documentId,
      externalObjectType: "microsoft_drive_item",
      externalId,
    }));
    await admin.query(
      `UPDATE finnor_os.external_refs SET observed_state=$2::jsonb,source_version=$3,
       provenance=$4::jsonb WHERE tenant_id=$1 AND id=$5`,
      [tenantA, JSON.stringify({ driveId: "drive-p3", id: `item-${label}`, eTag }), eTag, JSON.stringify({ sourceScopeId: scopeId }), externalRefId],
    );
    await withTenant(tenantA, (db) => setDocumentVersionHead(db, {
      tenantId: tenantA,
      documentId: base.documentId,
      kind: "provider",
      key: externalRefId,
      versionId: base.version.id,
      expectedVersionId: null,
    }));
    return { ...base, bytes, externalId, externalRefId, eTag, itemId: `item-${label}` };
  }

  async function sourceEvents(documentId: string, previousVersionId: string) {
    return (await admin.query(`SELECT application_ref,payload,evidence_refs FROM finnor_os.integration_events
      WHERE tenant_id=$1 AND resource_type='document' AND resource_id=$2 AND event_type=$3
      AND source='artifact_custody' AND payload->>'previousVersionId'=$4 ORDER BY application_ref`,
    [tenantA, documentId, DOCUMENT_SOURCE_REVISION_EVENT, previousVersionId])).rows;
  }

  it("signals both followed SharePoint heads for new and reused versions, but not for a delivery replay", async () => {
    const base = await bindProviderDocument("sync-source-heads");
    await admin.query(`UPDATE finnor_os.external_refs SET observed_state=observed_state || $1::jsonb WHERE tenant_id=$2 AND id=$3`,
      [JSON.stringify({ mimeType: metadata(base.bytes).mimeType }), tenantA, base.externalRefId]);
    const auth = vi.spyOn(security, "resolveMicrosoftProviderAuthContext").mockResolvedValue({
      kind: "federated_workload", tenantId: tenantA, integrationId, provider: "microsoft_graph",
      authProfileId: randomUUID(), authProfileRef: "test", connectionRevision: 1, directoryTenantId: randomUUID(),
      applicationClientId: randomUUID(), cloud: "global", requiredPermissions: [], consentedPermissions: [], cacheKey: "test",
      awsRegion: "us-east-1", federationAudience: "test", federationConfigId: "test",
      signingAlgorithm: "RS256", identityTokenDurationSeconds: 600,
    });
    const download = vi.spyOn(MicrosoftDriveArtifactTransport.prototype, "download");
    const sync = async (eTag: string) => {
      download.mockResolvedValue({ metadata: metadata(base.bytes, { itemId: base.itemId, eTag }), bytes: base.bytes });
      await materializeArtifactVersion({
        tenantId: tenantA, integrationId, documentId: base.documentId, externalRefId: base.externalRefId,
        sourceScopeId: scopeId, expectedETag: eTag,
      });
    };
    try {
      await sync('"new-source-head"');
      const [current, provider] = await sourceEvents(base.documentId, base.version.id);
      const newVersionId = current?.payload.versionId;
      expect(newVersionId).toBeTypeOf("string");
      expect(current).toMatchObject({ application_ref: "current:default", payload: { versionId: newVersionId } });
      expect(provider).toMatchObject({ application_ref: `provider:${base.externalRefId}`, payload: { versionId: newVersionId } });
      const reused = await withTenant(tenantA, (db) => appendDocumentVersion(db, {
        tenantId: tenantA, documentId: base.documentId, origin: "provider_observation", actor: ownerA,
        bytes: base.bytes, format: "xlsx", mediaType: metadata(base.bytes).mimeType, providerEtag: '"reused-source-head"',
      }));
      await sync('"reused-source-head"');
      await sync('"reused-source-head"');
      const changed = await sourceEvents(base.documentId, newVersionId);
      expect(changed.map(row => row.application_ref)).toEqual(["current:default", `provider:${base.externalRefId}`]);
      for (const event of changed) expect(event).toMatchObject({
        payload: { versionId: reused.id, previousVersionId: newVersionId, byteSha256: reused.byte_sha256 },
        evidence_refs: [{ type: "document_version", id: reused.id }],
      });
      const artifact = await getArtifact(actorA, base.documentId);
      expect(artifact.heads.filter(head => head.kind === "current" || head.kind === "provider").map(head => head.version_id))
        .toEqual([reused.id, reused.id]);
    } finally {
      download.mockRestore();
      auth.mockRestore();
    }
  });

  async function createEditedDraft(base: Awaited<ReturnType<typeof bindProviderDocument>>) {
    const draft = await createDraft(actorA, base.documentId, base.version.id);
    const cell = base.ir.nodes.find((node) => node.id === "cell:2!D5")!;
    const patched = await applyArtifactPatch(actorA, base.documentId, {
      baseVersionId: base.version.id,
      draftKey: draft.draftKey,
      operations: [{ type: "set_value", sheetId: "2", address: "D5", value: 31, expectedHash: cell.hash }],
    });
    if (patched.replayed) throw new Error("first draft patch unexpectedly replayed");
    const loaded = await withTenant(tenantA, (db) => loadDocumentVersion(db, tenantA, base.documentId, patched.version.id));
    if (!loaded) throw new Error("draft bytes missing");
    return { draft, patched, bytes: loaded.bytes };
  }

  function withProviderCoreNormalization(bytes: Buffer): Buffer {
    const source = new OfficePackage(bytes);
    const parts = new Map([...source.parts].map(([name, part]) => [name, Buffer.from(part.bytes)]));
    const core = source.text("docProps/core.xml");
    parts.set("docProps/core.xml", Buffer.from(core.replace("</cp:coreProperties>", "<cp:keywords>provider-normalized</cp:keywords></cp:coreProperties>")));
    return writeZip(parts);
  }

  it("keeps Core Document canonical while versions, bytes, heads, and tenant isolation remain exact", async () => {
    const created = await createBlankArtifact(actorA, { kind: "xlsx", title: "Canonical model" });
    expect(created.ir.kind).toBe("xlsx");
    expect(created.version).toMatchObject({ version_ordinal: 1, origin: "finnor_generated", format: "xlsx" });
    const artifact = await getArtifact(actorA, created.documentId);
    expect(artifact.document).toMatchObject({ id: created.documentId, kind: "xlsx", title: "Canonical model.xlsx" });
    expect(artifact.heads).toEqual([expect.objectContaining({ kind: "current", version_id: created.version.id })]);
    expect((await queryArtifactIR(actorA, created.documentId, created.version.id, { kinds: ["cell"], limit: 1 }))).toMatchObject({ total: 1, limit: 1 });
    await expect(getArtifact(actorB, created.documentId)).rejects.toEqual(artifactError("DOCUMENT_NOT_FOUND"));

    const metadataOnly = randomUUID();
    await admin.query(
      "INSERT INTO finnor_os.documents(id,tenant_id,kind,title,created_by) VALUES($1,$2,'memo','Metadata only',$3)",
      [metadataOnly, tenantA, ownerA],
    );
    expect((await admin.query("SELECT count(*)::int count FROM finnor_os.document_versions WHERE document_id=$1", [metadataOnly])).rows[0].count).toBe(0);
    await expect(admin.query("UPDATE finnor_os.document_versions SET byte_sha256=repeat('0',64) WHERE id=$1", [created.version.id])).rejects.toThrow(/immutable/i);

    const persisted = await withTenant(tenantA, (db) => loadDocumentVersion(db, tenantA, created.documentId, created.version.id));
    if (!persisted) throw new Error("created artifact bytes missing");
    const beforeArchivedRetry = (await admin.query("SELECT count(*)::int count FROM finnor_os.document_versions WHERE document_id=$1", [created.documentId])).rows[0].count;
    await admin.query("UPDATE finnor_os.documents SET archived_at=now() WHERE tenant_id=$1 AND id=$2", [tenantA, created.documentId]);
    await expect(ingestArtifact(actorA, {
      documentId: created.documentId,
      title: "Archived while parse completes.xlsx",
      bytes: persisted.bytes,
      origin: "manual_upload",
    })).rejects.toThrow(/DOCUMENT_NOT_FOUND/);
    expect((await admin.query("SELECT count(*)::int count FROM finnor_os.document_versions WHERE document_id=$1", [created.documentId])).rows[0].count).toBe(beforeArchivedRetry);
  });

  it("rejects a concurrent document head writer using the same expected version", async () => {
    const base = await createBlankArtifact(actorA, { kind: "docx", title: "Concurrent document heads" });
    const loaded = await withTenant(tenantA, (db) => loadDocumentVersion(db, tenantA, base.documentId, base.version.id));
    if (!loaded) throw new Error("Missing fixture version");
    const candidate = (key: string) => ingestArtifact(actorA, {
      documentId: base.documentId, title: "Concurrent document heads.docx", bytes: loaded.bytes,
      origin: "provider_observation", sourceRef: key, parentVersionId: base.version.id,
      headKind: "provider", headKey: key, expectedHead: null,
    });
    const first = await candidate("first");
    const second = await candidate("second");
    const input = { tenantId: tenantA, documentId: base.documentId, kind: "current" as const, key: "default", expectedVersionId: base.version.id };
    let held!: () => void;
    let release!: () => void;
    const firstWrite = new Promise<void>((resolve) => { held = resolve; });
    const commit = new Promise<void>((resolve) => { release = resolve; });
    const writer = withTenant(tenantA, async (db) => {
      await setDocumentVersionHead(db, { ...input, versionId: first.version.id });
      held();
      await commit;
    });
    let waiterPid = 0;
    const contender = firstWrite.then(() => withTenantTransaction(tenantA, {}, async (db, client) => {
      waiterPid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() pid")).rows[0]!.pid;
      await setDocumentVersionHead(db, { ...input, versionId: second.version.id });
    })).then(() => "advanced", (error: unknown) => error instanceof Error ? error.message : String(error));
    try {
      await Promise.race([firstWrite, writer.then(() => { throw new Error("First writer did not hold the transaction"); })]);
      const deadline = Date.now() + 4_000;
      let waiting = false;
      while (!waiting && Date.now() < deadline) {
        waiting = Boolean((await admin.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'", [waiterPid])).rowCount);
        if (!waiting) await wait(20);
      }
      expect(waiting).toBe(true);
    } finally {
      release();
      await writer;
    }
    const result = await contender;
    const artifact = await getArtifact(actorA, base.documentId);
    expect({ contender: result, head: artifact.heads.find((head) => head.kind === "current")?.version_id }).toEqual({
      contender: "STALE_BRANCH_HEAD", head: first.version.id,
    });
  });

  it("serves XLSX, DOCX, PPTX, and PDF exact versions with truthful media type and filename", async () => {
    // The signed retention and Office races share A's minute window. Use
    // the independent fixture for these four reads at the normal rate limit.
    const previousBypass = process.env.AUTH_DEV_BYPASS;
    process.env.AUTH_DEV_BYPASS = "1";
    try {
    const inputs = [
      { kind: "xlsx" as const, title: "Download model", media: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", extension: "xlsx" },
      { kind: "docx" as const, title: "Download memo", media: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", extension: "docx" },
      { kind: "pptx" as const, title: "Download deck", media: "application/vnd.openxmlformats-officedocument.presentationml.presentation", extension: "pptx" },
    ];
    for (const input of inputs) {
      const artifact = await createBlankArtifact(actorB, input);
      const response = await downloadDocument(new Request(`http://localhost/api/documents/${artifact.documentId}?versionId=${artifact.version.id}`, {
        headers: { "x-tenant-id": tenantB, "x-user-id": ownerB, "x-user-role": "owner" },
      }), { params: Promise.resolve({ id: artifact.documentId }) });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(input.media);
      expect(response.headers.get("content-disposition")).toContain(`filename="${input.title}.${input.extension}"`);
      const bytes = Buffer.from(await response.arrayBuffer());
      expect(bytes.length).toBeGreaterThan(0);
      expect(sha256(bytes)).toBe(artifact.version.byte_sha256);
      expect(response.headers.get("x-finnor-document-sha256")).toBe(artifact.version.byte_sha256);
    }
    const pdf = await ingestArtifact(actorB, { title: "Download evidence.pdf", bytes: readFileSync(resolve(CORPUS, "text-evidence.pdf")), origin: "manual_upload" });
    const response = await downloadDocument(new Request(`http://localhost/api/documents/${pdf.documentId}?versionId=${pdf.version.id}`, {
      headers: { "x-tenant-id": tenantB, "x-user-id": ownerB, "x-user-role": "owner" },
    }), { params: Promise.resolve({ id: pdf.documentId }) });
    expect(response.status).toBe(200);
    expect(sha256(Buffer.from(await response.arrayBuffer()))).toBe(pdf.version.byte_sha256);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toContain('inline; filename="Download evidence.pdf"');
    } finally {
      if (previousBypass === undefined) delete process.env.AUTH_DEV_BYPASS;
      else process.env.AUTH_DEV_BYPASS = previousBypass;
    }
  });

  it("serves bounded spreadsheet ranges and exact dependency/dependent slices", async () => {
    const workbook = await ingestArtifact(actorA, {
      title: "Bounded model.xlsx",
      bytes: readFileSync(resolve(CORPUS, "lbo-style.xlsx")),
      origin: "manual_upload",
    });
    const range = await queryArtifactIR(actorA, workbook.documentId, workbook.version.id, { sheetId: "2", range: "D5:D6", kinds: ["cell"], limit: 10 });
    expect(range.nodes.map((node) => node.id)).toEqual(["cell:2!D5", "cell:2!D6"]);
    const dependencies = await queryArtifactIR(actorA, workbook.documentId, workbook.version.id, { dependencyOf: "cell:1!D5", limit: 10 });
    expect(dependencies).toMatchObject({ relation: { direction: "dependencies", anchorId: "cell:1!D5" } });
    expect(dependencies.nodes.map((node) => node.id).sort()).toEqual(["cell:2!D5", "cell:2!D6"]);
    const dependents = await queryArtifactIR(actorA, workbook.documentId, workbook.version.id, { dependentOf: "cell:2!D5", limit: 10 });
    expect(dependents.nodes.map((node) => node.id)).toEqual(expect.arrayContaining(["cell:1!D5", "cell:1!D6", "cell:4!D7"]));
    await expect(queryArtifactIR(actorA, workbook.documentId, workbook.version.id, { range: "A1:ZZ1000" })).rejects.toEqual(artifactError("RANGE_LIMIT"));
  });

  it("applies typed patches atomically, records exact remaps/comments/review/bindings, and replays once", async () => {
    const created = await createBlankArtifact(actorA, { kind: "xlsx", title: "Draft mechanics.xlsx" });
    const cell = created.ir.nodes.find((node) => node.kind === "cell")!;
    const comment = await addArtifactComment(actorA, created.documentId, { versionId: created.version.id, anchorId: cell.id, anchorHash: cell.hash, body: "Pin this source value." });
    if (!comment) throw new Error("comment insert returned no row");
    await reviewArtifact(actorA, created.documentId, { versionId: created.version.id, state: "requested" });
    await reviewArtifact(actorA, created.documentId, { versionId: created.version.id, state: "comment_resolved", commentId: String(comment.id) });
    const authorityBefore = (await admin.query(
      "SELECT count(*)::int count FROM finnor_os.authority_decisions WHERE tenant_id=$1",
      [tenantA],
    )).rows[0].count;
    await reviewArtifact(actorA, created.documentId, { versionId: created.version.id, state: "approved" });
    expect((await admin.query("SELECT count(*)::int count FROM finnor_os.authority_decisions WHERE tenant_id=$1", [tenantA])).rows[0].count).toBe(authorityBefore);
    await bindArtifact(actorA, created.documentId, { versionId: created.version.id, anchorId: cell.id, anchorHash: cell.hash, targetKind: "document_version", targetId: created.version.id });
    const draft = await createDraft(actorA, created.documentId, created.version.id);
    const patch = {
      baseVersionId: created.version.id,
      draftKey: draft.draftKey,
      operations: [{ type: "set_value" as const, sheetId: "1", address: "A1", value: "IC-ready", expectedHash: cell.hash }],
    };
    const applied = await applyArtifactPatch(actorA, created.documentId, patch);
    if (applied.replayed) throw new Error("first patch unexpectedly replayed");
    expect(applied).toMatchObject({ replayed: false, version: { version_ordinal: 2, parent_version_id: created.version.id } });
    expect((await applyArtifactPatch(actorA, created.documentId, patch))).toMatchObject({ replayed: true, versionId: applied.version.id });
    expect((await compareArtifacts(actorA, created.documentId, created.version.id, applied.version.id)).changes).toEqual(expect.arrayContaining([expect.objectContaining({ id: cell.id, kind: "value-change" })]));
    const context = await artifactContext(actorA, created.documentId, applied.version.id);
    expect(context.remaps).toEqual([expect.objectContaining({ source_anchor_id: cell.id, target_anchor_id: cell.id, status: "exact" })]);
    expect((await artifactContext(actorA, created.documentId, created.version.id)).comments).toEqual([expect.objectContaining({ id: comment.id, body: "Pin this source value." })]);
    const versionCount = (await admin.query("SELECT count(*)::int count FROM finnor_os.document_versions WHERE document_id=$1", [created.documentId])).rows[0].count;
    await expect(applyArtifactPatch(actorA, created.documentId, {
      baseVersionId: applied.version.id,
      draftKey: draft.draftKey,
      operations: [{ type: "set_value", sheetId: "1", address: "A1", value: "bad", expectedHash: "0".repeat(64) }],
    })).rejects.toEqual(artifactError("STALE_ANCHOR"));
    expect((await admin.query("SELECT count(*)::int count FROM finnor_os.document_versions WHERE document_id=$1", [created.documentId])).rows[0].count).toBe(versionCount);
    const appliedArtifact = await getArtifact(actorA, created.documentId, applied.version.id);
    const appliedCell = appliedArtifact.ir.nodes.find((node) => node.id === cell.id)!;
    await expect(applyArtifactPatch(actorA, created.documentId, {
      baseVersionId: applied.version.id,
      draftKey: draft.draftKey,
      operations: [
        { type: "set_value", sheetId: "1", address: "A1", value: "first would succeed", expectedHash: appliedCell.hash },
        { type: "set_value", sheetId: "1", address: "A1", value: "second is stale", expectedHash: "0".repeat(64) },
      ],
    })).rejects.toEqual(artifactError("STALE_ANCHOR"));
    expect((await admin.query("SELECT count(*)::int count FROM finnor_os.document_versions WHERE document_id=$1", [created.documentId])).rows[0].count).toBe(versionCount);
    await expect(applyArtifactPatch(actorA, created.documentId, {
      baseVersionId: created.version.id,
      draftKey: draft.draftKey,
      operations: [{ type: "set_value", sheetId: "1", address: "A1", value: "stale base", expectedHash: cell.hash }],
    })).rejects.toEqual(artifactError("STALE_BRANCH_HEAD"));
  });

  it("pins EvidenceVersion, PE entity, and P1 Assumption bindings to one immutable version and rejects cross-tenant targets", async () => {
    const foreign = await createBlankArtifact(actorB, { kind: "docx", title: "Foreign source.docx" });
    const evidenceSource = await createEvidenceSource(tenantA, {
      sourceKey: `p3-binding-evidence:${randomUUID()}`,
      sourceType: "provider_observation",
      title: "P3 exact binding evidence",
    });
    const evidence = await appendEvidenceVersion(tenantA, evidenceSource.id, {
      content: "The exact source supports the artifact input at this retrieved version.",
      retrievedAt: new Date("2026-09-01T00:00:00.000Z"),
      asOf: new Date("2026-09-01T00:00:00.000Z"),
    });
    const deal = await createDeal(peA, {
      targetOrganizationId: targetA,
      name: "P3 Artifact Binding Deal",
      dealLeadEmployeeId: ownerA,
      signedLoiAt: new Date("2026-09-01T00:00:00.000Z"),
      targetClosingAt: new Date("2026-12-01T00:00:00.000Z"),
    });
    const investmentCase = await createInvestmentCase(peA, { dealId: String(deal.row.id), title: "Artifact-linked case" });
    const assumption = await createAssumption(peA, {
      dealId: String(deal.row.id),
      investmentCaseId: String(investmentCase.row.id),
      assumptionKey: "entry_multiple",
      statement: "Entry multiple is 9.0x.",
      valueType: "number",
      value: 9,
      materiality: "high",
    });
    const artifact = await createBlankArtifact(actorA, { kind: "xlsx", title: "Exact binding model.xlsx" });
    const cell = artifact.ir.nodes.find((node) => node.kind === "cell")!;
    const bindings = await Promise.all([
      bindArtifact(actorA, artifact.documentId, { versionId: artifact.version.id, anchorId: cell.id, anchorHash: cell.hash, targetKind: "evidence_version", targetId: evidence.versionId }),
      bindArtifact(actorA, artifact.documentId, { versionId: artifact.version.id, anchorId: cell.id, anchorHash: cell.hash, targetKind: "canonical_entity", targetId: String(deal.row.id), targetEntityType: "pe_deal" }),
      bindArtifact(actorA, artifact.documentId, { versionId: artifact.version.id, anchorId: cell.id, anchorHash: cell.hash, targetKind: "canonical_entity", targetId: String(assumption.row.id), targetEntityType: "pe_assumption" }),
    ]);
    expect(bindings.map((binding) => binding!.target_kind).sort()).toEqual(["canonical_entity", "canonical_entity", "evidence_version"]);
    expect((await artifactContext(actorA, artifact.documentId, artifact.version.id)).bindings).toHaveLength(3);

    const draft = await createDraft(actorA, artifact.documentId, artifact.version.id);
    const changed = await applyArtifactPatch(actorA, artifact.documentId, {
      baseVersionId: artifact.version.id,
      draftKey: draft.draftKey,
      operations: [{ type: "set_value", sheetId: "1", address: "A1", value: "new version", expectedHash: cell.hash }],
    });
    if (changed.replayed) throw new Error("binding version patch unexpectedly replayed");
    expect((await artifactContext(actorA, artifact.documentId, changed.version.id)).bindings).toHaveLength(0);
    expect((await artifactContext(actorA, artifact.documentId, artifact.version.id)).bindings).toHaveLength(3);

    await expect(bindArtifact(actorA, artifact.documentId, {
      versionId: artifact.version.id,
      anchorId: cell.id,
      anchorHash: cell.hash,
      targetKind: "document_version",
      targetId: foreign.version.id,
    })).rejects.toEqual(artifactError("ARTIFACT_BINDING_TARGET_NOT_VISIBLE"));
    await expect(bindArtifact(actorA, artifact.documentId, {
      versionId: artifact.version.id,
      anchorId: cell.id,
      anchorHash: cell.hash,
      targetKind: "evidence_version",
      targetId: randomUUID(),
    })).rejects.toEqual(artifactError("ARTIFACT_BINDING_TARGET_NOT_VISIBLE"));
  });

  it("records exact artifact memory versions, excludes old-version chunks from current retrieval, and permits explicit history", async () => {
    const embedder = new DeterministicLocalEmbedder();
    const artifact = await createBlankArtifact(actorA, { kind: "xlsx", title: "Memory version model.xlsx" });
    const cell = artifact.ir.nodes.find((node) => node.kind === "cell")!;
    await writeSemantic(tenantA, `artifact-old:${artifact.documentId}`, [{
      chunk: "artifact version memory truth old baseline",
      documentId: artifact.documentId,
      documentVersionId: artifact.version.id,
      sourceKind: "artifact_version",
    }], embedder);
    const draft = await createDraft(actorA, artifact.documentId, artifact.version.id);
    const changed = await applyArtifactPatch(actorA, artifact.documentId, {
      baseVersionId: artifact.version.id,
      draftKey: draft.draftKey,
      operations: [{ type: "set_value", sheetId: "1", address: "A1", value: "current memory", expectedHash: cell.hash }],
    });
    if (changed.replayed) throw new Error("memory version patch unexpectedly replayed");
    await withTenant(tenantA, (db) => setDocumentVersionHead(db, {
      tenantId: tenantA,
      documentId: artifact.documentId,
      kind: "current",
      key: "default",
      versionId: changed.version.id,
      expectedVersionId: artifact.version.id,
    }));
    await writeSemantic(tenantA, `artifact-new:${artifact.documentId}`, [{
      chunk: "artifact version memory truth current revision",
      documentId: artifact.documentId,
      documentVersionId: changed.version.id,
      sourceKind: "artifact_version",
    }], embedder);

    const persisted = await admin.query(
      "SELECT source_doc_id,document_id::text,document_version_id::text FROM finnor_os.embeddings WHERE tenant_id=$1 AND document_id=$2 ORDER BY source_doc_id",
      [tenantA, artifact.documentId],
    );
    expect(persisted.rows).toEqual([
      expect.objectContaining({ source_doc_id: `artifact-new:${artifact.documentId}`, document_id: artifact.documentId, document_version_id: changed.version.id }),
      expect.objectContaining({ source_doc_id: `artifact-old:${artifact.documentId}`, document_id: artifact.documentId, document_version_id: artifact.version.id }),
    ]);
    const current = await querySemantic(tenantA, "artifact version memory truth", 10, embedder);
    expect(current.some((hit) => hit.documentVersionId === changed.version.id)).toBe(true);
    expect(current.some((hit) => hit.documentVersionId === artifact.version.id)).toBe(false);
    const history = await querySemanticDocumentVersion(tenantA, artifact.documentId, artifact.version.id, "artifact version memory truth", 10, embedder);
    expect(history).toEqual([expect.objectContaining({ documentId: artifact.documentId, documentVersionId: artifact.version.id })]);
    expect((await querySemantic(tenantB, "artifact version memory truth", 10, embedder)).some((hit) => hit.documentId === artifact.documentId)).toBe(false);
  });

  it("instantiates an immutable template and supports cross-Document lineage without changing its source", async () => {
    const template = await createBlankArtifact(actorA, { kind: "docx", title: "IC memo template.docx" });
    await registerArtifactTemplate(actorA, template.documentId, { versionId: template.version.id, templateKey: "ic_memo_v1" });
    const instance = await instantiateArtifactTemplate(actorA, { templateKey: "ic_memo_v1", title: "Project Atlas IC Memo.docx" });
    expect(instance).toMatchObject({ version: { origin: "template_instantiation", source_ref: template.version.id } });
    const source = await getArtifact(actorA, template.documentId, template.version.id);
    const target = await getArtifact(actorA, instance.documentId, instance.version.id);
    expect(target.version.byte_sha256).toBe(source.version.byte_sha256);
    await addArtifactLineage(actorA, { sourceVersionId: template.version.id, targetVersionId: instance.version.id, relation: "derived_from" });
    expect((await artifactContext(actorA, instance.documentId, instance.version.id)).lineage).toHaveLength(2);
  });

  function artifactGraphFixture(mutationAudit: MicrosoftGraphMutationAudit | undefined, transportFetch: typeof fetch) {
    return new MicrosoftGraphClient({
      kind: "delegated_user", tenantId: tenantA, principalId: ownerA,
      provider: "microsoft_graph", authProfileId: randomUUID(), authProfileRef: "disposable-s6-physical-artifact",
      connectionRevision: 1, directoryTenantId: randomUUID(), applicationClientId: randomUUID(), cloud: "global",
      requiredPermissions: ["Files.ReadWrite.Selected"], consentedPermissions: ["Files.ReadWrite.Selected"],
      cacheKey: `s6-artifact-${randomUUID()}`, accessToken: "disposable-fixture-token",
      accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), refreshToken: "disposable-fixture-refresh",
      persistTokens: async () => undefined, markReauthorizationRequired: async () => undefined,
    }, { mutationAudit, fetch: transportFetch });
  }

  async function recordArtifactTransportEvidence(name: string, documentId: string, requests: unknown) {
    const out = process.env.FINNOR_S6_NATIVE_EVIDENCE_DIR;
    if (!out) return;
    const operations = (await admin.query("SELECT o.* FROM finnor_os.external_operations o WHERE o.tenant_id=$1 AND o.owner_type='artifact_operation' AND (o.owner_key=$2 OR EXISTS(SELECT 1 FROM finnor_os.artifact_provider_creations c WHERE c.tenant_id=o.tenant_id AND c.id::text=o.owner_key AND c.document_id=$2::uuid)) ORDER BY o.created_at", [tenantA, documentId])).rows;
    const invocations = (await admin.query("SELECT i.* FROM finnor_os.provider_invocations i JOIN finnor_os.provider_operation_attempts a ON a.id=i.provider_operation_attempt_id AND a.tenant_id=i.tenant_id WHERE i.tenant_id=$1 AND a.external_operation_id=ANY($2::uuid[]) ORDER BY i.ordinal", [tenantA, operations.map(row => row.id)])).rows;
    const decisions = (await admin.query("SELECT * FROM finnor_os.business_events WHERE tenant_id=$1 AND entity_id=$2 AND event_type='artifact_dispatch_authorized' ORDER BY occurred_at", [tenantA, documentId])).rows;
    await mkdir(out, { recursive: true }); await writeFile(resolve(out, `${name}.json`), JSON.stringify({
      schema: "finnor.s6.artifact-transport-owner.v1", inputs: { actor: actorA, documentId, integrationId, sourceScopeId: scopeId },
      requests, operations, invocations, decisions, qualification: "Actual Graph client/adapters, native authority/attempt/readback owner; HTTP/token fixture, not live Graph or protected admission" }, null, 2) + "\n");
    return { operations, invocations };
  }

  it("refuses publication when persisted authority is revoked after transport resolution", async () => {
    const base=await bindProviderDocument('replace-revoked'),local=await createEditedDraft(base);
    let providerBytes=Buffer.from(base.bytes),providerETag=base.eTag,mutations=0,revoked=false;
    let error:string|null=null,result:unknown;
    try {
      try {
        result=await publishArtifact(actorA,{documentId:base.documentId,localVersionId:local.patched.version.id,baseVersionId:base.version.id,mode:'APP_ONLY_FILE_REPLACE'},{
          transport:async input=>{
            if(input.mutationAudit){await admin.query("UPDATE finnor_os.users SET status='suspended' WHERE tenant_id=$1 AND id=$2",[tenantA,ownerA]);revoked=true;}
            return {
              metadata:async()=>metadata(providerBytes,{itemId:base.itemId,name:'replace-revoked.xlsx',eTag:providerETag}),
              replaceConditional:async input=>{mutations++;providerBytes=Buffer.from(input.bytes);providerETag='"etag-revoked-2"';return metadata(providerBytes,{itemId:base.itemId,name:'replace-revoked.xlsx',eTag:providerETag});},
              download:async()=>({metadata:metadata(providerBytes,{itemId:base.itemId,name:'replace-revoked.xlsx',eTag:providerETag}),bytes:providerBytes}),
            };
          },enqueue:async()=>undefined,
        });
      } catch(e){error=String(e);}
      const publications=(await admin.query('SELECT * FROM finnor_os.artifact_publications WHERE tenant_id=$1 AND document_id=$2',[tenantA,base.documentId])).rows;
      const operations=(await admin.query("SELECT * FROM finnor_os.external_operations WHERE tenant_id=$1 AND owner_type='artifact_operation' AND owner_key=$2",[tenantA,publications[0]?.id])).rows;
      const out=process.env.FINNOR_S6_NATIVE_EVIDENCE_DIR;
      if(out){await mkdir(out,{recursive:true});await writeFile(resolve(out,'artifact-revocation-after-resolution.json'),JSON.stringify({schema:'finnor.s6.artifact-owner-challenge.v1',inputs:{actor:actorA,documentId:base.documentId,baseVersionId:base.version.id,localVersionId:local.patched.version.id},fault:'persisted principal suspended during mutation transport resolution',revoked,mutations,providerUnchanged:providerBytes.equals(base.bytes),error,result,publications,operations,qualification:'Actual publication/authority/database owner; provider fixture, not live Graph or protected isolation'},null,2)+'\n');}
      expect({revoked,mutations,providerUnchanged:providerBytes.equals(base.bytes)}).toEqual({revoked:true,mutations:0,providerUnchanged:true});
      expect(error??'').toMatch(/DENIED|suspend|authority/i);
      expect(publications).toHaveLength(1);expect(operations).toHaveLength(1);
      expect(operations[0]).toMatchObject({status:'failed',execution_state:'known_failed'});
    } finally {await admin.query("UPDATE finnor_os.users SET status='active' WHERE tenant_id=$1 AND id=$2",[tenantA,ownerA]);}
  });

  it.each(["before_session", "after_session", "none", "wrong_record_readback"] as const)("retains authority and physical upload responsibility at %s", async (fault) => {
    const base = await bindProviderDocument(`physical-${fault}`);
    const local = await createEditedDraft(base);
    let providerBytes = Buffer.from(base.bytes), providerETag = base.eTag;
    let sessions = 0, chunks = 0, revoked = false;
    const requests: Array<{ method: string; path: string; requestBodyBytes: number }> = [];
    const suspend = async () => {
      await admin.query("UPDATE finnor_os.users SET status='suspended' WHERE tenant_id=$1 AND id=$2", [tenantA, ownerA]);
      revoked = true;
    };
    const providerItem = () => ({ id: fault === "wrong_record_readback" && chunks > 0 ? "decoy-drive-item" : base.itemId, name: `physical-${fault}.xlsx`, size: providerBytes.length,
      eTag: providerETag, cTag: '"ctag-physical"', file: { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } });
    let error: string | null = null, result: unknown;
    try {
      try {
        result = await publishArtifact(actorA, {
          documentId: base.documentId, localVersionId: local.patched.version.id,
          baseVersionId: base.version.id, mode: "DELEGATED_FILE_REPLACE",
        }, {
          transport: async ({ mutationAudit }) => {
            // Only provider transport/credentials are fixtures; the client emits
            // and the native owner persists every physical invocation itself.
            let metadataReads = 0;
            const client = artifactGraphFixture(mutationAudit, async (url, init) => {
              const path = new URL(String(url)).pathname, method = init?.method ?? "GET";
              requests.push({ method, path, requestBodyBytes: init?.body instanceof Uint8Array ? init.body.length : 0 });
              if (method === "GET" && path.endsWith("/content")) return new Response(new Uint8Array(providerBytes));
              if (method === "GET") {
                metadataReads += 1;
                if (mutationAudit && metadataReads === 1 && fault === "before_session") await suspend();
                return Response.json(providerItem());
              }
              if (method === "POST" && path.endsWith("/createUploadSession")) {
                sessions += 1;
                expect(new Headers(init?.headers).get("if-match")).toBe(base.eTag);
                if (fault === "after_session") await suspend();
                return Response.json({ uploadUrl: "https://fixture.sharepoint.com/upload/disposable-s6" });
              }
              if (method === "PUT" && path === "/upload/disposable-s6") {
                chunks += 1; providerBytes = Buffer.from(init!.body as Uint8Array); providerETag = '"etag-physical-final"';
                return Response.json({ ...providerItem(), id: base.itemId });
              }
              throw new Error(`Unexpected fixture request ${method} ${path}`);
            });
            return new MicrosoftDriveArtifactTransport(client, "delegated");
          }, enqueue: async () => undefined,
        });
      } catch (e) { error = String(e); }
      const publications = (await admin.query("SELECT * FROM finnor_os.artifact_publications WHERE tenant_id=$1 AND document_id=$2", [tenantA, base.documentId])).rows;
      const operations = (await admin.query("SELECT * FROM finnor_os.external_operations WHERE tenant_id=$1 AND owner_type='artifact_operation' AND owner_key=$2", [tenantA, publications[0]?.id])).rows;
      const attempts = (await admin.query("SELECT * FROM finnor_os.provider_operation_attempts WHERE tenant_id=$1 AND external_operation_id=$2 ORDER BY ordinal", [tenantA, operations[0]?.id])).rows;
      const invocations = (await admin.query("SELECT i.* FROM finnor_os.provider_invocations i JOIN finnor_os.provider_operation_attempts a ON a.id=i.provider_operation_attempt_id AND a.tenant_id=i.tenant_id WHERE i.tenant_id=$1 AND a.external_operation_id=$2 ORDER BY i.ordinal", [tenantA, operations[0]?.id])).rows;
      const evidence = { schema: "finnor.s6.artifact-physical-challenge.v1", inputs: { actor: actorA, documentId: base.documentId, baseVersionId: base.version.id, localVersionId: local.patched.version.id },
        fault, revoked, sessions, chunks, providerUnchanged: providerBytes.equals(base.bytes), requests, error, result, publications, operations, attempts, invocations,
        qualification: "Actual Graph client/adapter and native authority/operation/readback owners; fixture provider/token, no live Graph or protected admission" };
      const out = process.env.FINNOR_S6_NATIVE_EVIDENCE_DIR;
      if (out) { await mkdir(out, { recursive: true }); await writeFile(resolve(out, `artifact-physical-${fault}.json`), JSON.stringify(evidence, null, 2) + "\n"); }
      expect(publications).toHaveLength(1); expect(operations).toHaveLength(1); expect(attempts).toHaveLength(1);
      if (fault === "none") {
        expect({ sessions, chunks, error }).toEqual({ sessions: 1, chunks: 1, error: null });
        expect(result).toMatchObject({ status: "verified" });
        expect(operations[0]).toMatchObject({ status: "succeeded", verification_status: "verified" });
        expect(invocations).toHaveLength(2);
        expect(invocations.every(row => row.outcome === "provider_acknowledged")).toBe(true);
      } else if (fault === "wrong_record_readback") {
        expect({ revoked, sessions, chunks }).toEqual({ revoked: false, sessions: 1, chunks: 1 });
        expect(publications[0]).toMatchObject({ status: "unknown_delivery" });
        expect(operations[0].verification_status).not.toBe("verified");
        expect(["provider_in_flight", "awaiting_observation", "unknown_outcome", "reconciliation_required"]).toContain(operations[0].execution_state);
      } else {
        expect(revoked).toBe(true); expect(chunks).toBe(0); expect(providerBytes.equals(base.bytes)).toBe(true);
        if (fault === "before_session") {
          expect(sessions).toBe(0); expect(error ?? "").toMatch(/DENIED|suspend|authority/i);
          expect(operations[0]).toMatchObject({ status: "failed", execution_state: "known_failed" });
          expect(invocations).toEqual([expect.objectContaining({ outcome: "definite_pre_dispatch_failure", request_may_have_left_at: null })]);
        } else {
          expect(sessions).toBe(1); expect(publications[0]).toMatchObject({ status: "unknown_delivery" });
          expect(operations[0].status).toBe("unknown");
          expect(["unknown_outcome", "reconciliation_required"]).toContain(operations[0].execution_state);
          expect(invocations).toEqual([expect.objectContaining({ outcome: "provider_acknowledged" }), expect.objectContaining({ outcome: "definite_pre_dispatch_failure", request_may_have_left_at: null })]);
        }
      }
    } finally { await admin.query("UPDATE finnor_os.users SET status='active' WHERE tenant_id=$1 AND id=$2", [tenantA, ownerA]); }
  });

  it("publishes a replacement only after eTag check and exact readback, then replays without a second write", async () => {
    const base = await bindProviderDocument("replace-ok");
    const local = await createEditedDraft(base);
    let providerBytes = base.bytes;
    let providerETag = base.eTag;
    const replaceConditional = vi.fn(async (input: { bytes: Buffer; expectedETag: string }) => {
      expect(input.expectedETag).toBe(base.eTag);
      providerBytes = Buffer.from(input.bytes);
      providerETag = '"etag-replace-ok-2"';
      return metadata(providerBytes, { itemId: base.itemId, name: "replace-ok.xlsx", eTag: providerETag });
    });
    const enqueue = vi.fn(async () => undefined);
    const dependencies = {
      transport: async () => ({
        metadata: async () => metadata(providerBytes, { itemId: base.itemId, name: "replace-ok.xlsx", eTag: providerETag }),
        replaceConditional,
        download: async () => {
          const state = await admin.query("SELECT status FROM finnor_os.artifact_publications WHERE tenant_id=$1 AND document_id=$2 ORDER BY created_at DESC LIMIT 1", [tenantA, base.documentId]);
          expect(state.rows[0]?.status).toBe("acknowledged");
          return { metadata: metadata(providerBytes, { itemId: base.itemId, name: "replace-ok.xlsx", eTag: providerETag }), bytes: providerBytes };
        },
      }),
      enqueue,
    };
    const published = await publishArtifact(actorA, { documentId: base.documentId, localVersionId: local.patched.version.id, baseVersionId: base.version.id, mode: "APP_ONLY_FILE_REPLACE" }, dependencies);
    expect(published).toMatchObject({ status: "verified", localVersionId: local.patched.version.id, baseVersionId: base.version.id });
    expect(published.readbackVersionId).not.toBe(local.patched.version.id);
    expect(replaceConditional).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith("sync_source", expect.objectContaining({ sourceScopeId: scopeId }), expect.stringContaining("artifact-publish-source-convergence"), actorA.correlationId);
    const countsBeforeReplay = await admin.query(
      `SELECT
        (SELECT count(*)::int FROM finnor_os.document_versions WHERE tenant_id=$1 AND document_id=$2) versions,
        (SELECT count(*)::int FROM finnor_os.business_events WHERE tenant_id=$1 AND entity_type='document' AND entity_id=$2 AND event_type='artifact_publish_verified') events`,
      [tenantA, base.documentId],
    );
    const replay = await publishArtifact(actorA, { documentId: base.documentId, localVersionId: local.patched.version.id, baseVersionId: base.version.id, mode: "APP_ONLY_FILE_REPLACE" }, dependencies);
    expect(replay).toMatchObject({ id: published.id, status: "verified", readbackVersionId: published.readbackVersionId });
    expect(replaceConditional).toHaveBeenCalledTimes(1);
    const countsAfterReplay = await admin.query(
      `SELECT
        (SELECT count(*)::int FROM finnor_os.document_versions WHERE tenant_id=$1 AND document_id=$2) versions,
        (SELECT count(*)::int FROM finnor_os.business_events WHERE tenant_id=$1 AND entity_type='document' AND entity_id=$2 AND event_type='artifact_publish_verified') events`,
      [tenantA, base.documentId],
    );
    expect(countsAfterReplay.rows[0]).toEqual(countsBeforeReplay.rows[0]);
  });

  it("classifies provider-only metadata normalization and fails an unexpected semantic readback", async () => {
    const normalizedBase = await bindProviderDocument("replace-normalized");
    const normalizedLocal = await createEditedDraft(normalizedBase);
    let normalizedBytes = normalizedBase.bytes;
    let normalizedETag = normalizedBase.eTag;
    const normalized = await publishArtifact(actorA, {
      documentId: normalizedBase.documentId,
      localVersionId: normalizedLocal.patched.version.id,
      baseVersionId: normalizedBase.version.id,
      mode: "APP_ONLY_FILE_REPLACE",
    }, {
      transport: async () => ({
        metadata: async () => metadata(normalizedBytes, { itemId: normalizedBase.itemId, name: "replace-normalized.xlsx", eTag: normalizedETag }),
        replaceConditional: async (input) => {
          normalizedBytes = Buffer.from(withProviderCoreNormalization(input.bytes));
          normalizedETag = '"etag-normalized-2"';
          return metadata(normalizedBytes, { itemId: normalizedBase.itemId, name: "replace-normalized.xlsx", eTag: normalizedETag });
        },
        download: async () => ({ metadata: metadata(normalizedBytes, { itemId: normalizedBase.itemId, name: "replace-normalized.xlsx", eTag: normalizedETag }), bytes: normalizedBytes }),
      }),
      enqueue: async () => undefined,
    });
    expect(normalized).toMatchObject({ status: "verified_provider_normalized", failure: null });
    expect(normalized.verificationDiff).toEqual([expect.objectContaining({ id: "docProps/core.xml", kind: "OPAQUE_PART_CHANGED" })]);

    const failedBase = await bindProviderDocument("replace-verification-failure");
    const failedLocal = await createEditedDraft(failedBase);
    const failed = await publishArtifact(actorA, {
      documentId: failedBase.documentId,
      localVersionId: failedLocal.patched.version.id,
      baseVersionId: failedBase.version.id,
      mode: "APP_ONLY_FILE_REPLACE",
    }, {
      transport: async () => ({
        metadata: async () => metadata(failedBase.bytes, { itemId: failedBase.itemId, name: "replace-verification-failure.xlsx", eTag: failedBase.eTag }),
        replaceConditional: async () => metadata(failedBase.bytes, { itemId: failedBase.itemId, name: "replace-verification-failure.xlsx", eTag: '"etag-failed-2"' }),
        download: async () => ({ metadata: metadata(failedBase.bytes, { itemId: failedBase.itemId, name: "replace-verification-failure.xlsx", eTag: '"etag-failed-2"' }), bytes: failedBase.bytes }),
      }),
      enqueue: async () => undefined,
    });
    expect(failed).toMatchObject({ status: "verification_failed", failure: "UNEXPECTED_PROVIDER_SEMANTIC_CHANGE" });
    const heads = (await getArtifact(actorA, failedBase.documentId)).heads;
    expect(heads.find((head) => head.kind === "current")?.version_id).toBe(failedBase.version.id);
    expect(heads.some((head) => head.kind === "published")).toBe(false);
  });

  it("detects remote provider change and never calls the conditional writer", async () => {
    const base = await bindProviderDocument("replace-conflict");
    const local = await createEditedDraft(base);
    const replaceConditional = vi.fn();
    const result = await publishArtifact(actorA, { documentId: base.documentId, localVersionId: local.patched.version.id, baseVersionId: base.version.id, mode: "APP_ONLY_FILE_REPLACE" }, {
      transport: async () => ({
        metadata: async () => metadata(base.bytes, { itemId: base.itemId, name: "replace-conflict.xlsx", eTag: '"remote-etag"' }),
        replaceConditional,
        download: async () => ({ metadata: metadata(base.bytes, { itemId: base.itemId, name: "replace-conflict.xlsx", eTag: '"remote-etag"' }), bytes: base.bytes }),
      }),
      enqueue: async () => undefined,
    });
    expect(result).toMatchObject({ status: "conflict", failure: "PROVIDER_HEAD_CHANGED" });
    expect(replaceConditional).not.toHaveBeenCalled();
    const events = await sourceEvents(base.documentId, base.version.id);
    expect(events).toEqual([expect.objectContaining({
      application_ref: `provider:${base.externalRefId}`,
      payload: expect.objectContaining({ versionId: result.readbackVersionId, previousVersionId: base.version.id }),
    })]);
  });

  it("recovers an ambiguous replacement by readback instead of issuing a blind retry", async () => {
    const base = await bindProviderDocument("replace-recover");
    const local = await createEditedDraft(base);
    let providerBytes = base.bytes;
    let providerETag = base.eTag;
    const replaceConditional = vi.fn(async (input: { bytes: Buffer }) => {
      providerBytes = Buffer.from(input.bytes);
      providerETag = '"etag-recovered"';
      throw new MicrosoftGraphError("provider_down", "connection lost after upload", 503, true);
    });
    const dependencies = {
      transport: async () => ({
        metadata: async () => metadata(providerBytes, { itemId: base.itemId, name: "replace-recover.xlsx", eTag: providerETag }),
        replaceConditional,
        download: async () => ({ metadata: metadata(providerBytes, { itemId: base.itemId, name: "replace-recover.xlsx", eTag: providerETag }), bytes: providerBytes }),
      }),
      enqueue: async () => undefined,
    };
    const first = await publishArtifact(actorA, { documentId: base.documentId, localVersionId: local.patched.version.id, baseVersionId: base.version.id, mode: "APP_ONLY_FILE_REPLACE" }, dependencies);
    expect(first.status).toBe("unknown_delivery");
    const recovered = await publishArtifact(actorA, { documentId: base.documentId, localVersionId: local.patched.version.id, baseVersionId: base.version.id, mode: "APP_ONLY_FILE_REPLACE" }, dependencies);
    expect(recovered).toMatchObject({ status: "verified", providerAck: expect.objectContaining({ recoveredAfterAmbiguousDelivery: true }) });
    expect(replaceConditional).toHaveBeenCalledTimes(1);
  });

  it.each(["create_transport", "recalculate_transport", "recalculate_after_session"] as const)("refuses sibling artifact effects after revocation at %s", async (fault) => {
    const createdLocal = fault === "create_transport" ? await createBlankArtifact(actorA, { kind: "xlsx", title: "sibling-create_transport.xlsx" }) : null;
    const base = createdLocal ? { documentId: createdLocal.documentId, version: createdLocal.version,
      bytes: (await withTenant(tenantA, db => loadDocumentVersion(db, tenantA, createdLocal.documentId, createdLocal.version.id)))!.bytes,
      itemId: "unbound-sibling", eTag: '"unbound-sibling"' } : await bindProviderDocument(`sibling-${fault}`);
    const calls: string[] = [];
    let revoked = false, error: string | null = null, result: unknown;
    const suspend = async () => {
      await admin.query("UPDATE finnor_os.users SET status='suspended' WHERE tenant_id=$1 AND id=$2", [tenantA, ownerA]); revoked = true;
    };
    try {
      try {
        if (fault === "create_transport") {
          result = await publishNewArtifactToMicrosoft(actorA, {
            documentId: base.documentId, localVersionId: base.version.id, integrationId, sourceScopeId: scopeId,
            driveId: "drive-p3", parentItemId: "root-p3", name: `sibling-${fault}.xlsx`, mode: "APP_ONLY_FILE_CREATE", conflictBehavior: "fail",
          }, {
            transport: async ({ mutationAudit }) => {
              if (mutationAudit) await suspend();
              return {
                createFile: async () => { calls.push("create_file"); return metadata(base.bytes, { itemId: "sibling-new-file", name: `sibling-${fault}.xlsx` }); },
                metadataByPath: async () => { throw new MicrosoftGraphError("not_found", "absent", 404, false); },
                download: async () => ({ metadata: metadata(base.bytes, { itemId: "sibling-new-file", name: `sibling-${fault}.xlsx` }), bytes: base.bytes }),
              };
            }, enqueue: async () => undefined,
          });
        } else {
          result = await recalculateArtifactWorkbook(actorA, {
            documentId: base.documentId, versionId: base.version.id, ranges: [{ worksheetId: "Assumptions", address: "D5:D6" }],
          }, { transports: async (_actor, audit) => {
            if (audit && fault === "recalculate_transport") await suspend();
            return {
              excel: {
                createSession: async () => { calls.push("create_session"); if (fault === "recalculate_after_session") await suspend(); return "sibling-session"; },
                calculate: async () => { calls.push("calculate"); },
                closeSession: async () => { calls.push("close_session"); },
                readRange: async () => ({ address: "D5:D6", values: [[25], [8]] }),
              }, file: {
                metadata: async () => metadata(base.bytes, { itemId: base.itemId, eTag: base.eTag }),
                download: async () => ({ metadata: metadata(base.bytes, { itemId: base.itemId, eTag: base.eTag }), bytes: base.bytes }),
              },
            };
          } });
        }
      } catch (e) { error = String(e); }
      const creations = (await admin.query("SELECT * FROM finnor_os.artifact_provider_creations WHERE tenant_id=$1 AND document_id=$2", [tenantA, base.documentId])).rows;
      const operations = (await admin.query("SELECT * FROM finnor_os.external_operations WHERE tenant_id=$1 AND owner_type='artifact_operation' AND owner_key=$2", [tenantA, fault === "create_transport" ? creations[0]?.id : base.documentId])).rows;
      const out = process.env.FINNOR_S6_NATIVE_EVIDENCE_DIR;
      if (out) { await mkdir(out, { recursive: true }); await writeFile(resolve(out, `artifact-sibling-${fault}.json`), JSON.stringify({ schema: "finnor.s6.artifact-sibling-challenge.v1",
        inputs: { actor: actorA, documentId: base.documentId, versionId: base.version.id, integrationId, sourceScopeId: scopeId },
        fault, revoked, calls, error, result, creations, operations, qualification: "Actual sibling artifact/authority/native operation owner; fixture provider primitives, no protected/live-provider admission" }, null, 2) + "\n"); }
      expect(revoked).toBe(true);
      expect(calls).toEqual(fault === "recalculate_after_session" ? ["create_session"] : []);
      expect(error ?? "").toMatch(/DENIED|suspend|authority/i);
      expect(operations).toHaveLength(1);
      expect(operations[0].status).toBe(fault === "recalculate_after_session" ? "unknown" : "failed");
    } finally { await admin.query("UPDATE finnor_os.users SET status='active' WHERE tenant_id=$1 AND id=$2", [tenantA, ownerA]); }
  });

  it("creates a new Microsoft file at the exact allowed target, verifies readback, and never silently renames", async () => {
    const local = await createBlankArtifact(actorA, { kind: "pptx", title: "New IC deck.pptx" });
    const bytes = (await withTenant(tenantA, (db) => loadDocumentVersion(db, tenantA, local.documentId, local.version.id)))!.bytes;
    let createSessions = 0, chunks = 0, providerBytes = Buffer.alloc(0);
    const requests: Array<{ method: string; path: string }> = [];
    const providerItem = () => ({ id: "created-deck", name: "New IC deck.pptx", size: providerBytes.length,
      eTag: '"created-1"', cTag: '"created-ctag"', file: { mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" } });
    const enqueue = vi.fn(async () => undefined);
    const dependencies = {
      transport: async ({ mutationAudit }: { mutationAudit?: MicrosoftGraphMutationAudit }) => {
        const client = artifactGraphFixture(mutationAudit, async (url, init) => {
          const path = new URL(String(url)).pathname, method = init?.method ?? "GET";
          requests.push({ method, path });
          if (method === "POST") {
            expect(path).toBe("/v1.0/drives/drive-p3/items/root-p3:/New%20IC%20deck.pptx:/createUploadSession");
            expect(JSON.parse(String(init?.body))).toEqual({ item: { "@microsoft.graph.conflictBehavior": "fail", name: "New IC deck.pptx" } });
            createSessions += 1; return Response.json({ uploadUrl: "https://fixture.sharepoint.com/upload/new-deck" });
          }
          if (method === "PUT") {
            expect(path).toBe("/upload/new-deck"); chunks += 1; providerBytes = Buffer.from(init!.body as Uint8Array);
            expect(providerBytes.equals(bytes)).toBe(true); return Response.json(providerItem());
          }
          if (method === "GET" && path.endsWith("/content")) return new Response(new Uint8Array(providerBytes));
          if (method === "GET") { expect(path.startsWith("/v1.0/drives/drive-p3/items/created-deck")).toBe(true); return Response.json(providerItem()); }
          throw new Error(`Unexpected creation request ${method} ${path}`);
        });
        return new MicrosoftDriveArtifactTransport(client, "delegated");
      }, enqueue,
    };
    const input = { documentId: local.documentId, localVersionId: local.version.id, integrationId, sourceScopeId: scopeId, driveId: "drive-p3", parentItemId: "root-p3", name: "New IC deck.pptx", mode: "APP_ONLY_FILE_CREATE" as const, conflictBehavior: "fail" as const };
    const created = await publishNewArtifactToMicrosoft(actorA, input, dependencies);
    expect(created).toMatchObject({ status: "verified", providerItemId: "created-deck", conflictBehavior: "fail" });
    expect(created.externalRefId).toMatch(/[0-9a-f-]{36}/);
    expect({ createSessions, chunks }).toEqual({ createSessions: 1, chunks: 1 });
    expect((await publishNewArtifactToMicrosoft(actorA, input, dependencies)).id).toBe(created.id);
    expect({ createSessions, chunks }).toEqual({ createSessions: 1, chunks: 1 });

    const evidence = await recordArtifactTransportEvidence("artifact-real-client-create", local.documentId, requests);
    if (evidence) {
      expect(evidence.invocations).toHaveLength(2);
      expect(evidence.invocations.every(row => row.outcome === "provider_acknowledged")).toBe(true);
    }

    const conflictLocal = await createBlankArtifact(actorA, { kind: "docx", title: "Existing name.docx" });
    const conflict = await publishNewArtifactToMicrosoft(actorA, { ...input, documentId: conflictLocal.documentId, localVersionId: conflictLocal.version.id, name: "Existing name.docx" }, {
      transport: async () => ({
        createFile: async () => { throw new MicrosoftGraphError("conflict", "name exists", 409, false); },
        metadataByPath: async () => { throw new Error("should not resolve before first create"); },
        download: async () => { throw new Error("should not download conflict"); },
      }),
      enqueue: async () => undefined,
    });
    expect(conflict).toMatchObject({ status: "conflict", failure: "PROVIDER_CREATE_NAME_CONFLICT", providerItemId: null });
  });

  it.each(["D5", "D6", "no_op"] as const)("does not promote partial %s readback; observation-only retry admits 47/47", async edit => {
    const {cases,baseReads,source,stamp,compact} = await import("../helpers/workbook-saved-calculation");
    const lane = edit==="no_op"?{dirty:source,saved:source,reads:baseReads}:cases[edit], base = await bindProviderDocument("typed-saved-"+edit,lane.dirty);
    const selected = lane.reads.find(r=>r.worksheetId==="Summary"&&r.address===(edit==="D6"?"D12":"D5"))!;
    const calls:Array<{method:string; path:string; session:string|null;etag:string}>=[]; let closed=false, failRange=false, saveTag=base.eTag, persisted=lane.dirty;
    const stages:unknown[]=[];
    const state=async()=>{
      const heads=(await admin.query("SELECT kind,version_id FROM finnor_os.document_version_heads WHERE tenant_id=$1 AND document_id=$2 ORDER BY kind",[tenantA,base.documentId])).rows;
      const events=(await admin.query("SELECT payload FROM finnor_os.business_events WHERE tenant_id=$1 AND entity_id=$2 AND event_type='artifact_excel_recalculated'",[tenantA,base.documentId])).rows;
      const verified=(await admin.query("SELECT s.version_id FROM finnor_os.artifact_ir_snapshots s JOIN finnor_os.document_versions v ON v.id=s.version_id WHERE v.tenant_id=$1 AND v.document_id=$2 AND s.calculation_status='verified'",[tenantA,base.documentId])).rows;
      const versions=(await admin.query("SELECT id,parent_version_id,provider_etag,byte_sha256 FROM finnor_os.document_versions WHERE tenant_id=$1 AND document_id=$2 ORDER BY version_ordinal",[tenantA,base.documentId])).rows;
      return {heads,events,verified,versions};
    };
    type DelayedView={bytes:Buffer;tag:string; signalRead:()=>void; release:Promise<void>};
    const run=async(observations:typeof lane.reads,late?:DelayedView)=>{
      const response = await recalculateArtifactWorkbook(actorA, {documentId:base.documentId,versionId:base.version.id,
        ranges:observations.map(({worksheetId,address})=>({worksheetId,address}))}, {transports: async (_actor, mutationAudit)=>{
        const client = artifactGraphFixture(mutationAudit, async (url,init)=>{
          const path=decodeURIComponent(new URL(String(url)).pathname), method=init?.method??"GET",session=new Headers(init?.headers).get("workbook-session-id");
          calls.push({method,path,session,etag:late?.tag??saveTag});expect(path.startsWith(`/v1.0/drives/drive-p3/items/${base.itemId}`)).toBe(true);
          if(method==="POST"){
            if(path.endsWith("/createSession")) {expect(JSON.parse(String(init?.body))).toEqual({persistChanges:true});return Response.json({id:"typed-saved"});}
            expect(session).toBe("typed-saved");
            if(path.endsWith("/calculate")) {expect(JSON.parse(String(init?.body))).toEqual({calculationType:"FullRebuild"});return Response.json({});}
            if(path.endsWith("/closeSession")) {closed=true;saveTag='"save-pending"';return new Response(null,{status:204});}
          }
          if(method==="GET"&&path.includes("/range(")){
            if(failRange) return Response.json({error:{code:"serviceUnavailable",message:"fixture range read temporarily unavailable"}},{status:503});
            const obs=observations.find(o=>path.endsWith(`/worksheets/${o.worksheetId}/range(address='${o.address}')`));
            expect(obs).toBeDefined(); return Response.json(obs!.value);
          }
          if(method==="GET"&&path.endsWith("/content")){
            if(late){late.signalRead();await late.release;}
            return new Response(new Uint8Array(late?.bytes??persisted));
          }
          if(method==="GET") return Response.json({id:base.itemId,name:"typed-saved.xlsx",size:(late?.bytes??persisted).length,eTag:late?.tag??saveTag,file:{mimeType:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}});
          throw new Error("Unexpected fixture request "+method+" "+path);
        });
        return {excel:new MicrosoftDelegatedExcelTransport(client),file:new MicrosoftDriveArtifactTransport(client,"delegated")};
      }});
      const snapshot={response,...await state()};stages.push(snapshot); return snapshot;
    };
    const first=await run([selected]);
    expect(first.response).toMatchObject(edit==="no_op"?{status:"ranges_verified",coveredFormulas:1}:{status:"stale",reason:"EXCEL_SAVED_CALCULATION_INCOMPLETE",outputs:[]});
    expect(closed).toBe(true);
    persisted=edit==="no_op"?lane.saved:stamp(lane.saved); saveTag='"saved-after-close"';
    failRange=true;
    let transient:unknown;
    try { await run([selected]); } catch(error){transient=error;}
    expect(transient).toMatchObject({kind:"provider_down",status:503,retryable:true});
    const failure={response:{status:"local_transport_error",http:503},...await state()};stages.push(failure);
    failRange=false;
    const second=await run([selected]);
    expect(second.response).toMatchObject({status:"ranges_verified",sourceVersionId:base.version.id,coveredFormulas:1,formulaCount:47,outputs:[selected]});
    for(const result of [first,failure,second]) {
      expect(result.events).toHaveLength(0);expect(result.verified).toHaveLength(0);expect(result.heads.map(h=>h.version_id)).toEqual([base.version.id,base.version.id]);
      expect(result.versions).toHaveLength(1);expect(result.versions[0].id).toBe(base.version.id);
    }
    const grouped=compact(lane.reads); let atomic:unknown=null,race:unknown=null, legacy:unknown=null;
    async function operationState() {
      return (await admin.query("SELECT id,version,status,execution_state,verification_status,response FROM finnor_os.external_operations WHERE tenant_id=$1 AND owner_type='artifact_operation' AND owner_key=$2",[tenantA,base.documentId])).rows[0];
    }
    if(edit==="D5"){
      // A fixture-only statement failure at the final event is after the version,
      // snapshot, both heads and logical reconciliation within the same transaction.
      const suffix=randomUUID().replaceAll("-",""), fn="injected_recalc_"+suffix;
      await admin.query(`CREATE FUNCTION finnor_os.${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture_failed_final_calculation_event'; END $$`);
      await admin.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON finnor_os.business_events FOR EACH ROW WHEN(NEW.entity_id='${base.documentId}' AND NEW.event_type='artifact_excel_recalculated') EXECUTE FUNCTION finnor_os.${fn}()`);
      try{
        let failure:unknown; try{await run(grouped);}catch(e){failure=e;}
        const op=await operationState(), snap=await state();
        const cause=(failure instanceof Error && failure.cause instanceof Error)?failure.cause.message:"";
        expect(cause).toBe("fixture_failed_final_calculation_event");
        expect(op).toMatchObject({status:"succeeded",execution_state:"awaiting_observation",verification_status:"awaiting_observation"});
        expect(snap.versions).toHaveLength(1);expect(snap.verified).toHaveLength(0);expect(snap.events).toHaveLength(0);
        expect(snap.heads.map(h=>h.version_id)).toEqual([base.version.id,base.version.id]);
        atomic={fault:"injected_final_event_statement_failure",databaseError:cause,snapshot:snap,operation:op};
      }finally{await admin.query(`DROP TRIGGER ${fn} ON finnor_os.business_events`);await admin.query(`DROP FUNCTION finnor_os.${fn}()`);}
    }
    let lateResult:Promise<string>|undefined,resumeLate:()=>void=()=>{};
    if(edit==="D5"){
      let reached:()=>void=()=>{};const atContent=new Promise<void>(r=>{reached=r;});const release=new Promise<void>(r=>{resumeLate=r;});
      // One earlier observation reads a genuinely different saved fixture. Hold its
      // content until the valid observer commits, then allow it to finish.
      lateResult=run(grouped,{bytes:cases.D9.dirty,tag:'"earlier-divergent-observation"',signalRead:reached,release})
        .then(()=>"unexpected promotion",e=>String(e)); await atContent;
    }
    const finalStart=calls.length;
    const third=await run(grouped).finally(()=>resumeLate());
    expect(third.response.status).toBe("verified"); if(third.response.status!=="verified") throw Error("missing verified result");
    const savedId=third.response.versionId;
    expect(third.verified).toEqual([{version_id:savedId}]);expect(third.versions).toHaveLength(2);
    expect(third.heads.map(h=>h.version_id)).toEqual([savedId,savedId]);
    expect(third.events).toHaveLength(1); expect(third.events[0].payload.documentVersionId).toBe(savedId);
    expect(calls.filter(c=>c.method==="POST").map(c=>c.path.split("/").at(-1))).toEqual(["createSession","calculate","closeSession"]);
    expect(calls.slice(finalStart).filter(c=>c.path.includes("/range(")&&c.session===null)).toHaveLength(3);
    if(lateResult){
      const error=await lateResult, op=await operationState(), snap=await state();
      expect(error).toContain("External operation changed before divergent observation was recorded");
      expect(op).toMatchObject({status:"succeeded",execution_state:"reconciled",verification_status:"verified"});
      expect(snap.verified).toHaveLength(1);expect(snap.events).toHaveLength(1);expect(snap.versions).toHaveLength(2);
      race={fault:"different_read_released_after_original_reconciliation",error,operation:op,snapshot:snap};
    }
    const loaded=await withTenant(tenantA,db=>loadDocumentVersion(db,tenantA,base.documentId,savedId));
    expect(loaded?.version).toMatchObject({id:savedId,parent_version_id:base.version.id,provider_etag:saveTag,byte_sha256:sha256(persisted)});
    expect(loaded!.bytes.equals(persisted)).toBe(true);
    const { browserHttpFixture } = await import("../../scripts/v2/browser-http-fixture.mjs");
    const reader = await browserHttpFixture(admin, tenantA, ownerA, ownerA);
    let http: Response;
    try {
      http = await reader.readResponse("documents/" + base.documentId, { versionId: savedId });
      expect(reader.observed.userRequests).toBeGreaterThan(0);
    } finally { await reader.close(); }
    expect(http.status).toBe(200);const served=Buffer.from(await http.arrayBuffer());expect(served.equals(persisted)).toBe(true);
    const readback={savedId,parent:loaded!.version.parent_version_id,eTag:loaded!.version.provider_etag,sourceSha:sha256(base.bytes),
      expectedSha:sha256(persisted),dbBytesSha:sha256(loaded!.bytes),historicalHttpStatus:http.status,historicalHttpSha:sha256(served),bytes:served.length,
      finalRangeGETs:calls.slice(finalStart).filter(c=>c.path.includes("/range(")).length};
    // Verify the actual normal historical body is retained in the evidence capsule, not only its digest.
    const proofDir=process.env.FINNOR_S6_NATIVE_EVIDENCE_DIR;
    if(proofDir) {await mkdir(proofDir,{recursive:true});await writeFile(resolve(proofDir,"saved-"+edit+".xlsx"),served);}
    const originalEnd=calls.length;
    const same=await run(grouped); const afterSame=calls.length;
    // A legitimate later manual version becomes current under the canonical document owner;
    // it does not change the authority or identity of the original FullRebuild.
    const independent = await withTenant(tenantA,db=>appendDocumentVersion(db,{
      tenantId:tenantA,documentId:base.documentId,bytes:cases.D9.dirty,mediaType:loaded!.version.media_type,format:"xlsx",origin:"manual_upload",
      actor:ownerA,parentVersionId:savedId,head:{kind:"current",key:"default",expectedVersionId:savedId},
    }));
    saveTag='"unrelated-later-save"'; persisted=stamp(lane.saved,"2026-12-11T00:01:00Z");
    const later=await run(grouped);
    const terminal={sameRead:same.response,laterRead:later.response,independentVersion:independent.id,originalEnd,
      requestsOnSameReplay:afterSame-originalEnd,requestsOnLaterReplay:calls.length-afterSame, laterHeads:later.heads, laterVersions:later.versions,originalEvent:third.events[0]};
    if(edit==="D5"){
      // Model a historical terminal row whose original byte witness was never
      // recorded. It is not authority to bind the latest observed remote save.
      const op=await operationState();
      try{
        await admin.query("UPDATE finnor_os.external_operations SET response=response-'readbackByteSha256' WHERE id=$1",[op.id]);
        const v=await run(grouped);expect(v.response).toMatchObject({status:"stale",reason:"EXCEL_TERMINAL_WITNESS_UNAVAILABLE",outputs:[]});
        expect(v.versions).toHaveLength(3);expect(v.events).toHaveLength(1);expect(v.heads).toEqual(later.heads);
        legacy={absent:"readbackByteSha256",snapshot:v};
      }finally{await admin.query("UPDATE finnor_os.external_operations SET response=$2::jsonb WHERE id=$1",[op.id,JSON.stringify(op.response)]);}
    }
    const evidence=await recordArtifactTransportEvidence("artifact-typed-calculation-"+edit,base.documentId,{edit,stages,calls,readback,terminal,atomic,race,legacy});
    if(evidence){expect(evidence.invocations).toHaveLength(3);expect(evidence.operations[0].verification_status).toBe("verified");}
    for(const result of [same,later]) {expect(result.response).toMatchObject({status:"verified",versionId:savedId,outputSource:"stored_readback"});
      expect(result.response.outputs).toMatchObject(grouped.map(x=>({worksheetId:x.worksheetId,address:x.address,value:{values:x.value.values,valueTypes:x.value.valueTypes}})));
      expect(result.events).toHaveLength(1);expect(result.events[0].payload.documentVersionId).toBe(savedId);}
    expect(same.versions).toHaveLength(2);expect(later.versions).toHaveLength(3);
    expect(later.heads).toEqual([{kind:"current",version_id:independent.id},{kind:"provider",version_id:savedId}]);
    expect(calls.length).toBe(originalEnd);
  },120_000);

  it.each(["exact", "wrong_record_readback"] as const)("uses delegated Excel sessions and exact readback at %s", async (readback) => {
    const base = await bindProviderDocument("recalculate");
    const requests: Array<{ method: string; path: string }> = [];
    const item = { id: base.itemId, name: "recalculate.xlsx", size: base.bytes.length,
      eTag: base.eTag, cTag: '"recalc-ctag"', file: { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } };
    let result: unknown, error: string | null = null;
    try { result = await recalculateArtifactWorkbook(actorA, { documentId: base.documentId, versionId: base.version.id, ranges: [{ worksheetId: "Assumptions", address: "D5:D6" }] }, {
      transports: async (_actor, mutationAudit) => {
        const client = artifactGraphFixture(mutationAudit, async (url, init) => {
          const path = new URL(String(url)).pathname, method = init?.method ?? "GET";
          requests.push({ method, path });
          expect(path.startsWith(`/v1.0/drives/drive-p3/items/${base.itemId}`)).toBe(true);
          if (method === "POST" && path.endsWith("/createSession")) {
            expect(JSON.parse(String(init?.body))).toEqual({ persistChanges: true }); return Response.json({ id: "session-p3" });
          }
          if (method === "POST") {
            expect(new Headers(init?.headers).get("workbook-session-id")).toBe("session-p3");
            if (path.endsWith("/calculate")) { expect(JSON.parse(String(init?.body))).toEqual({ calculationType: "FullRebuild" }); return Response.json({}); }
            if (path.endsWith("/closeSession")) return new Response(null, { status: 204 });
          }
          if (method === "GET" && path.includes("/range(")) return Response.json({ address: "Assumptions!D5:D6", values: [[25], [8]], valueTypes: [["Integer"], ["Integer"]] });
          if (method === "GET" && path.endsWith("/content")) return new Response(new Uint8Array(base.bytes));
          if (method === "GET") return Response.json({ ...item, id: readback === "wrong_record_readback" && requests.some(row => row.path.endsWith("/closeSession")) ? "decoy-calculation-item" : base.itemId });
          throw new Error(`Unexpected recalculation request ${method} ${path}`);
        });
        return { excel: new MicrosoftDelegatedExcelTransport(client), file: new MicrosoftDriveArtifactTransport(client, "delegated") };
      },
    }); } catch (e) { error = String(e); }
    if (readback === "exact") { expect(error).toBeNull(); expect(result).toMatchObject({ status: "ranges_verified", coveredFormulas: 0, formulaCount: 47, outputs: [{ worksheetId: "Assumptions", address: "D5:D6", value: { address: "Assumptions!D5:D6", values: [[25], [8]] } }] }); }
    expect(requests.filter(row => row.method === "POST").map(row => row.path.split("/").at(-1))).toEqual(["createSession", "calculate", "closeSession"]);
    const evidence = await recordArtifactTransportEvidence(`artifact-real-client-recalculation-${readback}`, base.documentId, { readback, requests, error, result });
    if (evidence) {
      expect(evidence.invocations).toHaveLength(3);
      expect(evidence.invocations.every(row => row.outcome === "provider_acknowledged")).toBe(true);
      if (readback === "wrong_record_readback") expect(evidence.operations[0].verification_status).not.toBe("verified");
    }
    if (readback === "wrong_record_readback") { expect(error ?? "").toMatch(/TARGET|identity|DriveItem ID/i); return; }

    const unavailable = await bindProviderDocument("recalculate-unavailable");
    const stale = await recalculateArtifactWorkbook(actorA, { documentId: unavailable.documentId, versionId: unavailable.version.id, ranges: [{ worksheetId: "Assumptions", address: "D5" }] }, {
      transports: async () => { throw new ProviderAuthError("blocked_config", "No delegated profile"); },
    });
    expect(stale).toEqual({ status: "stale", versionId: unavailable.version.id, reason: "DELEGATED_EXCEL_UNAVAILABLE", outputs: [] });
  });
});
