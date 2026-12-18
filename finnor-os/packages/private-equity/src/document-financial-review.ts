import { createHash } from "node:crypto";
import { ingestArtifact, loadArtifactIRSnapshot } from "@finnor/artifacts";
import { canExerciseAuthorityBatchTx, evaluateAuthorityTx } from "@finnor/authority";
import { parseA1, parseWorkbook } from "@finnor/spreadsheet-ir";
import { loadDocumentVersion } from "@finnor/data-platform";
import { readableEmployeeWorkIds, transactionClient, withTenantTransaction, type Db } from "@finnor/db";
import { ArtifactError, OfficePackage, ensure, semanticHash, type SemanticIR } from "@finnor/ooxml";
import type { DocumentForecastSelection, FinancialDocumentReviewRoot, ReviewedFinancialDocuments } from "@finnor/shared-types";
import type { PoolClient } from "pg";
import { authorize, principal, unavailable } from "./owner-context";
import { parseRegisteredFinancialDocument, type RegisteredRange } from "./evidence-execution/documents-parser";
import { exactBinary, exactCompare } from "./evidence-execution/exact";
import { readPdfForecast } from "./evidence-execution/pdf-forecast";
import type { PeMutationContext } from "./types";
import { FinancialDocumentReviewReceiptSchema, FinancialSemanticsSchema } from "@finnor/shared-types";
import { assertRetentionCurrent, prepareRetentionWorkpaper, retentionDelivery, resolveFinancialQuestion, type RetentionCut, type CoverageReaders, type FinancialQuestion, type ReportedAmount } from "./financial-evidence";

const MAX_DOCUMENTS = 6;
const MAX_DOCUMENT_BYTES = 2_000_000;
const MAX_TOTAL_BYTES = 4_000_000;
const MAX_ROWS_PER_DOCUMENT = 100;

interface CatalogEntry {
  id: string;
  title: string;
  versionId: string | null;
  format: string | null;
  origin: string | null;
  sha256: string | null;
  size: number | null;
  currentVersionBound: boolean;
}

type ReviewSnapshot = { db: Db; client: PoolClient };

