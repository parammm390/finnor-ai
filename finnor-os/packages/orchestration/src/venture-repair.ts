import { z } from "zod";
import { applyField as apply, repairParts as parts, runRepair as run, batchCount, wholeCount, switchScenarios,
  type BatchRepair, type FieldRepair, type Repair, type RepairFinding } from "../../shared-types/src/repair-rule";
import type { ResearchSignal, StrategyProposal } from "../../shared-types/src/mission-ports";

type Step = FieldRepair["output"][number];
// One register of an operator's corrections. These are historical charges, not bids.
// Recognize unquoted CSV or TSV, independent of column order. Never sample a prefix.
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,48}$/);
const org = z.uuid().toLowerCase();
const rowSchema = z.strictObject({
  ticket: id, queue: id, payer: org, controller: org, supplier: org,
  before: z.string().min(1).max(128), after: z.string().max(128),
  paidMinor: z.string().regex(/^(0|[1-9]\d{0,14})$/), currency: z.string().regex(/^[A-Z]{3}$/),
});
type Entry = z.infer<typeof rowSchema> & { line: number };

// Map ordinary export headings, including snake_case. Extra columns stay
// outside the learner. Two different columns claiming one role are ambiguous.
const headings = new Map<string, keyof typeof rowSchema.shape>([
  ["ticket", "ticket"], ["jobid", "ticket"], ["caseid", "ticket"],
  ["queue", "queue"], ["desk", "queue"], ["department", "queue"],
  ["payer", "payer"], ["billedto", "payer"], ["payerid", "payer"],
  ["controller", "controller"], ["parentid", "controller"], ["controllerid", "controller"],
  ["supplier", "supplier"], ["vendorid", "supplier"], ["supplierid", "supplier"],
  ["before", "before"], ["raw", "before"], ["originalvalue", "before"],
  ["after", "after"], ["corrected", "after"], ["finalvalue", "after"],
  ["paidminor", "paidMinor"], ["amountpaidminor", "paidMinor"],
  ["currency", "currency"], ["currencycode", "currency"],
]);

export function correctionRegister(text: string, company?: string) {
  if (text.length > 8192) return;
  const [header, ...rows] = text.replace(/\r?\n$/, "").split(/\r?\n/);
  if (!header || rows.length < 3 || rows.length > 64) return;
  const delimiter = header.includes("\t") ? "\t" : ",";
  const columns = header.split(delimiter).map(s => headings.get(s.toLowerCase().replace(/[ _]/g, "")));
  // A pending local job also establishes direction when the two working
  // columns have unfamiliar names. Never choose by outside fit.
  const unknown = columns.flatMap((key, i) => key ? [] : [i]);
  if (company && unknown.length === 2 && !columns.includes("before") && !columns.includes("after")) {
    const local = rows.map(line => line.split(delimiter))
      .filter(row => row[columns.indexOf("payer")]?.toLowerCase() === company);
    const missing = unknown.filter(i => local.some(row => row[i] === ""));
    if (missing.length !== 1) return;
    for (const i of unknown) columns[i] = i === missing[0] ? "after" : "before";
  }
  const keys = columns.filter(k => k !== undefined);
  if (columns.length > 32 || keys.length !== Object.keys(rowSchema.shape).length || new Set(keys).size !== keys.length) return;
  const entries = new Map<string, Entry>();
  for (const [i, line] of rows.entries()) {
    const data = line.split(delimiter);
    if (data.length !== columns.length || line.includes('"')) return;
    const result = rowSchema.safeParse(Object.fromEntries(columns.flatMap((k, j) => k ? [[k, data[j]]] : [])));
    if (!result.success || (!result.data.after && result.data.paidMinor !== "0")) return;
    const row = result.data;
    const prior = entries.get(row.ticket);
    if (prior) {
      if (keys.some(k => prior[k] !== row[k])) return;
      continue;
    }
    entries.set(row.ticket, { ...row, line: i + 2 });
  }
  return [...entries.values()];
}

