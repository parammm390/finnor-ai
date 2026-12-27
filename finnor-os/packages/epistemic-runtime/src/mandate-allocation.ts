import { isDeepStrictEqual } from 'node:util';
import { immutableControl } from './control-contracts';
import { ExperimentRational } from './experiment-numerics';
import { z } from 'zod';
import type { SelectionBasis, SelectionGrant, SelectionJob, SelectionSnapshot, SelectionSlot, SelectionPlan, SelectionV1 } from '../../shared-types/src/selection-v1';
import { AllocationContractError, parseAllocationResource, sameAllocationRef, S5_VERSION } from './allocation-contracts';
import { allocationSchedule, verifyCanonicalResourceSchedules } from './allocation-resource-check';
import { epistemicHash } from './source-precedence';

const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9:_-]+$/);
const uuid = z.string().uuid(), digest = z.string().regex(/^[a-f0-9]{64}$/);
const time = z.string().datetime({ offset: true });
const period = z.number().int().min(0).max(24);
const money = z.string().regex(/^(0|[1-9]\d{0,29})$/);
const signed = z.string().regex(/^(0|-?[1-9]\d{0,29})$/);
const grant = z.object({
  ref: id, status: z.enum(['ACCEPTED', 'OFFERED', 'REVOKED']), observedAt: time, validUntil: time,
}).strict();

const basisSchema: z.ZodType<SelectionBasis> = z.object({
  schema: z.literal('finnor.selection-basis.v1'), purpose: z.literal('PORTFOLIO_PLANNING'),
  tenantId: uuid, principalId: uuid, workId: uuid, inputId: uuid, loopId: uuid, revision: z.number().int().positive(),
  mandateDigest: digest, cutDigest: digest, setDigest: digest, snapshotDigest: digest,
  knowledgeAt: time, expiresAt: time, rightsRef: id, coverage: z.enum(['COMPLETE', 'SUBSET']),
  resourceId: id, horizon: z.object({
    startAt: time, periodMs: z.number().int().positive().max(31536000000), periods: z.number().int().min(1).max(6),
  }).strict(),
  ordinaryPeriods: period, extension: grant.nullable(),
  entities: z.array(z.object({ entityId: uuid, grant }).strict()).min(1).max(6),
  currency: z.literal('USD'), scale: z.literal(2), fundsMinor: money,
  blockedMinor: money.optional(), targetMinor: money.optional(), search: z.enum(['RANKED', 'ENUMERATE']).optional(),
  reservesMinor: money, floorMinor: money,
  worlds: z.array(id).min(1).max(16),
  charges: z.array(z.object({ id, members: z.array(id).min(1).max(64), costMinor: money }).strict()).max(16),
  jobs: z.array(z.object({
    origin: id, revision: z.number().int().positive(), entityId: uuid, ownerId: uuid, observedAt: time, expiresAt: time,
    review: z.enum(['ELIGIBLE', 'EVIDENCE_ONLY', 'NOT_AUTHORIZED']), duration: z.number().int().min(1).max(6),
    ownerCalendar: z.array(z.boolean()).min(1).max(6).optional(),
    requiredSigners: z.array(z.object({ principalId: uuid, grant }).strict()).max(16).optional(),
    earliest: period, verifyPeriods: period, due: period,
    amendment: grant.extend({ due: period }).nullable(), mandatory: z.boolean(), fixedStart: period.nullable(),
    reservationId: id.nullable(), requires: z.array(id).max(64), overlap: z.array(id).max(16),
    valueMinor: z.array(signed).min(1).max(16).nullable(), variableMinor: money, capitalMinor: money,
    additionalCostMinor: z.array(money).min(1).max(16).optional(),
  }).strict()).max(64),
  budget: z.object({ maxSubsets: z.number().int().min(0).max(64), milliseconds: z.number().int().min(1).max(5000) }).strict(),
}).strict();

function requireInput(ok: unknown, why: string): asserts ok {
  if (!ok) throw new AllocationContractError('INVALID_REQUEST', why);
}
function current(ok: unknown): asserts ok {
  if (!ok) throw new AllocationContractError('STALE_INPUT', 'Selection sources are unavailable or stale');
}

const requiredJob = (j: SelectionJob) => j.mandatory || j.fixedStart !== null;
const unique = (v: string[]) => new Set(v).size === v.length;
type ReviewedSelection = ReturnType<typeof prepareMandateAllocation>;

/** Strictly one indivisible crew, one shared time basis, no capacity inferred
 * from an opportunity. Trust in the issuer comes from the S5 transaction.
 * This decoder also runs on replay, independently of candidate generation. */