function currentDocumentCut(ctx: PeMutationContext, root: FinancialDocumentReviewRoot, includeBytes: boolean, committeeCaseId: string | null, forecastTitle?: string, snapshot?: ReviewSnapshot) {
  const tenant = ctx.auth.tenantId;
  const read = async (db: Db, client: PoolClient) => {
    await authorize(ctx, root, committeeCaseId ? [{ type: "pe_ic_case", id: committeeCaseId }] : [], [], client);
    const company = root.entityType === "pe_deal"
      ? await client.query<{ id: string; name: string }>("SELECT target_organization_id::text AS id, name FROM finnor_os.pe_deals WHERE tenant_id=$1 AND id=$2", [tenant, root.entityId])
      : await client.query<{ id: string; name: string }>("SELECT id::text, name FROM finnor_os.external_organizations WHERE tenant_id=$1 AND id=$2", [tenant, root.entityId]);
    const target = company.rows[0];
    if (!target) throw unavailable();
    const { id: companyId, name: scopeName } = target;
    const subject = { entityType: "external_organization", entityId: companyId } as const;
    const entries = (await client.query<CatalogEntry & { knownAt: string | null }>(`
      WITH committee_documents AS (
        SELECT DISTINCT document_id
        FROM finnor_os.pe_document_links
        WHERE tenant_id=$1 AND deal_id=$3 AND entity_type='pe_ic_case' AND entity_id=$6::uuid
          AND link_role='governing' AND archived_at IS NULL
      ), bindings AS (
        SELECT DISTINCT bound.document_id, binding.version_id
        FROM finnor_os.artifact_bindings binding
        JOIN finnor_os.document_versions bound
          ON bound.tenant_id=binding.tenant_id AND bound.id=binding.version_id
        WHERE binding.tenant_id=$1 AND binding.target_kind='canonical_entity'
          AND (($6::uuid IS NULL AND ((binding.target_entity_type=$2 AND binding.target_id=$3)
            OR (binding.target_entity_type='external_organization' AND binding.target_id=$4)))
            OR ($6::uuid IS NOT NULL AND binding.target_entity_type='pe_ic_case' AND binding.target_id=$6
              AND bound.document_id IN (SELECT document_id FROM committee_documents)))
      )
      SELECT document.id::text, document.title, version.id::text AS "versionId",
        to_char(version.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "knownAt",
        version.format, version.origin, version.byte_sha256 AS sha256, version.size_bytes::int AS size,
        EXISTS(SELECT 1 FROM bindings WHERE document_id=document.id AND version_id=version.id) AS "currentVersionBound"
      FROM (SELECT document_id FROM bindings UNION SELECT document_id FROM committee_documents) linked
      JOIN finnor_os.documents document ON document.tenant_id=$1 AND document.id=linked.document_id
      LEFT JOIN finnor_os.document_version_heads head ON head.tenant_id=$1 AND head.document_id=document.id
        AND head.kind='current' AND head.head_key='default'
      LEFT JOIN finnor_os.document_versions version ON version.tenant_id=$1 AND version.id=head.version_id
        AND version.document_id=document.id
      WHERE document.archived_at IS NULL
      ORDER BY document.id LIMIT $5
    `, [tenant, root.entityType, root.entityId, companyId, MAX_DOCUMENTS + 1, committeeCaseId])).rows;
    // Keep the original v1 membership digest and its field order stable.
    const catalog = entries.map(({knownAt: _knownAt, ...row}) => row);
    const rights = await authorize(ctx, subject, catalog.map(row => ({ type: "document", id: row.id })), [], client);
    const files: Array<{
      id: string; title: string; versionId: string; sha256: string; format: "xlsx" | "pdf"; bytes: Buffer; ir?: SemanticIR; knownAt: string; supersedes: string | null;
    }> = [];
    const gaps = new Set<string>();
    const ranges: Array<RegisteredRange & { documentId: string; versionId: string }> = [];
    let remainingBytes = MAX_TOTAL_BYTES;
    if (!catalog.length) gaps.add("No current financial source documents were found for this scope.");
    if (catalog.length > MAX_DOCUMENTS) gaps.add("The review could not inspect the full set of bound documents within its limit.");
    if (!includeBytes) return { subject, scopeName, catalog, files, gaps, rights, ranges };
    for (const source of entries.slice(0, MAX_DOCUMENTS)) {
      if (forecastTitle !== undefined && (source.title !== forecastTitle || source.format !== "pdf")) continue;
      if (!source.versionId || !source.knownAt || !source.currentVersionBound) {
        gaps.add("Some bound documents have no current version linked to this scope.");
        continue;
      }
      if (source.origin !== "manual_upload" || (source.format !== "xlsx" && source.format !== "pdf")) {
        gaps.add("Some bound documents fall outside the supported uploaded workbook and text PDF profile.");
        continue;
      }
      if (!source.sha256 || !source.size || source.size > MAX_DOCUMENT_BYTES || source.size > remainingBytes) {
        gaps.add("Some document bytes exceed the review limit or are unavailable.");
        continue;
      }
      const loaded = await loadDocumentVersion(db, tenant, source.id, source.versionId);
      if (!loaded || loaded.bytes.length !== source.size || loaded.version.byte_sha256 !== source.sha256 ||
        createHash("sha256").update(loaded.bytes).digest("hex") !== source.sha256) {
        gaps.add("Some current document bytes are unavailable.");
        continue;
      }
      remainingBytes -= source.size;
      const snapshot = forecastTitle === undefined ? null : await loadArtifactIRSnapshot(db, tenant, source.versionId);
      files.push({ id: source.id, title: source.title, versionId: source.versionId, sha256: source.sha256,
        format: source.format, bytes: loaded.bytes, knownAt: source.knownAt,
        supersedes: loaded.version.parent_version_id, ...(snapshot ? { ir: snapshot.ir } : {}) });
    }
    return { subject, scopeName, catalog, files, gaps, rights, ranges };
  };
  return snapshot ? read(snapshot.db, snapshot.client)
    : withTenantTransaction(tenant, { userId: principal(ctx), isolation: "repeatable read", readOnly: true }, read);
}

type Finding = ReviewedFinancialDocuments["findings"][number];
type SourceAssertion = Finding["assertions"][number];
type ComparisonKey = Omit<Finding, "spread" | "assertions">;

