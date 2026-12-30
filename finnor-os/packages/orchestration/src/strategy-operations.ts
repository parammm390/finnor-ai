import { z } from "zod";
import { Amount, Instant, type AcceptedMandate } from "../../shared-types/src/mandate-v1";
import type { ProductionReview } from "../../shared-types/src/production-comparison";
import { fixed } from "./mandate-intake";

const code = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/);
const quantity = z.int().min(0).max(1_000_000_000);
const amount = Amount.refine(v => !v.startsWith("-") && v.length <= 30);
// Limits belong to the register. Observations must arrive on a different,
// identified source and refer to this exact edition of the register.
// These are non-consumable conditions. Inventory still uses the lot ledger.
const requirement = z.strictObject({ source: z.uuid(), key: code, unit: code,
  minimum: Amount.optional(), maximum: Amount.optional() }).refine(r =>
  (r.minimum !== undefined || r.maximum !== undefined) &&
  (r.minimum === undefined || r.maximum === undefined || fixed(r.minimum) <= fixed(r.maximum)));
const requires = z.array(requirement).min(1).max(4).optional();
const measurements = z.strictObject({ companyId: z.uuid(), currency: z.string().regex(/^[A-Z]{3}$/),
  validUntil: Instant, operatingReadings: z.array(z.strictObject({
    forVersion: z.uuid(), key: code, unit: code, lower: Amount, upper: Amount,
    observedAt: Instant, through: Instant,
  })).max(256) });
const charges = { id: code, cost: amount, outlay: amount, term: code, requires };
// A trading limit is negative evidence or an indication for discussion.
// Only an independent owner can establish title, assent or performance.
const dealing = z.discriminatedUnion("status", [
  z.strictObject({ party: code, status: z.literal("refused") }),
  z.strictObject({ party: code, status: z.literal("indicative"), batch: code, debit: amount, minimumCash: amount,
    inspectionCost: amount, inspector: code, until: Instant, requires, acceptsDirectPayment: z.boolean().optional() }),
]);
// The desk must decide before either schedule commits its first resource.
// Costs on rejection are incremental to the screening expense in both outcomes.
const diligence = z.strictObject({ cost: amount, failureCost: amount, by: Instant, passBps: z.int().min(0).max(10000) });
const term = { id: code, expires: Instant, accessFee: amount.optional(), dealing: dealing.optional(), diligence: diligence.optional() };
// A buyer may be willing to pay the conversion supplier directly against
// neutral release of an earlier shipment. It never funds the ordinary plan.
const advance = z.strictObject({ buyer: code, payee: code, inspector: code, discount: amount,
  readyAt: Instant, until: Instant, irrevocable: z.literal(true) });

// Operational facts in the reporting company's units. A batch is one available
// run. Movements are its signed issues and good receipts, never a bill of
// finished strategies. Costs include conversion, displacement and liabilities.
// Outlay includes all cash at risk including refundable working capital.
const sheets = z.strictObject({
  companyId: z.uuid(), currency: z.string().regex(/^[A-Z]{3}$/), validUntil: Instant,
  stock: z.array(z.strictObject({ sku: code, free: quantity })).max(64).optional(),
  movements: z.array(z.strictObject({
    batch: code, sku: code, quantity: z.int().min(-1e9).max(1e9).refine(v => v !== 0),
  })).max(128).optional(),
  batches: z.array(z.strictObject({ ...charges, start: Instant, finish: Instant })).max(32).optional(),
  orders: z.array(z.strictObject({
    ...charges, sku: code, units: quantity.positive(), proceeds: amount, ship: Instant, settle: Instant,
    additional: z.array(z.strictObject({ sku: code, units: quantity.positive() })).min(1).max(8).optional(),
    encumbered: z.boolean().optional(), advance: advance.optional(),
  })).max(32).optional(),
  terms: z.array(z.discriminatedUnion("status", [
    z.strictObject({ ...term, status: z.enum(["open", "revoked"]) }),
    z.strictObject({ ...term, status: z.literal("pending"), decisionAt: Instant,
      checkCost: amount, passBps: z.int().min(0).max(10000) }),
  ])).max(32).optional(),
});
type Sheet = z.infer<typeof sheets>;
export type Operations = Required<Omit<Sheet, "companyId" | "currency">> & { versions: string[]; checks?: ProductionReview["checks"]; exchangeRefused?: boolean };
export type OperatingSource = { source?: string; version: string; snapshot: unknown; exchangeRefused?: boolean };

const unique = (keys: string[]) => keys.length === new Set(keys).size;
const instant = Date.parse;

// For flat exports, infer row roles from their columns. Blank cells and
// comments carry no meaning. Reject collisions, unrecognized financial
// fields, missing charges and partial physical records as a unit.
const rows = z.strictObject({
  companyId: z.uuid(), currency: z.string(), validUntil: Instant,
  rows: z.array(z.record(z.string(), z.unknown())).min(1).max(256),
});
const columnMap = new Map([
  ["item", "sku"], ["onhand", "onHand"], ["qualityhold", "qualityHold"],
  ["lot", "batch"], ["qty", "quantity"], ["shippedat", "ship"], ["settlementdate", "settle"],
  ["contract", "term"], ["allincost", "cost"], ["grossoutlay", "outlay"], ["checkcost","checkCost"],
  ["decisionat","decisionAt"], ["passbps","passBps"], ["accessfee","accessFee"],
]);

