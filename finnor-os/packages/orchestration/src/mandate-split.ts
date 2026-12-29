import { z } from "zod";
import { sha256 } from "../../planning/src/canonical";
import { Instant } from "../../shared-types/src/mandate-v1";
import type { Journey } from "../../shared-types/src/mission-evidence";
import { decimal, fixed } from "./mandate-intake";
import type { Raw } from "./mandate-journeys";

export type SplitSources = { queues: Raw[]; dispatches: Raw[]; returns: Raw[] };
type Lock = { revision: number; committedAt: string | null; dispatch: string | null; result: string | null };
export type SplitContext = {
  workId: string; now: string; until: string; locks: Map<string, Lock>;
  // Supplied only by a worker about to persist a revision. GETs cannot draw.
  draw?: () => boolean;
};
type Split = NonNullable<Journey["split"]>;
type Pairs = NonNullable<Split["plan"]>["pairs"];

const code = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
const key = { process: code, caseId: code };
const money = z.string().regex(/^\d{1,22}(?:\.\d{1,12})?$/);
const Queue = z.object({ ...key, queuedAt: Instant, operatorId: code, currency: code, maxContribution: money }).strict();
const Dispatch = z.object({ ...key, assignedAt: Instant, assignedRoute: code }).strict();
const End = z.object({ ...key, closedAt: Instant, servedRoute: code.nullable(), currency: code, contribution: money,
  status: z.enum(["delivered", "refused", "cancelled", "lost"]), competitorId: code.optional() }).strict();
type Entry = z.infer<typeof Queue> & { row: number };
const versions = (logs: Raw[]) => logs.map(l => l.origin.versionId).sort();
// Persist the rule on the same immutable revision as the assignments.
// A later software change must not silently rescore a different protocol.
const rule = "Keep all original assignments. Allow each missing result from zero to its quote. Use a two-sided randomization test with 0.9% for total contribution and 0.1% for paired signs. Review a trial only on a significant, strictly positive range with a delivery on each assigned route. Preserve access on a significant, strictly negative range. Otherwise hold.";
const time = Date.parse;
const recordedBy = (log: Raw) => Math.min(time(log.origin.asOf), time(log.committedAt!));
const visible = (log: Raw) => Math.max(time(log.origin.knownAt), time(log.origin.asOf), time(log.committedAt!));

function readQueue(q: Raw, g: SplitSources & { arrivals: Raw[] }, d: Journey) {
  const rows = new Map<number,Entry>(), seen = new Set(g.arrivals.flatMap(r => r.rows.map(x => x.caseId)));
  const blocks = new Map<string,Entry[]>();
  for (const raw of q.rows) {
    const item = Queue.safeParse(raw);
    if (!item.success) return;
    const x = { ...item.data, row: q.positions.get(raw)! };
    if (seen.has(x.caseId) || x.currency !== d.currency || fixed(x.maxContribution) <= 0n ||
        time(x.queuedAt) > recordedBy(q) || time(x.queuedAt) <= time(d.lastEvent)) return;
    seen.add(x.caseId);
    rows.set(x.row, x);
    const key = [x.operatorId, fixed(x.maxContribution), time(x.queuedAt)].join("/");
    if (!blocks.has(key)) blocks.set(key, []);
    blocks.get(key)!.push(x);
  }
  if (rows.size < 16 || rows.size > 128 || new Set([...rows.values()].map(x => x.operatorId)).size < 2) return;
  const blocksOfTwo: Pairs = [];
  for (const block of blocks.values()) {
    if (block.length % 2) return;
    block.sort((a,b) => a.caseId < b.caseId ? -1 : 1);
    for (let i=0; i<block.length; i+=2) blocksOfTwo.push([block[i]!.row, block[i+1]!.row]);
  }
  return { rows, blocksOfTwo };
}

// Under the sharp null every subset of pairs is equally likely to
// have its assignments exchanged. A swap of subset S matches or beats
// the observed difference iff sum(d[i] for i in S) <= 0. Hence reducing
// any signed difference can only increase the tail. Use each pair's
// least favorable completion, then round *down* if exact state space
// would exceed the work limit. No floating-point sums or random draws.
function subsetCount(differences: bigint[]) {
  const magnitude = (x: bigint) => x < 0n ? -x : x;
  const gcd = (a: bigint, b: bigint) => {
    while (b) [a,b] = [b, a%b];
    return a;
  };
  const divisor = differences.reduce((a,b) => gcd(a,magnitude(b)),0n) || 1n;
  const span = differences.reduce((a,b) => a+magnitude(b),0n);
  const unit = span <= 4096n*divisor ? divisor : (span+4095n)/4096n;
  const weights = differences.map(x => Number(x < 0n ? -((-x+unit-1n)/unit) : x/unit));
  // Complement the negative subset coordinates. All weights are now
  // nonnegative, so sums above the budget can be discarded immediately.
  const budget = weights.reduce((n,w) => w < 0 ? n-w : n, 0);
  const counts = Array<bigint>(budget+1).fill(0n);
  counts[0] = 1n;
  for (const w of weights.map(Math.abs)) {
    for (let i=budget; i>=w; i--) counts[i] = counts[i]! + counts[i-w]!;
  }
  return counts.reduce((n,c) => n+c,0n);
}

