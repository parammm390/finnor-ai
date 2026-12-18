import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { loadDocumentVersion } from "@finnor/data-platform";
import { exactInstant, parseExactInstant, withTenant } from "@finnor/db";
import { ArtifactError, OfficePackage } from "@finnor/ooxml";
import { sha256 } from "@finnor/planning";
import type { TenantContext } from "@finnor/shared-types";
import { readQuoteBook } from "./quote-workbook";
import { parseWorkbook } from "@finnor/spreadsheet-ir";
import { authorizedDocumentWake, wakeDocumentReadable, type DocumentWakeBinding } from "./document-wake";

/** Only the self-labelled test screen can propose a test indication. The canonical V1
 * verification plan, functional allocation, governing exclusivity terms and
 * issuer scope have not been supplied, so none of them is modelled here. */
export const SOURCING_TEST_SHEET = "Sourcing Indication TEST v1";
export const SOURCING_TEST_FIXTURE_LABEL = "TEST_ONLY_SYNTHETIC_SOURCING_FIXTURE";
const fields = [
  "fixture_label", "opportunity_id", "currency", "indicated_enterprise_value_minor", "test_screen_ceiling_minor",
  "signed_loi", "exclusivity_assertion", "response_deadline_at", "processing_minutes",
] as const;
export const SOURCING_UNSUPPLIED_EVIDENCE = [
  "canonical_v1_verification_plan", "canonical_v1_functional_allocation", "governing_exclusivity_terms", "issuer_scope",
] as const;

type Field = typeof fields[number];
type Terms = Record<Field, string>;
type SourceRef = { documentId: string; versionId: string; byteSha256: string };
type Citation = SourceRef & { labelAnchorId: string; anchorId: string; anchorHash: string };
type WorkbookSource = SourceRef & { bytes: Buffer };
type Screen = { terms: Terms; citations: Record<Field, Citation>; withinTestScreen: boolean };
type Gap =
  | { kind: "source_terms_required"; documentId: string; versionId: string }
  | { kind: "comparable_terms_required"; documentId: string; versionId: string }
  | { kind: "deadline_elapsed" }
  | { kind: "binding_quote_and_approval_required" }
  | { kind: "exclusivity_terms_required"; opportunityId: string; currency: string };
export type ExclusivityHold = {
  status: "evidence_hold";
  kind: "exclusivity_terms_required";
  signedLoiCited: boolean;
  counterpartyAssertion: "none" | "asserted_by_counterparty";
  governingTermsSupplied: false;
  issuerScopeSupplied: false;
  reason: "signed_loi_is_not_exclusivity_proof";
};

function canonicalTime(value: string): number {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

function workbookOf(bytes: Buffer) {
  try {
    const original = new OfficePackage(bytes);
    if (original.format !== "xlsx") return null;
    const book = parseWorkbook(original, { literalNumbers: true });
    return { book, quotes: readQuoteBook(original, book) };
  } catch (error) {
    if (error instanceof ArtifactError) return null;
    throw error;
  }
}

function screen(source: WorkbookSource, workbook: ReturnType<typeof parseWorkbook> | undefined): (Screen & { latestSafe: number }) | null {
  if (!workbook || workbook.sheets.filter(sheet => sheet.name === SOURCING_TEST_SHEET).length !== 1) return null;
  const cells = new Map<string, { id: string; hash: string; value: string }>();
  for (const node of workbook.nodes) {
    const { sheet, address, type, value, formula } = node.data;
    if (node.kind !== "cell" || sheet !== SOURCING_TEST_SHEET || typeof address !== "string" || !/^[AB][1-9]$/.test(address)) continue;
    if (cells.has(address) || formula !== null || typeof value !== "string" || !["inlineStr", "s", "str"].includes(String(type))) return null;
    cells.set(address, { id: node.id, hash: node.hash, value });
  }
  const terms = {} as Terms;
  const citations = {} as Record<Field, Citation>;
  for (const [index, field] of fields.entries()) {
    const label = cells.get(`A${index + 1}`);
    const cell = cells.get(`B${index + 1}`);
    if (!label || label.value !== field || !cell) return null;
    terms[field] = cell.value;
    citations[field] = {
      documentId: source.documentId, versionId: source.versionId, byteSha256: source.byteSha256,
      labelAnchorId: label.id, anchorId: cell.id, anchorHash: cell.hash,
    };
  }
  if (terms.fixture_label !== SOURCING_TEST_FIXTURE_LABEL) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(terms.opportunity_id) || !/^[A-Z]{3}$/.test(terms.currency)) return null;
  for (const field of ["indicated_enterprise_value_minor", "test_screen_ceiling_minor"] as const) {
    if (!/^(0|[1-9]\d{0,29})$/.test(terms[field])) return null;
  }
  if (!["yes", "no"].includes(terms.signed_loi) || !["none", "asserted_by_counterparty"].includes(terms.exclusivity_assertion)) return null;
  const deadline = canonicalTime(terms.response_deadline_at);
  if (!/^(0|[1-9]\d{0,5})$/.test(terms.processing_minutes) || !Number.isFinite(deadline)) return null;
  const latestSafe = deadline - Number(terms.processing_minutes) * 60_000;
  if (!Number.isFinite(new Date(latestSafe).getTime())) return null;
  const value = BigInt(terms.indicated_enterprise_value_minor);
  return { terms, citations, latestSafe, withinTestScreen: value > 0n && value <= BigInt(terms.test_screen_ceiling_minor) };
}