function prepareMandateAllocation(input: SelectionBasis, snapshot: SelectionSnapshot, now: number) {
  const b = basisSchema.parse(input);
  const asOf = Date.parse(b.knowledgeAt), until = Date.parse(b.expiresAt);
  current(asOf <= now && now < until);
  const { resources, outstanding, snapshotDigest } = snapshot;
  current(snapshotDigest === b.snapshotDigest && epistemicHash({ resources, outstanding }) === snapshotDigest);
  requireInput(resources.length === 1, 'A complete single-crew registry is required');
  const crew = resources[0]!;
  const { ref, revision, priorRef, ...body } = crew;
  parseAllocationResource(body);
  const h = b.horizon.periods;
  const startAt = Date.parse(b.horizon.startAt), step = b.horizon.periodMs;
  const currentPeriod = Math.max(0, Math.floor((asOf - startAt) / step));
  const expiresAt = new Date(Math.min(until, startAt + (currentPeriod + 1) * step)).toISOString();
  current(currentPeriod < h && now < Date.parse(expiresAt));
  current(crew.tenantId === b.tenantId && crew.resourceId === b.resourceId && crew.rightsRef === b.rightsRef &&
    Number.isSafeInteger(revision) && revision > 0 && ref.owner === 'S5' && ref.version === S5_VERSION &&
    ref.contentDigest === epistemicHash({ ...body, revision, priorRef }) &&
    ref.id === 'allocation-resource:' + crew.resourceId + ':' + revision + ':' + ref.contentDigest &&
    sameAllocationRef(crew.horizon, b.horizon) && !crew.revoked &&
    Date.parse(crew.knowledgeAt) <= asOf && until <= Date.parse(crew.validUntil));
  requireInput(crew.unit === 'crew' && crew.kind === 'OCCUPANCY' && crew.currency === null && crew.safetyMargin === '0' &&
    crew.resourceClass === 'OPERATIONAL_CAPACITY' && !crew.covenants.length &&
    crew.availability.every(a => a.basis === 'REPORTED_AVAILABLE' && (a.amount === '0' || a.amount === '1')) &&
    crew.existingUse.every(x => x === '0' || x === '1') && b.ordinaryPeriods <= h,
    'Unsupported crew resource or capacity');
  const baseline = verifyCanonicalResourceSchedules({
    horizon: b.horizon, knowledgeAt: b.knowledgeAt, resources, outstanding,
    paths: [{ id: 'prior', increment: allocationSchedule(resources, h) }],
  });
  current(baseline.feasible);
  const accepted = (g: SelectionGrant | null) => {
    if (!g) return false;
    current(Date.parse(g.observedAt) <= asOf);
    if (g.status !== 'ACCEPTED') return false;
    current(until <= Date.parse(g.validUntil));
    return true;
  };
  const entities = b.entities.map(e => e.entityId);
  requireInput(unique(entities) && unique([...b.entities.map(e => e.grant.ref), ...(b.extension ? [b.extension.ref] : []),
      ...b.jobs.flatMap(j => j.amendment ? [j.amendment.ref] : [])]) && unique(b.worlds) &&
    unique(b.jobs.map(j => j.origin)) && unique(b.charges.map(c => c.id)), 'Duplicate entity, grant, scenario, origin or charge');
  current(b.entities.every(e => accepted(e.grant) && crew.permittedRoots.some(root =>
    root.entityType === 'external_organization' && root.entityId === e.entityId)));
  const extension = accepted(b.extension);
  const open = Array.from({ length: h }, (_, t) => t >= currentPeriod &&
    (t < b.ordinaryPeriods || extension) &&
    baseline.witnesses.some(w => w.period === t && w.margin === '1'));
  const headroom = BigInt(b.fundsMinor) - BigInt(b.blockedMinor ?? '0') - BigInt(b.reservesMinor) - BigInt(b.floorMinor);
  requireInput(headroom >= 0n, 'Opening funds violate reserves or liquidity floor');
  const known = (k: string) => b.jobs.some(j => j.origin === k);
  for (const charge of b.charges)
    requireInput(unique(charge.members) && charge.members.every(known), 'Invalid programme charge');
  const held = new Set<string>();
  const excluded: { origin: string; reason: string }[] = [];
  const jobs = [];
  for (const j of b.jobs) {
    current(entities.includes(j.entityId) && Date.parse(j.observedAt) <= asOf);
    const signers = j.requiredSigners ?? [];
    requireInput(unique(signers.map(s => s.principalId)) && unique(signers.map(s => s.grant.ref)) &&
      (!j.ownerCalendar || j.ownerCalendar.length === h), 'Invalid signer or owner calendar');
    const signedOff = signers.map(s => accepted(s.grant)).every(Boolean);
    requireInput(unique(j.overlap) && unique(j.requires) && j.requires.every(k => k !== j.origin && known(k)) &&
      (!j.additionalCostMinor || j.additionalCostMinor.length === b.worlds.length) &&
      (!j.valueMinor || j.valueMinor.length === b.worlds.length), 'Invalid dependency or common world population');
    // A policy already in the register cannot be offered again under the
    // same origin or charged to an unrelated reservation.
    const prior = outstanding.filter(r => r.policyRefs.some(p => p.id === j.origin));
    current(j.reservationId === null ? prior.length === 0
      : prior.length === 1 && prior[0]!.reservationRef.id === j.reservationId);
    const deadline = accepted(j.amendment) ? j.amendment!.due : j.due;
    const reason = j.review !== 'ELIGIBLE' ? j.review : !signedOff ? 'SIGNATURE_MISSING' : !j.valueMinor ? 'UNKNOWN_VALUE'
      : Date.parse(j.expiresAt) <= asOf ? 'EXPIRED' : null;
    if (reason) {
      current(!requiredJob(j) && !j.reservationId);
      excluded.push({ origin: j.origin, reason });
      continue;
    }
    current(until <= Date.parse(j.expiresAt));
    if (j.reservationId) {
      const start = j.fixedStart, hold = prior[0];
      const envelope = hold?.envelopes[0];
      current(start !== null && start + j.duration <= h && hold && (hold.status === 'RESERVED' || hold.status === 'CONSUMPTION_PENDING') && hold.reservationRef.owner === 'S5' &&
        hold.policyRefs.length === 1 && hold.policyRefs[0]!.id === j.origin &&
        !held.has(j.reservationId) && hold.envelopes.length === 1 && envelope?.resourceId === crew.resourceId &&
        envelope.quantities.every((q, t) => q === (t >= start && t < start + j.duration ? '1' : '0')
          && envelope.minimumQuantities[t] === q));
      held.add(j.reservationId);
    }
    jobs.push({ ...j, valueMinor: j.valueMinor!, deadline });
  }
  jobs.sort((a, b) => a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0);
  const optional = jobs.filter(j => !requiredJob(j));
  const search = b.search ?? (jobs.length > 6 ? 'RANKED' : 'ENUMERATE');
  requireInput(search === 'RANKED' || jobs.length <= 6, 'Exact reference supports up to six jobs');
  return { b, open, currentPeriod, extension, jobs, optional, search, excluded, headroom, expiresAt, digest: epistemicHash(b) };
}

