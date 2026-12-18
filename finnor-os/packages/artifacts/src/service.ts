import { appendVerifiedVersion, checkVersionBytes, appendCheckedVersion } from "./verified-version";
import { readWorkbookLiteral } from "./workbook-literal";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  lockTenantWorkEventFabricTx,
  withTenant,
  type Db,
} from "@finnor/db";
import {
  createDocument,
  documentHeads,
  listDocumentVersions,
  loadDocumentVersion,
  recordBusinessEvent,
  setDocumentVersionHead,
  type DocumentFormat,
  type DocumentVersionOrigin,
} from "@finnor/data-platform";
import {
  ARTIFACT_LIMITS,
  ArtifactError,
  OfficePackage,
  canonical,
  diffIR,
  ensure,
  semanticHash,
  sha256,
  withArtifactDeadline,
  type SemanticIR,
  type SemanticNode,
} from "@finnor/ooxml";
import { parseWorkbook, patchWorkbook, rangeAddresses, type SpreadsheetOperation } from "@finnor/spreadsheet-ir";
import { parseDocument, patchDocument, type DocumentOperation } from "@finnor/document-ir";
import { parsePresentation, patchPresentation, type PresentationOperation } from "@finnor/presentation-ir";
import type { Role } from "@finnor/shared-types";
import { recordArtifactMetric } from "./telemetry";

export interface ArtifactActor {
  tenantId: string;
  userId: string;
  role: Role;
  employeeId?: string;
  correlationId?: string;
}

export const MEDIA: Record<DocumentFormat, string> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xlsm: "application/vnd.ms-excel.sheet.macroEnabled.12",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pdf: "application/pdf",
  unknown: "application/octet-stream",
};

export type CalculationStatus = "not_applicable" | "unknown" | "stale" | "verified";

function withWarning(ir: SemanticIR, warning: string): SemanticIR {
  const warnings = [...new Set([...ir.warnings, warning])].sort();
  const { semanticHash: _oldHash, ...base } = ir;
  const value = { ...base, warnings };
  return { ...value, semanticHash: semanticHash(value) };
}

function expectedExtension(title: string): string | null {
  const match = /\.([a-z0-9]+)$/i.exec(title.trim());
  return match?.[1]?.toLowerCase() ?? null;
}

function inferredCalculationStatus(ir: SemanticIR): CalculationStatus {
  if (ir.kind !== "xlsx" && ir.kind !== "xlsm") return "not_applicable";
  const formulas = ir.nodes.filter((item) => item.kind === "cell" && item.data.formula !== null);
  if (!formulas.length) return "not_applicable";
  return formulas.some((item) => item.data.calculation === "cached_stale" || item.data.calculation === "uncalculated") ? "stale" : "unknown";
}

export async function interpret(bytes: Buffer, options: { fileName?: string; timeoutMs?: number } = {}): Promise<SemanticIR> {
  ensure(bytes.length <= ARTIFACT_LIMITS.bytes, "ARTIFACT_TOO_LARGE");
  const timeoutMs = options.timeoutMs ?? ARTIFACT_LIMITS.parseMs;
  ensure(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 120_000, "INVALID_ARTIFACT_PARSE_TIMEOUT");
  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => {
    const value = deadline - Date.now();
    ensure(value > 0, "ARTIFACT_PARSE_TIMEOUT");
    return value;
  };
  let ir: SemanticIR;
  if (bytes.subarray(0, 5).toString() === "%PDF-") {
    const { PDFParse } = await import("pdf-parse");
    const parser = new PDFParse({ data: bytes });
    try {
      const info = await withArtifactDeadline(parser.getInfo(), remaining());
      ensure(info.total <= ARTIFACT_LIMITS.pdfPages, "PDF_PAGE_LIMIT");
      const text = await withArtifactDeadline(parser.getText(), remaining());
      const nodes = text.pages.map((page) => {
        const data = {
          page: page.num,
          text: page.text,
          status: page.text.trim() ? "TEXT_AVAILABLE" : "TEXT_UNAVAILABLE_OCR_REQUIRED",
          editable: false,
        };
        return {
          id: `pdf:page:${page.num}`,
          part: "pdf",
          path: `page:${page.num}`,
          kind: "page",
          data,
          hash: semanticHash(data),
        };
      });
      const base = {
        schema: "pdf-ir.v1",
        kind: "pdf",
        nodes,
        warnings: nodes.some((node) => node.data.status !== "TEXT_AVAILABLE") ? ["OCR_REQUIRED"] : [],
        opaqueParts: { pdf: sha256(bytes) },
      };
      ensure(Buffer.byteLength(canonical(base)) <= ARTIFACT_LIMITS.irBytes, "IR_TOO_LARGE");
      ir = { ...base, semanticHash: semanticHash(base) };
    } finally {
      await parser.destroy();
    }
  } else {
    const pkg = await OfficePackage.open(bytes, deadline);
    ir = pkg.format === "xlsx" || pkg.format === "xlsm"
      ? parseWorkbook(pkg)
      : pkg.format === "docx"
        ? parseDocument(pkg)
        : parsePresentation(pkg);
  }
  remaining();
  const extension = options.fileName ? expectedExtension(options.fileName) : null;
  if (extension && extension !== ir.kind) ir = withWarning(ir, `EXTENSION_FORMAT_MISMATCH:${extension}->${ir.kind}`);
  return ir;
}

export async function saveArtifactIRSnapshot(
  db: Db,
  tenantId: string,
  versionId: string,
  ir: SemanticIR,
  calculationStatus: CalculationStatus = inferredCalculationStatus(ir),
): Promise<void> {
  await db.execute(sql`
    INSERT INTO finnor_os.artifact_ir_snapshots(
      tenant_id,version_id,parser_schema,kind,semantic_hash,parse_status,fidelity_status,calculation_status,ir,warnings,unsupported_features
    ) VALUES(
      ${tenantId}::uuid,${versionId}::uuid,${ir.schema},${ir.kind},${ir.semanticHash},'parsed',
      ${ir.kind === "pdf" ? "read_only" : "preserved"},${calculationStatus},${JSON.stringify(ir)}::jsonb,${JSON.stringify(ir.warnings)}::jsonb,
      ${JSON.stringify(ir.warnings.filter((warning) => /UNSUPPORTED|OPAQUE|PRESERVED|EXTERNAL|DYNAMIC|OCR_REQUIRED/.test(warning)))}::jsonb
    ) ON CONFLICT DO NOTHING
  `);
  const result = await db.execute(sql`
    SELECT semantic_hash,calculation_status FROM finnor_os.artifact_ir_snapshots
    WHERE tenant_id=${tenantId}::uuid AND version_id=${versionId}::uuid AND parser_schema=${ir.schema}
  `);
  ensure(result.rows[0]?.semantic_hash === ir.semanticHash, "IR_SNAPSHOT_IDENTITY_CONFLICT");
}