export interface SourcingDecision {
  method: "sourcing_indication_test_screen_v1" | "sourcing_quote_review_v1";
  inputClass: "synthetic_test_only" | "internal_review_only";
  unsuppliedEvidence: typeof SOURCING_UNSUPPLIED_EVIDENCE;
  recommendation: "submit_indication" | "do_not_submit" | "hold";
  screen: { incumbent: Screen; revised: Screen } | null;
  affectedConditions: Field[];
  latestSafeDate: string | null;
  exclusivity: ExclusivityHold | null;
  evidenceGap: Gap;
}

/** Compare two retained cuts of the same synthetic opportunity. A positive screen
 * only permits a non-binding test indication; exclusivity always stays a typed hold. */
function compareTestScreen(incumbent: WorkbookSource, revised: WorkbookSource, checkedAt: string,
  previous: ReturnType<typeof screen>, current: ReturnType<typeof screen>): SourcingDecision {
  const base = { method: "sourcing_indication_test_screen_v1", inputClass: "synthetic_test_only", unsuppliedEvidence: SOURCING_UNSUPPLIED_EVIDENCE } as const;
  const hold = (evidenceGap: Gap): SourcingDecision => ({
    ...base, recommendation: "hold", screen: null, affectedConditions: [], latestSafeDate: null, exclusivity: null, evidenceGap,
  });
  if (!previous || !current) {
    const { documentId, versionId } = previous ? revised : incumbent;
    return hold({ kind: "source_terms_required", documentId, versionId });
  }
  if (incumbent.documentId !== revised.documentId || previous.terms.opportunity_id !== current.terms.opportunity_id
      || previous.terms.currency !== current.terms.currency) {
    return hold({ kind: "comparable_terms_required", documentId: revised.documentId, versionId: revised.versionId });
  }
  const checked = parseExactInstant(checkedAt) ? Date.parse(checkedAt) : canonicalTime(checkedAt);
  if (!Number.isFinite(checked)) throw new Error("SOURCING_INDICATION_INVALID_CHECK_TIME");
  const { latestSafe, ...revisedScreen } = current;
  const { latestSafe: _incumbentSafe, ...incumbentScreen } = previous;
  const elapsed = checked >= latestSafe;
  return {
    ...base,
    recommendation: elapsed ? "hold" : current.withinTestScreen ? "submit_indication" : "do_not_submit",
    screen: { incumbent: incumbentScreen, revised: revisedScreen },
    affectedConditions: fields.filter(field => current.terms[field] !== previous.terms[field]),
    latestSafeDate: new Date(latestSafe).toISOString(),
    exclusivity: {
      status: "evidence_hold", kind: "exclusivity_terms_required",
      signedLoiCited: current.terms.signed_loi === "yes",
      counterpartyAssertion: current.terms.exclusivity_assertion as ExclusivityHold["counterpartyAssertion"],
      governingTermsSupplied: false, issuerScopeSupplied: false, reason: "signed_loi_is_not_exclusivity_proof",
    },
    evidenceGap: elapsed ? { kind: "deadline_elapsed" } : {
      kind: "exclusivity_terms_required", opportunityId: current.terms.opportunity_id, currency: current.terms.currency,
    },
  };
}