// Keep alternatives for each amount of crew time. Ranking a partial bundle by
// its joint downside can discard a hedge or prerequisite. Only the full-universe
// resource price bound is valid after pruning. Never certify the beam itself.
function candidates(model: ReviewedSelection, stop: () => boolean): bigint[] {
  const { b, jobs, optional, search } = model;
  const cap = b.budget.maxSubsets;
  if (search === 'ENUMERATE') return Array.from({ length: Math.min(2 ** optional.length, cap) }, (_, n) => BigInt(n));
  if (!cap || stop()) return [];
  type Bundle = { mask: bigint; scores: bigint[]; worst: bigint; hours: number; groups: string[]; cash: bigint; occupied: number[] };
  const rank = (a: Bundle, b: Bundle) => a.worst !== b.worst ? (a.worst > b.worst ? -1 : 1)
    : a.hours - b.hours || (a.mask < b.mask ? -1 : a.mask > b.mask ? 1 : 0);
  const empty: Bundle = { mask: 0n, hours: 0, groups: [], scores: b.worlds.map(() => 0n), worst: 0n, cash: 0n, occupied: [0] };
  const pool: Bundle[][] = Array.from({ length: b.horizon.periods + 1 }, () => []);
  pool[0]!.push(empty);
  const hard = jobs.filter(requiredJob);
  // Carry every reachable pattern of occupied hours for this bundle.
  // There are at most 64 patterns even for 64 opportunities. Never let a
  // high-value collision evict a feasible candidate before placement.
  function extend(masks: number[], job: ReviewedSelection['jobs'][number]) {
    const reachable = new Set<number>();
    for (let t = job.earliest; t + job.duration <= b.horizon.periods; t++) {
      const end = t + job.duration;
      if (end + job.verifyPeriods > job.deadline || (job.fixedStart !== null && t !== job.fixedStart) ||
          (job.ownerCalendar && !job.ownerCalendar.slice(t, end).every(Boolean)) ||
          (!job.reservationId && !model.open.slice(t, end).every(Boolean))) continue;
      const block = ((1 << job.duration) - 1) << t;
      for (const old of masks) if (!(old & block)) reachable.add(old | block);
    }
    return [...reachable];
  }
  for (const job of hard) empty.occupied = extend(empty.occupied, job);
  const hours = model.open.filter(Boolean).length - hard.reduce((s, j) => s + (j.reservationId ? 0 : j.duration), 0);
  for (const [index, job] of optional.entries()) {
    if (stop()) return [];
    const delta = job.valueMinor.map((x, i) =>
      BigInt(x) - BigInt(job.variableMinor) - BigInt(job.additionalCostMinor?.[i] ?? '0'));
    // Traverse sizes backwards so an origin cannot enter twice.
    for (let h = hours - job.duration; h >= 0; h--) {
      const source = pool[h]!;
      const destination = pool[h + job.duration]!;
      for (const state of source) {
        const cash = state.cash + BigInt(job.capitalMinor) + BigInt(job.variableMinor);
        if (cash > model.headroom || job.overlap.some(g => state.groups.includes(g))) continue;
        const occupied = extend(state.occupied, job);
        if (!occupied.length) continue;
        const scores = state.scores.map((x, w) => x + delta[w]!);
        destination.push({ scores, occupied, worst: scores.reduce((x, y) => x < y ? x : y), hours: state.hours + job.duration,
          groups: state.groups.concat(job.overlap), cash, mask: state.mask | (1n << BigInt(index)) });
      }
      if (destination.length > cap) {
        // Preserve the best way to reach each time pattern before filling
        // the rest of the beam by value. Otherwise cheap flexible pairs
        // disappear when many premium jobs compete for the same early slot.
        const covered = new Set<number>(), diverse: Bundle[] = [], rest: Bundle[] = [];
        for (const item of destination.sort(rank)) {
          if (item.occupied.some(mask => !covered.has(mask))) {
            diverse.push(item);
            for (const mask of item.occupied) covered.add(mask);
          } else rest.push(item);
        }
        pool[h + job.duration] = diverse.concat(rest).slice(0, cap);
      }
    }
  }
  const bits = new Map(optional.map((job, i) => [job.origin, 1n << BigInt(i)]));
  const ranked = pool.flat().filter(x => {
    if (!x.mask) return false;
    const present = (k: string) => !bits.has(k) ? hard.some(j => j.origin === k) : !!(x.mask & bits.get(k)!);
    return jobs.every(j => !present(j.origin) || j.requires.every(present));
  }).sort(rank);
  const order = new Set([0n, ...ranked.slice(0, cap - 1).map(x => x.mask)]);
  // Spend any remaining tiny-instance budget on all omitted masks so an
  // exhaustive claim never relies on the ranking code's pruning decisions.
  if (jobs.length <= 6) for (let n = 0; n < 2 ** optional.length && order.size < cap; n++) order.add(BigInt(n));
  return [...order];
}