export async function reviewFinancialDocuments(
  ctx: PeMutationContext,
  root: FinancialDocumentReviewRoot,
  signal?: AbortSignal,
  committeeCaseId: string | null = null,
  forecast?: DocumentForecastSelection,
  snapshot?: ReviewSnapshot,
) {
  signal?.throwIfAborted();
  const cut = await currentDocumentCut(ctx, root, true, committeeCaseId, forecast?.title, snapshot);
  const review = forecast ? reviewForecast(cut, forecast) : await reviewRegisteredFinancialTables(cut, signal);
  signal?.throwIfAborted();
  const current = snapshot ? cut : await currentDocumentCut(ctx, root, false, committeeCaseId);
  const membership = JSON.stringify({ subject: cut.subject, catalog: cut.catalog });
  if (membership !== JSON.stringify({ subject: current.subject, catalog: current.catalog })) throw unavailable();
  const digest = createHash("sha256").update(membership).update(JSON.stringify(review)).digest("hex");
  return { review, digest, scopeName: current.scopeName, ...(snapshot ? {
    documents: cut.catalog.map(({ id, versionId, sha256 }) => ({ documentId: id, versionId, contentHash: sha256 })),
    verifyAccess: async (current: PoolClient) => {
      await authorize(ctx, root, committeeCaseId ? [{ type: "pe_ic_case", id: committeeCaseId }] : [], [], current);
      await authorize(ctx, cut.subject, cut.catalog.map(row => ({ type: "document", id: row.id })), [], current);
    },
  } : {}) };
}

type DocumentCut = Awaited<ReturnType<typeof currentDocumentCut>>;

function reviewForecast(cut: DocumentCut, selection: DocumentForecastSelection): ReviewedFinancialDocuments {
  const review: ReviewedFinancialDocuments = {
    status: "reviewed", coverage: "partial", documentsReviewed: 0, comparableGroups: 0, findings: [], gaps: [...cut.gaps],
  };
  const [file] = cut.files;
  const matchingDocuments = cut.catalog.filter(entry => entry.format === "pdf" && entry.title === selection.title);
  if (matchingDocuments.length !== 1 || !file) {
    review.gaps.push("Select one current, bound PDF by its exact title.");
    return review;
  }
  const ir = file.ir;
  if (ir?.schema !== "pdf-ir.v1" || ir.opaqueParts.pdf !== file.sha256
    || createHash("sha256").update(file.bytes).digest("hex") !== file.sha256) {
    review.gaps.push("The selected PDF has no verified text snapshot for the current version.");
    return review;
  }

  const [first, second] = selection.pages.map(page => readPdfForecast(ir, page, selection.year));
  review.gaps.push("Coverage is limited to the selected forecast tables and their definition footnotes.");
  if (!first || !second || first.vintage === second.vintage) {
    review.gaps.push("The two pages must show distinct forecast vintages with the same Adjusted EBITDA definition and fiscal year.");
    return review;
  }
  review.documentsReviewed = 1;
  if (first.definition !== second.definition) {
    review.gaps.push(`Adjusted EBITDA definition footnotes differ on PDF pages ${selection.pages.join(" and ")}.`);
    return review;
  }

  const sorted = exactCompare(first.value, second.value) <= 0 ? [first, second] as const : [second, first] as const;
  const toAssertion = ({ value, anchor, vintage }: NonNullable<typeof first>) => ({
    value, source: { documentId: file.id, versionId: file.versionId, sha256: file.sha256, title: file.title, vintage, anchor },
  });
  review.comparableGroups = 1;
  review.forecast = {
    year: selection.year, currency: selection.dollarCurrency, definition: first.definition,
    assertions: [toAssertion(sorted[0]), toAssertion(sorted[1])],
  };
  return review;
}