// Preserve only a hold in shared planning state. Quote amounts and the
// private cash schedule are reconstructed inside the authorized review.
export function inspectSourcingRevision(incumbent: WorkbookSource, revised: WorkbookSource, checkedAt: string) {
  const load = (s: WorkbookSource) => createHash("sha256").update(s.bytes).digest("hex") === s.byteSha256
    ? workbookOf(s.bytes) : null;
  const before = load(incumbent), after = load(revised);
  const previous = before?.quotes, current = after?.quotes;
  if (!previous && !current) {
    return { decision: compareTestScreen(incumbent, revised, checkedAt, screen(incumbent, before?.book),
      screen(revised, after?.book)), quotes: null };
  }
  const hold = (evidenceGap: Gap, latestSafeDate: string | null = null): SourcingDecision => ({
    method: "sourcing_quote_review_v1", inputClass: "internal_review_only", recommendation: "hold",
    unsuppliedEvidence: SOURCING_UNSUPPLIED_EVIDENCE, screen: null, exclusivity: null, affectedConditions: [],
    latestSafeDate, evidenceGap,
  });
  if (!previous || !current || incumbent.documentId !== revised.documentId || incumbent.versionId === revised.versionId
      || previous.terms.opportunity !== current.terms.opportunity || previous.terms.currency !== current.terms.currency) {
    return { decision: hold({ kind: "comparable_terms_required", documentId: revised.documentId, versionId: revised.versionId }), quotes: null };
  }
  const cutoff = current.terms["commit by"];
  if (!(Date.parse(checkedAt) < Date.parse(cutoff))) {
    return { decision: hold({ kind: "deadline_elapsed" }), quotes: null };
  }
  return { decision: hold({ kind: "binding_quote_and_approval_required" }, cutoff), quotes: { previous, current } };
}

export function compareSourcingIndications(incumbent: WorkbookSource, revised: WorkbookSource, checkedAt: string) {
  return inspectSourcingRevision(incumbent, revised, checkedAt).decision;
}

export async function evaluateSourcingWake(ctx: TenantContext, binding: DocumentWakeBinding) {
  const source = await authorizedDocumentWake(ctx, binding);
  if (!source) return null;
  const { tenantId, principalId, eventId, documentId, previousVersionId, versionId, digest } = source;
  const originals = await withTenant(tenantId, async db => {
    const before = await loadDocumentVersion(db, tenantId, documentId, previousVersionId);
    const after = await loadDocumentVersion(db, tenantId, documentId, versionId);
    if (!before || !after || before.version.format !== "xlsx" || after.version.format !== "xlsx"
        || after.version.byte_sha256 !== digest || after.version.parent_version_id !== before.version.id) return null;
    const readable = await db.execute(sql`
      SELECT ${exactInstant(sql`clock_timestamp()`)} AS "decisionAt" FROM finnor_os.documents d
      WHERE ${wakeDocumentReadable(tenantId, documentId, principalId, before.version, after.version)}
    `);
    if (!readable.rows.length) return null;
    const decisionAt = parseExactInstant(readable.rows[0]?.decisionAt);
    if (!decisionAt) throw new Error("SOURCING_INDICATION_INVALID_CHECK_TIME");
    return {
      decisionAt,
      before: { documentId, versionId: previousVersionId, byteSha256: before.version.byte_sha256, bytes: before.bytes },
      after: { documentId, versionId, byteSha256: after.version.byte_sha256, bytes: after.bytes },
    };
  }, principalId);
  if (!originals) return null;
  const { decisionAt, before, after } = originals;
  const decision = compareSourcingIndications(before, after, decisionAt);
  const record = {
    ...binding, tenantId, principalId, eventId, documentId, previousVersionId, versionId, decisionAt,
    sourceByteSha256: digest, previousByteSha256: before.byteSha256, ...decision,
  };
  return { ...record, digest: sha256(record) };
}