// Preallocate 0.9% to total contribution and 0.1% to paired signs. The
// latter resists a single high-ceiling missing receipt. Bonferroni controls
// both tests together without assuming independence. The denominator is
// shared because the sign DP also counts swaps of tied pairs.
export function pairedTail(differences: bigint[]) {
  const money = subsetCount(differences);
  const signs = subsetCount(differences.map(x => x < 0n ? -1n : x > 0n ? 1n : 0n));
  const total = 9n * (1n << BigInt(differences.length));
  const adjusted = 20n * (money < signs*9n ? money : signs*9n);
  const p = adjusted < total ? adjusted : total;
  const bound = (p*1000000n + total-1n)/total;
  return { passes: p*100n <= total, display: bound === 1000000n ? "1.000000" : "0."+String(bound).padStart(6,"0") };
}

function score(d: Journey, rows: Map<number,Entry>, pairs: Pairs, dispatch: Raw, receipt: Raw) {
  const byId = new Map([...rows.values()].map(r => [r.caseId, r]));
  const ends = new Map<string,z.infer<typeof End>>();
  for (const raw of receipt.rows) {
    const row = End.safeParse(raw);
    if (!row.success) return;
    const x = row.data, a = byId.get(x.caseId);
    if (!a || ends.has(x.caseId) || x.currency !== d.currency ||
        time(x.closedAt) <= visible(dispatch) || time(x.closedAt) > recordedBy(receipt) ||
        fixed(x.contribution) > fixed(a.maxContribution) || (x.status !== "delivered" && fixed(x.contribution) !== 0n) ||
        (x.status === "delivered" && x.servedRoute === null) ||
        (x.servedRoute !== null && !d.routes.some(r => r.route === x.servedRoute))) return;
    ends.set(x.caseId,x);
  }
  const refused: [number,number] = [0,0], lostToRival: [number,number] = [0,0];
  let missing = 0, crossovers = 0;
  const delivered = [false,false];
  // Analyze original allocations even when the eventual serving route
  // changed or no work was ever started. Dropping either reopens selection.
  const bounds = (row: number, lane: 0 | 1) => {
    const a = rows.get(row)!;
    const end = ends.get(a.caseId);
    if (!end) {
      missing++;
      return { low: 0n, high: fixed(a.maxContribution) };
    }
    if (end.servedRoute !== null && end.servedRoute !== d.routes[lane].route) crossovers++;
    if (end.status === "delivered" && end.servedRoute === d.routes[lane].route) delivered[lane] = true;
    if (end.status === "refused") refused[lane]++;
    if (end.status === "lost" && end.competitorId) lostToRival[lane]++;
    return { low: fixed(end.contribution), high: fixed(end.contribution) };
  };
  let better = 0, worse = 0, ties = 0, uncertain = 0, low = 0n, high = 0n;
  const positive: bigint[] = [], negative: bigint[] = [];
  for (const [fast,other] of pairs) {
    const a = bounds(fast,0), b = bounds(other,1);
    const l = a.low-b.high, h = a.high-b.low;
    positive.push(l);
    negative.push(-h);
    low += l;
    high += h;
    if (l > 0n) better++;
    else if (h < 0n) worse++;
    else if (h === l) ties++;
    else uncertain++;
  }
  const test = high < 0n ? pairedTail(negative) : low > 0n ? pairedTail(positive) : { passes: false, display: "1.000000" };
  d.split!.result = { lower: decimal(low), upper: decimal(high), missing, crossovers,
    better, worse, ties, uncertain, refused, lostToRival, randomizationBound: test.display };
  if (test.passes && high < 0n) {
    d.choice = "protect_access";
    d.reason = "The preassigned faster queue lost contribution even allowing for every missing outcome. Preserve the other route.";
  } else if (low > 0n && !delivered.every(Boolean)) {
    d.reason = "No delivered example on at least one assigned route. Verify actual service before expanding the comparison.";
  } else if (test.passes && low > 0n) {
    d.choice = "test_faster";
    d.reason = "The preassigned faster queue gained contribution even allowing for every missing outcome. Review only a reversible trial.";
  } else {
    d.reason = "The contribution range or paired randomization test leaves the decision unresolved. Keep the current route available.";
  }
}