// All compatible divisors form one interval per rounding convention.
// Intersect those intervals exactly. A tie is a reason to keep observing.
function inferBatch(rows: Entry[]): BatchRepair | undefined {
  if (new Set(rows.map(r => r.before)).size < 5 || new Set(rows.map(r => r.after)).size < 3
    || !rows.every(r => wholeCount.test(r.before) && wholeCount.test(r.after))) return;
  const inputs = rows.map(r => Number(r.before));
  const minimum = Math.min(...inputs), maximum = Math.max(...inputs);
  let found: BatchRepair | undefined;
  for (const rounding of ["up", "down", "nearest"] as const) {
    let low = 2, high = 999_999_999;
    for (const row of rows) {
      const n = Number(row.before), y = Number(row.after);
      // First divisor whose output is no greater than the target.
      function boundary(target: number) {
        let left = low, right = high + 1;
        while (left < right) {
          const mid = Math.floor((left + right) / 2);
          if (batchCount(n, mid, rounding) <= target) right = mid;
          else left = mid + 1;
        }
        return left;
      }
      low = boundary(y);
      high = boundary(y - 1) - 1;
      if (low > high) break;
    }
    if (low > high) continue;
    if (found || low !== high) return;
    found = { divideBy: low, rounding, minimum, maximum };
  }
  return found;
}

// Factor the search by output position. If two fields explain the same history,
// refuse to guess. Outside accounts never train or disambiguate the program.
function infer(rows: Entry[]): Repair | undefined {
  if (new Set(rows.map(r => r.before)).size < 3 || new Set(rows.map(r => r.after)).size < 2) return;
  if (rows.every(r => wholeCount.test(r.before))) return inferBatch(rows);
  const first = rows[0]!;
  const x = parts(first.before), y = parts(first.after);
  if (!x || !y || !rows.some(r => r.before !== r.after)) return;
  const samples = rows.map(r => ({ x: parts(r.before), y: parts(r.after) }));
  if (!samples.every(s => s.x?.delimiter === x.delimiter && s.x.fields.join() === x.fields.join()
    && s.y?.delimiter === y.delimiter && s.y.tokens.length === y.tokens.length)) return;
  const output: Step[] = [];
  for (let j = 0; j < y.tokens.length; j++) {
    const compatible: Step[] = [];
    for (const [index, kind] of x.fields.entries()) {
      const ops: Step["operation"][] = kind === "digits" ? ["copy", "unpad"]
        : kind === "lower" ? ["copy", "upper"] : kind === "upper" ? ["copy", "lower"] : ["copy"];
      for (const operation of ops) {
        if (samples.every(s => apply(s.x!.tokens[index]!, operation) === s.y!.tokens[j])) compatible.push({ index, operation });
      }
    }
    if (compatible.length !== 1) return;
    output.push(compatible[0]!);
  }
  return { fields: x.fields, split: x.delimiter, join: y.delimiter, output };
}

/** One conservative switch per reported control group, conditional on beating
 * every recorded incumbent price in that group. A rejection or free alternative
 * stays in the denominator. Optimize historical headroom, never infer a sale. */