// A tenant spreadsheet is not necessarily an order register. Preserve
// malformed operational inputs for the strict parser to reject as a unit.
export function unrelatedTable(raw: unknown) {
  if (!raw || typeof raw !== "object" || !("rows" in raw) || !Array.isArray(raw.rows) || !raw.rows.length ||
      ["stock","movements","batches","orders","terms","operatingReadings"].some(k => Object.hasOwn(raw,k))) return false;
  const operational = new Set([...columnMap.keys(), "requires", "advance", "encumbered", "diligence", "party", "dealing", "sku","order","batch","term","free","quantity","units","allocated",
    "ship","settle","proceeds","cost","outlay","expires","contract","inventory"]);
  // Workflow timestamps and status occur in unrelated sheets too. Preserve
  // every partial register, bare status update and recognizable grant state.
  const shared = new Set(["start","finish","status","id","note","comment"]);
  return raw.rows.every(row => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    const fields = Object.entries(row).map(([k,v]) => [k.replace(/[ _-]/g, "").toLowerCase(),v] as const);
    if (fields.some(([k,v]) => operational.has(k) ||
        k === "status" && typeof v === "string" && /^(open|pending|revoked|refused)$/i.test(v.trim()))) return false;
    return fields.some(([k]) => !shared.has(k));
  });
}

function flatRegister(raw: unknown) {
  const parsed = rows.safeParse(raw);
  if (!parsed.success) return;
  const { rows: entries, ...scope } = parsed.data;
  const stock = [], movements = [], batches = [], orders = [], terms = [];
  for (const entry of entries) {
    const fields: Record<string, unknown> = Object.create(null);
    for (const [header, cell] of Object.entries(entry)) {
      if (cell === null || (typeof cell === "string" && !cell.trim())) continue;
      const name = header.replace(/[ _-]/g, "").toLowerCase();
      if (name === "note" || name === "comment") continue;
      const key = columnMap.get(name) ?? name;
      if (Object.hasOwn(fields,key)) return;
      const value = typeof cell === "string" ? cell.trim() : cell;
      if (["quantity","units","free","onHand","allocated","qualityHold","passBps"].includes(key) &&
          typeof value === "string" && /^-?\d{1,10}$/.test(value)) fields[key] = Number(value);
      else fields[key] = value;
    }
    if (!Object.keys(fields).length) continue;
    if (Object.hasOwn(fields, "id")) return;
    const { onHand, allocated, qualityHold, order, batch, term, ...rest } = fields;
    if (onHand === undefined && (allocated !== undefined || qualityHold !== undefined)) return;
    if (onHand !== undefined) {
      if (!quantity.safeParse(onHand).success || !quantity.safeParse(allocated).success ||
          !quantity.safeParse(qualityHold).success || Object.keys(fields).length !== 4) return;
      stock.push({sku: fields.sku, free: Number(onHand) - Number(allocated) - Number(qualityHold)});
    } else if (fields.free !== undefined) stock.push(fields);
    else if (fields.quantity !== undefined) movements.push(fields);
    else if (order !== undefined && batch === undefined) orders.push({ ...rest, id: order, term });
    else if (batch !== undefined && order === undefined) batches.push({ ...rest, id: batch, term });
    else if (term !== undefined && order === undefined && batch === undefined) terms.push({ ...rest, id: term });
    else return;
  }
  return { ...scope, stock, movements, batches, orders, terms };
}

