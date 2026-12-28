import { z } from "zod";
import { sha256 } from "../../planning/src/canonical";
import { Instant } from "../../shared-types/src/mandate-v1";
import type { Journey, Origin } from "../../shared-types/src/mission-evidence";
import { decimal, fixed } from "./mandate-intake";

// Read ordinary per-case exports, never instructions, a fitted mechanism,
// a requested action, a claimed uplift or a suggested comparison population.
const code = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
const key = { process: code, caseId: code };
const currency = z.string().regex(/^[A-Z]{3}$/);
const money = z.string().regex(/^\d{1,22}(?:\.\d{1,12})?$/);
const Ticket = z.object({ ...key, route: code, startedAt: Instant, finishedAt: Instant, operatorId: code.optional() }).strip();
const Arrival = z.object({ ...key, route: code, requestedAt: Instant, maxContribution: money, currency }).strip();
const Outcome = z.object({ ...key, occurredAt: Instant, status: z.enum(["delivered", "refused", "cancelled", "lost"]),
  contribution: money, currency, competitorId: code.optional() }).strip();
type Ticket = z.infer<typeof Ticket>;
type Arrival = z.infer<typeof Arrival>;
type Outcome = z.infer<typeof Outcome>;
type Route = Journey["routes"][number];
export type ActivitySource = { origin: Origin; companyId: string; content: string };
type Raw = { origin: Origin; rows: Record<string, unknown>[]; positions: Map<object, number> };
type Group = { companyId: string; process: string; logs: Raw[]; arrivals: Raw[]; outcomes: Raw[]; disputed: Raw[] };
const iso = (ms: number) => new Date(ms).toISOString();
const versions = (logs: Raw[]) => [...new Set(logs.map(x => x.origin.versionId))].sort();

