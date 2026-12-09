import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closePool, configureTenantVertical } from "@finnor/db";
import * as databaseOwner from "@finnor/db";
import * as workAccess from "../../apps/api/lib/work-access";
import { bindArtifact, createBlankArtifactBytes, getArtifactBytes, ingestArtifact } from "@finnor/artifacts";
import { OfficePackage, writeZip } from "@finnor/ooxml";
import { buildMemorySnapshot, ingestMemory, querySemantic, refreshCurrentSemanticHits } from "@finnor/memory";
import { reviewFinancialDocuments } from "../../packages/private-equity/src/document-financial-review";
import * as documentsParser from "../../packages/private-equity/src/evidence-execution/documents-parser";
import type { PeMutationContext } from "../../packages/private-equity/src/types";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import { migrate } from "../../packages/db/migrate";
import { browserHttpFixture } from "../../scripts/v2/browser-http-fixture.mjs";
import { readAnswerResult } from "../../../src/components/centropy/canvas/answer-result";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL;
const available = await (async () => {
  if (!ADMIN_URL) return false;
  assertDisposableDatabaseTarget(ADMIN_URL, "financial source disposition integration");
  const client = new pg.Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 2_000 });
  try { await client.connect(); return true; } catch { return false; } finally { await client.end().catch(() => undefined); }
})();

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

/** The existing P4 registered Financials table contract from
 * scripts/p4/document-fixtures.py, carried in real native workbook bytes. Use the
 * existing blank Office package so this regression requires no Python/font stack. */