async function reviewRegisteredFinancialTables(cut: DocumentCut, signal?: AbortSignal, reported?: ReportedAmount[],
  parse = parseRegisteredFinancialDocument): Promise<ReviewedFinancialDocuments> {
  const groups = new Map<string, { key: ComparisonKey; assertions: SourceAssertion[] }>();
  let documentsReviewed = 0;
  for (const file of cut.files) {
    signal?.throwIfAborted();
    let extraction: Awaited<ReturnType<typeof parseRegisteredFinancialDocument>>;
    try {
      extraction = await parse({
        bytes: file.bytes, digest: file.sha256, version: file.versionId, documentId: file.id, subject: cut.subject, format: file.format,
      });
    } catch {
      cut.gaps.add("Some documents do not have a readable registered financial table.");
      continue;
    }
    if (extraction.registeredRange) {
      cut.ranges.push({ documentId: file.id, versionId: file.versionId, ...extraction.registeredRange });
      if (extraction.registeredRange.missing.length) cut.gaps.add("The registered workbook has missing rows.");
    }
    const usable = (row: typeof extraction.rows[number]) => row.value.length <= 128 &&
      row.metricKey.trim().length > 0 && row.metricKey.length <= 120 &&
      (row.semantics.unit !== "currency" || !!row.semantics.currencyCode);
    const overLimit = extraction.rows.length > MAX_ROWS_PER_DOCUMENT ||
      extraction.sourceCounts.some(count => count.expected > MAX_ROWS_PER_DOCUMENT);
    const partial = overLimit || extraction.reasons.length > 0 || !extraction.rows.every(usable);
    if (partial) {
      cut.gaps.add("Some financial tables are incomplete, exceed the review limit, or contain unverified values.");
      // Only literal, individually validated workbook records survive a local
      // gap. Do not promote them to a complete comparison or trust a formula cache.
      if (overLimit || file.format !== "xlsx" || !reported) continue;
    } else documentsReviewed++;
    const witnesses = new Map(extraction.witnesses.map(witness => [witness.id, witness]));
    for (const row of extraction.rows) {
      if (!usable(row)) continue;
      const witness = witnesses.get(row.witnessIds[0] ?? "");
      const anchor = witness?.anchor;
      const location = anchor?.sheet && anchor.cell ? { sheet: anchor.sheet, cell: anchor.cell }
        : anchor?.page && anchor.quote ? { page: anchor.page, quote: anchor.quote } : null;
      if (!location || !witness || witness.contentDigest !== file.sha256 || witness.version !== file.versionId ||
        witness.recordId !== file.id) throw new Error("Financial source anchor unavailable");
      reported?.push({ metric: row.metricKey.trim(), value: row.value, witness, knownAt: file.knownAt, supersedes: file.supersedes });
      if (partial) continue;
      const { periodStart, periodEnd, currencyCode, unit, frequency, calendar, consolidation, instrument } = row.semantics;
      const key = { metric: row.metricKey.trim(), periodStart, periodEnd, currency: currencyCode, unit, frequency, calendar, consolidation, instrument };
      const index = JSON.stringify({ ...key, metric: key.metric.toLowerCase() });
      const group = groups.get(index) ?? { key, assertions: [] };
      group.assertions.push({
        value: row.value, source: { documentId: file.id, versionId: file.versionId, sha256: file.sha256, title: file.title, anchor: location },
      });
      groups.set(index, group);
    }
  }
  signal?.throwIfAborted();
  const findings: Finding[] = [];
  let comparableGroups = 0;
  for (const { key, assertions } of groups.values()) {
    if (new Set(assertions.map(assertion => assertion.source.documentId)).size < 2) {
      if (new Set(assertions.map(a => a.value)).size > 1) {
        cut.gaps.add("A registered document contains conflicting amounts on the same financial basis.");
      }
      continue;
    }
    comparableGroups++;
    assertions.sort((left, right) => exactCompare(left.value, right.value));
    const low = assertions[0], high = assertions.at(-1);
    if (low && high && low.value !== high.value) {
      findings.push({ ...key, spread: exactBinary("subtract", high.value, low.value), assertions });
    }
  }
  findings.sort((left, right) => left.metric.localeCompare(right.metric) || right.periodEnd.localeCompare(left.periodEnd));
  return {
    status: "reviewed", coverage: cut.gaps.size ? "partial" : "registered_sources", documentsReviewed,
    comparableGroups, gaps: [...cut.gaps], findings,
  };
}

// The root comes from the saved Work receipt, not a request title, document
// path or a caller-selected deal. A fresh source cut may refute the receipt.
// This internal handoff is read-only and must not become a grant or a vote.
export async function readWorkFinancialEvidence(ctx: PeMutationContext, workId: string, query: FinancialQuestion,
  owners?: CoverageReaders, signal?: AbortSignal) {
  return (await financialEvidenceReader(ctx, workId, signal)([query], owners))[0]!;
}

