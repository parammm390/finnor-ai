import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { loadDocumentVersion } from "@finnor/data-platform";
import { exactInstant, parseExactInstant, withTenant } from "@finnor/db";
import { ArtifactError, OfficePackage } from "@finnor/ooxml";
import { sha256 } from "@finnor/planning";
import type { ObjectiveDocumentDecisionKind, TenantContext } from "@finnor/shared-types";
import { parseWorkbook } from "@finnor/spreadsheet-ir";
import { z } from "zod";
import { authorizedDocumentWake, wakeDocumentReadable, type DocumentWakeBinding } from "./document-wake";

const sheetName = "Eligibility Distribution v1";
const rebateSheetName = "Portfolio Service Rebate v1";
export const PORTFOLIO_REBATE_METHOD = "portfolio_service_rebate_exact_cap_v1";
const fields = [
  "contract_id", "currency", "eligible_units", "minor_units_per_unit", "cap_minor_units",
  "cost_minor_units", "exercise_deadline_at", "processing_minutes",
] as const;

const rebateFields = ["operating_entity_id", "service_period_start", "service_period_end_exclusive"] as const;
type RebateField = typeof rebateFields[number];
type Field = typeof fields[number] | RebateField;
type Terms = Record<typeof fields[number], string> & Partial<Record<RebateField, string>>;
type RebateScope = { operatingEntityId: string; servicePeriodStart: string; servicePeriodEndExclusive: string };
type EligibilityDecisionKind = Exclude<ObjectiveDocumentDecisionKind, "sourcing">;
type SourceRef = { documentId: string; versionId: string; byteSha256: string };
type Citation = SourceRef & { labelAnchorId: string; anchorId: string; anchorHash: string };
type WorkbookSource = SourceRef & { bytes: Buffer };
type Calculation = {
  terms: Terms;
  citations: Record<typeof fields[number], Citation> & Partial<Record<RebateField, Citation>>;
  uncappedMinor: string;
  grossMinor: string;
  netMinor: string;
};
type Gap =
  | { kind: "source_terms_required"; documentId: string; versionId: string }
  | { kind: "comparable_terms_required"; documentId: string; versionId: string }
  | { kind: "deadline_elapsed" }
  | { kind: "award_readback_required"; contractId: string; currency: string }
  | { kind: "service_period_close_required"; rebateScope: RebateScope }
  | { kind: "rebate_credit_readback_required"; contractId: string; currency: string; rebateScope: RebateScope };