export function discoverRepair(rows: Entry[], company: string, currency: string): RepairFinding | undefined {
  const internal = rows.filter(r => r.payer === company);
  if (!internal.length || rows.some(r => r.currency !== currency)) return;
  const desks = new Map<string, Entry[]>();
  for (const r of internal) {
    if (!desks.has(r.queue)) desks.set(r.queue, []);
    desks.get(r.queue)!.push(r);
  }
  const groups = new Map<string, Entry[]>();
  const accounts = new Map<string, string>();
  for (const r of rows) {
    if (accounts.has(r.payer) && accounts.get(r.payer) !== r.controller) return;
    accounts.set(r.payer, r.controller);
  }
  // Collapse chains of reported control. Cycles have no provable outside
  // endpoint. A restriction on even one party blocks pooled comparisons.
  function owner(id: string) {
    const seen = new Set<string>();
    while (accounts.has(id) && accounts.get(id) !== id) {
      if (seen.has(id)) return;
      seen.add(id);
      id = accounts.get(id)!;
    }
    return id;
  }
  const home = owner(company);
  const jobsByInput = new Map<string, Set<string>>();
  for (const r of rows) {
    const parent = owner(r.payer);
    if (!home || !parent || parent === home) continue;
    if (!groups.has(parent)) groups.set(parent, []);
    groups.get(parent)!.push(r);
    if (!jobsByInput.has(r.before)) jobsByInput.set(r.before, new Set());
    jobsByInput.get(r.before)!.add(parent);
  }
  let best: RepairFinding | undefined;
  for (const desk of [...desks.keys()].sort()) {
    const jobs = desks.get(desk)!;
    const examples = jobs.filter(r => r.after);
    const rule = infer(examples);
    const cost = examples.reduce((n, r) => n + BigInt(r.paidMinor), 0n);
    if (!rule || cost === 0n) continue;
    const seen = new Set(internal.map(e => e.before));
    const alternatives: Entry[] = [];
    const pending = jobs.filter(r => !r.after);
    const previews = pending.flatMap(row => {
      const result = run(rule, row.before);
      return result && result.length <= 128 ? [{ line: row.line, result }] : [];
    }).slice(0, 4);
    let tested = 0, failed = 0;
    for (const [parent, group] of groups) {
      const applicable = group.filter(r => r.after && run(rule, r.before) !== null);
      tested += applicable.length;
      const errors = applicable.filter(r => run(rule, r.before) !== r.after);
      failed += errors.length;
      if (!applicable.length || errors.length || applicable.some(r => seen.has(r.before)
        || jobsByInput.get(r.before)!.size !== 1 || !owner(r.supplier)
        || owner(r.supplier) === home || owner(r.supplier) === parent
        || BigInt(r.paidMinor) <= 1n)) continue;
      alternatives.push(applicable.reduce((a,b) => BigInt(a.paidMinor) <= BigInt(b.paidMinor) ? a : b));
    }
    const incumbentMinor = alternatives.map(r => r.paidMinor).sort();
    const choice = switchScenarios(incumbentMinor, "0", "0")!.best;
    const ceiling = choice.contribution;
    const cohort = alternatives.filter(r => BigInt(r.paidMinor) > choice.price);
    const previous = best && BigInt(best.ceilingMinor) - BigInt(best.priceMinor ?? "0");
    if (!best || choice.retained > previous!
      || (choice.retained === previous && cost > BigInt(best.internalMinor))) {
      best = { rule, currency, internalJobs: examples.length, internalMinor: String(cost),
        pending: pending.length, previews, tested, failed, outsideGroups: cohort.length, uses: new Set(cohort.map(r => r.queue)).size,
        incumbentMinor, priceMinor: choice.price ? String(choice.price) : null, ceilingMinor: String(ceiling),
        training: examples.map(r => r.line), alternatives: cohort.map(r => r.line) };
    }
  }
  return best;
}

export function repairProposal(signal: ResearchSignal, finding: RepairFinding): StrategyProposal {
  const r = finding.rule;
  const verbs = { unpad: "remove leading zeros from", upper: "capitalize", lower: "lowercase", copy: "copy" };
  const steps = "divideBy" in r
    ? `divide by ${r.divideBy}, round ${r.rounding === "nearest" ? "to nearest (ties up)" : r.rounding} within ${r.minimum}–${r.maximum}`
    : `split on "${r.split}", ${r.output.map(o => verbs[o.operation] + " field " + (o.index + 1)).join(", ")}, join with "${r.join}"`;
  const afterLoss = BigInt(finding.ceilingMinor) - BigInt(finding.priceMinor ?? "0");
  const hurdle = afterLoss - BigInt(finding.internalMinor);
  const explore = hurdle > 0n;
  const action = explore ? "Test a conversion service" : "Test an internal repair";
  const money = (n: bigint | string) => finding.currency === "USD"
    ? "$" + (BigInt(n) / 100n) + "." + String(BigInt(n) % 100n).padStart(2, "0")
    : String(n) + " minor " + finding.currency + " units";
  const stress = hurdle > 0n ? "Lose one account and costs must stay below " + money(hurdle) + " to beat full internal savings."
    : "Lose one account and even free delivery cannot beat full internal savings.";
  const summary = `${finding.internalJobs} internal corrections cost ${money(finding.internalMinor)}. `
    + `${finding.tested} outside replays, ${finding.failed} mismatches. `;
  return { key: "repair/" + signal.versionId, activity: explore ? "contact" : "other",
    lever: action + " · " + steps + ".",
    experiment: summary + (finding.priceMinor
      ? `At ${money(finding.priceMinor)} per job, one switch per reported group (${finding.outsideGroups} across ${finding.uses} queues) would gross ${money(finding.ceilingMinor)}. ${stress} `
        + "Verify rights and paid repeat use. No sale inferred."
      : "No qualifying outside payment. Replay on new work and measure avoided cost after rework before replacing the manual step."),
    exposure: "unverified", source: "evidence_source_version:" + signal.versionId,
    projectedNet: null, cashRequired: null, objections: [] };
}