/** A subset is credited only once all its possible starts have been tried.
 * No-action (or required-only) is the first subset. Losing an obligation is
 * never a branch. The checker independently generates hourly assignments. */
export function produceMandateAllocation(input: SelectionBasis, snapshot: SelectionSnapshot,
  now: number, signal?: AbortSignal, deadline = performance.now() + input.budget.milliseconds) {
  const model = prepareMandateAllocation(input, snapshot, now);
  const { b, jobs, open, optional, headroom, digest } = model;
  requireInput(Number.isFinite(deadline), 'A finite monotonic deadline is required');
  const limit = Math.min(deadline, performance.now() + b.budget.milliseconds);
  const contenders: SelectionPlan[] = [];
  const exhaustive = jobs.length <= 6 && 2 ** optional.length <= b.budget.maxSubsets;
  let evaluatedSubsets = 0;
  let termination: SelectionV1['termination'] = 'EXHAUSTED';
  const interrupted = () => signal?.aborted || performance.now() >= limit;

  const order = candidates(model, interrupted);
  if (!exhaustive) termination = 'SUBSET_LIMIT';
  if (!order.length && b.budget.maxSubsets && interrupted()) termination = 'TIME_LIMIT';
  for (const mask of order) {
    if (interrupted()) { termination = 'TIME_LIMIT'; break; }
    const chosen = jobs.filter(j => requiredJob(j) || (mask & (1n << BigInt(optional.indexOf(j)))) !== 0n);
    const ids = new Set(chosen.map(j => j.origin));
    const exclusions = chosen.flatMap(j => j.overlap);
    const variable = chosen.reduce((sum, j) => sum + BigInt(j.variableMinor), 0n);
    const common = b.charges.reduce((sum, c) =>
      sum + (c.members.some(k => ids.has(k)) ? BigInt(c.costMinor) : 0n), 0n);
    const capital = chosen.reduce((v, j) => v + BigInt(j.capitalMinor), 0n);
    const extra = b.worlds.map((_, w) => chosen.reduce((v, j) => v + BigInt(j.additionalCostMinor?.[w] ?? '0'), 0n));
    const left = headroom - capital - variable - common - extra.reduce((x, y) => x > y ? x : y);
    if (new Set(exclusions).size === exclusions.length && left >= 0n && chosen.length <= b.horizon.periods &&
        chosen.every(j => j.requires.every(k => ids.has(k)))) {
      const slots: SelectionSlot[] = [];
      let winner: SelectionSlot[] | undefined;
      let finish = Infinity;
      // Enumerate starts by stable origin. A job can depend on a later ID.
      const place = (index: number, busy: number, end: number) => {
        if (interrupted() || end > finish) return;
        const job = chosen[index];
        if (!job) {
          if (chosen.some((j, i) => j.requires.some(k =>
            slots.find(s => s.origin === k)!.endExclusive > slots[i]!.start))) return;
          if (end < finish) { finish = end; winner = [...slots]; }
          return;
        }
        for (let t = job.earliest; t + job.duration <= b.horizon.periods; t++) {
          const e = t + job.duration, block = ((1 << job.duration) - 1) << t;
          if ((job.fixedStart !== null && t !== job.fixedStart) || e + job.verifyPeriods > job.deadline ||
              (busy & block) || (job.ownerCalendar && !job.ownerCalendar.slice(t, e).every(Boolean)) || (!job.reservationId && !open.slice(t, e).every(Boolean))) continue;
          slots.push({ origin: job.origin, start: t, endExclusive: e, deadline: job.deadline });
          place(index + 1, busy | block, Math.max(end, e));
          slots.pop();
        }
      };
      place(0, 0, 0);
      if (interrupted()) { termination = 'TIME_LIMIT'; break; }
      if (winner) {
        const values = b.worlds.map((_, w) => chosen.reduce((sum, j) =>
          sum + BigInt(j.valueMinor[w]!), -variable - common - extra[w]!));
        const worst = values.reduce((a, b) => a < b ? a : b);
        contenders.push({ slots: winner, commonMinor: String(common), variableMinor: String(variable),
          capitalMinor: String(capital), byWorldMinor: values.map(String),
          remainingLiquidityMinor: String(left), additionalCostMinor: extra.map(String),
          worstWorlds: b.worlds.filter((_, i) => values[i] === worst), worstMinor: String(worst) });
      }
    }
    evaluatedSubsets++;
  }
  const last = (p: SelectionPlan) => Math.max(0, ...p.slots.map(s => s.endExclusive));
  const key = (p: SelectionPlan) => p.slots.map(s => s.origin).join('\0');
  contenders.sort((a, b) => {
    if (a.worstMinor !== b.worstMinor) return BigInt(a.worstMinor) > BigInt(b.worstMinor) ? -1 : 1;
    if (a.capitalMinor !== b.capitalMinor) return BigInt(a.capitalMinor) < BigInt(b.capitalMinor) ? -1 : 1;
    return last(a) - last(b) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
  });
  return { basisDigest: digest, termination, evaluatedSubsets, incumbent: contenders[0] ?? null, runnerUp: contenders[1] ?? null };
}