function records(content: string): unknown[] {
  if (!/^[\[{]/.test(content.trimStart())) return [];
  try {
    const raw = JSON.parse(content);
    return Array.isArray(raw) ? raw : [raw];
  } catch {
    try { return content.trim().split(/\r?\n/).map(line => JSON.parse(line)); }
    catch { return []; }
  }
}

// A register and its outcome witness must be separately sourced. Identical
// copies cannot add another case. Never resolve a disputed case by row order.
function index<T extends { caseId: string }>(logs: Raw[], schema: z.ZodType<T>, valid: (row: T, asOf: number) => boolean) {
  const rows = new Map<string, T>();
  for (const log of logs) for (const raw of log.rows) {
    const item = schema.safeParse(raw);
    if (!item.success || !valid(item.data, Date.parse(log.origin.asOf))) return null;
    const prior = rows.get(item.data.caseId);
    if (prior && sha256(prior) !== sha256(item.data)) return null;
    rows.set(item.data.caseId, item.data);
  }
  return rows;
}

function median(times: number[]) {
  times.sort((a,b) => a-b);
  const mid = Math.floor(times.length / 2);
  return times.length % 2 ? times[mid]! : Math.round((times[mid-1]! + times[mid]!) / 2);
}

function routeSummary(route: string, work: Ticket[]): Route {
  return { route, tickets: work.length, medianServiceMs: median(work.map(t => Date.parse(t.finishedAt) - Date.parse(t.startedAt))),
    operators: new Set(work.flatMap(t => t.operatorId ? [t.operatorId] : [])).size,
    arrivals: null, missingTickets: null, medianWaitMs: null, refused: null, lostToRival: null,
    observedContribution: null, absentValue: null, unresolved: null };
}

// The first pass depends exclusively on job records. A subsequent controller
// inspection must find this forecast on the immutable preceding Work revision
// before it may evaluate either prediction against the other two exports.
function forecast(g: Group, currency: string, previous: Journey[], revision: number) {
  const jobs = index<Ticket>(g.logs, Ticket, (t, at) => Date.parse(t.startedAt) <= Date.parse(t.finishedAt) && Date.parse(t.finishedAt) <= at);
  if (!jobs?.size) return;
  const rows = [...jobs.values()];
  const lanes = [...new Set(rows.map(t => t.route))];
  if (lanes.length !== 2) return;
  const routes = lanes.map(lane => routeSummary(lane, rows.filter(t => t.route === lane)))
    .sort((a,b) => a.medianServiceMs - b.medianServiceMs || a.route.localeCompare(b.route));
  const fast = routes[0]!, slow = routes[1]!;
  const tickets = versions(g.logs);
  const basis = sha256({ companyId: g.companyId, process: g.process, currency, tickets, routes }).slice(7);
  const locked = previous.find(j => j.forecast.basis === basis && j.forecast.revision <= revision);
  const decision: Journey = {
    companyId: g.companyId, process: g.process, currency, tickets, registers: [], outcomes: [],
    routes: [fast, slow], firstEvent: iso(Math.min(...rows.map(t => Date.parse(t.startedAt)))),
    lastEvent: iso(Math.max(...rows.map(t => Date.parse(t.finishedAt)))),
    forecast: locked?.forecast ?? { basis, revision: revision + 1, faster: fast.route, alternative: slow.route,
      throughput: "If shorter service frees capacity, contribution should rise across comparable arrivals. Review a reversible trial.",
      selection: "If staff skip valuable work, omitted requests should end in refusals or losses to rivals. If these erase the gain, preserve the alternative route.",
      check: "Join original intake to final dispositions by case, including jobs with no ticket. Compare the same UTC day and quoted value." },
    choice: "measure", reason: "Check the intake register and a separate record of final outcomes before changing service.",
    identification: "observational", scope: "current_owner_work_only", blocks: 0, lower: null, upper: null, latestBlock: null,
  };
  if (fast.medianServiceMs === slow.medianServiceMs || Math.min(fast.tickets, slow.tickets) < 2) {
    decision.reason = "Too few distinct tickets or no separation in median service time.";
  } else if (locked) {
    reconcile(decision, g, jobs);
  }
  return decision;
}

type Case = { cap: bigint; low: bigint; high: bigint };

// Shared staff alone do not rule out sorting. An expert can perform most
// of the fast work and a novice most of the slow work, even when both do
// worse on the fast route. Challenge the result on comparable tickets.
// Never impute a worker to lost demand or replace the intake denominator.
function staffingCheck(jobs: Map<string, Ticket>, intake: Map<string, Arrival>, final: Map<string, Outcome>, faster: string) {
  const cells = new Map<string, { worker: string; day: string; n: bigint[]; sum: bigint[] }>();
  for (const [id, t] of jobs) {
    if (!t.operatorId) continue;
    const a = intake.get(id)!;
    const day = iso(Date.parse(a.requestedAt)).slice(0, 10);
    const key = [day,t.operatorId,fixed(a.maxContribution)].join("/");
    const cell = cells.get(key) ?? { worker: t.operatorId, day, n: [0n,0n], sum: [0n,0n] };
    const lane = t.route === faster ? 0 : 1;
    cell.n[lane] = cell.n[lane]! + 1n;
    cell.sum[lane] = cell.sum[lane]! + fixed(final.get(id)!.contribution);
    cells.set(key, cell);
  }
  const workers = new Set<string>(), days = new Set<string>();
  let better = 0, worse = 0, tied = 0;
  for (const { worker, day, n, sum } of cells.values()) {
    if (!n[0] || !n[1]) continue;
    const sign = sum[0]! * n[1] - sum[1]! * n[0];
    if (sign > 0n) better++;
    else if (sign < 0n) worse++;
    else tied++;
    workers.add(worker);
    days.add(day);
  }
  return { operators: workers.size, days: days.size, better, worse, tied };
}

function reconcile(d: Journey, g: Group, jobs: Map<string, Ticket>) {
  d.registers = versions(g.arrivals);
  d.outcomes = versions(g.outcomes);
  const [fast, slow] = d.routes;
  const conflict = (reason: string) => { d.choice = "recheck"; d.reason = reason; };
  if (g.disputed.length) {
    d.disputed = versions(g.disputed);
    return conflict("Incompatible records in a source. Resolve the disputed cases before comparing routes.");
  }
  const intake = index<Arrival>(g.arrivals, Arrival, (r, at) => r.currency === d.currency && Date.parse(r.requestedAt) <= at);
  const final = index<Outcome>(g.outcomes, Outcome, (r, at) => r.currency === d.currency && Date.parse(r.occurredAt) <= at &&
    (r.status === "delivered" || fixed(r.contribution) === 0n));
  if (!intake || !final) return conflict("Check conflicting case records, reporting currency and the business dates of each observation.");
  if (!intake.size) return;
  const lanes = new Map(d.routes.map(r => [r.route, r]));
  for (const [id, job] of jobs) {
    const a = intake.get(id);
    if (!a || a.route !== job.route || Date.parse(a.requestedAt) > Date.parse(job.startedAt))
      return conflict("A ticket contradicts or is absent from the original intake. Reconcile the register.");
  }
  for (const [id, outcome] of final) {
    const a = intake.get(id);
    if (!a || Date.parse(outcome.occurredAt) < Date.parse(jobs.get(id)?.finishedAt ?? a.requestedAt) ||
        fixed(outcome.contribution) > fixed(a.maxContribution))
      return conflict("An outcome has no matching request, predates service or exceeds the quoted ceiling.");
  }

  // Partial identification on observed intake, conditional on nonnegative
  // contributions capped by each quote. Absence is never a recorded zero.
  const strata = new Map<string, [Case[], Case[]]>();
  const waits = new Map<Route, number[]>();
  for (const r of d.routes) {
    r.arrivals = r.missingTickets = r.unresolved = 0;
    r.absentValue = "0";
    waits.set(r, []);
  }
  for (const [id, a] of intake) {
    const route = lanes.get(a.route);
    if (!route) return conflict("Intake contains another route. The two-route comparison lacks coverage.");
    const job = jobs.get(id), outcome = final.get(id);
    const at = Date.parse(a.requestedAt), cap = fixed(a.maxContribution);
    d.firstEvent = iso(Math.min(Date.parse(d.firstEvent), at));
    d.lastEvent = iso(Math.max(Date.parse(d.lastEvent), at));
    route.arrivals!++;
    if (job) waits.get(route)!.push(Date.parse(job.startedAt) - at);
    else {
      route.missingTickets!++;
      route.absentValue = decimal(fixed(route.absentValue!) + cap);
    }
    if (outcome) {
      d.lastEvent = iso(Math.max(Date.parse(d.lastEvent), Date.parse(outcome.occurredAt)));
      route.observedContribution = decimal(fixed(route.observedContribution ?? "0") + fixed(outcome.contribution));
      route.refused = (route.refused ?? 0) + Number(outcome.status === "refused");
      route.lostToRival = (route.lostToRival ?? 0) + Number(outcome.status === "lost" && !!outcome.competitorId);
    } else route.unresolved!++;
    const day = iso(at).slice(0, 10);
    const cells: [Case[], Case[]] = strata.get(day) ?? [[], []];
    strata.set(day, cells);
    const low = outcome ? fixed(outcome.contribution) : 0n;
    cells[route === fast ? 0 : 1].push({ cap, low, high: outcome ? low : cap });
  }
  for (const r of d.routes) r.medianWaitMs = median(waits.get(r)!);
  // Match by day and sorted quoted value, before looking at which jobs
  // survived. This minimizes total absolute quote differences in 1D. Give
  // the full difference to the competing explanation in either direction.
  let lower = 0n, upper = 0n, bestPair = 0n, composition = 0n;
  const days = new Map<string, { low: bigint; high: bigint }>();
  for (const [day, [a,b]] of strata) {
    if (a.length !== b.length) return conflict("Different arrival counts by day. Check missing intake before measuring a gain.");
    const sorted = (rows: Case[]) => rows.sort((x,y) => x.cap < y.cap ? -1 : x.cap > y.cap ? 1 : 0);
    sorted(a);
    sorted(b);
    const highByQuote = new Map<bigint,bigint>(), lowByQuote = new Map<bigint,bigint>();
    for (const item of a) if ((highByQuote.get(item.cap) ?? -1n) < item.high) highByQuote.set(item.cap, item.high);
    for (const item of b) if ((lowByQuote.get(item.cap) ?? item.cap + 1n) > item.low) lowByQuote.set(item.cap, item.low);
    if (![...highByQuote.keys()].some(q => lowByQuote.has(q)))
      return conflict("No shared quote level on a comparable day. Check eligibility before attempting a trial.");
    const delta = { low: 0n, high: 0n };
    for (const [i,x] of a.entries()) {
      const y = b[i]!;
      const shift = x.cap > y.cap ? x.cap-y.cap : y.cap-x.cap;
      delta.low += x.low - y.high - shift;
      delta.high += x.high - y.low + shift;
      composition += shift;
      // Equal quotes have no intrinsic order. Test every tied pairing
      // without choosing a favorable ordering of outcomes.
      const favorable = highByQuote.get(x.cap)! - lowByQuote.get(y.cap)!;
      if (favorable > bestPair) bestPair = favorable;
    }
    days.set(day, delta);
    lower += delta.low;
    upper += delta.high;
  }
  d.quoteSensitivity = decimal(composition);
  d.lower = decimal(lower);
  d.upper = decimal(upper);
  d.blocks = days.size;
  const last = days.get([...days.keys()].sort().at(-1)!)!;
  // Pick the missing observation with greatest ability to settle the sign,
  // then the largest interval reduction. Point into the authorized register
  // instead of copying a customer or an employee identifier into the answer.
  if (lower <= 0n && upper >= 0n) {
    let best = -1n;
    for (const log of g.arrivals) for (const row of log.rows) {
      const id = String(row.caseId);
      if (final.has(id)) continue;
      const a = intake.get(id)!;
      const cap = fixed(a.maxContribution);
      if (cap === 0n) continue;
      const faster = a.route === fast.route;
      const threshold = faster ? -lower : upper;
      const pivotal = cap > threshold;
      if (d.probe && ((!pivotal && d.probe.above !== null) ||
          (pivotal === (d.probe.above !== null) && cap <= best))) continue;
      best = cap;
      d.probe = { versionId: log.origin.versionId, row: log.positions.get(row)!, route: a.route,
        ceiling: decimal(cap), above: pivotal ? decimal(threshold) : null };
    }
  }
  if (last.low === last.high) d.latestBlock = decimal(last.low);
  if (last.high < 0n && lower - last.low > 0n) {
    d.choice = "protect_access";
    d.reason = "The newest matched day reverses the earlier gain. Preserve the other route and check recent selection and refusals.";
  } else if (upper < 0n) {
    d.choice = "protect_access";
    d.reason = "Even the favorable bound loses contribution across arrivals. Keep the alternative open and investigate omitted demand.";
  } else if (fast.unresolved || slow.unresolved) {
    d.reason = "Some outcomes are unobserved. Trace the missing dispositions before changing service.";
  } else if (composition && lower <= 0n && upper >= 0n) {
    return conflict("The quoted mix could explain the difference. Obtain a matched comparison before changing service.");
  } else if (days.size < 2 || lower <= bestPair || [...days.values()].some(day => day.low <= 0n)) {
    d.reason = "The advantage does not survive a day or single-pair check. Repeat across comparable shifts.";
  } else {
    const crew = (lane: Route) => new Set([...jobs.values()].filter(t => t.route === lane.route).map(t => t.operatorId));
    const a = crew(fast), b = crew(slow);
    const check = d.staffing = staffingCheck(jobs, intake, final, fast.route);
    if (a.has(undefined) || b.has(undefined) || fast.operators < 2 || slow.operators < 2 || check.days < 2) {
      d.reason = "Service speed and staffing may be confounded. Compare the same operators across both routes and verify substitute coverage.";
    } else if (check.operators >= 2 && check.worse && !check.better && !check.tied) {
      d.choice = "protect_access";
      d.reason = "The average gain reverses within every matched operator, day and quote. Preserve both routes and check staff assignment.";
    } else if (check.worse || !check.better) {
      d.reason = "Comparable operators do not show a consistent gain. Check assignment and repeat the comparison before changing service.";
    } else {
      d.choice = "test_faster";
      d.reason = "The matched gain survives losing the best pair. Review a reversible trial with independent intake and refusal monitoring.";
    }
  }
}

export function compareJourneys(sources: ActivitySource[], currency: string | null, previous: Journey[], revision: number) {
  const groups = new Map<string, Group>();
  let remaining = 4096;
  const overflow = { limited: true, journeys: [] as Journey[] };
  if (!currency) return { ...overflow, limited: false };
  for (const source of sources) {
    const raw = records(source.content);
    remaining -= raw.length;
    if (remaining < 0) return overflow;
    const byGroup = new Map<Group, Raw>();
    const kinds = new Set<"logs" | "arrivals" | "outcomes">();
    for (const [offset,row] of raw.entries()) {
      if (!row || typeof row !== "object" || !("process" in row) || !("caseId" in row) || !code.safeParse(row.process).success) continue;
      if ("finishedAt" in row || "startedAt" in row) kinds.add("logs");
      if ("requestedAt" in row || "maxContribution" in row) kinds.add("arrivals");
      if ("occurredAt" in row || "status" in row) kinds.add("outcomes");
      const k = source.companyId + "/" + row.process;
      const group: Group = groups.get(k) ?? { process: String(row.process), companyId: source.companyId,
        logs: [], arrivals: [], outcomes: [], disputed: [] };
      groups.set(k, group);
      const log: Raw = byGroup.get(group) ?? { origin: source.origin, rows: [], positions: new Map() };
      log.positions.set(row, offset + 1);
      log.rows.push(row);
      byGroup.set(group, log);
    }
    const incomplete = [...byGroup.values()].reduce((n,x) => n+x.rows.length, 0) !== raw.length;
    for (const [group, log] of byGroup) {
      if (kinds.size !== 1 || incomplete) group.disputed.push(log);
      else group[[...kinds][0]!].push(log);
    }
  }
  const journeys: Journey[] = [];
  for (const group of groups.values()) {
    if (group.logs.length + group.arrivals.length + group.outcomes.length + group.disputed.length > 32) return overflow;
    if (!group.logs.length) continue;
    const decision = forecast(group, currency, previous, revision);
    if (decision) journeys.push(decision);
    if (journeys.length > 8) return overflow;
  }
  return { limited: false, journeys };
}
