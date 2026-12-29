import { z } from "zod";
import { runRepair as run, switchScenarios, type Repair } from "../../shared-types/src/repair-rule";
import { repairPaths } from "../../shared-types/src/learn-repair";
import type { ResearchSignal, StrategyProposal } from "../../shared-types/src/mission-ports";

type RepairFinding = NonNullable<ResearchSignal["repair"]>;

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

type Route = {
  jobs: number;
  accounts: Entry[];
  matches: Map<string, { suffix: Repair[]; training: Entry[] }>;
};
type SharedService = {
  first: Repair; routes: Map<string, Route>; tested: number;
  pending: number; previews: RepairFinding["previews"];
};

// Look for different uses of one procedure. Choose the partition *before*
// checking outputs. Only existing work queues can separate the uses. Count
// every applicable job and require distinct controlling parties on the two
// routes. No search over subsets of happy customers or exceptions.
function sharedService(first: Repair, pending: Entry[], previews: RepairFinding["previews"],
  groups: Map<string, Entry[]>, eligible: (r: Entry, parent: string) => boolean): SharedService | undefined {
  const routes = new Map<string, Route>();
  let tested = 0;
  for (const [parent, entries] of groups) {
    const jobs = entries.filter(r => r.after && run(first, r.before) !== null);
    if (!jobs.length) continue;
    const id = jobs[0]!.queue;
    if (jobs.some(r => r.queue !== id || !eligible(r, parent))) return;
    if (!routes.has(id)) routes.set(id, { jobs: 0, accounts: [], matches: new Map() });
    routes.get(id)!.jobs += jobs.length;
    routes.get(id)!.accounts.push(jobs.reduce((a,b) => BigInt(a.paidMinor) <= BigInt(b.paidMinor) ? a : b));
    tested += jobs.length;
  }
  if (routes.size !== 2 || [...routes.values()].some(r => r.accounts.length < 2)) return;
  return { first, routes, tested, pending: pending.length, previews };
}