type SelectionClaim = Pick<SelectionV1, 'basisDigest' | 'termination' | 'evaluatedSubsets' | 'incumbent' | 'runnerUp'>;

function requireSelection(condition: unknown): asserts condition {
  if (!condition) throw new AllocationContractError('INVALID_CANDIDATE', 'Selection differs from independently checked original inputs');
}

// Every additional occupied period costs p in this relaxation. A job's
// positive excess pays at most once. Already reserved jobs need zero NEW
// periods. Dropping nonnegative common costs and other limits is optimistic.
function capacityBound({ b, jobs, open }: ReviewedSelection): bigint {
  const hours = BigInt(open.filter(Boolean).length);
  let upper: bigint | undefined;
  for (const w of b.worlds.keys()) {
    const terms = jobs.map(j => ({ gain: BigInt(j.valueMinor[w]!) - BigInt(j.variableMinor) - BigInt(j.additionalCostMinor?.[w] ?? '0'),
      size: j.reservationId ? 0n : BigInt(j.duration) }));
    const prices = [0n, ...terms.filter(t => t.size > 0n && t.gain > 0n).map(t => t.gain / t.size)];
    for (const price of prices) {
      let cover = price * hours;
      for (const { gain, size } of terms) if (gain > price * size) cover += gain - price * size;
      if (upper === undefined || upper > cover) upper = cover;
    }
    // A second independent relaxation keeps the actual appointment windows.
    // Optimize each world separately on 2^H calendars, ignoring cash, groups,
    // dependencies, negative gains and joint fees. A feasible robust schedule
    // maps into every world, so their minimum still bounds the joint optimum.
    const calendar = new Map<number, bigint>([[0, 0n]]);
    let prepaid = 0n;
    for (const [index, j] of jobs.entries()) {
      const gain = terms[index]!.gain;
      if (gain <= 0n) continue;
      if (j.reservationId) { prepaid += gain; continue; }
      const prior = [...calendar];
      for (let finish = j.earliest + j.duration; finish <= Math.min(open.length, j.deadline - j.verifyPeriods); finish++) {
        const first = finish - j.duration;
        if (j.fixedStart !== null && j.fixedStart !== first) continue;
        let pattern = 0;
        for (let hour = first; hour < finish; hour++) {
          if (!open[hour] || j.ownerCalendar?.[hour] === false) { pattern = 0; break; }
          pattern += 2 ** hour;
        }
        if (!pattern) continue;
        for (const [taken, value] of prior) {
          if (taken & pattern) continue;
          const next = taken | pattern;
          if ((calendar.get(next) ?? 0n) < value + gain) calendar.set(next, value + gain);
        }
      }
    }
    const appointmentLimit = prepaid + [...calendar.values()].reduce((a, b) => a > b ? a : b);
    if (upper === undefined || appointmentLimit < upper) upper = appointmentLimit;
  }
  return upper!;
}

/** Build hour words chronologically, never calling the producer's subset
 * placement routine. Reconstruct the best witness for every credited subset,
 * including the empty set. Only finished subsets can support a lower bound. */