// One reader per request and evidence Work. Only deterministic extraction is
// reusable between passes. Each pass acquires its own fresh rights, membership,
// bytes, register and end-of-read fence for the entire batch of questions.
export function financialEvidenceReader(ctx: PeMutationContext, workId: string, signal?: AbortSignal) {
  ctx = { ...ctx, auth: { ...ctx.auth, deliverySession: ctx.auth.deliverySession && { ...ctx.auth.deliverySession } } };
  const tenantId = ctx.auth.tenantId, principalId = principal(ctx);
  const parsed = new Map<string, Awaited<ReturnType<typeof parseRegisteredFinancialDocument>>>();
  return async (queries: readonly FinancialQuestion[], owners?: CoverageReaders) => {
    const deadline = queries[0]?.deadline;
    if (deadline === undefined || !Number.isSafeInteger(deadline) || queries.some(q => q.deadline !== deadline)) {
      throw new Error("EVIDENCE_DEADLINE");
    }
    const questions = queries.map(q => ({ metric: q.metric.trim(), deadline, basis: FinancialSemanticsSchema.parse(q.basis) }));
    const alive = () => {
      signal?.throwIfAborted();
      if (Date.now() >= deadline) throw new Error("EVIDENCE_DEADLINE");
    };
    alive();
    const { receipt, cut, membership, validUntil } = await loadReviewedCut(ctx, workId, true, deadline);
    for (const { metric, basis } of questions) {
      if (!metric || metric.length > 120 || basis.entityId !== cut.subject.entityId ||
          basis.entityType !== cut.subject.entityType) throw unavailable();
    }
    const rows: ReportedAmount[] = [];
    const review = await reviewRegisteredFinancialTables(cut, signal, rows, async input => {
      // currentDocumentCut already validates SHA-256 over the freshly read bytes.
      const key = semanticHash([cut.rights.revision, receipt.digest, input.documentId, input.version,
        input.digest, input.subject, input.format]);
      const prior = parsed.get(key);
      if (prior) return structuredClone(prior);
      const extraction = await parseRegisteredFinancialDocument(input);
      parsed.set(key, structuredClone(extraction));
      return extraction;
    });
    const digest = createHash("sha256").update(membership).update(JSON.stringify(review)).digest("hex");
    const sources = cut.catalog.map(({id, versionId, sha256}) => ({ documentId: id, versionId, sha256 }));
    alive();
    const remaining = validUntil - Date.now();
    if (remaining <= 0 || remaining > 2_147_483_647) throw new Error("EVIDENCE_DEADLINE");
    const limit = AbortSignal.timeout(remaining);
    const stop = signal ? AbortSignal.any([limit, signal]) : limit;
    const lookup = Promise.all(questions.map(question => resolveFinancialQuestion({
      tenantId, principalId, workId, rightsRevision: cut.rights.revision,
      root: receipt.root, use: "diligence", question,
    }, sources, rows, review.gaps, owners, Date.now, { ranges: cut.ranges, validUntil })));
    let cancel: () => void;
    const timeout = new Promise<never>((_, reject) => {
      cancel = () => reject(signal?.aborted ? signal.reason : new Error("EVIDENCE_DEADLINE"));
      if (stop.aborted) cancel();
      else stop.addEventListener("abort", cancel, { once: true });
    });
    const results = await Promise.race([lookup, timeout]).finally(() => stop.removeEventListener("abort", cancel));
    // Wait for every question before checking the entire population. An
    // amendment can add a source without touching any matched record.
    alive();
    const latest = await loadReviewedCut(ctx, workId, false, deadline);
    alive();
    if (results.some(r => Date.now() >= r.expires) || membership !== latest.membership ||
        latest.cut.rights.revision !== cut.rights.revision || latest.validUntil !== validUntil ||
        latest.cut.rights.validUntil !== cut.rights.validUntil ||
        JSON.stringify(receipt) !== JSON.stringify(latest.receipt)) throw unavailable();
    return results.map(result => {
      const reviewBinding = { dependencyDigest: result.dependencyDigest, reviewedDigest: receipt.digest, currentDigest: digest,
        reviewState: digest === receipt.digest ? "as_reviewed" as const : "superseded" as const };
      return { ...result, ...reviewBinding, reviewBindingDigest: semanticHash(reviewBinding) };
    });
  };
}