function jointFinding(service: SharedService, currency: string): RepairFinding | undefined {
  const routes = [...service.routes.values()];
  if (routes.some(r => r.matches.size !== 1)) return;
  const [a, b] = routes.map(r => [...r.matches.values()][0]!);
  if (!a || !b || !a.suffix.length || !b.suffix.length || JSON.stringify(a.suffix) === JSON.stringify(b.suffix)) return;
  // The fixed internal opportunity cost includes the common desk once.
  // Quote a single price across buyers. No selective pricing by identity.
  const examples = [...new Set([...a.training, ...b.training])];
  const cost = examples.reduce((n, r) => n + BigInt(r.paidMinor), 0n);
  const incumbentMinor = routes.flatMap(r => r.accounts.map(j => j.paidMinor)).sort();
  const { price, retained, contribution } = switchScenarios(incumbentMinor, "0", "0")!.best;
  const chosen = routes.map(r => r.accounts.filter(j => BigInt(j.paidMinor) > price).map(j => j.line));
  if (!price || retained <= cost || chosen.some(lines => lines.length < 2)) return;
  const alternatives = chosen.flat().sort((x,y) => x-y);
  return { rule: service.first, continuation: a.suffix, secondUse: { continuation: b.suffix,
      alternatives: chosen[1]!, groups: chosen[1]!.length },
    internalMinor: String(cost), internalJobs: examples.length, currency, training: examples.map(e => e.line),
    pending: service.pending, previews: service.previews, tested: service.tested, failed: 0,
    outsideGroups: alternatives.length, uses: 2, priceMinor: String(price),
    ceilingMinor: String(contribution), alternatives, incumbentMinor };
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
  // Compose desks inside one business only. Fit solely on its own completed
  // jobs. The outside records test a use case, never train the recipe.
  const completed = new Map([...desks].map(([k, rows]) => [k, rows.filter(r => r.after)]));
  const candidates: RepairFinding[] = [];
  const signatures = new Map<string, Set<string>>();
  const services = new Map<string, SharedService | undefined>();
  const seen = new Set(internal.map(e => e.before));
  const eligible = (r: Entry, parent: string) => {
    const supplier = owner(r.supplier);
    return !seen.has(r.before) && jobsByInput.get(r.before)!.size === 1 && !!supplier
      && supplier !== home && supplier !== parent && BigInt(r.paidMinor) > 1n;
  };
  for (const path of repairPaths(completed)) {
    const examples = path.flatMap(s => s.rows);
    const [rule, ...continuation] = path.map(s => s.rule);
    const cost = examples.reduce((n, r) => n + BigInt(r.paidMinor), 0n);
    if (!rule || cost === 0n) continue;
    function evaluate(input: string): string | null {
      for (const step of path) {
        const next = run(step.rule, input);
        if (!next || next.length > 128) return null;
        input = next;
      }
      return input;
    }
    const alternatives: Entry[] = [];
    // An unfinished job at the first desk only requests that desk's output.
    // Never silently substitute the composed result for its original duty.
    const pending = desks.get(path[0]!.id)!.filter(r => !r.after);
    const previews = pending.flatMap(row => {
      const result = run(rule, row.before);
      return result && result.length <= 128 ? [{ line: row.line, result }] : [];
    }).slice(0, 4);
    const entry = path[0]!.id;
    if (!services.has(entry)) services.set(entry, sharedService(rule, pending, previews, groups, eligible));
    const service = services.get(entry);
    const successes = new Map<string, number>();
    let tested = 0, failed = 0;
    for (const [parent, group] of groups) {
      const applicable = group.filter(r => r.after && evaluate(r.before) !== null);
      tested += applicable.length;
      const errors = applicable.filter(r => evaluate(r.before) !== r.after);
      failed += errors.length;
      if (!applicable.length || errors.length || applicable.some(r => !eligible(r, parent))) continue;
      if (service) {
        const id = applicable[0]!.queue;
        successes.set(id, (successes.get(id) ?? 0) + applicable.length);
      }
      alternatives.push(applicable.reduce((a,b) => BigInt(a.paidMinor) <= BigInt(b.paidMinor) ? a : b));
    }
    if (service && tested === service.tested) {
      for (const [id, route] of service.routes) {
        if (successes.get(id) === route.jobs && route.matches.size < 2) {
          route.matches.set(JSON.stringify(continuation), { suffix: continuation, training: examples });
        }
      }
    }
    const incumbentMinor = alternatives.map(r => r.paidMinor).sort();
    const choice = switchScenarios(incumbentMinor, "0", "0")!.best;
    const ceiling = choice.contribution;
    const cohort = alternatives.filter(r => BigInt(r.paidMinor) > choice.price);
    if (continuation.length && (failed || choice.retained <= cost || cohort.length < 2)) continue;
    const alternativesUsed = cohort.map(r => r.line).sort((a,b) => a - b);
    const signature = alternativesUsed.join(",");
    if (!signatures.has(signature)) signatures.set(signature, new Set());
    signatures.get(signature)!.add(JSON.stringify([rule, ...continuation]));
    candidates.push({ rule, ...(continuation.length ? { continuation } : {}), currency,
      internalJobs: examples.length, internalMinor: String(cost),
      pending: pending.length, previews, tested, failed, outsideGroups: cohort.length,
      uses: new Set(cohort.map(r => r.queue)).size, incumbentMinor,
      priceMinor: choice.price ? String(choice.price) : null, ceilingMinor: String(ceiling),
      training: examples.map(r => r.line), alternatives: alternativesUsed });
  }
  for (const service of services.values()) {
    const candidate = service && jointFinding(service, currency);
    if (candidate) candidates.push(candidate);
  }
  let best: RepairFinding | undefined, margin = 0n;
  for (const option of candidates) {
    if (option.continuation && !option.secondUse && signatures.get(option.alternatives.join(","))!.size > 1) continue;
    const surplus = BigInt(option.ceilingMinor) - BigInt(option.priceMinor ?? "0") - BigInt(option.internalMinor);
    const protectedMargin = surplus > 0n ? surplus : 0n;
    if (!best || protectedMargin > margin || (protectedMargin === margin && BigInt(option.internalMinor) > BigInt(best.internalMinor))) {
      best = option;
      margin = protectedMargin;
    }
  }
  return best;
}

export function repairProposal(signal: ResearchSignal, finding: RepairFinding): StrategyProposal {
  const verbs = { unpad: "remove leading zeros from", upper: "capitalize", lower: "lowercase", copy: "copy" };
  const explain = (r: Repair) => "divideBy" in r
    ? `divide by ${r.divideBy}, round ${r.rounding === "nearest" ? "to nearest (ties up)" : r.rounding} within ${r.minimum}–${r.maximum}`
    : `split on "${r.split}", ${r.output.map(o => verbs[o.operation] + " field " + (o.index + 1)).join(", ")}, join with "${r.join}"`;
  const steps = finding.secondUse
    ? "reuse the first step for two different services. Validate each result separately and price shared work once"
    : finding.continuation
    ? "combine " + (1 + finding.continuation.length) + " existing steps for a new use. Check the end result on a fresh buyer job"
    : explain(finding.rule);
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