export async function loadArtifactIRSnapshot(db: Db, tenantId: string, versionId: string): Promise<{ ir: SemanticIR; calculationStatus: CalculationStatus } | null> {
  const result = await db.execute(sql`
    SELECT ir,calculation_status FROM finnor_os.artifact_ir_snapshots
    WHERE tenant_id=${tenantId}::uuid AND version_id=${versionId}::uuid AND parse_status='parsed'
    ORDER BY created_at DESC LIMIT 1
  `);
  const row = result.rows[0];
  if (!row) return null;
  return { ir: row.ir as SemanticIR, calculationStatus: row.calculation_status as CalculationStatus };
}

export async function ingestArtifact(ctx: ArtifactActor, input: {
  documentId?: string;
  title: string;
  bytes: Buffer;
  origin: DocumentVersionOrigin;
  parentVersionId?: string;
  sourceSystem?: string;
  sourceRef?: string;
  providerEtag?: string;
  providerCtag?: string;
  providerVersionId?: string;
  headKind?: "current" | "provider";
  headKey?: string;
  expectedHead?: string | null;
  followCurrentHead?: { expectedVersionId: string | null };
  calculationStatus?: CalculationStatus;
}, publicationFence?: (db: Db) => Promise<void>) {
  // Isolate before the first await. The uploader may reuse its byte buffer.
  ensure(input.bytes.length <= ARTIFACT_LIMITS.bytes, "ARTIFACT_TOO_LARGE");
  input = { ...input, bytes: Buffer.from(input.bytes),
    followCurrentHead: input.followCurrentHead && { ...input.followCurrentHead } };
  ctx = { ...ctx };
  const materializationStarted = Date.now();
  const metricContext = { tenantId: ctx.tenantId, traceId: ctx.correlationId, documentId: input.documentId };
  recordArtifactMetric(metricContext, "artifact_bytes", input.bytes.length, "bytes");
  const parseStarted = Date.now();
  let ir: SemanticIR;
  try {
    ir = await interpret(input.bytes, { fileName: input.title });
  } catch (error) {
    recordArtifactMetric(metricContext, "artifact_parse_latency", Date.now() - parseStarted, "milliseconds");
    recordArtifactMetric(metricContext, "artifact_parse_failures", 1, "count");
    throw error;
  }
  recordArtifactMetric({ ...metricContext, format: ir.kind }, "artifact_parse_latency", Date.now() - parseStarted, "milliseconds");
  recordArtifactMetric({ ...metricContext, format: ir.kind }, "artifact_ir_bytes", Buffer.byteLength(canonical(ir)), "bytes");
  recordArtifactMetric({ ...metricContext, format: ir.kind }, "artifact_unsupported_features", ir.warnings.length, "count");
  const head = {
    kind: input.headKind ?? "current",
    key: input.headKey ?? "default",
    expectedVersionId: input.expectedHead ?? null,
  };
  const isSource = input.origin === "manual_upload" || input.origin === "provider_observation";
  if (input.followCurrentHead) ensure(input.origin === "provider_observation" && head.kind === "provider", "INVALID_PROVIDER_HEAD_FOLLOW");
  const result = await withTenant(ctx.tenantId, async (db) => {
    if (isSource) await lockTenantWorkEventFabricTx(db, ctx.tenantId);
    let documentId = input.documentId;
    if (!documentId) {
      documentId = (await createDocument(db, {
        tenantId: ctx.tenantId,
        kind: ir.kind,
        title: input.title,
        provenance: { createdBy: ctx.userId, sourceSystem: input.origin },
      })).documentId;
    }
    const version = await appendVerifiedVersion(db, {
      tenantId: ctx.tenantId,
      documentId,
      bytes: input.bytes,
      mediaType: MEDIA[ir.kind as DocumentFormat],
      format: ir.kind as DocumentFormat,
      origin: input.origin,
      actor: ctx.userId,
      parentVersionId: input.parentVersionId,
      sourceSystem: input.sourceSystem,
      sourceRef: input.sourceRef,
      providerEtag: input.providerEtag,
      providerCtag: input.providerCtag,
      providerVersionId: input.providerVersionId,
      head,
    });
    await saveArtifactIRSnapshot(db, ctx.tenantId, version.id, ir, input.calculationStatus);
    await recordBusinessEvent(db, {
      tenantId: ctx.tenantId,
      entityType: "document",
      entityId: documentId,
      eventType: "document_version_observed",
      payload: { documentVersionId: version.id, format: ir.kind, semanticHash: ir.semanticHash, origin: input.origin },
      source: input.sourceSystem,
    });
    if (input.followCurrentHead) {
      await setDocumentVersionHead(db, {
        tenantId: ctx.tenantId, documentId, kind: "current", key: "default",
        versionId: version.id, expectedVersionId: input.followCurrentHead.expectedVersionId, sourceObservation: true,
      });
    }
    await publicationFence?.(db);
    return { documentId, version, ir, calculationStatus: input.calculationStatus ?? inferredCalculationStatus(ir) };
  }, ctx.employeeId ?? ctx.userId);
  const completedContext = { ...metricContext, documentId: result.documentId, versionId: result.version.id, format: ir.kind };
  recordArtifactMetric(completedContext, "artifact_versions_created", 1, "count");
  recordArtifactMetric(completedContext, "artifact_materializations_total", 1, "count");
  recordArtifactMetric(completedContext, "artifact_materialization_latency", Date.now() - materializationStarted, "milliseconds");
  return result;
}

async function readArtifact(ctx: ArtifactActor, documentId: string, versionId?: string) {
  return withTenant(ctx.tenantId, async (db) => {
    const documentResult = await db.execute(sql`
      SELECT id::text,title,kind,storage_ref,source_system,external_id,created_at,archived_at
      FROM finnor_os.documents WHERE tenant_id=${ctx.tenantId}::uuid AND id=${documentId}::uuid
    `);
    const document = documentResult.rows[0];
    ensure(document, "DOCUMENT_NOT_FOUND");
    const versions = await listDocumentVersions(db, ctx.tenantId, documentId);
    const heads = await documentHeads(db, ctx.tenantId, documentId);
    const id = versionId ?? heads.find((head) => head.kind === "current" && head.head_key === "default")?.version_id ?? versions[0]?.id;
    ensure(id, "DOCUMENT_VERSION_NOT_FOUND");
    const loaded = await loadDocumentVersion(db, ctx.tenantId, documentId, id);
    ensure(loaded, "DOCUMENT_VERSION_NOT_FOUND");
    checkVersionBytes(loaded.version, loaded.bytes);
    const snapshot = await loadArtifactIRSnapshot(db, ctx.tenantId, id);
    const ir = snapshot?.ir ?? await interpret(loaded.bytes);
    return { bytes: loaded.bytes, document, version: loaded.version, versions, heads, ir, calculationStatus: snapshot?.calculationStatus ?? inferredCalculationStatus(ir) };
  });
}