async function loadReviewedCut(ctx: PeMutationContext, workId: string, includeBytes: boolean, deadline: number, snapshot?: ReviewSnapshot) {
  const tenantId = ctx.auth.tenantId, principalId = principal(ctx);
  const read = async (db: Db, client: PoolClient) => {
      const visible = await readableEmployeeWorkIds(tenantId, [workId], principalId, db);
      if (visible.length !== 1) throw unavailable();
      const work = await client.query<{ receipt: unknown; input: string | null }>(`
        SELECT final_outcome->'answer'->'documentReviewReceipt' AS receipt,
          finnor_os.current_work_input_id(tenant_id,id) AS input
        FROM finnor_os.works WHERE tenant_id=$1 AND id=$2 AND created_by=$3 AND status='completed'
          AND final_outcome->>'kind'='answer' AND final_outcome->'answer'->>'readOnly'='true'`,
        [tenantId, workId, principalId]);
      const parsed = FinancialDocumentReviewReceiptSchema.safeParse(work.rows[0]?.receipt);
      if (!parsed.success || parsed.data.valuation?.forecast) throw unavailable();
      const receipt = parsed.data;
      const cut = await currentDocumentCut(ctx, receipt.root, includeBytes, null, undefined, { db, client });
      if (ctx.auth.authorityRevision !== undefined && ctx.auth.authorityRevision !== cut.rights.revision) throw unavailable();
      const session = ctx.auth.deliverySession;
      // First-use sessions need not have a delivery row. A persisted shorter
      // lifetime or sign-out must still limit a previously issued token.
      let validUntil = Math.min(deadline, cut.rights.validUntil ? Date.parse(cut.rights.validUntil) : Infinity);
      if (session) {
        const delivery = await client.query<{ active: boolean; expires_at: Date }>(`
          SELECT principal_id=$3 AND subject=$4 AND revoked_at IS NULL AND expires_at>clock_timestamp() AS active, expires_at
          FROM finnor_os.auth_delivery_sessions WHERE tenant_id=$1 AND session_id=$2`,
          [tenantId, session.sessionId, principalId, session.subject]);
        const row = delivery.rows[0];
        if (row && !row.active) throw unavailable();
        validUntil = Math.min(validUntil, Date.parse(session.expiresAt), row?.expires_at.getTime() ?? Infinity);
      }
      if (!Number.isSafeInteger(validUntil) || validUntil <= Date.now()) throw unavailable();
      const membership = JSON.stringify({ subject: cut.subject, catalog: cut.catalog });
      return { receipt, cut, membership, validUntil, input: work.rows[0]?.input };
  };
  return snapshot ? read(snapshot.db, snapshot.client) : withTenantTransaction(tenantId,
    { userId: principalId, isolation: "repeatable read", readOnly: true }, read);
}

const retentionSystem = "work_retention_v1";
const serviceFields = "account contract site invoice from through netMinor routeCostMinor";
const layouts = new Map([
  ["Opening", serviceFields], ["Current", serviceFields + " origin"],
  ["Ledger", "entityId currency from through netMinor"],
  ["Renewals", "account contract renewed"], ["Crosswalk", "before after effective"],
  ["Terms", "entityId currency enterpriseMinor debtMinor cashMinor feesMinor contingentMinor"],
]);
type ReviewCut = Awaited<ReturnType<typeof loadReviewedCut>>;

function retentionPermission(workId: string, cut: DocumentCut) {
  return { operation: "action", capability: "action:private_retention_workpaper", risk: "low", workId,
    resources: cut.catalog.map(row => ({ type: "document", id: row.id })) } as const;
}

// Bind the entire reviewed membership, not just sheets that produced matches.
// The original session, recipient and expiry cannot be substituted on replay.
async function retentionScope(ctx: PeMutationContext, workId: string, includeBytes: boolean, snapshot?: ReviewSnapshot) {
  const session = ctx.auth.deliverySession;
  if (!session || principal(ctx) !== ctx.auth.userId) throw unavailable();
  const read = async (db: Db, client: PoolClient) => {
    const review = await loadReviewedCut(ctx, workId, includeBytes, Date.parse(session.expiresAt), { db, client });
    const { receipt, input, membership, cut, validUntil } = review;
    if (!input || receipt.valuation || !cut.catalog.length || cut.catalog.length > MAX_DOCUMENTS ||
      cut.catalog.some(row => !row.currentVersionBound || row.origin !== "manual_upload" || row.format !== "xlsx") ||
      (includeBytes && cut.files.length !== cut.catalog.length)) throw unavailable();
    const [allowed] = await canExerciseAuthorityBatchTx(ctx.auth, [retentionPermission(workId, cut)], client);
    if (!allowed) throw unavailable();
    const binding = semanticHash(["comparable-service-periods-v2", ctx.auth.tenantId, principal(ctx), ctx.auth.role, session.sessionId, session.subject,
      workId, input, receipt, membership, cut.rights.revision, validUntil]);
    return { ...review, input, binding };
  };
  return snapshot ? read(snapshot.db, snapshot.client) : withTenantTransaction(ctx.auth.tenantId,
    { userId: principal(ctx), isolation: "repeatable read", readOnly: true }, read);
}