function canonicalTime(value: string): number {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

function evaluate(source: WorkbookSource, kind: EligibilityDecisionKind): (Calculation & { latestSafe: number; rebateScope?: RebateScope }) | null {
  if (createHash("sha256").update(source.bytes).digest("hex") !== source.byteSha256) return null;
  let workbook: ReturnType<typeof parseWorkbook>;
  try {
    const original = new OfficePackage(source.bytes);
    if (original.format !== "xlsx") return null;
    workbook = parseWorkbook(original);
  } catch (error) {
    if (error instanceof ArtifactError) return null;
    throw error;
  }
  const isRebate = kind === "portfolio_rebate";
  const selectedSheet = isRebate ? rebateSheetName : sheetName;
  if (workbook.sheets.filter(sheet => sheet.name === selectedSheet).length !== 1) return null;
  const selectedFields = isRebate ? [...fields, ...rebateFields] : fields;
  const cells = new Map<string, { id: string; hash: string; value: string }>();
  for (const node of workbook.nodes) {
    const { sheet, address, type, value, formula } = node.data;
    if (node.kind !== "cell" || sheet !== selectedSheet || typeof address !== "string"
        || !/^[AB](?:[1-9]|1[01])$/.test(address) || Number(address.slice(1)) > selectedFields.length) continue;
    if (cells.has(address) || formula !== null || typeof value !== "string" || !["inlineStr", "s", "str"].includes(String(type))) return null;
    cells.set(address, { id: node.id, hash: node.hash, value });
  }
  const terms = {} as Terms;
  const citations = {} as Calculation["citations"];
  for (const [index, field] of selectedFields.entries()) {
    const label = cells.get(`A${index + 1}`);
    const cell = cells.get(`B${index + 1}`);
    if (!label || label.value !== field || !cell) return null;
    terms[field] = cell.value;
    citations[field] = {
      documentId: source.documentId, versionId: source.versionId, byteSha256: source.byteSha256,
      labelAnchorId: label.id, anchorId: cell.id, anchorHash: cell.hash,
    };
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(terms.contract_id) || !/^[A-Z]{3}$/.test(terms.currency)) return null;
  for (const field of ["eligible_units", "minor_units_per_unit", "cap_minor_units", "cost_minor_units"] as const) {
    if (!/^(0|[1-9]\d{0,29})$/.test(terms[field])) return null;
  }
  const deadline = canonicalTime(terms.exercise_deadline_at);
  if (!/^(0|[1-9]\d{0,5})$/.test(terms.processing_minutes) || !Number.isFinite(deadline)) return null;
  const latestSafe = deadline - Number(terms.processing_minutes) * 60_000;
  if (!Number.isFinite(new Date(latestSafe).getTime())) return null;
  let rebateScope: RebateScope | undefined;
  if (isRebate) {
    const { operating_entity_id, service_period_start, service_period_end_exclusive } = terms;
    if (!operating_entity_id || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(operating_entity_id)
        || !service_period_start || !service_period_end_exclusive
        || ![service_period_start, service_period_end_exclusive].every(day =>
          /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(canonicalTime(`${day}T00:00:00.000Z`)))
        || service_period_start >= service_period_end_exclusive) return null;
    rebateScope = { operatingEntityId: operating_entity_id, servicePeriodStart: service_period_start, servicePeriodEndExclusive: service_period_end_exclusive };
  }
  const uncapped = BigInt(terms.eligible_units) * BigInt(terms.minor_units_per_unit);
  const cap = BigInt(terms.cap_minor_units);
  const gross = uncapped < cap ? uncapped : cap;
  return {
    terms, citations, latestSafe, rebateScope, uncappedMinor: uncapped.toString(), grossMinor: gross.toString(),
    netMinor: (gross - BigInt(terms.cost_minor_units)).toString(),
  };
}

export interface EligibilityDecision {
  method: "eligibility_distribution_exact_cap_v1" | typeof PORTFOLIO_REBATE_METHOD;
  recommendation: "switch_to_revised" | "do_not_switch" | "hold";
  calculation: { incumbent: Calculation; revised: Calculation; deltaMinor: string } | null;
  affectedConditions: Field[];
  latestSafeDate: string | null;
  evidenceGap: Gap;
}

/** Compare the same contract and currency from two retained workbook cuts.
 * These authored terms are inputs to a recommendation, not settlement evidence. */
export function compareEligibilityDistributions(incumbent: WorkbookSource, revised: WorkbookSource, checkedAt: string, kind: EligibilityDecisionKind = "eligibility"): EligibilityDecision {
  const previous = evaluate(incumbent, kind);
  const current = evaluate(revised, kind);
  const method = kind === "portfolio_rebate" ? PORTFOLIO_REBATE_METHOD : "eligibility_distribution_exact_cap_v1";
  const hold = (evidenceGap: Gap): EligibilityDecision => ({
    method, recommendation: "hold", calculation: null, affectedConditions: [], latestSafeDate: null, evidenceGap,
  });
  if (!previous || !current) {
    const { documentId, versionId } = previous ? revised : incumbent;
    return hold({ kind: "source_terms_required", documentId, versionId });
  }
  if (incumbent.documentId !== revised.documentId || previous.terms.contract_id !== current.terms.contract_id
      || previous.terms.currency !== current.terms.currency
      || rebateFields.some(field => previous.terms[field] !== current.terms[field])) {
    return hold({ kind: "comparable_terms_required", documentId: revised.documentId, versionId: revised.versionId });
  }
  const checked = parseExactInstant(checkedAt) ? Date.parse(checkedAt) : canonicalTime(checkedAt);
  if (!Number.isFinite(checked)) throw new Error("ELIGIBILITY_DISTRIBUTION_INVALID_CHECK_TIME");
  const { latestSafe, rebateScope, ...revisedCalculation } = current;
  const { latestSafe: _incumbentSafe, rebateScope: _incumbentScope, ...incumbentCalculation } = previous;
  const delta = BigInt(current.netMinor) - BigInt(previous.netMinor);
  const elapsed = checked >= latestSafe;
  const servicePeriodOpen = rebateScope && checked < Date.parse(rebateScope.servicePeriodEndExclusive);
  return {
    method,
    recommendation: elapsed || servicePeriodOpen ? "hold" : delta > 0n && BigInt(current.netMinor) > 0n ? "switch_to_revised" : "do_not_switch",
    calculation: { incumbent: incumbentCalculation, revised: revisedCalculation, deltaMinor: delta.toString() },
    affectedConditions: fields.filter(field => current.terms[field] !== previous.terms[field]),
    latestSafeDate: new Date(latestSafe).toISOString(),
    evidenceGap: elapsed ? { kind: "deadline_elapsed" }
      : servicePeriodOpen ? { kind: "service_period_close_required", rebateScope }
      : rebateScope ? { kind: "rebate_credit_readback_required", contractId: current.terms.contract_id, currency: current.terms.currency, rebateScope }
      : { kind: "award_readback_required", contractId: current.terms.contract_id, currency: current.terms.currency },
  };
}

export async function evaluateEligibilityDistributionWake(ctx: TenantContext, binding: DocumentWakeBinding, kind: EligibilityDecisionKind) {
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
    if (!decisionAt) throw new Error("ELIGIBILITY_DISTRIBUTION_INVALID_CHECK_TIME");
    return {
      decisionAt,
      before: { documentId, versionId: previousVersionId, byteSha256: before.version.byte_sha256, bytes: before.bytes },
      after: { documentId, versionId, byteSha256: after.version.byte_sha256, bytes: after.bytes },
    };
  }, principalId);
  if (!originals) return null;
  const { decisionAt, before, after } = originals;
  const decision = compareEligibilityDistributions(before, after, decisionAt, kind);
  const record = {
    ...binding, tenantId, principalId, eventId, documentId, previousVersionId, versionId, decisionAt,
    sourceByteSha256: digest, previousByteSha256: before.byteSha256, ...decision,
  };
  return { ...record, digest: sha256(record) };
}