export async function getArtifact(ctx: ArtifactActor, documentId: string, versionId?: string) {
  const { bytes: _bytes, ...metadata } = await readArtifact(ctx, documentId, versionId);
  return metadata;
}

/** Exact native byte reader. Callers retain their current owner authorization.
 * Keep bytes separate from metadata responses and immutable semantic snapshots. */
export async function getArtifactBytes(ctx: ArtifactActor, documentId: string, versionId: string) {
  return readArtifact(ctx, documentId, versionId);
}

// IR and draft admission require the immutable source identity, not its
// bytea wire representation or a list of unrelated versions and heads.
// Verify the complete native content, length and media even on a snapshot hit.
// Keep the same missing-content errors and cold fallback for older versions.
async function verifiedSource(db: Db, tenant: string, document: string, version: string, withSnapshot: boolean) {
  const result = await db.execute<{
    version_id: string | null; present: boolean; available: boolean; verified: boolean;
    ir: SemanticIR | null; calculation_status: CalculationStatus; semantic_hash: string;
  }>(sql`
    SELECT v.id AS version_id, c.version_id IS NOT NULL AS present,
      c.storage_backend='postgres' AND c.bytes IS NOT NULL AS available,
      c.size_bytes=v.size_bytes AND v.size_bytes=octet_length(c.bytes) AND c.media_type=v.media_type
        AND c.sha256=v.byte_sha256 AND encode(sha256(c.bytes),'hex')=v.byte_sha256 AS verified,
      snapshot.ir, snapshot.calculation_status, snapshot.semantic_hash
    FROM finnor_os.documents d
    LEFT JOIN finnor_os.document_versions v ON v.tenant_id=d.tenant_id
      AND v.document_id=d.id AND v.id=${version}::uuid
    LEFT JOIN finnor_os.document_version_contents c ON c.tenant_id=v.tenant_id AND c.version_id=v.id
    LEFT JOIN LATERAL (
      SELECT s.ir, s.calculation_status, s.semantic_hash FROM finnor_os.artifact_ir_snapshots s
      WHERE ${withSnapshot}::boolean AND s.tenant_id=v.tenant_id AND s.version_id=v.id AND s.parse_status='parsed'
      ORDER BY s.created_at DESC LIMIT 1
    ) snapshot ON true
    WHERE d.tenant_id=${tenant}::uuid AND d.id=${document}::uuid`);
  const row = result.rows[0];
  ensure(row, "DOCUMENT_NOT_FOUND");
  ensure(row.version_id, "DOCUMENT_VERSION_NOT_FOUND");
  if (!row.present) throw new Error("DOCUMENT_VERSION_CONTENT_MISSING");
  if (!row.available) throw new Error("DOCUMENT_VERSION_CONTENT_BACKEND_UNAVAILABLE");
  ensure(row.verified, "DOCUMENT_VERSION_CONTENT_MISMATCH");
  if (!row.ir) return null;
  ensure(row.ir.semanticHash === row.semantic_hash, "IR_SNAPSHOT_IDENTITY_CONFLICT");
  return { ir: row.ir, calculationStatus: row.calculation_status };
}

export async function queryArtifactIR(ctx: ArtifactActor, documentId: string, versionId: string, input: {
  ids?: string[];
  kinds?: string[];
  search?: string;
  sheetId?: string;
  address?: string;
  range?: string;
  dependencyOf?: string;
  dependentOf?: string;
  offset?: number;
  limit?: number;
} = {}) {
  const artifact = await withTenant(ctx.tenantId, async db => {
    const snapshot = await verifiedSource(db, ctx.tenantId, documentId, versionId, true);
    if (snapshot) return snapshot;
    const loaded = await loadDocumentVersion(db, ctx.tenantId, documentId, versionId);
    ensure(loaded, "DOCUMENT_VERSION_NOT_FOUND");
    checkVersionBytes(loaded.version, loaded.bytes);
    const ir = await interpret(loaded.bytes);
    return { ir, calculationStatus: inferredCalculationStatus(ir) };
  });
  const ids = input.ids?.slice(0, 200);
  const kinds = input.kinds?.slice(0, 20);
  const search = input.search?.trim().toLowerCase().slice(0, 200);
  ensure(!(input.dependencyOf && input.dependentOf), "AMBIGUOUS_RELATION_QUERY");
  const exactRange = input.range ? rangeAddresses(input.range) : null;
  ensure(!exactRange || exactRange.length <= 5_000, "IR_RANGE_QUERY_LIMIT");
  const rangeSet = exactRange ? new Set(exactRange) : null;
  let relationIds: Set<string> | null = null;
  const relationTargetId = input.dependencyOf ?? input.dependentOf;
  if (relationTargetId) {
    ensure(artifact.ir.kind === "xlsx" || artifact.ir.kind === "xlsm", "RELATION_QUERY_REQUIRES_WORKBOOK");
    const target = artifact.ir.nodes.find((node) => node.id === relationTargetId);
    ensure(target, "ARTIFACT_ANCHOR_NOT_FOUND");
    if (input.dependentOf) {
      relationIds = new Set(Array.isArray(target.data.dependents) ? target.data.dependents.map(String) : []);
    } else {
      relationIds = new Set<string>();
      const sheets = new Map(artifact.ir.nodes.filter((node) => node.kind === "worksheet").map((node) => [String(node.data.name), node.id.replace(/^sheet:/, "")]));
      for (const dependency of Array.isArray(target.data.dependencies) ? target.data.dependencies : []) {
        const item = dependency && typeof dependency === "object" && !Array.isArray(dependency) ? dependency as Record<string, unknown> : {};
        const sheetId = sheets.get(String(item.sheet ?? ""));
        if (!sheetId || typeof item.range !== "string") continue;
        const addresses = rangeAddresses(item.range);
        ensure(relationIds.size + addresses.length <= 5_000, "IR_RELATION_QUERY_LIMIT");
        for (const address of addresses) relationIds.add(`cell:${sheetId}!${address}`);
      }
    }
  }
  const filtered = artifact.ir.nodes.filter((node) => {
    if (ids?.length && !ids.includes(node.id)) return false;
    if (kinds?.length && !kinds.includes(node.kind)) return false;
    if (input.sheetId && node.id !== `sheet:${input.sheetId}` && String(node.data.sheetId ?? "") !== input.sheetId) return false;
    if (input.address && !(node.kind === "cell" && node.data.address === input.address)) return false;
    if (rangeSet && !(node.kind === "cell" && rangeSet.has(String(node.data.address ?? "")))) return false;
    if (relationIds && !relationIds.has(node.id)) return false;
    if (search && !canonical(node.data).toLowerCase().includes(search) && !node.id.toLowerCase().includes(search)) return false;
    return true;
  });
  const requestedOffset = Number.isSafeInteger(input.offset) ? input.offset! : 0;
  const requestedLimit = Number.isSafeInteger(input.limit) ? input.limit! : 100;
  const offset = Math.min(Math.max(requestedOffset, 0), filtered.length);
  const limit = Math.min(Math.max(requestedLimit, 1), 500);
  return {
    schema: artifact.ir.schema,
    kind: artifact.ir.kind,
    semanticHash: artifact.ir.semanticHash,
    calculationStatus: artifact.calculationStatus,
    total: filtered.length,
    offset,
    limit,
    nodes: filtered.slice(offset, offset + limit),
    warnings: artifact.ir.warnings,
    relation: relationTargetId ? { direction: input.dependencyOf ? "dependencies" : "dependents", anchorId: relationTargetId } : null,
  };
}

