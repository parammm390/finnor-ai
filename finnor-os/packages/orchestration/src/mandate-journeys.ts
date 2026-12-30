import { z } from "zod";
import { prospective, type Registration } from "./centropy-world/prospective";
import { capacityReview, constraintKind, technologyReview } from "./centropy-world/constraints";
import { checkRoute, holdoutPlan } from "./centropy-world/route-check";
import { observationRows } from "./centropy-world/exports";
import { isStatement, reviewStatement, type Review } from "./centropy-world/statement";
import { relatedSources } from "./centropy-world/custody";
import { auxiliary, checkPerimeter, type InspectionCost, type Table } from "./mandate-perimeter";
import { sha256 } from "../../planning/src/canonical";
import { Instant } from "../../shared-types/src/mandate-v1";
import type { Journey, Origin } from "../../shared-types/src/mission-evidence";
import { compareSplit, type SplitContext, type SplitSources } from "./mandate-split";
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
const Control = z.object({ process: code, intakeDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  caseIds: z.array(code).min(1).max(4096), totalContribution: money, currency }).strict();
type Ticket = z.infer<typeof Ticket>;
type Arrival = z.infer<typeof Arrival>;
type Outcome = z.infer<typeof Outcome>;
type Route = Journey["routes"][number];
export type ActivitySource = { workBound?: boolean; families?: string[]; committedAt?: string; versionNumber?: number; origin: Origin; companyId: string; content: string };
export type Raw = Pick<ActivitySource, "committedAt" | "versionNumber"> & { origin: Origin; rows: Record<string, unknown>[]; positions: Map<object, number> };
// An earlier admission is a coverage requirement, never a usable outcome.
// These internal guards are not serialized with a new decision.
export type IntakeGuard = { sources: string[]; minimum: Map<string, number>; roster?: string; checkpoint?: boolean; assignment?: boolean; service?: boolean; admissions?: Journey["admissions"] };
type Inspection = SplitContext & { registrations?: Map<string,Registration>; target?: string | null; periodEnd?: string | null; reviews?: Review[]; inspect?: (journey: Journey) => InspectionCost | undefined; intake?: Map<string, IntakeGuard> };
type Group = SplitSources & { companyId: string; process: string; policies: Raw[]; logs: Raw[]; capacity: Raw[]; technology: Raw[]; statements: Raw[]; arrivals: Raw[]; outcomes: Raw[]; controls: Raw[]; disputed: Raw[] };
const iso = (ms: number) => new Date(ms).toISOString();
const versions = (logs: Raw[]) => [...new Set(logs.map(x => x.origin.versionId))].sort();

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
function forecast(g: Group, currency: string, previous: Journey[], revision: number, context?: Inspection) {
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
      selection: "If staff sort requests before service, the gain should vanish or reverse on a blind split. Retain refusals and losses to rivals. Preserve the alternative if contribution falls.",
      check: "Join every request to its disposition. For gaps, check an independent whole-day total with the same intake IDs. For uneven staffing, compare a precommitted split within operator and quote before selection. " + holdoutPlan },
    choice: "measure", reason: "Check the intake register and a separate record of final outcomes before changing service.",
    identification: "observational", scope: "current_owner_work_only", blocks: 0, lower: null, upper: null, latestBlock: null,
  };
  if (fast.medianServiceMs === slow.medianServiceMs || Math.min(fast.tickets, slow.tickets) < 2) {
    decision.reason = "Too few distinct tickets or no separation in median service time.";
  } else if (locked) {
    const uneven = reconcile(decision, g, jobs, locked, context?.intake?.get(g.companyId + "/" + g.process), context?.reviews);
    compareSplit(decision, g, locked, revision, context, uneven === true);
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
  const allocation = new Map<string, bigint[]>();
  const byShift = new Map<string, [bigint,bigint]>();
  let uneven = false;
  for (const [key, { worker, day, n, sum }] of cells) {
    const shift = day+"/"+worker;
    const loads = byShift.get(shift) ?? [0n,0n];
    byShift.set(shift, [loads[0]+n[0]!, loads[1]+n[1]!]);
    // Price support can differ by one quote even on an evenly staffed
    // shift. Test the within-quote ratio only for matched operators.
    if (!n[0] || !n[1]) continue;
    const stratum = day + key.slice(key.lastIndexOf("/"));
    const other = allocation.get(stratum);
    if (other && other[0]! * n[1]! !== other[1]! * n[0]!) uneven = true;
    allocation.set(stratum, n);
    const sign = sum[0]! * n[1] - sum[1]! * n[0];
    if (sign > 0n) better++;
    else if (sign < 0n) worse++;
    else tied++;
    workers.add(worker);
    days.add(day);
  }
  for (const [shift,n] of byShift) {
    if (!n[0] || !n[1]) continue;
    const day = shift.slice(0,10);
    const other = allocation.get(day);
    if (other && other[0]! * n[1] !== other[1]! * n[0]) uneven = true;
    allocation.set(day,n);
  }
  // A worker seen on only one route offers no within-shift comparison.
  // Stress that worker's contribution over the entire quoted range.
  // Missing tickets stay in the intake totals without an invented operator.
  const shared = new Set<string>();
  let unmatched = 0n;
  for (const [id, t] of jobs) {
    if (!t.operatorId) continue;
    const a = intake.get(id)!;
    const counts = byShift.get(iso(Date.parse(a.requestedAt)).slice(0,10) + "/" + t.operatorId)!;
    if (counts[0] && counts[1]) {
      // Staff coverage is by shift. A different quote does not turn
      // one operator into two people. Quote differences are charged
      // separately in the contribution interval.
      shared.add(t.operatorId);
      continue;
    }
    const value = fixed(final.get(id)!.contribution);
    unmatched += t.route === faster ? value : fixed(a.maxContribution) - value;
  }
  return { uneven, unmatched, shared: shared.size, check: { operators: workers.size, days: days.size, better, worse, tied } };
}

