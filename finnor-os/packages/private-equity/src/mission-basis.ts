import { z } from "zod";
import { OfficePackage } from "@finnor/ooxml";
import { parseA1, parseWorkbook } from "@finnor/spreadsheet-ir";
import { loadDocumentVersion } from "@finnor/data-platform";
import type { Db } from "@finnor/db";

const minor = z.string().regex(/^(0|[1-9]\d{0,29})$/);
const instant = z.iso.datetime({ offset: true });
const basisSchema = z.strictObject({
  reporting_currency: z.string().regex(/^[A-Z]{3}$/),
  liquidity_floor: minor.optional(),
  approval_limits: minor.optional(),
  reporting_perimeter: z.uuid().optional(),
  matched_baseline: z.uuid().optional(),
  comparator: z.uuid().optional(),
  incremental_costs: z.uuid().optional(),
  reserved_decisions: z.uuid().optional(),
  dated_commitments: z.uuid().optional(),
  fiscalStart: instant.optional(),
  fiscalEndExclusive: instant.optional(),
});

/** A current independently approved workbook can identify the applicable ledgers
 * and constraints. Never execute a formula, read prose as an instruction, accept
 * a claim of profit, or turn an approval ceiling into a new grant. */
type WorkbookScope = { tenantId: string; documentId: string; versionId: string; inputId: string; entityId: string };
async function readFields(db: Db, scope: WorkbookScope) {
  const source = await loadDocumentVersion(db, scope.tenantId, scope.documentId, scope.versionId);
  if (!source || source.version.format !== "xlsx" || source.bytes.length > 262144) return null;
  try {
    const book = parseWorkbook(await OfficePackage.open(source.bytes, Date.now() + 2000), { literalNumbers: true });
    const sheets = book.sheets.filter(sheet => sheet.name === "Operations");
    const sheet = sheets[0];
    if (!sheet || sheets.length !== 1 || sheet.visibility !== "visible") return null;
    const cells = new Map<string, string>();
    for (const node of book.nodes) {
      if (node.kind !== "cell" || node.data.sheetId !== sheet.id) continue;
      const { value, formula, type, address } = node.data;
      const { row, column } = parseA1(String(address));
      if (row > 80 || column > 2 || formula !== null || typeof value !== "string"
        || !["s","inlineStr","n"].includes(String(type)) || cells.has(String(address))) return null;
      cells.set(String(address), value);
    }
    if (cells.get("A1") !== "Field" || cells.get("B1") !== "Value" || cells.size % 2 !== 0) return null;
    const fields = new Map<string, string>();
    for (let row = 2; row <= cells.size / 2; row++) {
      const key = cells.get("A" + row), value = cells.get("B" + row);
      if (!key || !value || fields.has(key)) return null;
      fields.set(key, value);
    }
    if (fields.get("Original input") !== scope.inputId || fields.get("Business root") !== scope.entityId) return null;
    return fields;
  } catch {
    return null;
  }
}

export async function readMissionBasis(db: Db, scope: WorkbookScope) {
    const fields = await readFields(db, scope);
    if (!fields) return null;
    const parsed = basisSchema.safeParse({
      reporting_currency: fields.get("Currency"), liquidity_floor: fields.get("Cash floor minor"),
      approval_limits: fields.get("Spending limit minor"), reporting_perimeter: fields.get("Reporting perimeter ID"),
      matched_baseline: fields.get("Matched baseline ID"), comparator: fields.get("Comparator ID"),
      incremental_costs: fields.get("Incremental cost ledger ID"), reserved_decisions: fields.get("Reserved decisions ID"),
      dated_commitments: fields.get("Commitment schedule ID"),
      fiscalStart: fields.get("Next fiscal start"), fiscalEndExclusive: fields.get("Next fiscal end exclusive"),
    });
    return parsed.success ? parsed.data : null;
}

const integer = minor.transform(Number).pipe(z.int().min(0).max(100_000_000_000));
const slots = integer.pipe(z.int().positive());
const demand = z.object({
  opportunityId: z.uuid(), currency: z.literal("USD"), quoteDocumentId: z.uuid(),
  firstBuyerId: z.uuid(), secondBuyerId: z.uuid(), dayOneSlots: slots, dayTwoSlots: slots,
  firstSlots: slots, secondSlots: slots, firstContributionMinor: integer, secondContributionMinor: integer,
  dayTwoDiscountMinor: integer, testCostMinor: integer, acceptanceBps: integer.pipe(z.int().max(10000)),
  fallbackSurvives: z.literal("yes"), dueAt: instant,
}).refine(d => d.firstBuyerId !== d.secondBuyerId && d.firstSlots <= d.dayOneSlots && d.secondSlots <= d.dayOneSlots);
const quote = z.discriminatedUnion("status", [
  z.object({ status: z.literal("withdrawn") }),
  z.object({ status: z.literal("available"), slots: slots, priceMinor: integer, charge: z.literal("on_use"), expiresAt: instant }),
]);

// This contract represents two indivisible orders and an optional second-day
// extension. Unknown terms (including a missing fallback guarantee) stay unknown.
export async function readMissionDemand(db: Db, scope: WorkbookScope) {
  const f = await readFields(db, scope);
  if (!f) return null;
  const parsed = demand.safeParse({
    opportunityId: f.get("Capacity ID"), currency: f.get("Currency"), quoteDocumentId: f.get("Quote document ID"),
    firstBuyerId: f.get("Buyer A ID"), secondBuyerId: f.get("Buyer B ID"),
    dayOneSlots: f.get("Day one slots"), dayTwoSlots: f.get("Day two slots"),
    firstSlots: f.get("A slots"), secondSlots: f.get("B slots"),
    firstContributionMinor: f.get("A contribution minor"), secondContributionMinor: f.get("B contribution minor"),
    dayTwoDiscountMinor: f.get("B day two discount minor"), testCostMinor: f.get("Test cost minor"),
    acceptanceBps: f.get("Acceptance bps"), fallbackSurvives: f.get("Fallback survives"), dueAt: f.get("Commit by"),
  });
  return parsed.success ? parsed.data : null;
}

export async function readMissionQuote(db: Db, scope: WorkbookScope, opportunityId: string) {
  const f = await readFields(db, scope);
  if (!f || f.get("Capacity ID") !== opportunityId || f.get("Currency") !== "USD") return null;
  const parsed = quote.safeParse({
    status: f.get("Status"), slots: f.get("Extra slots"), priceMinor: f.get("Price minor"),
    charge: f.get("Charge"), expiresAt: f.get("Valid until"),
  });
  return parsed.success ? parsed.data : null;
}