type DraftFence = (db: Db) => Promise<void>;

export async function createDraft(ctx: ArtifactActor, documentId: string, baseVersionId: string, fence?: DraftFence): Promise<{ draftKey: string; versionId: string }> {
  return withTenant(ctx.tenantId, async (db) => {
    await verifiedSource(db, ctx.tenantId, documentId, baseVersionId, false);
    const draftKey = `${ctx.userId}:${randomUUID()}`;
    await db.execute(sql`
      INSERT INTO finnor_os.document_version_heads(tenant_id,document_id,kind,head_key,version_id)
      VALUES(${ctx.tenantId}::uuid,${documentId}::uuid,'draft',${draftKey},${baseVersionId}::uuid)
    `);
    await fence?.(db);
    return { draftKey, versionId: baseVersionId };
  });
}

export interface ArtifactPatch {
  baseVersionId: string;
  draftKey: string;
  operations: Array<SpreadsheetOperation | DocumentOperation | PresentationOperation>;
  expectedSemanticHash?: string;
}

export function remapArtifactAnchor(node: SemanticNode, after: SemanticIR): { target: SemanticNode | null; status: "exact" | "stale" | "ambiguous"; reason: string } {
  const sameId = after.nodes.find((candidate) => candidate.id === node.id);
  if (sameId) return { target: sameId, status: "exact", reason: sameId.hash === node.hash ? "stable_identity_unchanged" : "stable_identity_modified" };
  const candidates = after.nodes.filter((candidate) => candidate.kind === node.kind && candidate.hash === node.hash);
  if (candidates.length === 1) return { target: candidates[0]!, status: "exact", reason: "unique_semantic_match" };
  if (candidates.length > 1) return { target: null, status: "ambiguous", reason: "multiple_semantic_matches" };
  return { target: null, status: "stale", reason: "anchor_removed_or_unresolved" };
}

async function recordAnchorRemaps(db: Db, ctx: ArtifactActor, baseVersionId: string, resultVersionId: string, before: SemanticIR, after: SemanticIR): Promise<void> {
  const references = await db.execute(sql`
    SELECT anchor_id,anchor_hash FROM finnor_os.artifact_comments WHERE tenant_id=${ctx.tenantId}::uuid AND version_id=${baseVersionId}::uuid
    UNION
    SELECT anchor_id,anchor_hash FROM finnor_os.artifact_bindings WHERE tenant_id=${ctx.tenantId}::uuid AND version_id=${baseVersionId}::uuid
  `);
  const beforeById = new Map(before.nodes.map((node) => [node.id, node]));
  for (const row of references.rows) {
    const anchorId = String(row.anchor_id);
    const node = beforeById.get(anchorId);
    if (!node || node.hash !== row.anchor_hash) continue;
    const remap = remapArtifactAnchor(node, after);
    await db.execute(sql`
      INSERT INTO finnor_os.artifact_anchor_remaps(
        tenant_id,source_version_id,target_version_id,source_anchor_id,source_anchor_hash,target_anchor_id,target_anchor_hash,status,reason
      ) VALUES(
        ${ctx.tenantId}::uuid,${baseVersionId}::uuid,${resultVersionId}::uuid,${node.id},${node.hash},
        ${remap.target?.id ?? null},${remap.target?.hash ?? null},${remap.status},${remap.reason}
      ) ON CONFLICT DO NOTHING
    `);
  }
}

// Save contenders on one worker wait only for the same employee's exact
// draft and base. Do not share a result, parser, bytes, grant or connection.
// The database remains the arbiter across workers and linked transactions.
const draftWrites = new Map<string, Promise<void>>();

async function applyArtifactPatchInternal(ctx: ArtifactActor, documentId: string, patch: ArtifactPatch,
  group?: { db: Db; deadline: number }, fence?: DraftFence) {
  const deadline = group?.deadline ?? Date.now() + ARTIFACT_LIMITS.parseMs;
  ensure(patch && typeof patch === "object" && typeof patch.baseVersionId === "string" && typeof patch.draftKey === "string" && Array.isArray(patch.operations), "INVALID_ARTIFACT_PATCH");
  ensure(patch.operations.length > 0 && patch.operations.length <= 1_000 && Buffer.byteLength(canonical(patch)) <= 1_048_576, "PATCH_LIMIT");
  ensure(patch.draftKey.startsWith(`${ctx.userId}:`), "DRAFT_ACTOR_MISMATCH");
  patch = structuredClone(patch);
  ctx = { ...ctx };
  if (group) return writeDraft(ctx, documentId, patch, deadline, group.db);
  const key = semanticHash([ctx.tenantId, ctx.userId, ctx.employeeId ?? ctx.userId, documentId, patch.draftKey, patch.baseVersionId]);
  const previous = draftWrites.get(key);
  let release!: () => void;
  const finished = new Promise<void>(done => { release = done; });
  // A timed-out waiter must not let another contender overtake the active writer.
  const pending = previous ? previous.then(() => finished) : finished;
  draftWrites.set(key, pending);
  void pending.then(() => {
    if (draftWrites.get(key) === pending) draftWrites.delete(key);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (previous) await Promise.race([previous, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ArtifactError("ARTIFACT_PARSE_TIMEOUT")), deadline - Date.now());
    })]);
    ensure(Date.now() < deadline, "ARTIFACT_PARSE_TIMEOUT");
    return await writeDraft(ctx, documentId, patch, deadline, undefined, fence);
  } finally {
    if (timer) clearTimeout(timer);
    release();
  }
}

