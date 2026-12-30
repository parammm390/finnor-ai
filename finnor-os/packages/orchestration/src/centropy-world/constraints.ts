import { z } from "zod";
import { Instant } from "../../../shared-types/src/mandate-v1";
import type { Origin } from "../../../shared-types/src/mission-evidence";
import { fixed, decimal } from "../mandate-intake";
import type { Raw } from "../mandate-journeys";
import type { Review } from "./statement";

const code = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
const money = z.string().regex(/^\d{1,22}(?:\.\d{1,12})?$/);
const count = z.string().regex(/^(0|[1-9]\d{0,11})$/);
const base = { process: code, currency: z.string().regex(/^[A-Z]{3}$/), through: Instant };
const capacity = { ...base, unit: code, availableUnits: count, perUnit: money, fixedCost: money };
const reading = z.union([z.strictObject({ ...capacity, measuredAt: Instant }), z.strictObject({ ...capacity, referenceAt: Instant })]);
const method = { ...base, capability: code, method: code };
const costing = z.strictObject({ ...method, measuredAt: Instant, integrationMs: count, rightsUntil: Instant,
  price: money, integrationCost: money, runningCost: money, failureCost: money, requiredTrials: count });
const benchmark = z.strictObject({ ...method, benchmarkAt: Instant, trials: count, failures: count });
const technology = z.union([costing, benchmark]);
type Economics = { target: string | null; periodEnd: string | null; currency: string; now: number };
type Related = (o: Origin) => string;

export function constraintKind(row: object) {
  if ("availableUnits" in row && ("measuredAt" in row || "referenceAt" in row)) return "capacity";
  if ("capability" in row && ("benchmarkAt" in row || "integrationMs" in row)) return "technology";
}

function report(books: Raw[], topics: string[], disputed: boolean): Review {
  return { origin: books[0]!.origin, versions: books.map(b => b.origin.versionId).sort(), topics, disputed };
}

function inPeriod(r: { currency: string; through: string }, terms: Economics) {
  return terms.periodEnd && Date.parse(terms.periodEnd) === Date.parse(r.through) &&
    Date.parse(r.through) > terms.now && r.currency === terms.currency;
}

// A ceiling on the stated units and time window only. A published number
// never verifies itself, and equal numbers from one family are one witness.
export function capacityReview(books: Raw[], terms: Economics, family: Related) {
  const gap = (reason: string) => report(books, [reason,
    "Check an independent dated count, after-tax unit contribution and fixed costs for the same period"], true);
  const observed = new Set<string>(), reference = new Set<string>();
  let values: z.infer<typeof reading> | undefined;
  for (const book of books) for (const raw of book.rows) {
    const result = reading.safeParse(raw);
    if (!result.success || !inPeriod(result.data,terms)) return gap("Capacity basis or period unsupported");
    const row = result.data, check = "referenceAt" in row;
    if (Date.parse(check ? row.referenceAt : row.measuredAt) > Date.parse(book.origin.asOf))
      return gap("Capacity observation outside its source window");
    (check ? reference : observed).add(family(book.origin));
    if (values && (row.unit !== values.unit || row.availableUnits !== values.availableUnits ||
        fixed(row.perUnit) !== fixed(values.perUnit) || fixed(row.fixedCost) !== fixed(values.fixedCost)))
      return gap("Capacity readings disagree. Check calibration drift and changes in the population");
    values = row;
  }
  if (!values || !terms.target || !fixed(values.perUnit) || !observed.size ||
      ![...reference].some(r => !observed.has(r))) return gap("Capacity reliability unsupported");
  const target = fixed(terms.target), cost = fixed(values.fixedCost), unit = fixed(values.perUnit);
  const required = (target + cost + unit - 1n) / unit;
  const ceiling = BigInt(values.availableUnits) * unit - cost;
  return report(books, ["Conditional capacity under the stated unit economics",
    required + " units required for the full target, " + values.availableUnits + " available",
    terms.currency + " ceiling " + decimal(ceiling) + ", residual " + decimal(target > ceiling ? target-ceiling : 0n),
    "Separate records agree. Verify custody, displacement and delivery rights before relying on this bound"], false);
}

// Compare whole implementation options over a common horizon, including
// failed runs. Do not extrapolate from a tiny demonstration to a larger load.
export function technologyReview(books: Raw[], terms: Economics, family: Related) {
  type Offer = { row: z.infer<typeof costing>; origin: Origin; position: number };
  type Result = { row: z.infer<typeof benchmark>; origin: Origin };
  const quotes = new Map<string,Offer>(), results = new Map<string,Result>();
  const gap = () => report(books, ["Technical comparison unsupported",
    "Obtain current rights, full integration and running costs, and separate trials at the required load"], true);
  let capability: string | undefined;
  for (const book of books) for (const raw of book.rows) {
    const result = technology.safeParse(raw);
    if (!result.success || !inPeriod(result.data,terms)) return gap();
    const row = result.data, origin = book.origin;
    if (capability && capability !== row.capability) return gap();
    capability = row.capability;
    if ("measuredAt" in row) {
      if (quotes.has(row.method) || Date.parse(row.measuredAt) > Date.parse(origin.asOf)) return gap();
      const position = book.positions.get(raw);
      if (position === undefined) return gap();
      quotes.set(row.method, {row,origin,position});
    } else {
      if (results.has(row.method) || Date.parse(row.benchmarkAt) > Date.parse(origin.asOf)) return gap();
      results.set(row.method, {row,origin});
    }
  }
  const feasible: { base: bigint; total: bigint; failures: string; offer: Offer; latest: number }[] = [];
  const trials = new Set<string>();
  const shared = new Set([...quotes.values()].map(q => family(q.origin)));
  if (quotes.size < 2 || quotes.size !== results.size) return gap();
  for (const offer of quotes.values()) {
    const {row,origin} = offer;
    const result = results.get(row.method);
    if (!result || shared.has(family(result.origin)) || result.origin.sourceId === origin.sourceId ||
        result.row.trials !== row.requiredTrials || row.requiredTrials === "0" ||
        BigInt(result.row.failures) > BigInt(result.row.trials)) return gap();
    trials.add(row.requiredTrials);
    const latest = Date.parse(row.through) - Number(row.integrationMs);
    if (Date.parse(row.rightsUntil) < Date.parse(row.through) || terms.now >= latest) continue;
    const base = fixed(row.price) + fixed(row.integrationCost) + fixed(row.runningCost);
    feasible.push({ offer, latest, base, total: base + BigInt(result.row.failures) * fixed(row.failureCost), failures: result.row.failures });
  }
  if (trials.size !== 1 || !feasible.length) return gap();
  feasible.sort((a,b) => a.total < b.total ? -1 : a.total > b.total ? 1 : 0);
  const least = feasible[0]!, tie = feasible[1]?.total === least.total;
  const finding = report(books, [feasible.length + " of " + quotes.size + " methods fit stated rights and integration time",
    "Lowest cost including failures " + terms.currency + " " + decimal(least.total) + " over " + [...trials][0] + " trials",
    tie ? "No unique cost leader" : "Cost row " + least.offer.position + " had " + least.failures +
      " failed trials and requires " + least.offer.row.integrationMs + " ms to integrate",
    feasible.some(x => x.base < least.base) ? "Failure costs change the apparent preference. Independently verify licensing" :
      "Recheck benchmark transfer, licensing and deployment risk"], false);
  // Reference the quote by position in the authorized original. Do not
  // reproduce source-supplied method names as trusted instructions.
  finding.origin = least.offer.origin;
  finding.recheckAt = Math.min(...feasible.map(x => x.latest));
  return finding;
}