// Bind identifiers to lanes within each independent register. A corrected
// receipt may change value, and a register may reorder or grow. When it grows,
// require proof of the previous set as a whole, in file order or event time.
// Interleaved backfills without that proof need reconciliation.
function membership(logs: Raw[], intake: Map<string, Arrival>, required: Journey["admissions"]) {
  const sources = new Map<string, Set<string>>();
  for (const log of logs) {
    const ids = sources.get(log.origin.sourceId) ?? new Set<string>();
    for (const row of log.rows) ids.add(row.caseId as string);
    sources.set(log.origin.sourceId, ids);
  }
  const digest = (ids: string[]) => sha256([...ids].sort().map(id => [id, intake.get(id)!.route])).slice(7);
  for (const old of required ?? []) {
    const ids = [...sources.get(old.sourceId) ?? []];
    if (ids.length < old.size) return;
    if (digest(ids.slice(0,old.size)) === old.digest) continue;
    if (ids.length === old.size) return;
    const time = (id: string) => Date.parse(intake.get(id)!.requestedAt);
    ids.sort((a,b) => time(a) - time(b) || (a < b ? -1 : a > b ? 1 : 0));
    if (digest(ids.slice(0,old.size)) !== old.digest) return;
  }
  return [...sources.keys()].sort().map(sourceId => {
    const ids = sources.get(sourceId)!;
    return { sourceId, size: ids.size, digest: digest([...ids]) };
  });
}