async function writeDraft(ctx: ArtifactActor, documentId: string, patch: ArtifactPatch, deadline: number, group?: Db, fence?: DraftFence) {
  const within = <T>(fn: (db: Db) => Promise<T>) => group ? fn(group) : withTenant(ctx.tenantId, fn);
  const patchHash = semanticHash(patch);
  const prepared = await within(async (db) => {
    const replay = await db.execute(sql`
      SELECT result_version_id,semantic_diff,status,error FROM finnor_os.artifact_operations
      WHERE tenant_id=${ctx.tenantId}::uuid AND document_id=${documentId}::uuid AND base_version_id=${patch.baseVersionId}::uuid AND patch_hash=${patchHash}
    `);
    if (replay.rows[0]) {
      await fence?.(db);
      return { replay: replay.rows[0] } as const;
    }
    const head = await db.execute(sql`
      SELECT version_id FROM finnor_os.document_version_heads
      WHERE tenant_id=${ctx.tenantId}::uuid AND document_id=${documentId}::uuid AND kind='draft' AND head_key=${patch.draftKey}
    `);
    ensure(head.rows[0]?.version_id === patch.baseVersionId, "STALE_BRANCH_HEAD");
    const loaded = await loadDocumentVersion(db, ctx.tenantId, documentId, patch.baseVersionId);
    ensure(loaded, "DOCUMENT_VERSION_NOT_FOUND");
    return { loaded } as const;
  });
  if ("replay" in prepared) {
    const replay = prepared.replay;
    ensure(replay, "ARTIFACT_OPERATION_REPLAY_MISSING");
    ensure(replay.status === "succeeded", String(replay.error ?? "PATCH_PREVIOUSLY_FAILED"));
    return { versionId: replay.result_version_id as string, diff: replay.semantic_diff, replayed: true as const };
  }

  checkVersionBytes(prepared.loaded.version, prepared.loaded.bytes);
  ensure(prepared.loaded.bytes.subarray(0, 5).toString() !== "%PDF-", "PDF_READ_ONLY");
  const pkg = await OfficePackage.open(prepared.loaded.bytes, deadline);
  const before = pkg.format === "xlsx" || pkg.format === "xlsm" ? parseWorkbook(pkg)
    : pkg.format === "docx" ? parseDocument(pkg) : parsePresentation(pkg);
  const bytes = pkg.format === "xlsx" || pkg.format === "xlsm"
    ? patchWorkbook(pkg, patch.operations as SpreadsheetOperation[])
    : pkg.format === "docx"
      ? patchDocument(pkg, patch.operations as DocumentOperation[])
      : patchPresentation(pkg, patch.operations as PresentationOperation[]);
  ensure(Date.now() < deadline, "ARTIFACT_PARSE_TIMEOUT");
  return within(async (db) => {
    const { version: result, bytes: finalized } = await appendCheckedVersion(db, {
      tenantId: ctx.tenantId,
      documentId,
      bytes,
      mediaType: prepared.loaded.version.media_type,
      format: pkg.format,
      origin: "finnor_edit",
      actor: ctx.userId,
      parentVersionId: patch.baseVersionId,
      sourceRef: patchHash,
      head: { kind: "draft", key: patch.draftKey, expectedVersionId: patch.baseVersionId },
    });
    // A fresh parser reads the final hidden version. A mismatched semantic
    // request, broken reference or expired parse aborts the entire transaction.
    ensure(Date.now() < deadline, "ARTIFACT_PARSE_TIMEOUT");
    const after = await interpret(finalized, { timeoutMs: deadline - Date.now() });
    ensure(after.kind === before.kind, "FORMAT_CHANGED");
    if (patch.expectedSemanticHash !== undefined) ensure(patch.expectedSemanticHash === after.semanticHash, "UNEXPECTED_SEMANTIC_RESULT");
    const diff = diffIR(before, after);
    await saveArtifactIRSnapshot(db, ctx.tenantId, result.id, after);
    await db.execute(sql`
      INSERT INTO finnor_os.artifact_operations(
        tenant_id,document_id,base_version_id,result_version_id,operation_type,patch_hash,patch,semantic_diff,status,error,actor_id
      ) VALUES(
        ${ctx.tenantId}::uuid,${documentId}::uuid,${patch.baseVersionId}::uuid,${result.id}::uuid,'typed_patch',${patchHash},
        ${JSON.stringify(patch)}::jsonb,${JSON.stringify(diff)}::jsonb,'succeeded',NULL,${ctx.userId}::uuid
      ) ON CONFLICT DO NOTHING
    `);
    await recordAnchorRemaps(db, ctx, patch.baseVersionId, result.id, before, after);
    await recordBusinessEvent(db, {
      tenantId: ctx.tenantId,
      entityType: "document",
      entityId: documentId,
      eventType: "artifact_draft_created",
      payload: { documentVersionId: result.id, baseVersionId: patch.baseVersionId, patchHash, semanticDiff: diff },
    });
    await fence?.(db);
    ensure(Date.now() < deadline, "ARTIFACT_PARSE_TIMEOUT");
    return { version: result, diff, semanticHash: after.semanticHash, replayed: false as const };
  });
}

export async function applyArtifactPatch(ctx: ArtifactActor, documentId: string, patch: ArtifactPatch, fence?: DraftFence) {
  recordArtifactMetric({ tenantId: ctx.tenantId, traceId: ctx.correlationId, documentId }, "artifact_operations", 1, "count");
  try {
    return await applyArtifactPatchInternal(ctx, documentId, patch, undefined, fence);
  } catch (error) {
    recordArtifactMetric({ tenantId: ctx.tenantId, traceId: ctx.correlationId, documentId }, "artifact_operation_failures", 1, "count");
    if (error instanceof Error && error.message === "STALE_BRANCH_HEAD") throw new ArtifactError("STALE_BRANCH_HEAD");
    throw error;
  }
}