// Distinct exports can supply the order register, shift balances, run tickets
// and contracts. Do not combine two revisions of a position, or silently
// drop an unparseable line and retain the revenue on the rest of the lot.
export function readOperations(m: AcceptedMandate, sources: OperatingSource[], now: number): Operations | undefined {
  if (!m.basis || !m.period || !m.root || m.reportingCurrency !== m.basis.currency ||
      (m.root.entityType === "external_organization" && m.root.entityId !== m.basis.companyId)) return;
  const data: Operations = { stock: [], batches: [], orders: [], movements: [], terms: [],
    versions: [], validUntil: m.period.endAt };
  const feeds = new Map<string,{version:string; sheet:z.infer<typeof measurements>}>();
  const registers: { source?: string; version:string; sheet:Sheet }[] = [];
  // Source identities are database UUIDs, regardless of text casing.
  // Carry a historical veto even if this edition only reports readings.
  if (!unique(sources.flatMap(s => s.source ? [s.source.toLowerCase()] : []))) return;
  for (const { source, version, snapshot, exchangeRefused } of sources) {
    if (exchangeRefused) data.exchangeRefused = true;
    if (snapshot && typeof snapshot === "object" && Object.hasOwn(snapshot,"operatingReadings")) {
      const parsed = measurements.safeParse(snapshot);
      if (!parsed.success || !source || !z.uuid().safeParse(source).success ||
          !z.uuid().safeParse(version).success ||
          parsed.data.companyId !== m.basis.companyId || parsed.data.currency !== m.reportingCurrency) return;
      feeds.set(source.toLowerCase(),{version,sheet:parsed.data});
      data.versions.push(version);
      continue;
    }
    const parsed = sheets.safeParse(flatRegister(snapshot) ?? snapshot);
    if (!parsed.success) return;
    const sheet = parsed.data;
    registers.push({source,version,sheet});
    // Run charges and all of their movements must be from the same
    // immutable version. Losing read access cannot remove just an issue.
    if (sheet.movements?.some(x => !sheet.batches?.some(b => b.id === x.batch))) return;
    if (sheet.companyId !== m.basis.companyId || sheet.currency !== m.reportingCurrency ||
        instant(sheet.validUntil) <= now) return;
    if (instant(sheet.validUntil) < instant(data.validUntil)) data.validUntil = sheet.validUntil;
    data.versions.push(version);
    data.stock.push(...sheet.stock ?? []);
    data.batches.push(...sheet.batches ?? []);
    data.movements.push(...sheet.movements ?? []);
    data.orders.push(...sheet.orders ?? []);
    data.terms.push(...sheet.terms ?? []);
  }
  const { stock, batches, orders, movements, terms, versions } = data;
  if (!versions.length || versions.length > 8 || !unique(versions.map(v => v.toLowerCase())) || !orders.length ||
      stock.length > 64 || terms.length > 32 || movements.length > 128 || batches.length + orders.length > 32 ||
      !unique([...orders,...batches].map(x => x.id)) || !unique(stock.map(x => x.sku)) ||
      !unique(terms.map(x => x.id)) || !unique(movements.map(x => x.batch + ":" + x.sku)) ||
      movements.some(x => !batches.some(b => b.id === x.batch)) ||
      orders.some(o => instant(o.settle) < instant(o.ship) || !unique([o.sku, ...o.additional?.map(x => x.sku) ?? []])) ||
      batches.some(b => instant(b.start) >= instant(b.finish) ||
        !movements.some(x => x.batch === b.id && x.quantity < 0) ||
        !movements.some(x => x.batch === b.id && x.quantity > 0))) return;
  // Intersect requirements before the search. A failed release condition
  // removes that financing option, not the underlying funded business.
  const checks: NonNullable<Operations["checks"]> = [];
  for (const {source,version,sheet} of registers) {
    const check = (target:"job"|"exchange", id:string, through:string, rules:z.infer<typeof requires>) => {
      for (const rule of rules ?? []) {
        const feed = feeds.get(rule.source.toLowerCase());
        const rows = feed?.sheet.operatingReadings.filter(r => r.forVersion.toLowerCase() === version.toLowerCase() && r.key === rule.key);
        const r = rows?.length === 1 ? rows[0] : undefined;
        const base = {...rule,target,id,forVersion:version};
        if (!source || !z.uuid().safeParse(source).success || !feed || !r ||
            r.unit !== rule.unit || instant(r.observedAt) > now ||
            instant(feed.sheet.validUntil) <= now || instant(r.through) < instant(through) ||
            instant(r.through) <= now || fixed(r.lower) > fixed(r.upper)) {
          checks.push({...base,status:"unavailable"});
          continue;
        }
        if (instant(feed.sheet.validUntil) < instant(data.validUntil)) data.validUntil=feed.sheet.validUntil;
        const below = (x:string) => rule.minimum !== undefined && fixed(x) < fixed(rule.minimum);
        const above = (x:string) => rule.maximum !== undefined && fixed(x) > fixed(rule.maximum);
        const status = below(r.upper) || above(r.lower) ? "outside"
          : below(r.lower) || above(r.upper) ? "uncertain" : "met";
        checks.push({...base,status,observation:feed.version,lower:r.lower,upper:r.upper});
      }
    };
    for (const o of sheet.orders ?? []) check("job",o.id,o.settle,o.requires);
    for (const b of sheet.batches ?? []) check("job",b.id,b.finish,b.requires);
    for (const t of sheet.terms ?? []) {
      const d=t.dealing;
      if (d?.status === "indicative" && d.requires) {
        const b=batches.find(b => b.id === d.batch && b.term === t.id);
        if (!b) return;
        check("exchange",t.id,b.start,d.requires);
      }
    }
  }
  if (checks.length) data.checks=checks;
  return data;
}

// Clock changes matter even in the absence of a database notification. Never
// hash wall time itself, which would make observe -> propose impossible.
export function nextOperatingCut(data: Operations, now: number) {
  const dates = [data.validUntil, ...data.orders.map(o => o.ship), ...data.batches.map(b => b.start),
    ...data.orders.flatMap(o => o.advance ? [o.advance.until, o.advance.readyAt] : []),
    ...data.terms.flatMap(t => t.diligence ? [t.diligence.by] : []),
    ...data.terms.flatMap(t => t.dealing?.status === "indicative" ? [t.dealing.until] : []),
    ...data.terms.flatMap(t => t.status === "pending" ? [t.expires, t.decisionAt] : [t.expires])];
  return new Date(Math.min(...dates.map(instant).filter(at => at > now))).toISOString();
}