function reconcile(d: Journey, g: Group, jobs: Map<string, Ticket>, previous: Journey, guard?: IntakeGuard, reviews?: Review[]) {
  d.registers = versions(g.arrivals);
  d.outcomes = versions(g.outcomes);
  if (g.controls.length) d.controls = versions(g.controls);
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
  // Losing both an intake and its closing tape can leave a perfect
  // but selected join. Do not price that subset. A new authorized
  // version of the same register can restore coverage.
  // With no readable register there is no denominator. Use the same
  // wording and null counts whether a prior register existed or not.
  if (!intake.size) return;
  const counts = new Map<string,number>();
  for (const row of intake.values()) counts.set(row.route, (counts.get(row.route) ?? 0) + 1);
  const present = new Set(g.arrivals.map(a => a.origin.sourceId));
  const admissions = membership(g.arrivals, intake, guard?.admissions ?? previous.admissions);
  if (!admissions || previous.routes.some(r => (r.arrivals ?? 0) > (counts.get(r.route) ?? 0)) ||
      guard?.sources.some(id => !present.has(id)) ||
      (guard && [...guard.minimum].some(([route,n]) => n > (counts.get(route) ?? 0)))) {
    d.reason = "Reconcile the original intake population on both routes before relying on the available records.";
    return;
  }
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

  // A daily closing tape can constrain absent outcomes without disclosing
  // which request succeeded. Demand the entire intake set, not just a count.
  const members = new Map<string, Set<string>>();
  const closed = new Map<string, bigint>();
  for (const [id,a] of intake) {
    const day = iso(Date.parse(a.requestedAt)).slice(0,10);
    if (!members.has(day)) members.set(day, new Set());
    members.get(day)!.add(id);
  }
  for (const log of g.controls) for (const raw of log.rows) {
    const row = Control.safeParse(raw);
    if (!row.success || row.data.currency !== d.currency)
      return conflict("Check the daily control, original intake keys and reporting currency.");
    const { intakeDay, caseIds, totalContribution } = row.data;
    const ids = members.get(intakeDay), at = Date.parse(log.origin.asOf);
    const total = fixed(totalContribution);
    if (!ids || ids.size !== caseIds.length || new Set(caseIds).size !== ids.size ||
        Date.parse(intakeDay + "T00:00:00Z") + 86400000 > at ||
        caseIds.some(id => !ids.has(id) || Date.parse(final.get(id)?.occurredAt ?? jobs.get(id)?.finishedAt ?? intake.get(id)!.requestedAt) > at) ||
        (closed.has(intakeDay) && closed.get(intakeDay) !== total))
      return conflict("The control must close the same complete day and agree with every other control.");
    closed.set(intakeDay, total);
  }

  d.admissions = admissions;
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
  let unresolvedSplit = false;
  const days = new Map<string, { low: bigint; high: bigint }>();
  const remaining = new Map<string, { floor: bigint; ceiling: bigint; scale: bigint }>();
  for (const [day, [a,b]] of strata) {
    if (a.length !== b.length) return conflict("Different arrival counts by day. Check missing intake before measuring a gain.");
    const sorted = (rows: Case[]) => rows.sort((x,y) => x.cap < y.cap ? -1 : x.cap > y.cap ? 1 : 0);
    sorted(a);
    sorted(b);
    const sum = (items: Case[], key: "low" | "high") => items.reduce((n,r) => n+r[key], 0n);
    const knownA = sum(a,"low"), knownB = sum(b,"low");
    const missingA = sum(a,"high")-knownA, missingB = sum(b,"high")-knownB;
    let floorA = 0n, ceilingA = missingA, floorB = 0n, ceilingB = missingB;
    const control = closed.get(day);
    if (control !== undefined) {
      // If the residual is R, unknown fast value X obeys X+Y=R.
      // The sharp contribution range comes from both lane ceilings.
      const residual = control-knownA-knownB;
      if (residual < 0n || residual > missingA+missingB)
        return conflict("The total falls outside the recorded outcomes and remaining quotes.");
      floorA = residual > missingB ? residual-missingB : 0n;
      ceilingA = residual < missingA ? residual : missingA;
      floorB = residual-ceilingA;
      ceilingB = residual-floorA;
      // Tighten the single-pair stress too. Never attribute residuals
      // to individuals in the observed dispositions or staffing check.
      for (const item of a) if (item.high > item.low && item.high > ceilingA) item.high = ceilingA;
      for (const item of b) if (item.high > item.low && floorB > missingB-item.high) item.low = floorB-(missingB-item.high);
    }
    if (floorA !== ceilingA || floorB !== ceilingB) {
      unresolvedSplit = true;
      // A receipt on a balanced day displaces the same amount from
      // the other route. A day without a closing total moves only once.
      const scale = control === undefined ? 1n : 2n;
      if (floorA !== ceilingA) remaining.set(day + "/" + fast.route, { floor: floorA, ceiling: ceilingA, scale });
      if (floorB !== ceilingB) remaining.set(day + "/" + slow.route, { floor: floorB, ceiling: ceilingB, scale });
    }
    const highByQuote = new Map<bigint,bigint>(), lowByQuote = new Map<bigint,bigint>();
    for (const item of a) if ((highByQuote.get(item.cap) ?? -1n) < item.high) highByQuote.set(item.cap, item.high);
    for (const item of b) if ((lowByQuote.get(item.cap) ?? item.cap + 1n) > item.low) lowByQuote.set(item.cap, item.low);
    if (![...highByQuote.keys()].some(q => lowByQuote.has(q)))
      return conflict("No shared quote level on a comparable day. Check eligibility before attempting a trial.");
    const delta = { low: knownA-knownB+floorA-ceilingB, high: knownA-knownB+ceilingA-floorB };
    for (const [i,x] of a.entries()) {
      const y = b[i]!;
      const shift = x.cap > y.cap ? x.cap-y.cap : y.cap-x.cap;
      delta.low -= shift;
      delta.high += shift;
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
  if (reviews) {
    const check = checkRoute(d,intake,final,g.logs);
    if (check) reviews.push(check);
  }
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
      const range = remaining.get(iso(Date.parse(a.requestedAt)).slice(0,10) + "/" + a.route);
      if (!range) continue;
      // A strict threshold on the fixed-point grid. Only value above
      // the already guaranteed lane floor tightens the adverse bound.
      const threshold = range.floor + (a.route === fast.route ? -lower : upper) / range.scale;
      const max = cap < range.ceiling ? cap : range.ceiling;
      const pivotal = max > threshold;
      const span = range.ceiling - range.floor;
      const impact = (cap < span ? cap : span) * range.scale;
      if (d.probe && ((!pivotal && d.probe.above !== null) ||
          (pivotal === (d.probe.above !== null) && impact <= best))) continue;
      best = impact;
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
  } else if (unresolvedSplit || [...jobs.keys()].some(id => !final.has(id))) {
    d.reason = "Trace missing dispositions or reconcile an independent daily total. Staff comparisons still need each ticket outcome.";
  } else if (composition && lower <= 0n && upper >= 0n) {
    return conflict("The quoted mix could explain the difference. Obtain a matched comparison before changing service.");
  } else if (days.size < 2 || lower <= bestPair || [...days.values()].some(day => day.low <= 0n)) {
    d.reason = "The advantage does not survive a day or single-pair check. Repeat across comparable shifts.";
  } else {
    const crew = (lane: Route) => new Set([...jobs.values()].filter(t => t.route === lane.route).map(t => t.operatorId));
    const a = crew(fast), b = crew(slow);
    const { check, uneven, unmatched, shared } = staffingCheck(jobs, intake, final, fast.route);
    d.staffing = check;
    if (a.has(undefined) || b.has(undefined) || fast.operators < 2 || slow.operators < 2 || check.days < 2) {
      d.reason = "Service speed and staffing may be confounded. Compare the same operators across both routes and verify substitute coverage.";
    } else if (check.operators >= 2 && check.worse && !check.better && !check.tied) {
      d.choice = "protect_access";
      d.reason = "The average gain reverses within every matched operator, day and quote. Preserve both routes and check staff assignment.";
    } else if (shared < 2 || lower <= unmatched) {
      d.reason = "The same staff do not cover enough of both routes to rule out assignment bias. Seek a blind split across at least two operators before changing service.";
      return true;
    } else if (check.worse || !check.better) {
      d.reason = "Comparable operators do not show a consistent gain. Check assignment and repeat the comparison before changing service.";
    } else if (uneven) {
      d.reason = "Staff took different shares of comparable queues. To check selection, use a lawful blind split of 8 to 64 pairs matched on queue time, operator and quote, with at least two operators. Keep every refusal.";
      return true;
    } else {
      d.choice = "test_faster";
      d.reason = fast.unresolved || slow.unresolved
        ? "The daily controls settle the route totals. Individual outcomes remain unknown. Limit the review to a reversible trial."
        : "The matched gain survives losing the best pair. Review a reversible trial with independent intake and refusal monitoring.";
    }
  }
}

export function compareJourneys(sources: ActivitySource[], currency: string | null, previous: Journey[], revision: number,
  context?: Inspection) {
  const groups = new Map<string, Group>();
  const books = new Map<string,Table[]>();
  let remaining = 4096;
  const overflow = { limited: true, journeys: [] as Journey[] };
  if (!currency) return { ...overflow, limited: false };
  const visible = sources.filter(s => !s.origin.derivedFrom.length && (!context ||
    (Date.parse(s.origin.asOf) <= Date.parse(context.now) && Date.parse(s.origin.knownAt) <= Date.parse(context.now) &&
     (!s.committedAt || Date.parse(s.committedAt) <= Date.parse(context.now)) &&
     (!s.origin.expiresAt || Date.parse(s.origin.expiresAt) > Date.parse(context.now)))));
  const family = relatedSources(visible);
  for (const source of visible) {
    const raw = observationRows(source.content);
    if (!raw) return overflow;
    remaining -= raw.length;
    if (remaining < 0) return overflow;
    const byGroup = new Map<Group, Raw>();
    const kinds = new Set<"policies" | "logs" | "capacity" | "technology" | "statements" | "arrivals" | "outcomes" | "controls" | keyof SplitSources>();
    for (const [offset,row] of raw.entries()) {
      if (!row || typeof row !== "object" || !("process" in row) || !code.safeParse(row.process).success) continue;
      const kind = constraintKind(row);
      if ("policyAt" in row) kinds.add("policies");
      else if (kind) kinds.add(kind);
      else if (!("caseId" in row || "intakeDay" in row)) continue;
      if (isStatement(row)) kinds.add("statements");
      if ("queuedAt" in row) kinds.add("queues");
      if ("assignedAt" in row) kinds.add("dispatches");
      if ("closedAt" in row && !isStatement(row)) kinds.add("returns");
      if ("intakeDay" in row) kinds.add("controls");
      if ("finishedAt" in row || "startedAt" in row) kinds.add("logs");
      if ("requestedAt" in row || ("maxContribution" in row && !("queuedAt" in row))) kinds.add("arrivals");
      if ("occurredAt" in row || ("status" in row && !("closedAt" in row))) kinds.add("outcomes");
      const k = source.companyId + "/" + row.process;
      const group: Group = groups.get(k) ?? { process: String(row.process), companyId: source.companyId,
        policies: [], logs: [], capacity: [], technology: [], statements: [], arrivals: [], outcomes: [], controls: [], disputed: [], queues: [], dispatches: [], returns: [] };
      groups.set(k, group);
      const log: Raw = byGroup.get(group) ?? { origin: source.origin, rows: [], positions: new Map(),
        committedAt: source.committedAt, versionNumber: source.versionNumber };
      log.positions.set(row, offset + 1);
      log.rows.push(row);
      byGroup.set(group, log);
    }
    if (!byGroup.size) {
      const table = auxiliary(source,raw);
      if (table) books.set(source.companyId,[...books.get(source.companyId) ?? [],table]);
    }
    const incomplete = [...byGroup.values()].reduce((n,x) => n+x.rows.length, 0) !== raw.length;
    for (const [group, log] of byGroup) {
      if (kinds.size !== 1 || incomplete) group.disputed.push(log);
      else group[[...kinds][0]!].push(log);
    }
  }
  const journeys: Journey[] = [];
  for (const group of groups.values()) {
    if (group.policies.length + group.capacity.length + group.technology.length + group.logs.length + group.statements.length + group.arrivals.length + group.outcomes.length + group.controls.length +
        group.disputed.length + group.queues.length + group.dispatches.length + group.returns.length > 32) return overflow;
    const terms = { target: context?.target ?? null, periodEnd: context?.periodEnd ?? null,
      now: Date.parse(context?.now ?? ""), currency };
    const capacity = group.capacity.length ? capacityReview(group.capacity,terms,family) : undefined;
    if (capacity) context?.reviews?.push(capacity);
    if (group.technology.length) context?.reviews?.push(technologyReview(group.technology,terms,family));
    if (group.policies.length) {
      context?.reviews?.push(prospective(group,currency,family,context.registrations ?? new Map(),(requests,results)=>{
        const arrivals = index<Arrival>(requests,Arrival,(r,at)=>r.currency===currency && Date.parse(r.requestedAt)<=at);
        const outcomes = index<Outcome>(results,Outcome,(r,at)=>r.currency===currency && Date.parse(r.occurredAt)<=at &&
          (r.status==="delivered" || fixed(r.contribution)===0n));
        if (arrivals && outcomes) return {arrivals,outcomes};
      }));
    }
    if (!group.logs.length && !group.statements.length) continue;
    // A different filename, affiliate or secondary export of the same
    // record does not make a separate register or closing witness.
    const roles = new Map<string, Raw[]>();
    for (const logs of [group.logs, group.arrivals, group.outcomes, group.controls,
      group.queues, group.dispatches, group.returns]) {
      for (const log of logs) {
        const key = family(log.origin), prior = roles.get(key);
        if (prior && prior !== logs) group.disputed.push(log);
        roles.set(key, logs);
      }
    }
    if (capacity?.disputed) group.disputed.push(...group.capacity);
    const forecasts: Review[] = [];
    const decision = forecast(group, currency, previous, revision, context && { ...context, reviews: forecasts });
    // Freeze a two-route forecast before using the closing tape. A single
    // route still needs a two-way check of the independent populations.
    if (!decision || previous.some(j => j.forecast.basis === decision.forecast.basis && j.forecast.revision <= revision)) {
      const review = reviewStatement(group, currency, family);
      if (review) {
        context?.reviews?.push(review);
        if (decision && review.disputed) {
          decision.disputed = review.versions;
          decision.choice = "recheck";
          decision.reason = "Reconcile unmatched jobs, invoices and independent statements before comparing service.";
          decision.lower = decision.upper = decision.latestBlock = null;
          delete decision.split;
          delete decision.probe;
        }
      }
    }
    if (decision) {
      if (capacity?.disputed && decision.choice === "recheck")
        decision.reason = "Check the independent count and capacity calibration before changing the route.";
      const last = previous.find(j => j.forecast.basis === decision.forecast.basis);
      const independent = (books.get(group.companyId) ?? []).map(b => ({
        ...b, family:family(b.origin), dependent:roles.has(family(b.origin)),
      }));
      checkPerimeter(decision,group.arrivals,group.outcomes,independent,last,revision,
        context?.intake?.get(group.companyId + "/" + group.process),context?.inspect);
      if (!decision.perimeter && !decision.split && !decision.disputed && decision.choice !== "recheck")
        context?.reviews?.push(...forecasts);
      journeys.push(decision);
    }
    if (journeys.length > 8) return overflow;
  }
  return { limited: false, journeys };
}