// Only the registered, literal service extracts are evidence. Identifiers and dates
// must be text: neither displayed formats nor cached results establish identity.
async function retentionRows(review: ReviewCut, signal: AbortSignal) {
  const tables = new Map<string, string[][]>();
  const sources: RetentionCut["sources"] = [];
  for (const file of review.cut.files) {
    signal.throwIfAborted();
    const book = parseWorkbook(await OfficePackage.open(file.bytes, Math.min(review.validUntil, Date.now()+20_000)), { literalNumbers: true });
    for (const sheet of book.sheets) {
      const layout = layouts.get(sheet.name);
      if (!layout) continue;
      ensure(!tables.has(sheet.name) && sheet.visibility === "visible", "RETENTION_AMBIGUOUS_TABLE");
      const columns = layout.split(" ");
      const rows = new Map<number,string[]>();
      for (const node of book.nodes) {
        if (node.kind !== "cell" || node.data.sheetId !== sheet.id) continue;
        const { row, column } = parseA1(String(node.data.address));
        const { value, formula, type } = node.data;
        const minor = row > 1 && columns[column-1]?.endsWith("Minor") && type === "n";
        ensure(row <= 1251 && column <= columns.length && formula === null && typeof value === "string"
          && (type === "s" || type === "inlineStr" || (minor && /^-?(0|[1-9]\d*)$/.test(value))),
          "RETENTION_LITERAL_TEXT_REQUIRED");
        const fields = rows.get(row) ?? Array<string>(columns.length).fill("");
        fields[column-1] = value;
        rows.set(row, fields);
      }
      ensure(rows.size && rows.get(1)?.every((v,i) => v === columns[i]), "RETENTION_HEADER");
      const records: string[][] = [];
      for (let r = 2; r <= rows.size; r++) {
        const record = rows.get(r);
        ensure(record, "RETENTION_ROW_GAP");
        records.push(record);
      }
      tables.set(sheet.name,records);
      sources.push({ key: sheet.name, sheet: sheet.name, columns: "A:" + String.fromCharCode(64+columns.length),
        documentId: file.id, versionId: file.versionId, sha256: file.sha256, knownAt: file.knownAt });
    }
  }
  const ledger = tables.get("Ledger"), opening = tables.get("Opening"), current = tables.get("Current");
  ensure(ledger?.length === 2 && opening && current, "RETENTION_TABLE_MISSING");
  const currency = ledger[0]![1]!;
  ensure(ledger.every(r => r[0] === review.cut.subject.entityId && r[1] === currency), "RETENTION_LEDGER_SCOPE");
  const proposal = tables.get("Terms");
  const terms = proposal?.[0];
  if (proposal) ensure(proposal.length === 1 && terms?.[0] === review.cut.subject.entityId && terms[1] === currency, "RETENTION_TERMS");
  const period = (i: number) => ({ from: ledger[i]![2]!, through: ledger[i]![3]!,
    ledger: { source: "Ledger", row: i + 2, net: ledger[i]![4]! } });
  const service = (source: string, r: string[], i: number) => ({ source, row: i+2, account: r[0]!, contract: r[1]!,
    site: r[2]!, invoice: r[3]!, from: r[4]!, through: r[5]!, net: r[6]!, routeCost: r[7] || null });
  return {
    sources, currency, entityId: review.cut.subject.entityId,
    ...(terms ? {terms: {source:"Terms",row:2,enterprise:terms[2]!,debt:terms[3]!,cash:terms[4]!,fees:terms[5]!,contingent:terms[6]!}} : {}),
    opening: { ...period(0), rows: opening.map((r,i) => service("Opening",r,i)) },
    current: { ...period(1), rows: current.map((r,i): RetentionCut["current"]["rows"][number] => {
      const origin = r[8];
      ensure(origin === "existing" || origin === "unknown" || origin === "new" || origin === "acquired", "RETENTION_ORIGIN");
      return { ...service("Current",r,i), origin };
    }) },
    renewals: (tables.get("Renewals") ?? []).map((r,i) => {
      ensure(r[2] === "yes" || r[2] === "no", "RETENTION_RENEWAL");
      return { source:"Renewals", row:i+2, account:r[0]!, contract:r[1]!, renewed:r[2] === "yes" };
    }),
    mappings: (tables.get("Crosswalk") ?? []).map((r,i) => ({
      source:"Crosswalk", row:i+2, before:r[0]!, after:r[1]!, effective:r[2]!,
    })),
  };
}