// A linked draft is one typed value and three version CAS operations. The
// caller owns the effective Work grant. Do not promote a draft to a current
// head or transfer a prior vote. No link is visible before all three verify.
type DraftTarget = { documentId: string; baseVersionId: string; draftKey: string; expectedHash: string };
export async function editLinkedOfficeDrafts(ctx: ArtifactActor, request: {
  workbook: DraftTarget & { sheetId: string; address: string };
  memo: DraftTarget & { anchor: string };
  deck: DraftTarget & { anchor: string };
  amount: string; deadline: number;
}, authorize: (db: Db, actor: Readonly<ArtifactActor>, targets: readonly string[]) => Promise<boolean>) {
  const { workbook, memo, deck, amount, deadline } = structuredClone(request);
  ctx = Object.freeze({ ...ctx });
  const ids = Object.freeze([workbook.documentId, memo.documentId, deck.documentId]);
  ensure(new Set(ids).size === 3 && Number.isSafeInteger(deadline) && deadline > Date.now(), "INVALID_LINKED_DRAFT");
  const end = Math.min(deadline, Date.now() + ARTIFACT_LIMITS.parseMs);
  const source = "cell:" + workbook.sheetId + "!" + workbook.address;
  return withTenant(ctx.tenantId, async db => {
    ensure(await authorize(db, ctx, ids), "LINKED_DRAFT_DENIED");
    const edit = async (target: DraftTarget, kind: string, anchor: string, op: ArtifactPatch["operations"][number]) => {
      const result = await applyArtifactPatchInternal(ctx, target.documentId, {
        baseVersionId: target.baseVersionId, draftKey: target.draftKey, operations: [op],
      }, { db, deadline: end });
      ensure(!result.replayed && result.version.format === kind, "LINKED_DRAFT_CONFLICT");
      const snapshot = await loadArtifactIRSnapshot(db, ctx.tenantId, result.version.id);
      const nodes = snapshot?.ir.nodes.filter(n => n.id === anchor);
      const node = nodes?.[0];
      ensure(node && nodes?.length === 1, "LINKED_ANCHOR_MISMATCH");
      if (kind === "xlsx") {
        const stored = await loadDocumentVersion(db, ctx.tenantId, target.documentId, result.version.id);
        ensure(stored, "DOCUMENT_VERSION_NOT_FOUND");
        const literal = await readWorkbookLiteral(stored.bytes, { digest: result.version.byte_sha256,
          anchor, hash: node.hash, deadline: end });
        ensure(literal.raw === amount, "LINKED_VALUE_MISMATCH");
      } else ensure(node.data.text === amount, "LINKED_VALUE_MISMATCH");
      return { documentId: target.documentId, versionId: result.version.id, sha256: result.version.byte_sha256,
        anchor, hash: node.hash, part: node.part, path: node.path };
    };
    const cell = await edit(workbook, "xlsx", source, { type: "set_number", sheetId: workbook.sheetId,
      address: workbook.address, expectedHash: workbook.expectedHash, value: amount });
    const cite = async (target: typeof memo, kind: "docx" | "pptx") => {
      const saved = await edit(target, kind, target.anchor,
        { type: "replace_text", expectedHash: target.expectedHash, anchor: target.anchor, text: amount });
      await db.execute(sql`
        INSERT INTO finnor_os.artifact_bindings(tenant_id,version_id,anchor_id,anchor_hash,target_kind,target_id,target_anchor,actor_id,created_by)
        VALUES(${ctx.tenantId}::uuid,${saved.versionId}::uuid,${saved.anchor},${saved.hash},'document_version',
          ${cell.versionId}::uuid,${source},${ctx.userId}::uuid,${ctx.userId})`);
      return saved;
    };
    const result = { cell, memo: await cite(memo, "docx"), deck: await cite(deck, "pptx") };
    ensure(await authorize(db, ctx, ids), "LINKED_DRAFT_DENIED");
    ensure(Date.now() < end, "ARTIFACT_PARSE_TIMEOUT");
    return result;
  });
}

export async function compareArtifacts(ctx: ArtifactActor, documentId: string, left: string, right: string) {
  const [a, b] = await Promise.all([getArtifact(ctx, documentId, left), getArtifact(ctx, documentId, right)]);
  const changes = diffIR(a.ir, b.ir);
  recordArtifactMetric({ tenantId: ctx.tenantId, traceId: ctx.correlationId, documentId }, "artifact_diffs", 1, "count");
  return { left, right, changes };
}

export async function addArtifactLineage(ctx: ArtifactActor, input: { sourceVersionId: string; targetVersionId: string; relation: "supersedes" | "derived_from" | "copied_from" | "template_instantiation" | "rendered_from" | "merged_from" }) {
  ensure(input.sourceVersionId !== input.targetVersionId, "SELF_LINEAGE");
  return withTenant(ctx.tenantId, async (db) => {
    const result = await db.execute(sql`
      INSERT INTO finnor_os.artifact_lineage_edges(tenant_id,source_version_id,target_version_id,relation)
      VALUES(${ctx.tenantId}::uuid,${input.sourceVersionId}::uuid,${input.targetVersionId}::uuid,${input.relation})
      ON CONFLICT DO NOTHING RETURNING *
    `);
    return result.rows[0] ?? input;
  });
}

export async function addArtifactComment(ctx: ArtifactActor, documentId: string, input: { versionId: string; anchorId: string; anchorHash: string; body: string; parentCommentId?: string }) {
  ensure(input.body.trim().length > 0 && input.body.length <= 10_000, "INVALID_COMMENT");
  const { ir } = await getArtifact(ctx, documentId, input.versionId);
  ensure(ir.nodes.some((node) => node.id === input.anchorId && node.hash === input.anchorHash), "STALE_ANCHOR");
  return withTenant(ctx.tenantId, async (db) => {
    const result = await db.execute(sql`
      INSERT INTO finnor_os.artifact_comments(tenant_id,version_id,anchor_id,anchor_hash,author_id,body,parent_comment_id)
      VALUES(${ctx.tenantId}::uuid,${input.versionId}::uuid,${input.anchorId},${input.anchorHash},${ctx.userId}::uuid,${input.body},${input.parentCommentId ?? null}::uuid)
      RETURNING *
    `);
    return result.rows[0];
  });
}

export async function reviewArtifact(ctx: ArtifactActor, documentId: string, input: { versionId: string; state: "requested" | "approved" | "changes_requested" | "withdrawn" | "comment_resolved"; commentId?: string }) {
  await getArtifact(ctx, documentId, input.versionId);
  return withTenant(ctx.tenantId, async (db) => {
    const result = await db.execute(sql`
      INSERT INTO finnor_os.artifact_reviews(tenant_id,version_id,actor_id,state,comment_id)
      VALUES(${ctx.tenantId}::uuid,${input.versionId}::uuid,${ctx.userId}::uuid,${input.state},${input.commentId ?? null}::uuid)
      RETURNING *
    `);
    return result.rows[0];
  });
}

export async function bindArtifact(ctx: ArtifactActor, documentId: string, input: { versionId: string; anchorId: string; anchorHash: string; targetKind: "evidence_version" | "canonical_entity" | "document_version"; targetId: string; targetEntityType?: string; targetAnchor?: string }) {
  const { ir } = await getArtifact(ctx, documentId, input.versionId);
  ensure(ir.nodes.some((node) => node.id === input.anchorId && node.hash === input.anchorHash), "STALE_ANCHOR");
  return withTenant(ctx.tenantId, async (db) => {
    const target = input.targetKind === "evidence_version"
      ? await db.execute(sql`SELECT id FROM finnor_os.evidence_source_versions WHERE tenant_id=${ctx.tenantId}::uuid AND id=${input.targetId}::uuid`)
      : input.targetKind === "document_version"
        ? await db.execute(sql`SELECT id FROM finnor_os.document_versions WHERE tenant_id=${ctx.tenantId}::uuid AND id=${input.targetId}::uuid`)
        : input.targetEntityType === "underwriting_run"
          ? await db.execute(sql`SELECT tenant_id::text target_tenant FROM finnor_os.underwriting_runs WHERE tenant_id=${ctx.tenantId}::uuid AND id=${input.targetId}::uuid`)
          : await db.execute(sql`SELECT finnor_os.canonical_entity_tenant(${input.targetEntityType ?? null},${input.targetId}::uuid)::text target_tenant`);
    const targetVisible = input.targetKind === "canonical_entity"
      ? target.rows[0]?.target_tenant === ctx.tenantId
      : Boolean(target.rows[0]);
    ensure(targetVisible, "ARTIFACT_BINDING_TARGET_NOT_VISIBLE");
    const result = await db.execute(sql`
      INSERT INTO finnor_os.artifact_bindings(tenant_id,version_id,anchor_id,anchor_hash,target_kind,target_id,target_entity_type,target_anchor,actor_id,created_by)
      VALUES(${ctx.tenantId}::uuid,${input.versionId}::uuid,${input.anchorId},${input.anchorHash},${input.targetKind},${input.targetId}::uuid,${input.targetEntityType ?? null},${input.targetAnchor ?? null},${ctx.userId}::uuid,${ctx.userId})
      RETURNING *
    `);
    return result.rows[0];
  });
}