function checkedPortfolios(model: ReviewedSelection, prefix: number, stop: () => boolean) {
  const { b, jobs, optional, open } = model;
  if (prefix === 0) return [];
  const best = new Map<bigint, SelectionPlan>();
  const credited = new Set(jobs.length <= 6 && prefix === 2 ** optional.length
    ? Array.from({ length: prefix }, (_, i) => BigInt(i))
    : candidates(model, stop).slice(0, prefix));
  if (stop()) throw new AllocationContractError('LIMIT_EXCEEDED', 'Independent selection check interrupted');
  requireSelection(credited.size === prefix);
  const bits = new Map(optional.map((j, index) => [j.origin, 1n << BigInt(index)]));
  const usable = jobs.filter(j => !bits.has(j.origin) || [...credited].some(mask => (mask & bits.get(j.origin)!) !== 0n));
  const length = b.horizon.periods;
  const finish = (slots: SelectionSlot[]) => Math.max(0, ...slots.map(x => x.endExclusive));
  const starts = (slots: SelectionSlot[]) => slots.map(x => x.start).join(',');
  const placed = new Map<string, SelectionSlot>();

  function visit(hour: number, mask: bigint, possible: bigint[]) {
    if (!possible.length) return;
    if (stop()) throw new AllocationContractError('LIMIT_EXCEEDED', 'Independent selection check interrupted');
    if (hour === length) {
      if (!credited.has(mask) || jobs.some(j => (j.mandatory || j.fixedStart !== null) && !placed.has(j.origin))) return;
      const selected = jobs.filter(j => placed.has(j.origin));
      const groups = new Set<string>();
      let capital = 0n, common = 0n, variable = 0n;
      for (const j of selected) {
        for (const k of j.overlap) {
          if (groups.has(k)) return;
          groups.add(k);
        }
        capital += BigInt(j.capitalMinor);
        variable += BigInt(j.variableMinor);
      }
      const slots = selected.map(j => placed.get(j.origin)!);
      const prior = best.get(mask);
      if (prior && (finish(prior.slots) < finish(slots) ||
          (finish(prior.slots) === finish(slots) && starts(prior.slots) <= starts(slots)))) return;
      for (const c of b.charges) if (c.members.some(k => placed.has(k))) common += BigInt(c.costMinor);
      const costs = b.worlds.map(() => 0n);
      const totals = b.worlds.map(() => -common);
      for (const job of selected) for (const [w, value] of job.valueMinor.entries()) {
        const expense = BigInt(job.additionalCostMinor?.[w] ?? '0');
        costs[w] = costs[w]! + expense;
        totals[w] = totals[w]! + BigInt(value) - BigInt(job.variableMinor) - expense;
      }
      let remaining = BigInt(b.fundsMinor);
      for (const expense of costs) {
        const available = BigInt(b.fundsMinor) - (BigInt(b.blockedMinor ?? '0') + BigInt(b.floorMinor) +
          BigInt(b.reservesMinor) + variable + common + capital + expense);
        if (available < 0n) return;
        if (available < remaining) remaining = available;
      }
      const worst = totals.reduce((x, y) => x <= y ? x : y);
      best.set(mask, { slots, worstMinor: String(worst), worstWorlds: b.worlds.filter((_, i) => totals[i] === worst),
        remainingLiquidityMinor: String(remaining), additionalCostMinor: costs.map(String),
        byWorldMinor: totals.map(String), commonMinor: String(common), variableMinor: String(variable), capitalMinor: String(capital) });
      return;
    }
    visit(hour + 1, mask, possible);
    for (const j of usable) {
      const end = hour + j.duration;
      if (placed.has(j.origin) || hour < j.earliest || end > length || end + j.verifyPeriods > j.deadline ||
          (j.fixedStart !== null && j.fixedStart !== hour) || !j.requires.every(k => placed.has(k))) continue;
      let free = true;
      for (let t = hour; t < end; t++) if (j.ownerCalendar?.[t] === false || (j.reservationId === null && !open[t])) free = false;
      if (!free) continue;
      const bit = bits.get(j.origin) ?? 0n;
      const next = bit ? possible.filter(set => (set & bit) !== 0n) : possible;
      if (!next.length) continue;
      placed.set(j.origin, { origin: j.origin, start: hour, endExclusive: end, deadline: j.deadline });
      visit(end, mask | bit, next);
      placed.delete(j.origin);
    }
  }
  if (jobs.length - optional.length <= length) visit(0, 0n, [...credited]);
  return [...best.values()].sort((a, b) => {
    const difference = BigInt(b.worstMinor) - BigInt(a.worstMinor) || BigInt(a.capitalMinor) - BigInt(b.capitalMinor);
    if (difference) return difference < 0n ? -1 : 1;
    const earlier = finish(a.slots) - finish(b.slots);
    if (earlier) return earlier;
    const first = a.slots.map(s => s.origin).join('\0'), second = b.slots.map(s => s.origin).join('\0');
    return first === second ? 0 : first < second ? -1 : 1;
  });
}

