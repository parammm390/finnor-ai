import { createHash } from "node:crypto";
import { loadArtifactIRSnapshot } from "@finnor/artifacts";
import { loadDocumentVersion } from "@finnor/data-platform";
import { readableEmployeeWorkIds, withTenantTransaction, type Db } from "@finnor/db";
import { semanticHash, type SemanticIR } from "@finnor/ooxml";
import type { DocumentForecastSelection, FinancialDocumentReviewRoot, ReviewedFinancialDocuments } from "@finnor/shared-types";
import type { PoolClient } from "pg";
import { authorize, principal, unavailable } from "./owner-context";
import { parseRegisteredFinancialDocument, type RegisteredRange } from "./evidence-execution/documents-parser";
import { exactBinary, exactCompare } from "./evidence-execution/exact";
import { readPdfForecast } from "./evidence-execution/pdf-forecast";
import type { PeMutationContext } from "./types";
import { FinancialDocumentReviewReceiptSchema, FinancialSemanticsSchema } from "@finnor/shared-types";
import { resolveFinancialQuestion, type CoverageReaders, type FinancialQuestion, type ReportedAmount } from "./financial-evidence";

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

async function reviewRegisteredFinancialTables(cut: DocumentCut, signal?: AbortSignal, reported?: ReportedAmount[]): Promise<ReviewedFinancialDocuments> {
  const groups = new Map<string, { key: ComparisonKey; assertions: SourceAssertion[] }>();
  let documentsReviewed = 0;
  for (const file of cut.files) {
    signal?.throwIfAborted();
    let extraction: Awaited<ReturnType<typeof parseRegisteredFinancialDocument>>;
    try {
      extraction = await parseRegisteredFinancialDocument({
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
  ctx = { ...ctx, auth: { ...ctx.auth, deliverySession: ctx.auth.deliverySession && { ...ctx.auth.deliverySession } } };
  const tenantId = ctx.auth.tenantId, principalId = principal(ctx);
  const question = { metric: query.metric.trim(), deadline: query.deadline, basis: FinancialSemanticsSchema.parse(query.basis) };
  const alive = () => {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(question.deadline) || Date.now() >= question.deadline) throw new Error("EVIDENCE_DEADLINE");
  };
  const load = async (includeBytes: boolean) => withTenantTransaction(tenantId,
    { userId: principalId, isolation: "repeatable read", readOnly: true }, async (db, client) => {
      alive();
      const visible = await readableEmployeeWorkIds(tenantId, [workId], principalId, db);
      if (visible.length !== 1) throw unavailable();
      const work = await client.query<{ receipt: unknown }>(`
        SELECT final_outcome->'answer'->'documentReviewReceipt' AS receipt
        FROM finnor_os.works WHERE tenant_id=$1 AND id=$2 AND created_by=$3 AND status='completed'
          AND final_outcome->>'kind'='answer' AND final_outcome->'answer'->>'readOnly'='true'`,
        [tenantId, workId, principalId]);
      const parsed = FinancialDocumentReviewReceiptSchema.safeParse(work.rows[0]?.receipt);
      if (!parsed.success || parsed.data.valuation?.forecast) throw unavailable();
      const receipt = parsed.data;
      const cut = await currentDocumentCut(ctx, receipt.root, includeBytes, null, undefined, { db, client });
      if (!question.metric || question.metric.length > 120 || question.basis.entityId !== cut.subject.entityId ||
        question.basis.entityType !== cut.subject.entityType) throw unavailable();
      if (ctx.auth.authorityRevision !== undefined && ctx.auth.authorityRevision !== cut.rights.revision) throw unavailable();
      const session = ctx.auth.deliverySession;
      // First-use sessions need not have a delivery row. A persisted shorter
      // lifetime or sign-out must still limit a previously issued token.
      let validUntil = Math.min(question.deadline, cut.rights.validUntil ? Date.parse(cut.rights.validUntil) : Infinity);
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
      return { receipt, cut, membership, validUntil };
    });
  const { receipt, cut, membership, validUntil } = await load(true);
  const rows: ReportedAmount[] = [];
  const review = await reviewRegisteredFinancialTables(cut, signal, rows);
  const digest = createHash("sha256").update(membership).update(JSON.stringify(review)).digest("hex");
  const sources = cut.catalog.map(({id, versionId, sha256}) => ({ documentId: id, versionId, sha256 }));
  alive();
  const remaining = validUntil - Date.now();
  if (remaining <= 0 || remaining > 2_147_483_647) throw new Error("EVIDENCE_DEADLINE");
  const limit = AbortSignal.timeout(remaining);
  const stop = signal ? AbortSignal.any([limit, signal]) : limit;
  const lookup = resolveFinancialQuestion({ tenantId, principalId, workId, rightsRevision: cut.rights.revision,
    root: receipt.root, use: "diligence", question }, sources, rows, review.gaps, owners, Date.now, {
    ranges: cut.ranges, validUntil,
  });
  let cancel: () => void;
  const timeout = new Promise<never>((_, reject) => {
    cancel = () => reject(signal?.aborted ? signal.reason : new Error("EVIDENCE_DEADLINE"));
    if (stop.aborted) cancel();
    else stop.addEventListener("abort", cancel, { once: true });
  });
  const result = await Promise.race([lookup, timeout]).finally(() => stop.removeEventListener("abort", cancel));
  // An amendment can add a source without modifying any matched record.
  const latest = await load(false);
  alive();
  if (Date.now() >= result.expires || membership !== latest.membership || latest.cut.rights.revision !== cut.rights.revision ||
    latest.validUntil !== validUntil || latest.cut.rights.validUntil !== cut.rights.validUntil ||
    JSON.stringify(receipt) !== JSON.stringify(latest.receipt)) throw unavailable();
  const reviewBinding = { dependencyDigest: result.dependencyDigest, reviewedDigest: receipt.digest, currentDigest: digest,
    reviewState: digest === receipt.digest ? "as_reviewed" as const : "superseded" as const };
  return { ...result, ...reviewBinding, reviewBindingDigest: semanticHash(reviewBinding) };
}