export async function registerArtifactTemplate(ctx: ArtifactActor, documentId: string, input: { versionId: string; templateKey: string }) {
  ensure(/^[a-z0-9][a-z0-9_-]{1,158}[a-z0-9]$/.test(input.templateKey), "INVALID_TEMPLATE_KEY");
  const artifact = await getArtifact(ctx, documentId, input.versionId);
  ensure(["xlsx", "xlsm", "docx", "pptx"].includes(artifact.ir.kind), "UNSUPPORTED_TEMPLATE_KIND");
  return withTenant(ctx.tenantId, async (db) => {
    const result = await db.execute(sql`
      INSERT INTO finnor_os.artifact_templates(tenant_id,template_key,version_id,kind,status,actor_id)
      VALUES(${ctx.tenantId}::uuid,${input.templateKey},${input.versionId}::uuid,${artifact.ir.kind},'active',${ctx.userId}::uuid)
      ON CONFLICT DO NOTHING RETURNING *
    `);
    return result.rows[0];
  });
}

export async function listArtifactTemplates(ctx: ArtifactActor) {
  return withTenant(ctx.tenantId, async (db) => {
    const result = await db.execute(sql`
      SELECT DISTINCT ON(template_key) * FROM finnor_os.artifact_templates
      WHERE tenant_id=${ctx.tenantId}::uuid ORDER BY template_key,created_at DESC LIMIT 200
    `);
    return result.rows;
  });
}

async function existingTemplateInstantiation(db: Db, ctx: ArtifactActor, input: { title: string; templateVersionId?: string; idempotencyKey?: string }) {
  if (!input.idempotencyKey) return null;
  const result = await db.execute(sql`
    SELECT document.id::text AS document_id,document.title,version.id::text AS version_id,version.source_ref
    FROM finnor_os.documents document
    JOIN finnor_os.document_versions version ON version.tenant_id=document.tenant_id AND version.document_id=document.id
    WHERE document.tenant_id=${ctx.tenantId}::uuid AND document.source_system='template_instantiation'
      AND document.external_id=${input.idempotencyKey} AND version.origin='template_instantiation'
    ORDER BY version.version_ordinal LIMIT 1
  `);
  const row = result.rows[0];
  if (!row) return null;
  ensure(row.title === input.title && row.source_ref === input.templateVersionId, "TEMPLATE_INSTANTIATION_IDEMPOTENCY_CONFLICT");
  const documentId = String(row.document_id);
  const versionId = String(row.version_id);
  const loaded = await loadDocumentVersion(db, ctx.tenantId, documentId, versionId);
  ensure(loaded, "TEMPLATE_VERSION_NOT_FOUND");
  const snapshot = await loadArtifactIRSnapshot(db, ctx.tenantId, versionId);
  ensure(snapshot, "TEMPLATE_IR_SNAPSHOT_NOT_FOUND");
  return { documentId, version: loaded.version, ir: snapshot.ir, replayed: true };
}

export interface GroundedTemplateField {
  text: string;
  sources: Array<{ targetKind: "canonical_entity" | "evidence_version" | "document_version"; targetId: string; targetEntityType?: string; targetAnchor?: string }>;
}