export function certifyMandateSelection(basis: SelectionBasis, snapshot: SelectionSnapshot, claim: SelectionClaim,
  now: number, stop: () => boolean = () => false): SelectionV1 {
  const model = prepareMandateAllocation(basis, snapshot, now);
  const { b, optional, jobs, open, excluded } = model;
  const { termination, evaluatedSubsets: n } = claim;
  const size = jobs.length <= 6 ? 2 ** optional.length : Infinity;
  const cap = Math.min(size, b.budget.maxSubsets);
  requireSelection(claim.basisDigest === model.digest && Number.isSafeInteger(n) && n >= 0 && n <= cap &&
    (n === size ? termination === 'EXHAUSTED' : termination === 'TIME_LIMIT' ? n < cap :
      termination === 'SUBSET_LIMIT' && (n === cap || (jobs.length > 6 && n === candidates(model, stop).length))));
  const portfolios = checkedPortfolios(model, n, stop);
  const incumbent = portfolios[0] ?? null, runnerUp = portfolios[1] ?? null;
  requireSelection(isDeepStrictEqual(incumbent, claim.incumbent) && isDeepStrictEqual(runnerUp, claim.runnerUp));
  const complete = n === size;
  const hard = jobs.filter(j => j.mandatory || j.fixedStart !== null);
  const overloaded = hard.reduce((sum, j) => sum + (j.reservationId ? 0 : j.duration), 0) > open.filter(Boolean).length;
  requireSelection(!overloaded || !incumbent);
  const upperMinor = overloaded ? null : complete ? incumbent?.worstMinor ?? null : String(capacityBound(model));
  const gap = incumbent ? BigInt(upperMinor!) - BigInt(incumbent.worstMinor) : null;
  requireSelection(gap === null || gap >= 0n);
  // Recheck both schedules against the original S5 holds, not just a free-slot count.
  const occupied = new Set<number>();
  for (const plan of portfolios.slice(0, 2)) {
    const delta = allocationSchedule(snapshot.resources, b.horizon.periods);
    for (const slot of plan.slots) {
      if (jobs.find(j => j.origin === slot.origin)!.reservationId) continue;
      for (let t = slot.start; t < slot.endExclusive; t++) {
        delta.get(b.resourceId)![t] = new ExperimentRational(1n);
        if (plan === incumbent) occupied.add(t);
      }
    }
    const checked = verifyCanonicalResourceSchedules({ horizon: b.horizon, knowledgeAt: b.knowledgeAt,
      resources: snapshot.resources, outstanding: snapshot.outstanding, paths: [{ id: 'selection', increment: delta }] });
    requireSelection(checked.feasible);
  }
  const requests = [b.extension, ...jobs.map(j => j.amendment)]
    .flatMap(g => g?.status === 'OFFERED' && Date.parse(g.validUntil) >= Date.parse(b.expiresAt) ? [g.ref] : []).sort();
  const result: Omit<SelectionV1, 'planDigest'> = {
    schema: 'finnor.selection.v1', basisDigest: model.digest, setDigest: b.setDigest, cutDigest: b.cutDigest,
    snapshotDigest: b.snapshotDigest, expiresAt: model.expiresAt, currency: b.currency, scale: b.scale,
    coverage: excluded.length ? 'SUBSET' : b.coverage, worlds: b.worlds, budget: b.budget, evaluatedSubsets: n, termination,
    status: complete || overloaded ? incumbent ? 'EXACT' : 'INFEASIBLE' : incumbent ? 'INCOMPLETE' : 'UNKNOWN',
    choice: !incumbent ? null : !incumbent.slots.length ? 'NO_ACTION'
      : incumbent.slots.length === hard.length ? 'OBLIGATIONS_ONLY' : 'ADD_OPTIONAL',
    incumbent, runnerUp, upperMinor, gapMinor: gap === null ? null : String(gap),
    proof: complete ? 'EXACT_ENUMERATION' : overloaded ? 'OBLIGATION_CONFLICT' : 'CAPACITY_RELAXATION',
    search: model.search,
    bindingDeadlines: incumbent?.slots.filter(s => s.endExclusive + jobs.find(j => j.origin === s.origin)!.verifyPeriods
      === s.deadline).map(s => s.origin) ?? [],
    uncoveredTargetMinor: upperMinor === null || b.targetMinor === undefined ? null :
      String(BigInt(b.targetMinor) > BigInt(upperMinor) ? BigInt(b.targetMinor) - BigInt(upperMinor) : 0n),
    periods: open.map((free, t) => t < model.currentPeriod ? 'PAST' :
      hard.some(j => j.reservationId && j.fixedStart! <= t && t < j.fixedStart! + j.duration) ? 'PRIOR_HOLD' :
      t >= b.ordinaryPeriods && !model.extension ? 'PERMISSION_REQUIRED' :
      !free ? 'UNAVAILABLE' : occupied.has(t) ? 'OCCUPIED' : 'FREE'),
    bindingPeriods: open.flatMap((free, t) => !free || occupied.has(t) ? [t] : []),
    blockedOwners: (complete || overloaded) && !incumbent ? [...new Set(hard.map(j => j.ownerId))].sort() : [],
    excluded, pendingGrantRefs: requests, nextEvidence: !complete && !overloaded ? 'FINISH_SEARCH' : !incumbent ? 'REVIEW_WINDOWS_AND_CAPACITY'
      : b.coverage === 'SUBSET' || excluded.length ? 'VERIFY_COVERAGE' : requests.length ? 'REVIEW_WINDOWS_AND_CAPACITY' : 'RECHECK_INPUTS',
    qualification: 'CONDITIONAL_FINITE_MODEL_ONLY', reservesCapital: false, executionAuthorityGranted: false,
  };
  return immutableControl({ ...result, planDigest: epistemicHash(result) });
}