export async function createRetentionArtifact(ctx: PeMutationContext, workId: string, signal: AbortSignal, medium = "workbook") {
  const initial = await retentionScope(ctx, workId, true);
  const review = await reviewRegisteredFinancialTables(initial.cut, signal);
  const digest = createHash("sha256").update(initial.membership).update(JSON.stringify(review)).digest("hex");
  if (digest !== initial.receipt.digest) throw unavailable();
  const owner = principal(ctx), tenantId = ctx.auth.tenantId;
  const cut: RetentionCut = { ...await retentionRows(initial, signal), tenantId, workId, inputId: initial.input,
    principalId: owner, recipientId: owner, expires: initial.validUntil, rightsRevision: initial.cut.rights.revision };
  const paper = prepareRetentionWorkpaper(cut);
  const delivery = retentionDelivery(cut, paper, medium);
  const sourceRef = workId + ":" + initial.binding + ":" + medium;
  const existing = async (client: PoolClient) => (await client.query<{ documentId: string; versionId: string; hash: string }>(`
    SELECT document_id AS "documentId", id AS "versionId", byte_sha256 AS hash FROM finnor_os.document_versions
    WHERE tenant_id=$1 AND source_system=$2 AND source_ref=$3 AND version_ordinal=1 LIMIT 2`,
    [tenantId, retentionSystem, sourceRef])).rows;
  const found = await withTenantTransaction(tenantId, {userId: owner, readOnly:true}, (_,client) => existing(client));
  if (found.length > 1 || (found[0] && found[0].hash !== delivery.sha256)) throw unavailable();
  let saved = found[0];
  if (!saved) {
    signal.throwIfAborted();
    const result = await ingestArtifact(ctx.auth, { title: delivery.title, bytes: delivery.bytes,
      origin: "finnor_generated", sourceSystem: retentionSystem, sourceRef }, async db => {
      const client = transactionClient(db);
      const decision = await evaluateAuthorityTx(ctx.auth, retentionPermission(workId, initial.cut), client);
      if (decision.outcome !== "allowed" || decision.authorityRevision !== cut.rightsRevision) throw unavailable();
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [sourceRef]);
      ensure((await existing(client)).length === 1, "RETENTION_CREATE_CONFLICT");
      const latest = await retentionScope(ctx, workId, false, {db,client});
      if (latest.binding !== initial.binding) throw unavailable();
      // The catalog pins immutable hashes; a changed source requires a new review.
      assertRetentionCurrent(paper, cut, principal(ctx));
      signal.throwIfAborted();
    });
    saved = { documentId: result.documentId, versionId: result.version.id, hash: result.version.byte_sha256 };
  }
  ensure(await requireRetentionAccess(ctx, saved.documentId), "DOCUMENT_NOT_FOUND");
  signal.throwIfAborted();
  const { bytes: _privateBytes, ...summary } = paper;
  return { documentId: saved.documentId, versionId: saved.versionId, ...summary, medium, sha256: delivery.sha256 };
}

// The first immutable version owns the restriction for every descendant,
// including historical bytes, draft replays and citation/IR reads.
export async function requireRetentionAccess(ctx: PeMutationContext, documentId: string, db?: Db) {
  const read = async (connection: Db, client: PoolClient) => {
    const marker = await client.query<{ source_ref: string | null; active: boolean }>(`
      SELECT v.source_ref, d.archived_at IS NULL AS active
      FROM finnor_os.document_versions v JOIN finnor_os.documents d
        ON d.tenant_id=v.tenant_id AND d.id=v.document_id
      WHERE v.tenant_id=$1 AND v.document_id=$2 AND v.source_system=$3 AND v.version_ordinal=1`,
      [ctx.auth.tenantId,documentId,retentionSystem]);
    if (!marker.rows.length) return false;
    const deny = () => new ArtifactError("DOCUMENT_NOT_FOUND");
    const record = marker.rows[0]!;
    const workId = record.source_ref?.split(":")[0];
    if (!record.active || !workId) throw deny();
    const scope = await retentionScope(ctx, workId, false, {db:connection,client}).catch(() => { throw deny(); });
    if (!record.source_ref?.startsWith(workId + ":" + scope.binding + ":") || Date.now() >= scope.validUntil) throw deny();
    return true;
  };
  return db ? read(db, transactionClient(db)) : withTenantTransaction(ctx.auth.tenantId,
    { userId:principal(ctx), isolation:"repeatable read", readOnly:true }, read);
}

export function retentionDraftFence(ctx: PeMutationContext, documentId: string, signal: AbortSignal) {
  return async (db: Db) => {
    ensure(await requireRetentionAccess(ctx, documentId, db), "DOCUMENT_NOT_FOUND");
    signal.throwIfAborted();
  };
}
