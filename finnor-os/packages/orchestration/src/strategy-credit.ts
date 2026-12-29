import type { AcceptedMandate } from "../../shared-types/src/mandate-v1";
import type { ResearchSignal, StrategyProposal } from "../../shared-types/src/mission-ports";
import { decimal, fixed } from "./mandate-intake";

type RecordText = { versionId: string; content: string };
type Volume = NonNullable<ResearchSignal["volume"]>;
type Terms = {
  committed: number; additional: number; threshold: number; firstEligible: number;
  price: string; unitCost: string; serviceCost: string; credit: string;
};

// A step in the tariff can change the invoice for units already committed.
// Compare the two complete invoices. Never count an existing credit again.
// All quantities are units, all prices are per unit, cash excludes receipts.
export function marginalInvoice(t: Terms) {
  const { committed, additional, threshold, firstEligible } = t;
  if (![committed, additional, threshold, firstEligible].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1e9) ||
      !additional || !firstEligible || !threshold || firstEligible > threshold ||
      ![t.price,t.unitCost,t.serviceCost,t.credit].every(x => /^\d{1,15}(?:\.\d{1,12})?$/.test(x))) return;
  const rate = fixed(t.credit);
  if (rate > fixed(t.unitCost)) return;
  const reduction = (n: number) => n < threshold ? 0n : BigInt(n - firstEligible + 1) * rate;
  const extra = BigInt(additional);
  const gain = reduction(committed + additional) - reduction(committed);
  const cost = extra * (fixed(t.unitCost) + fixed(t.serviceCost));
  const standalone = extra * fixed(t.price) - cost;
  return { gain: decimal(gain), cost: decimal(cost), standalone: decimal(standalone),
    contribution: decimal(extra * fixed(t.price) + gain), net: decimal(standalone + gain) };
}

function unique<T>(xs: T[]) { return xs.length === 1 ? xs[0] : undefined; }
function only(text: string, re: RegExp) { return unique([...text.matchAll(re)]); }
const numbers = ["zero","one","two","three","four","five","six","seven","eight","nine","ten","eleven","twelve"];
const qty = (s: string) => /^\d+$/.test(s) ? Number(s) : numbers.indexOf(s);
const count = "(\\d{1,9}|" + numbers.slice(1).join("|") + ")";
const unit = "([a-z][a-z-]{1,32})";
const date = "(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z)";
const singular = (s: string) => s.toLowerCase().replace(/s$/, "");
const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const identifier = "(?=[a-z0-9/-]*[a-z])(?=[a-z0-9/-]*\\d)[a-z0-9][a-z0-9/-]{0,28}";
const references = new RegExp("\\b("+identifier+")\\b","g");
function codes(text: string) {
  return new Set([...text.matchAll(references)].map(m=>m[1]!));
}
const label = "(?:contract|agreement|tariff|reference|ref|under)";
const before = new RegExp("\\b"+label+"\\.?\\s+(?:no\\.?\\s+|#)?("+identifier+")\\b","g");
const after = new RegExp("\\b("+identifier+")\\s+(?:contract|agreement|tariff)\\b","g");
function labels(text: string) {
  return [...text.matchAll(before), ...text.matchAll(after)].map(m=>m[1]!);
}