function financialWorkbook(entityId: string, value: string): Buffer {
  const headers = ["entityId", "metricKey", "value", "periodStart", "periodEnd", "currencyCode", "frequency",
    "unit", "calendar", "consolidation", "instrument", "scale", "sign"];
  const row = [entityId, "EBITDA", value, "2025-01-01T00:00:00.000Z", "2025-12-31T00:00:00.000Z", "USD", "annual",
    "currency", "OWNER_RECORDED", "OWNER_SUBJECT_ONLY", "UNSPECIFIED", "1", "AS_RECORDED"];
  const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const sheetRows = [headers, row].map((cells, rowIndex) => `<row r="${rowIndex + 1}">${cells.map((text, column) =>
    `<c r="${String.fromCharCode(65 + column)}${rowIndex + 1}" t="inlineStr"><is><t>${escape(text)}</t></is></c>`).join("")}</row>`).join("");
  const pkg = new OfficePackage(createBlankArtifactBytes("xlsx"));
  const parts = new Map([...pkg.parts].map(([name, part]) => [name, part.bytes]));
  parts.set("xl/workbook.xml", Buffer.from(parts.get("xl/workbook.xml")!.toString().replace('name="Sheet1"', 'name="Financials"')));
  parts.set("xl/worksheets/sheet1.xml", Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:M2"/><sheetData>${sheetRows}</sheetData></worksheet>`));
  return writeZip(parts);
}

describe.skipIf(!available)("mixed financial result survives source withdrawal", () => {
  const tenantId = randomUUID(), ownerId = randomUUID(), otherId = randomUUID(), companyId = randomUUID(), roleId = randomUUID();
  const ctx: PeMutationContext = { auth: { tenantId, userId: ownerId, employeeId: ownerId, role: "owner" },
    provenance: { sourceSystem: "test:financial-source-disposition", createdBy: ownerId } };
  const root = { entityType: "external_organization" as const, entityId: companyId };
  const originalDatabase = process.env.DATABASE_URL;
  let admin: pg.Client;
  let http: Awaited<ReturnType<typeof browserHttpFixture>>;
  const observed: Record<string, unknown> = {};

  beforeAll(async () => {
    process.env.DATABASE_URL = ADMIN_URL;
    await migrate(ADMIN_URL);
    admin = new pg.Client({ connectionString: ADMIN_URL }); await admin.connect();
    await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app' NOSUPERUSER NOBYPASSRLS");
    await admin.query("SET app.test_vertical_mode='explicit'");
    await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'Financial disposition replay')", [tenantId, randomUUID()]);
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active')", [ownerId, tenantId, `${ownerId}@disposition.test.invalid`]);
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active')", [otherId, tenantId, `${otherId}@disposition.test.invalid`]);
    await admin.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,'Disposable retained company','other')", [companyId, tenantId, randomUUID()]);
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Financial replay authority')", [roleId, tenantId, `financial-${roleId}`]);
    await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) VALUES($1,$2,$3,'{\"kind\":\"tenant\"}'::jsonb)", [tenantId, ownerId, roleId]);
    await admin.query("INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required) VALUES($1,$2,'*','*','allow','high',false)", [tenantId, roleId]);
    const app = new URL(ADMIN_URL!); app.username = "finnor_app"; app.password = "finnor_app";
    await closePool(); process.env.DATABASE_URL = app.toString();
    await configureTenantVertical({ tenantId, verticalKey: "private_equity", expectedVersion: 0, createdBy: ownerId, sourceSystem: "test:financial-source-disposition" });
    http = await browserHttpFixture(admin, tenantId, ownerId, otherId);
  }, 120_000);

  afterAll(async () => {
    const destination = process.env.FINNOR_FINANCIAL_DISPOSITION_READBACK_FILE;
    if (destination) {
      await mkdir(dirname(resolve(destination)), { recursive: true });
      await writeFile(destination, JSON.stringify({ schema: "finnor.financial-source-readback.v1", tenantId,
        scope: "Actual financial comparison owner, signed Work and native artifact routes, memory retrieval, and current authorization races. Only reached assertions are recorded; overall status is in the separate Vitest receipt.", observed }, null, 2) + "\n");
    }
    vi.restoreAllMocks(); await http?.close(); await closePool(); await admin?.end();
    if (originalDatabase === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = originalDatabase;
  });

  it("regroups eligible exact assertions after an in-flight archive and parses each unchanged source once", async () => {
    const artifacts: Array<Awaited<ReturnType<typeof ingestArtifact>> & { bytes: Buffer; value: string }> = [];
    for (const [title, value] of [["Withdrawn management", "20000000"], ["Retained diligence", "18000000"], ["Retained reconciled", "19000000"]] as const) {
      const bytes = financialWorkbook(companyId, value);
      const artifact = await ingestArtifact(ctx.auth, { title: `${title}.xlsx`, bytes, origin: "manual_upload" });
      const anchor = artifact.ir.nodes.find(node => node.id === "cell:1!C2");
      expect(anchor).toBeDefined();
      await bindArtifact(ctx.auth, artifact.documentId, { versionId: artifact.version.id,
        anchorId: anchor!.id, anchorHash: anchor!.hash, targetKind: "canonical_entity", targetId: companyId, targetEntityType: "external_organization" });
      artifacts.push({ ...artifact, bytes, value });
    }
    const before = await reviewFinancialDocuments(ctx, root);
    expect(before.review).toMatchObject({ documentsReviewed: 3, comparableGroups: 1,
      findings: [{ spread: "2000000", assertions: [{ value: "18000000" }, { value: "19000000" }, { value: "20000000" }] }] });
    observed.initialSources = artifacts.map(artifact => ({ documentId: artifact.documentId, versionId: artifact.version.id,
      byteSha256: artifact.version.byte_sha256, value: artifact.value }));
    observed.initialComparison = { digest: before.digest, review: before.review };
    // Persisted receipts used the original SELECT row property order. Changing
    // query composition must not invalidate an otherwise unchanged source cut.
    const legacyCatalog = (await admin.query(`
      SELECT d.id::text,d.title,v.id::text AS "versionId",v.format,v.origin,v.byte_sha256 AS sha256,
        v.size_bytes::int AS size,true AS "currentVersionBound"
      FROM finnor_os.documents d JOIN finnor_os.document_version_heads h ON h.tenant_id=d.tenant_id AND h.document_id=d.id
        AND h.kind='current' AND h.head_key='default'
      JOIN finnor_os.document_versions v ON v.tenant_id=h.tenant_id AND v.document_id=d.id AND v.id=h.version_id
      WHERE d.tenant_id=$1 AND d.id=ANY($2::uuid[]) AND d.archived_at IS NULL ORDER BY d.id`,
    [tenantId, artifacts.map(artifact => artifact.documentId)])).rows;
    expect(before.digest).toBe(createHash("sha256").update(JSON.stringify({ subject: root, catalog: legacyCatalog }))
      .update(JSON.stringify(before.review)).digest("hex"));
    const intake = await http.request("actions", {
      instruction: "What is the valuation impact of conflicting EBITDA across this deal's documents at 8x EV/EBITDA?",
      channel: "text", idempotencyKey: randomUUID(), activeContext: {
        version: 1, capturedAt: new Date().toISOString(), source: "text", businessRoot: root,
        selectedEntities: [], excludedEntities: [], filters: [],
        surface: { id: "world", route: "/centropy", spatialState: "detail" },
      },
    });
    expect(intake.status).toBe(201);
    const workId = intake.body.workId;
    const workBefore = await http.read(`works/${workId}`);
    expect(workBefore.body.work.documentReview).toMatchObject({ status: "reviewed", documentsReviewed: 3 });
    const receiptBefore = workBefore.body.work.work.finalOutcome;

    const entered = deferred(), resume = deferred();
    const parsedCounts = new Map<string, number>();
    const nativeParse = documentsParser.parseRegisteredFinancialDocument;
    let paused = false;
    const parse = vi.spyOn(documentsParser, "parseRegisteredFinancialDocument").mockImplementation(async input => {
      parsedCounts.set(input.version, (parsedCounts.get(input.version) ?? 0) + 1);
      const extraction = await nativeParse(input);
      if (!paused) { paused = true; entered.release(); await resume.promise; }
      return extraction;
    });
    const pending = reviewFinancialDocuments(ctx, root);
    let current: Awaited<ReturnType<typeof reviewFinancialDocuments>>;
    try {
      await entered.promise;
      await admin.query("UPDATE finnor_os.documents SET archived_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [tenantId, artifacts[0]!.documentId]);
      resume.release();
      current = await pending;
    } finally { resume.release(); parse.mockRestore(); }

    expect(current.review).toMatchObject({ status: "reviewed", coverage: "registered_sources", documentsReviewed: 2, comparableGroups: 1,
      findings: [{ spread: "1000000", assertions: [
        { value: "18000000", source: { documentId: artifacts[1]!.documentId, versionId: artifacts[1]!.version.id, sha256: artifacts[1]!.version.byte_sha256, anchor: { sheet: "Financials", cell: "C2" } } },
        { value: "19000000", source: { documentId: artifacts[2]!.documentId, versionId: artifacts[2]!.version.id, sha256: artifacts[2]!.version.byte_sha256, anchor: { sheet: "Financials", cell: "C2" } } },
      ] }] });
    expect(current.digest).not.toBe(before.digest);
    expect([...parsedCounts.values()]).toEqual([1, 1, 1]);
    expect(await reviewFinancialDocuments(ctx, root)).toEqual(current);
    observed.recomputedComparison = { withdrawnDocumentId: artifacts[0]!.documentId, digest: current.digest, review: current.review,
      parsesByExactVersion: Object.fromEntries(parsedCounts), independentlyRepeatedOwnerReadEqual: true };
    const workAfter = await http.read(`works/${workId}`);
    expect(workAfter.status).toBe(200);
    expect(workAfter.body.work.documentReview).toEqual({ status: "stale" });
    expect(workAfter.body.work.currentDocumentReview).toEqual(current.review);
    expect(workAfter.body.work.work.finalOutcome).toEqual(receiptBefore);
    const canvas = readAnswerResult(workAfter.body.work);
    expect(canvas?.documentReview).toEqual({ status: "stale" });
    expect(canvas?.currentDocumentReview).toEqual(current.review);
    expect(canvas?.currentDocumentReview).not.toHaveProperty("valuation");
    const foreignWork = await http.read(`works/${workId}`, "other");
    expect(foreignWork.status).toBe(404);
    const staleExport = await http.readResponse(`works/${workId}`, { export: "valuation-brief" });
    expect(staleExport.status).toBe(409);
    observed.signedWorkRead = { workId, status: workAfter.status,
      documentReview: workAfter.body.work.documentReview, currentDocumentReview: workAfter.body.work.currentDocumentReview,
      savedFinalOutcome: workAfter.body.work.work.finalOutcome, savedFinalOutcomeUnchanged: true,
      canvasCurrentDocumentReview: canvas!.currentDocumentReview,
      foreignEmployeeStatus: foreignWork.status, staleValuationExportStatus: staleExport.status,
      staleValuationExportBody: await staleExport.json() };
    const history = await getArtifactBytes(ctx.auth, artifacts[0]!.documentId, artifacts[0]!.version.id);
    expect(history.bytes).toEqual(artifacts[0]!.bytes);
    observed.exactHistoricalArtifact = { documentId: artifacts[0]!.documentId, versionId: history.version.id,
      byteSha256: createHash("sha256").update(history.bytes).digest("hex"), originalNativeBytesEqual: true };

    // The snapshot may have deduplicated equal content before later directory
    // work completes. Withdraw whichever exact source it selected, then require
    // the final memory owner to recover the still-eligible duplicate source.
    const duplicate = await ingestArtifact(ctx.auth, { title: "Retained duplicate.xlsx", bytes: artifacts[1]!.bytes, origin: "manual_upload" });
    const equalSources = [artifacts[1]!, duplicate];
    const sourceText = JSON.stringify(artifacts[1]!.ir.nodes.find(node => node.id === "cell:1!C2")!.data);
    for (const source of equalSources) {
      expect(await ingestMemory({ tenantId, sourceDocId: `artifact:${source.documentId}`, documentId: source.documentId,
        documentVersionId: source.version.id, text: sourceText, sourceKind: "artifact_document_version",
        provenance: { semanticHash: source.ir.semanticHash } })).toBe(1);
    }
    const deduplicated = await buildMemorySnapshot({ tenantId, semanticQuery: sourceText, semanticLimit: 5 });
    expect(deduplicated.semantic).toHaveLength(1);
    const withdrawnId = deduplicated.semantic[0]!.documentId!;
    const retainedSource = equalSources.find(source => source.documentId !== withdrawnId)!;
    await admin.query("UPDATE finnor_os.documents SET archived_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [tenantId, withdrawnId]);
    const refreshed = await refreshCurrentSemanticHits(tenantId, sourceText, deduplicated.semantic, 5);
    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]).toMatchObject({ documentId: retainedSource.documentId, documentVersionId: retainedSource.version.id,
      chunk: deduplicated.semantic[0]!.chunk, contentHash: deduplicated.semantic[0]!.contentHash });
    const independentlyRead = await querySemantic(tenantId, sourceText, 5);
    expect(independentlyRead.map(hit => hit.id)).toEqual(refreshed.map(hit => hit.id));
    observed.sameContentAlternate = { withdrawnDocumentId: withdrawnId, retainedDocumentId: retainedSource.documentId,
      retainedVersionId: retainedSource.version.id, contentHash: refreshed[0]!.contentHash,
      refreshedChunkIds: refreshed.map(hit => hit.id), independentlyReadChunkIds: independentlyRead.map(hit => hit.id) };

    // Authentication has completed, but the native document owner has not yet
    // selected its source cut. A suspension that wins this fence must deny the
    // bytes, including explicitly requested historical bytes.
    const nativeReadEntered = deferred(), nativeReadResume = deferred();
    const nativeFence = databaseOwner.lockSourceDispositionTx;
    let nativeReadPaused = false;
    const fence = vi.spyOn(databaseOwner, "lockSourceDispositionTx").mockImplementation(async (...args) => {
      if (!nativeReadPaused) { nativeReadPaused = true; nativeReadEntered.release(); await nativeReadResume.promise; }
      return nativeFence(...args);
    });
    const blockedRead = http.readResponse(`documents/${artifacts[0]!.documentId}`, { versionId: artifacts[0]!.version.id });
    try {
      await nativeReadEntered.promise;
      await admin.query("UPDATE finnor_os.users SET status='suspended' WHERE tenant_id=$1 AND id=$2", [tenantId, ownerId]);
      nativeReadResume.release();
      const refused = await blockedRead;
      expect(refused.status).toBe(404);
      const refusalBody = await refused.json();
      expect(refusalBody).toMatchObject({ code: "DOCUMENT_NOT_FOUND" });
      observed.nativeReadSuspension = { status: refused.status, body: refusalBody };
    } finally {
      nativeReadResume.release(); fence.mockRestore();
      await admin.query("UPDATE finnor_os.users SET status='active' WHERE tenant_id=$1 AND id=$2", [tenantId, ownerId]);
    }
    const historicalDownload = await http.readResponse(`documents/${artifacts[0]!.documentId}`, { versionId: artifacts[0]!.version.id });
    expect(historicalDownload.status).toBe(200);
    const historicalBytes = Buffer.from(await historicalDownload.arrayBuffer());
    expect(historicalBytes).toEqual(artifacts[0]!.bytes);
    observed.signedHistoricalDownload = { status: historicalDownload.status, documentId: artifacts[0]!.documentId,
      versionId: artifacts[0]!.version.id, byteSha256: createHash("sha256").update(historicalBytes).digest("hex"), originalNativeBytesEqual: true };

    // Occupy every configured pool slot with an authorized read at its fence.
    // Each request must finish using that same client: nested owner transactions
    // would all wait for unavailable extra slots and fail their acquisition limit.
    const poolSize = databaseOwner.getPool().options.max!;
    const atCapacity = deferred(), releaseReaders = deferred();
    const scopedClients = new Set<Parameters<typeof nativeFence>[0]>();
    const concurrentFence = vi.spyOn(databaseOwner, "lockSourceDispositionTx").mockImplementation(async (...args) => {
      await nativeFence(...args);
      if (!scopedClients.has(args[0])) {
        scopedClients.add(args[0]);
        if (scopedClients.size === poolSize) atCapacity.release();
        await releaseReaders.promise;
      }
    });
    const selected = artifacts[0]!;
    const reads = Array.from({ length: poolSize }, (_, index) => index % 3 === 0
      ? http.readResponse(`documents/${selected.documentId}`, { versionId: selected.version.id })
      : index % 3 === 1
        ? http.readResponse(`documents/${selected.documentId}/artifact`, { versionId: selected.version.id })
        : http.readResponse(`documents/${selected.documentId}/artifact/ir/${selected.version.id}`, { address: "C2" }));
    const allReads = Promise.all(reads);
    try {
      await Promise.race([atCapacity.promise, allReads.then(() => { throw new Error("Readers did not reach the configured pool capacity"); })]);
      releaseReaders.release();
      const results = await allReads;
      expect(results.map(result => result.status)).toEqual(Array(poolSize).fill(200));
      for (let index = 0; index < results.length; index++) {
        const result = results[index]!;
        if (index % 3 === 0) expect(Buffer.from(await result.arrayBuffer())).toEqual(selected.bytes);
        else if (index % 3 === 1) expect(await result.json()).toMatchObject({ version: { id: selected.version.id } });
        else expect(await result.json()).toMatchObject({ nodes: [{ id: "cell:1!C2", data: { value: selected.value } }] });
      }
      observed.fullPoolAuthorizedReads = { configuredPoolSize: poolSize, completedStatuses: results.map(result => result.status),
        sourceDocumentId: selected.documentId, sourceVersionId: selected.version.id,
        nativeBytesEqual: true, metadataVersionEqual: true, irCell: "cell:1!C2", irValue: selected.value };
    } finally {
      releaseReaders.release(); concurrentFence.mockRestore();
      await Promise.allSettled(reads);
    }

    // The composite Work read has already assembled its result. A suspension
    // before its final owner cut must still prevent that result from escaping.
    const workReadEntered = deferred(), workReadResume = deferred();
    const workCut = workAccess.requireVisibleWorkDispositionCut;
    let workCuts = 0;
    const cuts = vi.spyOn(workAccess, "requireVisibleWorkDispositionCut").mockImplementation(async (...args) => {
      if (++workCuts === 2) { workReadEntered.release(); await workReadResume.promise; }
      return workCut(...args);
    });
    const pendingWork = http.read(`works/${workId}`);
    try {
      await workReadEntered.promise;
      await admin.query("UPDATE finnor_os.users SET status='suspended' WHERE tenant_id=$1 AND id=$2", [tenantId, ownerId]);
      workReadResume.release();
      const deniedWork = await pendingWork;
      expect(deniedWork.status).toBe(404);
      expect(deniedWork.body).not.toHaveProperty("work");
      observed.workReadSuspension = { status: deniedWork.status, body: deniedWork.body, workBodyAbsent: true };
    } finally {
      workReadResume.release(); cuts.mockRestore();
      await admin.query("UPDATE finnor_os.users SET status='active' WHERE tenant_id=$1 AND id=$2", [tenantId, ownerId]);
    }

    await admin.query("INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required) VALUES($1,$2,'query:pe_world_state','*','deny','high',false)", [tenantId, roleId]);
    await expect(reviewFinancialDocuments(ctx, root)).rejects.toMatchObject({ code: "PE_ENTITY_NOT_FOUND" });
    observed.currentAuthorityDenial = { code: "PE_ENTITY_NOT_FOUND" };
  }, 90_000);
});