export function compareSplit(d: Journey, g: SplitSources & { arrivals: Raw[] }, previous: Journey,
  revision: number, context: SplitContext | undefined, uneven: boolean) {
  const lock = context?.locks.get(d.companyId + "/" + d.process);
  if (!g.queues.length && !g.dispatches.length && !g.returns.length && !lock) return;
  const split: Split = { queues: versions(g.queues), dispatches: versions(g.dispatches), returns: versions(g.returns) };
  d.split = split;
  // Never use a pilot to erase a current adverse regime, disputed intake
  // or missing historical ticket outcomes.
  if (!uneven && d.choice !== "test_faster") return;
  d.choice = "measure";
  d.reason = "Require one current intake roster, a committed blind split and separate dispatch and outcome records.";
  const [q] = g.queues, [dispatch] = g.dispatches, [receipt] = g.returns;
  const logs = [...g.queues,...g.dispatches,...g.returns];
  if (!context || !q || g.queues.length !== 1 || g.dispatches.length > 1 || g.returns.length > 1 ||
      new Set(logs.map(x => x.origin.sourceId)).size !== logs.length ||
      logs.some(l => l.versionNumber !== 1 || !l.committedAt || l.origin.derivedFrom.length ||
        !(visible(l) <= time(context.now)) || (l.origin.expiresAt && time(l.origin.expiresAt) <= time(context.now)))) return;
  const queue = readQueue(q,g,d);
  if (!queue) {
    d.reason = "Use 8 to 64 complete pairs of new arrivals with the same operator, queue time and quote, covering at least two operators.";
    return;
  }
  const basis = sha256({ work: context.workId, forecast: d.forecast.basis, intake: d.registers,
    outcomes: d.outcomes, controls: d.controls ?? [], roster: q.origin.versionId, content: q.origin.contentHash }).slice(7);
  const plan = previous.split?.plan;
  if (!lock) {
    if (plan || dispatch || receipt || !context.draw || time(context.now) >= time(context.until)) return;
    const draw = context.draw;
    const pairs = queue.blocksOfTwo.map(([x,y]): [number,number] => draw() ? [x,y] : [y,x]);
    const until = q.origin.expiresAt && time(q.origin.expiresAt) < time(context.until) ? q.origin.expiresAt : context.until;
    split.plan = { basis, pairs, revision: revision+1, until, rule };
    d.reason = "Record this assignment before inspecting dispatch or outcomes. No service change is authorized.";
    return;
  }
  // A supersession or a lost source cannot buy a second draw. Never
  // substitute another receipt after inspecting an unfavorable result.
  if (!plan || plan.rule !== rule || lock.revision !== plan.revision || plan.revision > revision || basis !== plan.basis ||
      !lock.committedAt || time(lock.committedAt) < visible(q) || time(lock.committedAt) > time(context.now) ||
      time(context.now) >= Math.min(time(context.until), time(plan.until)) ||
      (lock.dispatch && lock.dispatch !== dispatch?.origin.versionId) ||
      (lock.result && lock.result !== receipt?.origin.versionId)) return;
  if (plan.pairs.length !== queue.blocksOfTwo.length || plan.pairs.some(([a,b],i) => {
    const [x,y] = queue.blocksOfTwo[i]!;
    return !((a === x && b === y) || (a === y && b === x));
  })) return;
  split.plan = time(context.until) < time(plan.until) ? { ...plan, until: context.until } : plan;
  split.lockedAt = lock.committedAt;
  if (!dispatch) return;
  const expected = new Map<string,string>();
  for (const [fast,other] of plan.pairs) {
    expected.set(queue.rows.get(fast)!.caseId,d.forecast.faster);
    expected.set(queue.rows.get(other)!.caseId,d.forecast.alternative);
  }
  d.reason = "Reconcile the dispatch with the committed allocation and verify event order before relying on the split.";
  for (const raw of dispatch.rows) {
    const row = Dispatch.safeParse(raw);
    if (!row.success || time(row.data.assignedAt) <= time(lock.committedAt) ||
        time(row.data.assignedAt) > recordedBy(dispatch) ||
        expected.get(row.data.caseId) !== row.data.assignedRoute) return;
    expected.delete(row.data.caseId);
  }
  if (expected.size) return;
  d.reason = "Check the independent closing record for every assigned request, including refusals and losses to competitors.";
  if (receipt) score(d, queue.rows, plan.pairs, dispatch, receipt);
}