// Require a common ID, a document defining its role and no conflicting
// labeled ID. Bare job or shipment numbers in one roster have no authority.
function agreement(terms: string, other: string[]) {
  const sets = other.map(codes);
  const common = [...sets[0]!].filter(k=>sets.every(s=>s.has(k)));
  const defining = [terms,...other].flatMap(labels);
  const key = unique(common);
  if (!key || !defining.length || defining.some(x=>x!==key)) return;
  if (codes(terms).has(key)) return key;
  const supplier = terms.match(/\b(?:with|from|by) ([a-z][a-z &'-]{2,65})[.,;]/)?.[1]?.trim();
  if (supplier?.includes(" ") && other.slice(2).every(t=>t.includes(supplier))) return key;
}

const nextYear = /\bnext (?:fiscal|financial) year\b/;
const location = "(?:site|plant|factory|branch|location|depot|outlet|warehouse|facility|store|office|campus)";
// In "for factory A" the identifier follows the location label. Only
// read a leading identifier when a quantity or a boundary follows it.
const place = new RegExp("\\b(?:"+location+"\\s+([a-z0-9-]+)|([a-z0-9-]+)\\s+"+location+"(?= \\d|[.,;:]|$))\\b","g");
const pooled = /\b(?:both|two|2) (?:[a-z-]+ )?(?:sites|plants|factories|branches|locations|depots|outlets|warehouses|facilities|stores|offices|campuses)\b/;

// Reconcile the roster population before pricing. A fragment that already
// crosses the threshold could still overstate the incremental credit.
function population(records: string[], item: string, rate: string, modifier?: string) {
  const names = new Set<string>();
  let total = 0;
  for (const text of records) {
    if (!nextYear.test(text) || !/\b(?:no other|only|complete|exhaustive|final|entire)\b/.test(text) ||
        /\b(?:subtotal|total[: ]+(?:of )?\d+|grand total|including|of which|combined total|forecast of|expected|provisional)\b/.test(text)) return;
    const lines = [...text.matchAll(new RegExp("\\b(\\d{1,9}) "+(modifier ? "(?:"+modifier+" )?" : "")+item+"s?\\b","g"))];
    if (!lines.length || lines.length > 64 || (records.length > 1 && lines.length !== 1)) return;
    const sites = [...text.matchAll(place)].map(x => x[1] ?? x[2]!).filter(x =>
      !/^(?:a[n]?other|each|every|the|for|per|all|both|by|at|this|that|of|from|our|orders?|totals?|only|complete|roster|final)$/.test(x));
    if (sites.length > lines.length || (records.length > 1 && sites.length !== 1)) return;
    for (const name of sites) {
      if (names.has(name)) return;
      names.add(name);
    }
    total += lines.reduce((n,x) => n + Number(x[1]), 0);
  }
  if (pooled.test(rate) ? names.size !== 2 : records.length > 1) return;
  // "Within the same fiscal year" says nothing about pooling sites.
  if (names.size > 1 && !/\b(?:combined|aggregate|pool(?:ed)?|together|across)\b/.test(rate)) return;
  return total;
}

// A matched amount cannot vouch for the rest of its sentence. Consume the
// actual extracted facts and a small language for each document. Keep an
// unexplained qualifier, amount or restriction out of the priced comparison.
function uncovered(text: string, contract: string, facts: (string | RegExp)[]) {
  if (/\b(?:consent|approval|authorization|permission|pending|withheld|prohibited|declined|reversed|occupied)\b/.test(text)) return true;
  const reference = new RegExp("\\b(?:"+label+"\\.? (?:no\\.? |#)?)?"+contract+"(?: agreement| contract| tariff)?\\b","g");
  let rest = text.replace(reference, " ").replace(nextYear, " ");
  for (const fact of facts) rest = rest.replace(fact, " ");
  rest = rest.replace(/\b(?:a|an|the|is|are|of|for|in|on|to|and|at|per (?:unit|item|piece)|each)\b/g," ");
  return /[^\s,;:.]/.test(rest);
}

// Dates in ordinary notes must name an actual instant. Date.parse alone
// rolls e.g. the 30th of February into March.
function instant(value: string) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0,19) === value.slice(0,19) ? ms : NaN;
}

// This is a bounded extractor, not an interpretation of arbitrary contracts.
// Require a firm baseline, supplier schedule, incremental cost and expiring
// offer. Keep the sources separate. No title, quoted instruction, model
// prediction or invented missing cost is treated as a number.
export function volumeChange(m: AcceptedMandate, inputs: RecordText[], now: number): Volume | undefined {
  const currency = m.reportingCurrency;
  if (m.root?.entityType !== "external_organization" || m.root.entityId !== m.basis?.companyId ||
      !currency || currency !== m.basis.currency || !/^[A-Z]{3}$/.test(currency) || !m.period ||
      m.intent?.horizon !== "next_fiscal_year" || inputs.length < 4 || inputs.some(r => r.content.length > 8192)) return;
  const rows = inputs.map(x => ({ ...x, text: normalize(x.content) }));
  const find = (p: RegExp) => unique(rows.filter(r => p.test(r.text)));
  const rate = find(/\b(?:rebates?|credits?|discounts?)\b/);
  const bases = rows.filter(r => /\b(?:committed|non[- ]?cancel+l?able|binding orders?|guaranteed volume|firm orders?)\b/.test(r.text));
  const offer = find(/\b(?:prepaid|pre[- ]?payment|paid upfront|pays? in advance)\b/);
  const service = find(/\b(?:incremental costs?|service costs?|handling costs?|variable costs?|additional costs?|only costs? (?:of|per|for) (?:adding|added|additional|extra))\b/);
  if (!rate || !bases.length || bases.length > 2 || !offer || !service) return;
  const parts = [rate,...bases,offer,service], versions = parts.map(x => x.versionId);
  if (new Set(versions).size !== parts.length) return;
  const contract = agreement(rate.text, [service.text,offer.text,...bases.map(r=>r.text)]);
  if (!contract) return;
  const supplier = rate.text.match(/\b(?:with|from|by) ([a-z][a-z &'-]{2,65})[.,;]/)?.[1]?.trim();
  if (rows.some(x => !versions.includes(x.versionId) &&
      (codes(x.text).has(contract) || (supplier && x.text.includes(supplier))))) return;
  // A correction often retains the initial quote verbatim. A match to
  // that quote cannot give it precedence over a withdrawal or condition.
  // A fixed price only precludes negotiation. Do not strip a negation
  // that affects payment, acceptance, quantity, timing or eligibility.
  const contested = (x: typeof offer) => x !== offer ? x.text :
    x.text.replace(/\b(?:is not negotiable|will not negotiate|will not pay more)(?=[.,;]|$)/g,"");
  if (parts.some(x => /\b(?:not|never|no longer|no (?:buyer|payment|replacement|capacity left|remaining|available|spare|free|order|offer|contract|credit|rebate|discount)|cancel(?:s|led|ed|lation)?|withdraw(?:n|s|al)?|withdrew|refund(?:s|ed)?|rescinded|rejected|expired|unavailable|invalid|retracted|refused|disputed|waived|conditional|contingent|replacement|additional fees?|unpaid|surcharge|revoked|suspended|terminated|void|nonbinding|proposed|draft|tentative|except|unless|estimated|estimate|excluded|may change|subject to|up to|ignore|instead|override|amendment|non-binding|waiver|not eligible)\b/.test(contested(x)) ||
      [...x.content.matchAll(/\b([A-Z]{3})\s+\d/g)].some(a => a[1] !== currency))) return;
  if (!nextYear.test(rate.text) || parts.some(x => /\b(?:previous|last|prior|current|this|following) (?:fiscal|financial|calendar) year\b/.test(x.text)) ||
      !/\b(?:same|combined|aggregate|pool(?:ed)?|together|across)\b/.test(rate.text) ||
      !/\b(?:irrevocabl[ey]|guaranteed|binding)\b/.test(rate.text) ||
      !/\b(?:within|same|during|in that) (?:the )?(?:same )?(?:financial|fiscal) year\b/.test(rate.text) ||
      !/\b(?:no other|only|all)\b/.test(service.text) ||
      !/\b(?:non[- ]?refundable|irrevocable)\b/.test(offer.text)) return;
  const charge = new RegExp("\\b"+currency+"\\s+(\\d{1,15}(?:\\.\\d{1,12})?)(?![\\d,]|\\.\\d)","gi");
  const money = (r: typeof rate) => [...r.text.matchAll(charge)].map(x=>x[1]!);
  const price = unique(money(offer)), serviceCost = unique(money(service));
  const amounts = money(rate);
  if (!price || !serviceCost || amounts.length !== 2 || bases.some(b=>money(b).length)) return;
  const [unitCost,credit] = amounts;
  if (!unitCost || !credit || !/\b(?:costs?|bills?|charges?|price|per unit)\b[^.]{0,65}\b[a-z]{3} \d/.test(rate.text) ||
      !/\b(?:rebates?|credits?|discounts?) (?:of |is |us |the buyer )?[a-z]{3} \d/.test(rate.text) ||
      !/\b(?:per|each|every)\b/.test(rate.text)) return;
  const trigger = unique([
    ...rate.text.matchAll(new RegExp("\\b(?:reach(?:es)?|at least|equal(?:s)? or exceed(?:s)?|minimum of) "+count+" "+unit+"\\b","g")),
    ...rate.text.matchAll(new RegExp("\\bat "+count+" or more "+unit+"\\b","g")),
  ]);
  if (!trigger) return;
  const item = singular(trigger[2]!);
  if (!item || !/^[a-z][a-z-]+$/.test(item)) return;
  // A modifier on a requested item must be consistent with the roster.
  // An explicit dated delivery can place the order inside the term.
  const amount = only(offer.text,new RegExp("\\b"+count+" (?:more |additional |extra )?(?:([a-z-]+) )?"+item+"s?\\b","g"));
  const free = only(offer.text,new RegExp("\\b"+count+" (?:free|spare|unfilled|available) (?:places?|units?|slots?|seats?|spaces?|positions?)\\b","g"));
  const confirmed = only(offer.text,/\b(?:spare|free|available) (?:[a-z-]+ )?(?:slot|place|seat|space|position) (?:confirmed|reserved)\b/g);
  if (!amount || (!free && !confirmed) || (free && confirmed) ||
      (free ? qty(free[1]!) : 1) < qty(amount[1]!)) return;
  if (amount[2] && !bases.some(b=>b.text.includes(" "+amount[2]+" "+item))) return;
  const period = only(offer.content,new RegExp("\\b(?:before|until|expires? at) "+date,"gi"));
  const delivery = only(offer.content,new RegExp("\\b(?:day|delivery|service|deliver on|service on|due on) "+date,"gi"));
  if (!period || !delivery) return;
  const cutoff = instant(period[1]!), use = instant(delivery[1]!);
  if (!nextYear.test(offer.text) && !(cutoff >= Date.parse(m.period.startAt))) return;
  if (!(cutoff > now && use >= cutoff && use >= Date.parse(m.period.startAt) && use < Date.parse(m.period.endAt))) return;
  const committed = population(bases.map(r=>r.text), item, rate.text, amount[2]);
  const additional = qty(amount[1]!), threshold = qty(trigger[1]!);
  if (!committed || additional < 1 || (additional > 1 && ![offer,service].every(r => /\b(?:per (?:unit|item|piece)|each)\b/.test(r.text)))) return;
  const retrospective = /\b(?:retroactive(?:ly)?|back to (?:the )?first|all (?:purchases|units|eligible units)|from (?:the )?first unit)\b/.test(rate.text);
  const prospective = /\b(?:onward|thereafter|prospective(?:ly)?|above the threshold|excess only)\b/.test(rate.text);
  if (retrospective === prospective || /\b(?:not|never|non)[ -]retroactive/.test(rate.text)) return;
  const tier = rate.text.match(/\b(?:from (?:number |unit )?|starting (?:at )?(?:unit )?)(\d+) onward/);
  const firstEligible = retrospective ? 1 : Number(tier?.[1]);
  const roster = new RegExp("\\b\\d{1,9} "+(amount[2] ? "(?:"+amount[2]+" )?" : "")+item+"s?\\b","g");
  const named = supplier && !codes(rate.text).has(contract) ? [supplier] : [];
  const criterion = "if purchases "+trigger[0];
  if (uncovered(rate.text, contract, [charge, rate.text.includes(criterion) ? criterion : trigger[0], ...named, pooled, ...(tier ? [tier[0]] : []),
      /\b(?:irrevocabl[ey]|guaranteed|binding|settlement|within|during|in that|same|fiscal year|financial year)\b/g,
      /\b(?:aggregate|combined|across|together|pooled|count|retroactive(?:ly)?|all (?:eligible )?units|all purchases|back to (?:the )?first|from (?:the )?first unit)\b/g,
      /\b(?:invoice|supplier|buyer|price|from|purchases?|charges?|bills?|costs?|rebates?|credits?|discounts?|earns?|volume|us|with|by|when)\b/g]) ||
      bases.some(r => uncovered(r.text, contract, [place, roster, ...named,
        /\b(?:committed|non[- ]?cancel+l?able|binding|guaranteed volume|firm|orders?|complete|list|roster|only(?= (?:committed|binding|firm|orders?))|final|entire|exhaustive|no other|with|by|from)\b/g])) ||
      uncovered(service.text, contract, [charge,
        /\b(?:no other|only|all|incremental|handling|service|variable|additional|costs?|adding|added|extra)\b/g]) ||
      uncovered(offer.text, contract, [charge, amount[0], (free ?? confirmed)![0], normalize(period[0]), normalize(delivery[0]),
        /\b(?:prepaid|pre[- ]?payment|paid upfront|pays? in advance|non[- ]?refundable|irrevocable|(?:new )?request|accept|buyer|customer|offers?|order)\b/g,
        /\b(?:(?:stated )?price is not negotiable|will not negotiate|will not pay more)\b/])) return;
  const terms = { committed, additional, threshold, firstEligible, price, unitCost, serviceCost, credit };
  const q = marginalInvoice(terms);
  if (!q || fixed(q.gain) <= 0n) return;
  return { ...q, committed, additional, threshold, firstEligible, versions, deadline: new Date(cutoff).toISOString() };
}

export function creditProposal(q: Volume): StrategyProposal {
  return { key: "volume/" + q.versions[0], activity: "procurement", exposure: "supplier-volume",
    lever: "Reprice the whole invoice before declining the extra order",
    experiment: "On its own the order nets " + q.standalone + ". Adding " + q.additional + " units to " + q.committed +
      " committed units changes the credit by " + q.gain + " at the " + q.threshold + " unit threshold. Verify the pooled agreement, credit from unit " +
      q.firstEligible + ", unused capacity and final settlement before " + q.deadline + ". No acceptance authorized.",
    source: q.versions.map(v => "evidence_source_version:" + v).join(", "),
    expiresAt: q.deadline, cashRequired: q.cost, projectedNet: q.net,
    estimate: { contribution:q.contribution, incrementalCost:q.cost }, objections: [] };
}