export async function instantiateArtifactTemplate(ctx: ArtifactActor, input: { templateKey: string; title: string; templateVersionId?: string; idempotencyKey?: string; fields?: Record<string, GroundedTemplateField> }) {
  ensure(/^[a-z0-9][a-z0-9_-]{1,158}[a-z0-9]$/.test(input.templateKey), "INVALID_TEMPLATE_KEY");
  ensure(input.title.trim().length > 0 && input.title.length <= 500, "INVALID_ARTIFACT_TITLE");
  ensure(!input.idempotencyKey || Boolean(input.templateVersionId), "TEMPLATE_VERSION_REQUIRED_FOR_REPLAY");
  const prepared = await withTenant(ctx.tenantId, async (db) => {
    const existing = await existingTemplateInstantiation(db, ctx, input);
    if (existing) return { existing };
    const template = await db.execute(sql`
      SELECT version_id,status FROM finnor_os.artifact_templates WHERE tenant_id=${ctx.tenantId}::uuid AND template_key=${input.templateKey}
      ORDER BY created_at DESC LIMIT 1
    `);
    ensure(template.rows[0] && template.rows[0].status === "active", "TEMPLATE_NOT_FOUND");
    const versionId = String(template.rows[0]!.version_id);
    ensure(!input.templateVersionId || input.templateVersionId === versionId, "TEMPLATE_VERSION_CHANGED");
    const source = await db.execute(sql`SELECT document_id FROM finnor_os.document_versions WHERE tenant_id=${ctx.tenantId}::uuid AND id=${versionId}::uuid`);
    ensure(source.rows[0], "TEMPLATE_VERSION_NOT_FOUND");
    const loaded = await loadDocumentVersion(db, ctx.tenantId, String(source.rows[0]!.document_id), versionId);
    ensure(loaded, "TEMPLATE_VERSION_NOT_FOUND");
    return { versionId, loaded };
  });
  if (prepared.existing) return prepared.existing;
  let bytes = prepared.loaded.bytes;
  let ir = await interpret(bytes, { fileName: input.title });
  const fieldAnchors: Array<{ id: string; sources: GroundedTemplateField["sources"] }> = [];
  if (input.fields) {
    ensure(ir.kind === "pptx", "GROUNDED_TEMPLATE_REQUIRES_PRESENTATION");
    ensure(Object.keys(input.fields).length > 0 && Object.keys(input.fields).length <= 40, "TEMPLATE_FIELD_LIMIT");
    const operations: PresentationOperation[] = [];
    for (const node of ir.nodes.filter((item) => ["shape", "tableCell", "notes"].includes(item.kind))) {
      const text = typeof node.data.text === "string" ? node.data.text : "";
      const tokens = [...text.matchAll(/\{\{([a-z][a-z0-9_]{0,63})\}\}/g)];
      if (!tokens.length) continue;
      ensure(node.data.editable !== false, "TEMPLATE_FIELD_NOT_EDITABLE");
      const sources: GroundedTemplateField["sources"] = [];
      const populated = text.replace(/\{\{([a-z][a-z0-9_]{0,63})\}\}/g, (_token, key: string) => {
        const field = input.fields![key];
        ensure(field && field.text.trim() && field.text.length <= 3_500 && field.sources.length > 0 && field.sources.length <= 40, "TEMPLATE_FIELD_NOT_GROUNDED");
        sources.push(...field.sources);
        return field.text;
      });
      ensure(!populated.includes("{{"), "UNRESOLVED_TEMPLATE_FIELD");
      operations.push({ type: node.kind === "notes" ? "update_notes" : node.kind === "tableCell" ? "replace_table_cell" : "replace_text", anchor: node.id, expectedHash: node.hash, text: populated });
      fieldAnchors.push({ id: node.id, sources });
    }
    ensure(operations.length > 0 && operations.length <= 80, "TEMPLATE_HAS_NO_CONTENT_FIELDS");
    ensure(fieldAnchors.reduce((count, field) => count + field.sources.length, 0) <= 200, "TEMPLATE_BINDING_LIMIT");
    bytes = patchPresentation(new OfficePackage(bytes), operations);
    ir = await interpret(bytes, { fileName: input.title });
  }
  return withTenant(ctx.tenantId, async (db) => {
    if (input.idempotencyKey) {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${ctx.tenantId}:template_instantiation:${input.idempotencyKey}`},1445))`);
      const existing = await existingTemplateInstantiation(db, ctx, input);
      if (existing) return existing;
    }
    const document = await createDocument(db, { tenantId: ctx.tenantId, kind: ir.kind, title: input.title, provenance: { createdBy: ctx.userId, sourceSystem: "template_instantiation", ...(input.idempotencyKey ? { externalId: input.idempotencyKey } : {}) } });
    const version = await appendVerifiedVersion(db, {
      tenantId: ctx.tenantId,
      documentId: document.documentId,
      bytes,
      mediaType: prepared.loaded.version.media_type,
      format: prepared.loaded.version.format,
      origin: "template_instantiation",
      actor: ctx.userId,
      sourceRef: prepared.versionId,
      head: { kind: "current", key: "default", expectedVersionId: null },
    });
    await saveArtifactIRSnapshot(db, ctx.tenantId, version.id, ir);
    for (const field of fieldAnchors) {
      const anchor = ir.nodes.find((node) => node.id === field.id);
      ensure(anchor, "TEMPLATE_ANCHOR_LOST");
      const unique = new Map(field.sources.map((source) => [canonical(source), source]));
      for (const source of unique.values()) {
        const target = source.targetKind === "canonical_entity"
          ? source.targetEntityType === "underwriting_run"
            ? await db.execute(sql`SELECT tenant_id::text target_tenant FROM finnor_os.underwriting_runs WHERE tenant_id=${ctx.tenantId}::uuid AND id=${source.targetId}::uuid`)
            : await db.execute(sql`SELECT finnor_os.canonical_entity_tenant(${source.targetEntityType ?? null},${source.targetId}::uuid)::text target_tenant`)
          : source.targetKind === "evidence_version"
            ? await db.execute(sql`SELECT id FROM finnor_os.evidence_source_versions WHERE tenant_id=${ctx.tenantId}::uuid AND id=${source.targetId}::uuid`)
            : await db.execute(sql`SELECT id FROM finnor_os.document_versions WHERE tenant_id=${ctx.tenantId}::uuid AND id=${source.targetId}::uuid`);
        ensure(source.targetKind === "canonical_entity" ? target.rows[0]?.target_tenant === ctx.tenantId : Boolean(target.rows[0]), "ARTIFACT_BINDING_TARGET_NOT_VISIBLE");
        await db.execute(sql`
          INSERT INTO finnor_os.artifact_bindings(tenant_id,version_id,anchor_id,anchor_hash,target_kind,target_id,target_entity_type,target_anchor,actor_id,created_by)
          VALUES(${ctx.tenantId}::uuid,${version.id}::uuid,${anchor.id},${anchor.hash},${source.targetKind},${source.targetId}::uuid,${source.targetEntityType ?? null},${source.targetAnchor ?? null},${ctx.userId}::uuid,${ctx.userId})
        `);
      }
    }
    await db.execute(sql`
      INSERT INTO finnor_os.artifact_lineage_edges(tenant_id,source_version_id,target_version_id,relation)
      VALUES(${ctx.tenantId}::uuid,${prepared.versionId}::uuid,${version.id}::uuid,'template_instantiation')
    `);
    return { documentId: document.documentId, version, ir, replayed: false };
  });
}

export async function artifactContext(ctx: ArtifactActor, documentId: string, versionId: string) {
  await getArtifact(ctx, documentId, versionId);
  return readArtifactContext(ctx, documentId, versionId);
}

export async function getArtifactWithContext(ctx: ArtifactActor, documentId: string, versionId?: string) {
  const artifact = await getArtifact(ctx, documentId, versionId);
  const context = await readArtifactContext(ctx, documentId, artifact.version.id);
  return { artifact, context };
}

function readArtifactContext(ctx: ArtifactActor, documentId: string, versionId: string) {
  return withTenant(ctx.tenantId, async (db) => {
    // One transaction-scoped client is intentionally queried serially.
    const comments = await db.execute(sql`SELECT * FROM finnor_os.artifact_comments WHERE tenant_id=${ctx.tenantId}::uuid AND version_id=${versionId}::uuid ORDER BY created_at LIMIT 200`);
    const reviews = await db.execute(sql`SELECT * FROM finnor_os.artifact_reviews WHERE tenant_id=${ctx.tenantId}::uuid AND version_id=${versionId}::uuid ORDER BY created_at,id LIMIT 200`);
    const bindings = await db.execute(sql`SELECT * FROM finnor_os.artifact_bindings WHERE tenant_id=${ctx.tenantId}::uuid AND version_id=${versionId}::uuid LIMIT 200`);
    const lineage = await db.execute(sql`SELECT * FROM finnor_os.artifact_lineage_edges WHERE tenant_id=${ctx.tenantId}::uuid AND (source_version_id=${versionId}::uuid OR target_version_id=${versionId}::uuid) LIMIT 200`);
    const remaps = await db.execute(sql`SELECT * FROM finnor_os.artifact_anchor_remaps WHERE tenant_id=${ctx.tenantId}::uuid AND (source_version_id=${versionId}::uuid OR target_version_id=${versionId}::uuid) LIMIT 200`);
    const publications = await db.execute(sql`SELECT * FROM finnor_os.artifact_publications WHERE tenant_id=${ctx.tenantId}::uuid AND document_id=${documentId}::uuid AND (local_version_id=${versionId}::uuid OR readback_version_id=${versionId}::uuid) ORDER BY created_at DESC LIMIT 50`);
    const providerCreations = await db.execute(sql`SELECT * FROM finnor_os.artifact_provider_creations WHERE tenant_id=${ctx.tenantId}::uuid AND document_id=${documentId}::uuid AND (local_version_id=${versionId}::uuid OR readback_version_id=${versionId}::uuid) ORDER BY created_at DESC LIMIT 50`);
    return { comments: comments.rows, reviews: reviews.rows, bindings: bindings.rows, lineage: lineage.rows, remaps: remaps.rows, publications: publications.rows, providerCreations: providerCreations.rows };
  });
}

export { ArtifactError };