export function verifyMandateSelection(basis: SelectionBasis, snapshot: SelectionSnapshot, selection: SelectionV1,
  now: number, stop?: () => boolean): SelectionV1 {
  const checked = certifyMandateSelection(basis, snapshot, selection, now, stop);
  requireSelection(isDeepStrictEqual(checked, selection));
  return checked;
}

/** Price offers without returning any hypothetical schedule or approval.
 * Charge ALL variants to a single admitted search budget, including the
 * unchanged reference. A partial comparison cannot justify a purchase. */
export function compareMandatePermissions(input: SelectionBasis, snapshot: SelectionSnapshot, now: number,
  signal?: AbortSignal) {
  const started = performance.now();
  const { b, jobs, optional, digest, expiresAt } = prepareMandateAllocation(input, snapshot, now);
  const limit = started + Math.min(b.budget.milliseconds, Date.parse(expiresAt) - now);
  const stop = () => !!signal?.aborted || performance.now() >= limit;
  const refs = [b.extension, ...jobs.map(j => j.amendment)].flatMap(g =>
    g?.status === 'OFFERED' && Date.parse(g.validUntil) >= Date.parse(b.expiresAt) ? [g.ref] : []).sort();
  const summary = { basisDigest: digest, currency: b.currency, scale: b.scale, expiresAt,
    coverage: jobs.length === b.jobs.length ? b.coverage : 'SUBSET' as const,
    qualification: 'CONDITIONAL_FINITE_MODEL_ONLY' as const, reservesCapital: false as const,
    executionAuthorityGranted: false as const };
  let evaluatedSubsets = 0;
  const incomplete = () => immutableControl({ ...summary, status: 'UNKNOWN' as const, evaluatedSubsets,
    recommendation: null, comparisons: [], baseMinor: null });
  const individual = refs.map(r => [r]);
  const pairs = refs.flatMap((r, i) => refs.slice(i + 1).map(x => [r, x]));
  const experiments = [[], ...individual, ...pairs];
  const size = 2 ** optional.length;
  if (jobs.length > 6 || size * experiments.length > b.budget.maxSubsets || stop()) return incomplete();
  const comparisons: { grantRefs: string[]; worstMinor: string; incrementalMinor: string;
    breakEvenMinor: string; maxSpendForStrictImprovementMinor: string | null; remainingLiquidityMinor: string }[] = [];
  let base: bigint | undefined;
  for (const grantRefs of experiments) {
    if (stop()) return incomplete();
    const trial = structuredClone(b);
    trial.budget.maxSubsets = size;
    for (const g of [trial.extension, ...trial.jobs.map(j => j.amendment)]) {
      if (g && grantRefs.includes(g.ref)) g.status = 'ACCEPTED';
    }
    const attempt = produceMandateAllocation(trial, snapshot, now, signal, limit);
    evaluatedSubsets += attempt.evaluatedSubsets;
    if (attempt.termination !== 'EXHAUSTED' || stop()) return incomplete();
    let plan: SelectionPlan | null;
    try {
      plan = certifyMandateSelection(trial, snapshot, attempt, now, stop).incumbent;
    } catch (error) {
      if (error instanceof AllocationContractError && error.code === 'LIMIT_EXCEEDED' && stop()) return incomplete();
      throw error;
    }
    if (!plan || stop()) return incomplete();
    if (base === undefined) { base = BigInt(plan.worstMinor); continue; }
    const incremental = BigInt(plan.worstMinor) - base;
    const cash = BigInt(plan.remainingLiquidityMinor);
    comparisons.push({ grantRefs, worstMinor: plan.worstMinor, incrementalMinor: String(incremental),
      breakEvenMinor: String(incremental > 0n ? incremental : 0n),
      maxSpendForStrictImprovementMinor: incremental <= 0n ? null : String(cash < incremental ? cash : incremental - 1n),
      remainingLiquidityMinor: plan.remainingLiquidityMinor });
  }
  // Stable iteration chooses the fewest grants and then canonical grant IDs on a tie.
  const recommendation = comparisons.reduce<typeof comparisons[number] | null>((best, c) =>
    BigInt(c.incrementalMinor) > BigInt(best?.incrementalMinor ?? '0') ? c : best, null);
  return immutableControl({ ...summary, status: 'EXACT' as const, baseMinor: String(base), evaluatedSubsets,
    comparisons, recommendation });
}
