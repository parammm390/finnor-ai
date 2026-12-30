/** Failure modes registered before this S5 extension:
 * immediate expense is financed by later income; totals conceal payment periods;
 * forecast sales/borrowing are credited as available cash; incomplete paths omit
 * adverse worlds; arbitrary joint payoffs replace S4 value; overlapping complete
 * programmes are added; cost/tail is charged twice or scale is dropped; funding
 * uses another entity/currency/kind; missing funding/safety floor passes; the
 * MILP producer omits a cash row enforced by the independent exact checker.
 */
import { stressFund } from '../../packages/private-equity/src/capital-learning/fund';
import type { SelectionBasis, SelectionGrant, SelectionSnapshot, SelectionV1 } from '../../packages/shared-types/src/selection-v1';
import type { AllocationResource } from '../../packages/shared-types/src/allocation';
import { compareMandatePermissions, produceMandateAllocation, certifyMandateSelection, verifyMandateSelection } from '../../packages/epistemic-runtime/src/mandate-allocation';
import { describe, it, expect } from 'vitest';
import { synthesizeContingentControl } from '../../packages/epistemic-runtime/src/contingent-control';
import { allocationRef, assertAllocationProblem } from '../../packages/epistemic-runtime/src/allocation-contracts';
import { verifyCanonicalAllocation } from '../../packages/epistemic-runtime/src/allocation-checker';
import { compileAllocationMilp } from '../../packages/epistemic-runtime/src/allocation-producer';
import { operatingCashScenarios } from '../../packages/epistemic-runtime/src/operating-profit-allocation';
import { epistemicHash } from '../../packages/epistemic-runtime/src/source-precedence';
import { profitInput, profitRef, profitRoot, sealProfitMandate } from '../../scripts/s4/operating-profit-fixtures';

const seal = (p: any) => { const { ref: _ref, ...body } = p; return { ...body, ref: allocationRef('S5', 'allocation-problem', body) }; };
const jointSeal = (j: any) => { const { ref: _ref, ...body } = j; return { ...body, ref: allocationRef('BUSINESS_OWNER', 'joint-allocation-model', body, 's5-joint-model-v1') }; };
async function problem(options: { periods?: number; amount?: string; tail?: number; cost?: number; borrowing?: number } = {}) {
  const input = profitInput({ periods: options.periods ?? 1, actions: ['smart'], worlds: ['base', 'other'] });
  input.mandate.utility.tail.terminalLiability = options.tail ?? 0;
  input.problem.actions[0].cost = options.cost ?? 0;
  input.mandate.utility.operatingProfit.nonOperatingCashInflow.value = options.borrowing ?? 0;
  input.mandate = sealProfitMandate(input.mandate);
  const pin = { tenantId: input.mandate.tenantId, principalId: input.mandate.principalId, root: profitRoot,
    validAt: input.now, knowledgeAt: input.now, dependencyDigest: 'generated', rightsRevision: 0, interpretationVersion: 'fixture-v1' };
  const result = await synthesizeContingentControl({ ...input, beliefPins: [pin] });
  expect(result.status).toBe('POLICY_AVAILABLE'); const policy = result.policy!;
  const m = policy.mandate, body = { schema: 'finnor.allocation-resource.v1', resourceId: 'cash', tenantId: m.tenantId,
    ownerRef: m.businessOwnerRef, legalEntityRef: profitRef(profitRoot.entityId, 'S1'), scopeRef: m.ref,
    permittedRoots: [profitRoot], rightsRef: m.rightsRef, unit: 'USD', currency: 'USD', kind: 'STOCK', resourceClass: 'CASH',
    horizon: m.horizon, sourceRef: profitRef('registered-cash'), asOf: input.now, knowledgeAt: input.now, validUntil: m.validUntil,
    beliefPins: [pin], availability: Array(m.horizon.periods + 1).fill({ amount: options.amount ?? '10000', basis: 'REPORTED_AVAILABLE' }),
    existingUse: Array(m.horizon.periods + 1).fill('0'), safetyMargin: '50', covenants: [], revoked: false,
    qualification: 'AUTHENTICATED_OWNER_ASSERTION_UNADMITTED', revision: 1, priorRef: null };
  const digest = epistemicHash(body), resource = { ...body, ref: { owner: 'S5', id: `allocation-resource:cash:1:${digest}`, version: 's5-joint-finite-v1', contentDigest: digest } };
  const joint = jointSeal({ schema: 'finnor.joint-allocation-model.v1', tenantId: m.tenantId, principalId: m.principalId,
    mandateRef: m.ref, rightsRef: m.rightsRef, sourceRefs: [policy.bindings.modelRef], knowledgeAt: input.now, validUntil: m.validUntil,
    qualification: 'SUPPLIED_JOINT_FINITE_SCENARIOS_UNADMITTED', ambiguity: 'FIXED_COMPLETE_JOINT_PATHS_NO_PROBABILITIES',
    completeness: 'ALL_MATERIAL_INTERFERENCE_AND_COMPATIBILITY_DECLARED', assumptions: ['Generated same-programme alternatives, no forecast proceeds fund cash'],
    omittedModelGap: 'UNKNOWN', identificationGap: 'UNKNOWN', scenarios: operatingCashScenarios([policy]),
    choiceConstraints: [{ id: 'one-programme', policyIds: [policy.ref.id], minimum: 0, maximum: 1, sourceRef: m.ref }] });
  return seal({ schema: 'finnor.allocation-problem.v1', tenantId: m.tenantId, principalId: m.principalId, episodeId: m.episodeId,
    mandate: m, policies: [policy], resources: [resource], jointModel: joint, demandBindings: [],
    funding: [{ policyRef: policy.ref, actionCostResourceId: null, terminalLiabilityResourceId: options.tail ? 'cash' : null, humanSecondsResourceId: null,
      operatingCash: { schema: 'finnor.s5.operating-cash-binding.v1', resourceId: 'cash', basis: 'GROSS_OUTFLOWS_NO_FORECAST_PROCEEDS' } }],
    outstanding: [], snapshotDigest: epistemicHash({ resources: [resource], outstanding: [] }), knowledgeAt: new Date().toISOString(),
    validUntil: m.validUntil, methodVersion: 's5-joint-finite-v1' });
}
function resealResource(p: any, change: (r: any) => void) {
  const r = p.resources[0]; change(r); const { ref: _ref, ...body } = r, digest = epistemicHash(body);
  r.ref = { ...r.ref, id: `allocation-resource:cash:1:${digest}`, contentDigest: digest };
  p.snapshotDigest = epistemicHash({ resources: p.resources, outstanding: p.outstanding }); return seal(p);
}
describe('operating-profit cash allocation correspondence', () => {
  it('rechecks no new investment and exposes a zero-buffer commitment failing a simultaneous cut', async () => {
    const p = await problem({amount:'750'}), selected = [p.policies[0].ref.id];
    const comparison = stressFund(p, selected);
    expect(comparison.state).toBe('CHECKED');
    if (comparison.state !== 'CHECKED') throw new Error('No complete ranking');
    expect(comparison.checked).toBe(2);
    expect(comparison.original?.binding).toMatchObject({unit:'USD', used:'700', maximum:'700', margin:'0'});
    expect(comparison.stress[0]?.originalSurvives).toBe(true);
    expect(comparison.stress[1]?.originalSurvives).toBe(false);
    expect(comparison.noNewPolicy?.selected).toEqual([]);
    expect(comparison.stress[1]?.best?.selected).toEqual([]);
    expect(comparison.executionAuthorityGranted).toBe(false);
    expect(stressFund(p,selected,0).state).toBe('LIMIT');
  });
  it('preserves the exact cent at the simultaneous liquidity boundary', async () => {
    for (const [amount,passes] of [['925',true],['924.99',false]] as const) {
      const p = await problem({amount});
      const comparison = stressFund(p,[p.policies[0].ref.id]);
      if (comparison.state !== 'CHECKED') throw new Error('No complete ranking');
      // (925 - 50) * 0.8 pays 700. A one-cent cut to cash breaks it.
      expect(comparison.stress.find(x => x.bps === 2000)?.originalSurvives).toBe(passes);
    }
  });
  it('refuses an immediate expense that only later income could pay', async () => {
    const input = profitInput({ actions: ['smart'] }); input.problem.actions[0].cost = 70;
    const result = await synthesizeContingentControl(input);
    expect(result.status).toBe('POLICY_AVAILABLE');
    expect(['wait', 'stop']).toContain(result.policy!.nodes.find(n => n.id === result.policy!.rootNodeId)!.actionId);
  });
  it('retains a source-bound cash ledger and funds gross outlays without crediting sales', async () => {
    const p = await problem(), forecast = p.policies[0].certificate.operatingProfit.forecasts[0];
    expect(forecast.periods).toHaveLength(1); expect(forecast.nodeIds).toEqual(p.jointModel.scenarios[0].policyPaths[0].nodeIds);
    const check = verifyCanonicalAllocation(p, [p.policies[0].ref.id]);
    expect(check.feasible).toBe(true); expect(check.objective).toBe('100');
    expect(check.envelopes[0]!.quantities).toEqual(['700', '0']); expect(check.executionAuthorityGranted).toBe(false);
  });
  it('enforces the exact cash boundary including the protected cash floor', async () => {
    const p = await problem({ amount: '750' }); expect(verifyCanonicalAllocation(p, [p.policies[0].ref.id]).feasible).toBe(true);
    const less = resealResource(p, r => { r.availability = r.availability.map(() => ({ amount: '749.999999999999', basis: 'REPORTED_AVAILABLE' })); });
    expect(verifyCanonicalAllocation(less, [less.policies[0].ref.id]).feasible).toBe(false);
  });
  it('does not fund early outlays with later availability or projected borrowing', async () => {
    const p = await problem({ periods: 2, borrowing: 1000 });
    const check = verifyCanonicalAllocation(p, [p.policies[0].ref.id]); expect(check.envelopes[0]!.quantities).toEqual(['700', '700', '0']);
    const late = resealResource(p, r => { r.availability[0] = { amount: '700', basis: 'REPORTED_AVAILABLE' }; });
    expect(verifyCanonicalAllocation(late, [late.policies[0].ref.id]).feasible).toBe(false);
  });
  it('charges immediate cost once and preserves terminal cash liability', async () => {
    const p = await problem({ cost: 20, tail: 30 });
    const check = verifyCanonicalAllocation(p, [p.policies[0].ref.id]);
    expect(check.envelopes[0]!.quantities).toEqual(['720', '30']); expect(check.objective).toBe('80');
  });
  it.each(['missing-funding', 'wrong-currency', 'wrong-entity', 'wrong-kind', 'missing-floor'])('refuses %s', async mode => {
    let p = await problem();
    if (mode === 'missing-funding') delete p.funding[0].operatingCash;
    else p = resealResource(p, r => {
      if (mode === 'wrong-currency') { r.unit = 'EUR'; r.currency = 'EUR'; }
      if (mode === 'wrong-entity') r.legalEntityRef = profitRef('44444444-4444-4444-8444-444444444444', 'S1');
      if (mode === 'wrong-kind') r.kind = 'FLOW';
      if (mode === 'missing-floor') r.safetyMargin = '0';
    });
    expect(() => verifyCanonicalAllocation(seal(p), [p.policies[0].ref.id])).toThrow();
  });
  it.each(['value', 'world', 'coverage', 'choice'])('refuses a forged %s correspondence', async mode => {
    const p = await problem();
    if (mode === 'value') p.jointModel.scenarios[0].terms[0].value = '999999';
    if (mode === 'world') p.jointModel.scenarios[0].operatingWorldId = 'not-the-retained-world';
    if (mode === 'coverage') p.jointModel.scenarios.pop();
    if (mode === 'choice') p.jointModel.choiceConstraints = [];
    p.jointModel = jointSeal(p.jointModel);
    expect(() => assertAllocationProblem(seal(p))).toThrow();
  });
  it('puts the same cash requirement in the producer MILP and independent checker', async () => {
    const p = await problem({ periods: 2 }), compiled = compileAllocationMilp(p, 10000);
    const rows = compiled.input.rows.filter(r => r.id.startsWith('resource:cash:'));
    expect(rows.some(r => r.coefficients['0'] === '700')).toBe(true); expect(rows.some(r => r.coefficients['0'] === '1400')).toBe(true);
    expect(verifyCanonicalAllocation(p, [p.policies[0].ref.id]).envelopes[0]!.quantities).toEqual(['700', '700', '0']);
  });
});

const cutAt = '2030-01-01T00:00:00.000Z', until = '2030-01-02T00:00:00.000Z', now = Date.parse(cutAt);
const uid = (i: number) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
function crewCase(extra = true, later = true, capacity = '11111') {
  const grant = (ref: string, accepted = true): SelectionGrant => ({
    ref, status: accepted ? 'ACCEPTED' : 'OFFERED', observedAt: cutAt, validUntil: until,
  });
  const horizon = { startAt: cutAt, periodMs: 3600000, periods: 5 };
  const resource: Omit<AllocationResource, 'ref'> = {
    schema: 'finnor.allocation-resource.v1', tenantId: uid(1), resourceId: 'crew',
    ownerRef: profitRef(uid(2)), legalEntityRef: profitRef(uid(6), 'S1'), scopeRef: profitRef('scope'),
    permittedRoots: [6, 7].map(i => ({ entityType: 'external_organization', entityId: uid(i) })),
    rightsRef: 'rights', unit: 'crew', currency: null, kind: 'OCCUPANCY', resourceClass: 'OPERATIONAL_CAPACITY',
    horizon, sourceRef: profitRef('crew-record'), asOf: cutAt, knowledgeAt: cutAt, validUntil: until,
    beliefPins: [], availability: Array.from(capacity + '0', amount => ({ amount, basis: 'REPORTED_AVAILABLE' })),
    existingUse: Array(6).fill('0'), safetyMargin: '0', covenants: [], revoked: false,
    qualification: 'AUTHENTICATED_OWNER_ASSERTION_UNADMITTED', revision: 1, priorRef: null,
  };
  const snapshot: SelectionSnapshot = {
    resources: [{ ...resource, ref: allocationRef('S5', 'allocation-resource:crew:1', resource) }],
    outstanding: [], snapshotDigest: '',
  };
  const reseal = () => snapshot.snapshotDigest = epistemicHash({ resources: snapshot.resources, outstanding: snapshot.outstanding });
  const basis: SelectionBasis = {
    schema: 'finnor.selection-basis.v1', tenantId: uid(1), principalId: uid(2), workId: uid(3), inputId: uid(4), loopId: uid(5),
    revision: 1, purpose: 'PORTFOLIO_PLANNING', mandateDigest: epistemicHash('m'), cutDigest: epistemicHash('c'),
    setDigest: epistemicHash('s'), snapshotDigest: reseal(), knowledgeAt: cutAt, expiresAt: until,
    rightsRef: 'rights', coverage: 'COMPLETE', resourceId: 'crew', horizon, ordinaryPeriods: 3, extension: grant('extra', extra),
    entities: [6, 7].map(i => ({ entityId: uid(i), grant: grant('company-' + i) })),
    currency: 'USD', scale: 2, fundsMinor: '100000000', reservesMinor: '100', floorMinor: '200',
    worlds: ['base'], charges: [], budget: { maxSubsets: 64, milliseconds: 2000 },
    jobs: [88, 59, 58, 42].map((v, i) => ({
      origin: 'ABCD'[i]!, revision: 1, entityId: uid(i ? 7 : 6), ownerId: uid(10 + i), observedAt: cutAt, expiresAt: until,
      review: 'ELIGIBLE', duration: i ? 1 : 2, earliest: 0, verifyPeriods: 0, due: i === 3 ? 3 : 2,
      amendment: i ? null : { ...grant('window', later), due: 5 }, mandatory: false, fixedStart: null, reservationId: null,
      requires: [], overlap: [], valueMinor: [String(v * 100000)], variableMinor: '0', capitalMinor: '0',
    })),
  };
  const run = () => certifyMandateSelection(basis, snapshot, produceMandateAllocation(basis, snapshot, now), now);
  return { basis, snapshot, run, reseal };
}

describe('conditional crew selection against the original S5 register', () => {
  it.each([
    [false, false, '11111', '15900000', 'BCD'], [true, false, '11111', '15900000', 'BCD'],
    [false, true, '11111', '15900000', 'BCD'], [true, true, '11111', '24700000', 'ABCD'],
    [true, true, '11101', '15900000', 'BCD'], [true, true, '11110', '20500000', 'ABC'],
  ] as const)('capacity grant %s, accepted window %s, available %s gives %s', (extra, later, available, total, ids) => {
    const { basis, snapshot, run } = crewCase(extra, later, available);
    const plan = run();
    expect(plan).toMatchObject({ status: 'EXACT', upperMinor: total, gapMinor: '0', incumbent: { worstMinor: total },
      executionAuthorityGranted: false, reservesCapital: false });
    expect(plan.incumbent!.slots.map(s => s.origin).join('')).toBe(ids);
    expect(verifyMandateSelection(basis, snapshot, JSON.parse(JSON.stringify(plan)), now)).toEqual(plan);
    if (!extra && !later) {
      expect(plan.runnerUp!.worstMinor).toBe('13000000');
      expect(plan.pendingGrantRefs).toEqual(['extra', 'window']);
    }
    expect(Date.parse(plan.expiresAt)).toBe(now + 3600000);
    expect(() => verifyMandateSelection(basis, snapshot, plan, now + 3600000)).toThrow(/stale/);
  });
});

describe('selection adversarial replay', () => {
  it('agrees with all base-five hour words across every calendar, grant pair and a stopped prefix', () => {
    // 0 = idle, 1..4 = A..D. This oracle reads no normalized rows, search
    // states, price bounds or checker helpers. Keep every possible hour word.
    const words = Array.from({ length: 5 ** 5 }, (_, n) => n.toString(5).padStart(5, '0'));
    for (const grant of [false, true]) for (const window of [false, true]) {
      const valid = words.flatMap(w => {
        const a = w.indexOf('1'), last = w.lastIndexOf('1');
        if (a >= 0 && (last !== a + 1 || last >= (window ? 5 : 2))) return [];
        if (['2', '3', '4'].some(k => w.indexOf(k) !== w.lastIndexOf(k) || w.indexOf(k) >= (k === '4' ? 3 : 2))) return [];
        const busy = parseInt(w.replace(/[1-4]/g, '1'), 2);
        const value = (a >= 0 ? 88 : 0) + (w.includes('2') ? 59 : 0) + (w.includes('3') ? 58 : 0) + (w.includes('4') ? 42 : 0);
        return [{ busy, value }];
      });
      for (let mask = 0; mask < 32; mask++) {
        const available = grant ? mask : mask & 28;
        const optimum = Math.max(...valid.filter(({ busy }) => !(busy & ~available)).map(x => x.value)) * 100000;
        const { basis, run } = crewCase(grant, window, mask.toString(2).padStart(5, '0'));
        const exact = run();
        expect(exact.incumbent!.worstMinor).toBe(String(optimum));
        basis.search = 'RANKED';
        const ranked = run();
        expect([ranked.budget, ranked.evaluatedSubsets, ranked.incumbent, ranked.runnerUp])
          .toEqual([exact.budget, exact.evaluatedSubsets, exact.incumbent, exact.runnerUp]);
        basis.budget.maxSubsets = 1 + mask % 15;
        const partial = run();
        expect(partial.status).toBe('INCOMPLETE');
        expect(BigInt(partial.incumbent!.worstMinor) <= BigInt(optimum)).toBe(true);
        expect(BigInt(partial.upperMinor!) >= BigInt(optimum)).toBe(true);
        expect(BigInt(partial.gapMinor!)).toBe(BigInt(partial.upperMinor!) - BigInt(partial.incumbent!.worstMinor));
      }
    }
  });

  it('keeps commitments, including the opposite opening order, and accounts for an exact S5 hold once', () => {
    for (const first of [1, 2]) {
      const { basis, snapshot, run, reseal } = crewCase();
      const job = basis.jobs[first]!;
      job.fixedStart = 0;
      expect(run().incumbent!.slots.find(s => s.origin === job.origin)!.start).toBe(0);
      const quantities = ['1', '0', '0', '0', '0', '0'];
      snapshot.outstanding.push({ reservationRef: profitRef('held', 'S5'), certificateRef: profitRef('basis', 'S5'),
        envelopes: [{ resourceId: 'crew', unit: 'crew', kind: 'OCCUPANCY', horizon: basis.horizon,
          quantities, minimumQuantities: [...quantities] }], policyRefs: [profitRef(job.origin, 'S4')], effectRefs: [], status: 'RESERVED' });
      basis.snapshotDigest = reseal();
      expect(run).toThrow(/stale/);
      job.fixedStart = null;
      expect(run).toThrow(/stale/);
      job.fixedStart = 0;
      job.reservationId = 'held';
      expect(run().incumbent!.worstMinor).toBe('24700000');
      job.fixedStart = 1;
      expect(run).toThrow();
      job.fixedStart = 0;
      const other = basis.jobs[3 - first]!;
      other.fixedStart = 0;
      other.reservationId = 'held';
      expect(run).toThrow();
      other.reservationId = null;
      expect(run()).toMatchObject({ status: 'INFEASIBLE', incumbent: null, upperMinor: null,
        blockedOwners: [uid(11), uid(12)] });
    }
  });

  it('separates lost capacity, no-action, negative required work and a conflicting signed order', () => {
    const noRoom = crewCase(true, true, '00000');
    expect(noRoom.run()).toMatchObject({ status: 'EXACT', choice: 'NO_ACTION', incumbent: { worstMinor: '0' } });
    noRoom.basis.jobs[2]!.fixedStart = 1;
    expect(noRoom.run()).toMatchObject({ status: 'INFEASIBLE', choice: null, blockedOwners: [uid(12)] });
    const { basis, run } = crewCase(false, false);
    basis.jobs[0]!.mandatory = true;
    basis.jobs[1]!.fixedStart = 0;
    expect(run().status).toBe('INFEASIBLE');
    basis.extension!.status = 'ACCEPTED';
    basis.jobs[0]!.amendment!.status = 'ACCEPTED';
    for (const j of basis.jobs) {
      j.valueMinor = [String(BigInt(j.valueMinor![0]!) * 3n / 5n)];
      j.mandatory = true;
    }
    basis.charges = [{ id: 'shared', members: ['A', 'B', 'C', 'D'], costMinor: '15000000' }];
    expect(run()).toMatchObject({ choice: 'OBLIGATIONS_ONLY', incumbent: { worstMinor: '-180000', commonMinor: '15000000' } });
    for (const j of basis.jobs) { j.mandatory = false; j.fixedStart = null; }
    expect(run()).toMatchObject({ choice: 'NO_ACTION', incumbent: { worstMinor: '0', commonMinor: '0' },
      runnerUp: { worstMinor: '-180000' } });
  });

  it('nets correlated worlds together, subtracts each cost once and enforces cash, precedence, overlap and verification', () => {
    const { basis, run } = crewCase();
    basis.jobs = basis.jobs.slice(1, 3);
    const [b, c] = [basis.jobs[0]!, basis.jobs[1]!];
    basis.worlds = ['high', 'low'];
    b.valueMinor = ['110', '0']; c.valueMinor = ['0', '100'];
    b.variableMinor = '10'; c.variableMinor = '15';
    b.capitalMinor = '30'; c.capitalMinor = '40';
    basis.charges = [{ id: 'one', members: ['B', 'C'], costMinor: '5' }, { id: 'two', members: ['C'], costMinor: '3' }];
    basis.fundsMinor = '403';
    b.requires = ['C'];
    expect(run().incumbent).toMatchObject({ worstMinor: '67', byWorldMinor: ['77', '67'], commonMinor: '8',
      variableMinor: '25', capitalMinor: '70', slots: [{ origin: 'B', start: 1 }, { origin: 'C', start: 0 }] });
    basis.fundsMinor = '402';
    expect(run().choice).toBe('NO_ACTION');
    basis.fundsMinor = '403';
    b.verifyPeriods = 1;
    expect(run().choice).toBe('NO_ACTION');
    b.verifyPeriods = 0;
    c.requires = ['B'];
    expect(run().choice).toBe('NO_ACTION');
    c.requires = [];
    b.overlap = c.overlap = ['one-buyer'];
    expect(run().choice).toBe('NO_ACTION');
  });

  it('honours the capital, finish and canonical ID ordering regardless of delivery order or unsafe JS amounts', () => {
    const { basis, run } = crewCase();
    basis.jobs = basis.jobs.slice(1, 3).reverse();
    for (const j of basis.jobs) { j.overlap = ['either']; j.valueMinor = ['9007199254740993']; }
    const b = basis.jobs[1]!, c = basis.jobs[0]!;
    expect(run().incumbent!.slots[0]!.origin).toBe('B');
    b.earliest = 1;
    expect(run().incumbent!.slots[0]!.origin).toBe('C');
    c.capitalMinor = '1';
    expect(run().incumbent!.slots[0]!.origin).toBe('B');
    b.valueMinor = ['9007199254740992'];
    expect(run().incumbent!.slots[0]!.origin).toBe('C');
  });
});

describe('selection fail-closed boundaries', () => {
  it('rejects a forged objective, schedule, authority, scope, termination or bound even after recomputing the seal', () => {
    const { basis, snapshot, run } = crewCase();
    const plan = run();
    const attacks: ((p: SelectionV1) => void)[] = [
      p => { p.incumbent!.slots[0]!.start = 0; },
      p => { p.incumbent!.slots[0]!.endExclusive--; },
      p => { p.incumbent!.slots[1]!.deadline++; },
      p => { p.incumbent!.slots.push(p.incumbent!.slots[1]!); },
      p => { p.incumbent!.worstMinor = '24700001'; },
      p => { p.incumbent!.byWorldMinor[0] = '50000000'; },
      p => { p.incumbent!.capitalMinor = '-1'; },
      p => { p.upperMinor = '24699999'; },
      p => { p.upperMinor = '24700001'; },
      p => { p.gapMinor = '-1'; },
      p => { p.runnerUp = null; },
      p => { p.incumbent = p.runnerUp; },
      p => { p.snapshotDigest = epistemicHash('other'); },
      p => { p.setDigest = epistemicHash('other'); },
      p => { p.coverage = 'SUBSET'; },
      p => { p.evaluatedSubsets--; },
      p => { Object.assign(p, { executionAuthorityGranted: true }); },
    ];
    for (const attack of attacks) {
      const forged = structuredClone(plan);
      attack(forged);
      const { planDigest: _old, ...body } = forged;
      forged.planDigest = epistemicHash(body);
      expect(() => verifyMandateSelection(basis, snapshot, forged, now)).toThrow(/independently checked/);
    }
    basis.jobs[0]!.revision++;
    expect(() => verifyMandateSelection(basis, snapshot, plan, now)).toThrow();
  });

  it('fails closed on duplicate inputs, provenance drift, revocation, forecast availability and unsupported units', () => {
    const attacks: ((f: ReturnType<typeof crewCase>) => void)[] = [
      f => { f.basis.jobs.push(f.basis.jobs[0]!); },
      f => { f.basis.charges = [{ id: 'dup', members: ['B', 'B'], costMinor: '1' }]; },
      f => { f.basis.worlds = ['base', 'base']; },
      f => { f.basis.jobs[0]!.valueMinor = ['1.20']; },
      f => { f.basis.jobs[0]!.capitalMinor = '-1'; },
      f => { Reflect.deleteProperty(f.basis, 'currency'); },
      f => { f.basis.jobs[0]!.observedAt = until; },
      f => { f.basis.jobs[0]!.amendment!.observedAt = until; },
      f => { f.basis.extension!.validUntil = cutAt; },
      f => { f.basis.extension!.ref = f.basis.jobs[0]!.amendment!.ref; },
      f => { f.basis.entities[0]!.grant.status = 'REVOKED'; },
      f => { f.basis.tenantId = uid(33); },
      f => { f.basis.jobs[1]!.entityId = uid(33); },
      f => { f.basis.snapshotDigest = epistemicHash('forged'); },
      f => { f.snapshot.resources[0]!.existingUse[0] = '1'; f.basis.snapshotDigest = f.reseal(); },
    ];
    for (const attack of attacks) {
      const fixture = crewCase();
      attack(fixture);
      expect(fixture.run).toThrow();
    }
    for (const field of ['unit', 'basis', 'revoked', 'time']) {
      const { basis, snapshot, reseal, run } = crewCase();
      const r = snapshot.resources[0]!;
      if (field === 'unit') r.unit = 'machines';
      if (field === 'basis') r.availability[1]!.basis = 'UNCERTAIN_PROCEEDS';
      if (field === 'revoked') r.revoked = true;
      if (field === 'time') { r.knowledgeAt = new Date(now + 1).toISOString(); }
      const { ref: _old, ...body } = r;
      r.ref = allocationRef('S5', 'allocation-resource:crew:1', body);
      basis.snapshotDigest = reseal();
      expect(run).toThrow();
    }
  });

  it('excludes unreviewable options explicitly and never drops an expired obligation', () => {
    const { basis, run } = crewCase();
    basis.jobs[0]!.review = 'EVIDENCE_ONLY';
    basis.jobs[1]!.review = 'NOT_AUTHORIZED';
    basis.jobs[2]!.valueMinor = null;
    basis.jobs[3]!.expiresAt = cutAt;
    expect(run()).toMatchObject({ choice: 'NO_ACTION', excluded: [
      { origin: 'A', reason: 'EVIDENCE_ONLY' }, { origin: 'B', reason: 'NOT_AUTHORIZED' },
      { origin: 'C', reason: 'UNKNOWN_VALUE' }, { origin: 'D', reason: 'EXPIRED' },
    ] });
    basis.jobs[3]!.fixedStart = 2;
    expect(run).toThrow();
  });

  it('checks an interrupted incumbent and refuses false completion, missing coverage and budget inflation', () => {
    const { basis, snapshot, run } = crewCase();
    basis.coverage = 'SUBSET';
    basis.budget.maxSubsets = 0;
    expect(run()).toMatchObject({ status: 'UNKNOWN', incumbent: null, gapMinor: null, termination: 'SUBSET_LIMIT' });
    basis.budget.maxSubsets = 64;
    const abort = new AbortController();
    abort.abort();
    const cut = produceMandateAllocation(basis, snapshot, now, abort.signal);
    expect(certifyMandateSelection(basis, snapshot, cut, now)).toMatchObject({
      status: 'UNKNOWN', incumbent: null, termination: 'TIME_LIMIT', coverage: 'SUBSET' });
    const complete = run();
    expect(complete.nextEvidence).toBe('VERIFY_COVERAGE');
    expect(() => verifyMandateSelection(basis, snapshot, complete, now, () => true)).toThrow(/interrupted/);
    basis.budget.maxSubsets = 2;
    const stopped = run();
    expect(stopped).toMatchObject({ status: 'INCOMPLETE', incumbent: { worstMinor: '8800000' },
      proof: 'CAPACITY_RELAXATION', upperMinor: '24700000', gapMinor: '15900000' });
    expect(() => verifyMandateSelection(basis, snapshot, { ...stopped, status: 'EXACT' }, now)).toThrow();
    expect(() => verifyMandateSelection(basis, snapshot, { ...stopped, upperMinor: '8800000' }, now)).toThrow();
    expect(() => certifyMandateSelection(basis, snapshot, { ...stopped, evaluatedSubsets: 3 }, now)).toThrow();
    expect(() => verifyMandateSelection(basis, snapshot, stopped, Date.parse(until))).toThrow();
  });
});

describe('joint permissions, timing and liquidity', () => {
  it('prices complementary changes with one budget and never spends an offer', () => {
    const { basis, snapshot, run } = crewCase(false, false);
    basis.targetMinor = '100000000000';
    const unchanged = structuredClone(basis);
    const result = compareMandatePermissions(basis, snapshot, now);
    expect(basis).toEqual(unchanged);
    expect(result).toMatchObject({ status: 'EXACT', evaluatedSubsets: 64, baseMinor: '15900000',
      executionAuthorityGranted: false, reservesCapital: false,
      comparisons: [{ grantRefs: ['extra'], incrementalMinor: '0' }, { grantRefs: ['window'], incrementalMinor: '0' },
        { grantRefs: ['extra', 'window'], incrementalMinor: '8800000', worstMinor: '24700000' }],
      recommendation: { breakEvenMinor: '8800000', maxSpendForStrictImprovementMinor: '8799999' } });
    expect(run()).toMatchObject({ uncoveredTargetMinor: '99984100000', bindingPeriods: [0, 1, 2, 3, 4],
      periods: ['OCCUPIED', 'OCCUPIED', 'OCCUPIED', 'PERMISSION_REQUIRED', 'PERMISSION_REQUIRED'],
      bindingDeadlines: ['C', 'D'], incumbent: { worstMinor: '15900000' } });
    // Independent value-first scheduling consumes hours 0 and 1 on A.
    let finish = 0, gross = 0n;
    const greedy = [...basis.jobs].sort((x, y) => Number(BigInt(y.valueMinor![0]!) - BigInt(x.valueMinor![0]!)));
    const selected: string[] = [];
    for (const job of greedy) if (finish + job.duration <= Math.min(job.due, basis.ordinaryPeriods)) {
      finish += job.duration;
      selected.push(job.origin);
      gross += BigInt(job.valueMinor![0]!);
    }
    expect([selected, gross]).toEqual([['A', 'D'], 13000000n]);
    basis.blockedMinor = '99999699';
    expect(compareMandatePermissions(basis, snapshot, now).recommendation?.maxSpendForStrictImprovementMinor).toBe('1');
    basis.budget.maxSubsets = 63;
    expect(compareMandatePermissions(basis, snapshot, now)).toMatchObject({ status: 'UNKNOWN', recommendation: null });
    basis.budget.maxSubsets = 64;
    basis.extension!.status = 'REVOKED';
    expect(compareMandatePermissions(basis, snapshot, now).recommendation).toBeNull();
    basis.jobs[0]!.amendment!.validUntil = cutAt;
    expect(run().pendingGrantRefs).toEqual([]);
    expect(compareMandatePermissions(basis, snapshot, now).comparisons).toEqual([]);
  });

  it('improves the short-budget incumbent over binary enumeration under identical information and limits', () => {
    const { basis, run } = crewCase(false, false);
    basis.budget.maxSubsets = 2;
    const reference = run();
    basis.search = 'RANKED';
    const contender = run();
    expect(contender.budget).toEqual(reference.budget);
    expect(contender.evaluatedSubsets).toBe(reference.evaluatedSubsets);
    expect(reference.incumbent!.worstMinor).toBe('8800000');
    expect(contender).toMatchObject({ status: 'INCOMPLETE', incumbent: { worstMinor: '15900000' },
      upperMinor: '15900000', gapMinor: '0' });
  });

  it('funds the largest simultaneous cost shock, including one blocked cent, without summing unrelated maxima', () => {
    const { basis, run, snapshot } = crewCase();
    basis.jobs = basis.jobs.slice(1, 3);
    const x = basis.jobs[0]!, y = basis.jobs[1]!;
    basis.worlds = ['freight', 'staff'];
    x.valueMinor = ['0', '90']; y.valueMinor = ['96', '0'];
    x.additionalCostMinor = ['19', '0']; y.additionalCostMinor = ['0', '21'];
    x.variableMinor = '2'; y.capitalMinor = '5';
    basis.charges = [{ id: 'once', members: ['B', 'C'], costMinor: '4' }];
    basis.fundsMinor = '350'; basis.blockedMinor = '18';
    // 350 - 18 - 300 - 2 - 5 - 4 - max(19,21) = 0.
    expect(run().incumbent).toMatchObject({ byWorldMinor: ['71', '63'], additionalCostMinor: ['19', '21'],
      worstWorlds: ['staff'], remainingLiquidityMinor: '0', commonMinor: '4', capitalMinor: '5' });
    const forged = structuredClone(run());
    forged.incumbent!.additionalCostMinor[1] = '20';
    const { planDigest: _old, ...body } = forged;
    forged.planDigest = epistemicHash(body);
    expect(() => verifyMandateSelection(basis, snapshot, forged, now)).toThrow(/independently/);
    basis.blockedMinor = '19';
    expect(run().choice).toBe('NO_ACTION');
    x.additionalCostMinor = ['1'];
    expect(run).toThrow();
    x.additionalCostMinor = ['-1', '0'];
    expect(run).toThrow();
  });

  it('honors owner calendars, execution and verification lags and dated required signatures', () => {
    const { basis, run } = crewCase();
    basis.jobs = basis.jobs.slice(0, 1);
    const job = basis.jobs[0]!;
    job.ownerCalendar = [false, false, true, true, false];
    job.verifyPeriods = 1;
    job.requiredSigners = [{ principalId: uid(20), grant: { ref: 'countersign', status: 'OFFERED',
      observedAt: cutAt, validUntil: until } }];
    expect(run()).toMatchObject({ choice: 'NO_ACTION', excluded: [{ origin: 'A', reason: 'SIGNATURE_MISSING' }] });
    job.requiredSigners[0]!.grant.status = 'ACCEPTED';
    expect(run().incumbent!.slots[0]).toEqual({ origin: 'A', start: 2, endExclusive: 4, deadline: 5 });
    job.ownerCalendar[3] = false;
    expect(run().choice).toBe('NO_ACTION');
    job.mandatory = true;
    expect(run().blockedOwners).toEqual([job.ownerId]);
    job.requiredSigners[0]!.grant.status = 'REVOKED';
    expect(run).toThrow(/stale/);
    job.ownerCalendar.pop();
    expect(run).toThrow(/calendar/);
  });

  it('checks a 64-origin beam against a known optimum and retains the global price bound across truncation', () => {
    const { basis, run, snapshot } = crewCase(false, false);
    const template = basis.jobs[3]!;
    basis.jobs = Array.from({ length: 64 }, (_, i) => ({ ...template, origin: 'J' + String(i).padStart(2, '0'),
      valueMinor: [String(1000 + i)], due: i >= 50 ? 1 : 3 }));
    const checked = run();
    // At most one of the fourteen largest jobs fits in hour 0.
    expect(checked).toMatchObject({ search: 'RANKED', status: 'INCOMPLETE', proof: 'CAPACITY_RELAXATION',
      evaluatedSubsets: 64, incumbent: { worstMinor: '3160' }, upperMinor: '3160', gapMinor: '0' });
    expect(checked.incumbent!.slots.map(s => s.origin)).toEqual(['J48', 'J49', 'J63']);
    const forged = structuredClone(checked);
    forged.incumbent!.slots[2]!.start = 1;
    expect(() => verifyMandateSelection(basis, snapshot, forged, now)).toThrow();
    basis.jobs.reverse();
    expect(run().incumbent).toEqual(checked.incumbent);
    basis.budget.maxSubsets = 1;
    expect(run()).toMatchObject({ choice: 'NO_ACTION', gapMinor: '3160' });
    basis.jobs[0]!.mandatory = true;
    expect(run().choice).toBe('OBLIGATIONS_ONLY');
    basis.search = 'ENUMERATE';
    expect(run).toThrow(/six jobs/);
    basis.search = 'RANKED';
    for (const j of basis.jobs.slice(0, 4)) j.mandatory = true;
    expect(run()).toMatchObject({ status: 'INFEASIBLE', proof: 'OBLIGATION_CONFLICT',
      blockedOwners: [template.ownerId], incumbent: null, upperMinor: null, gapMinor: null });
  });

  it('retains the conditional credit revision and removes a withdrawn comparison from the next cut', () => {
    const { basis, snapshot, run } = crewCase();
    const original = run();
    const next = structuredClone(basis);
    const job = next.jobs[0]!;
    job.observedAt = new Date(now + 1000).toISOString();
    job.valueMinor = [String(15000000n - 5000000n - 1200000n - 2000000n)];
    job.revision++;
    next.cutDigest = epistemicHash({ prior: basis.cutDigest, creditMinor: '2000000' });
    next.setDigest = epistemicHash(next.jobs);
    expect(() => produceMandateAllocation(next, snapshot, now)).toThrow(/stale/);
    next.knowledgeAt = job.observedAt;
    const credited = certifyMandateSelection(next, snapshot, produceMandateAllocation(next, snapshot, now + 1000), now + 1000);
    expect(credited.incumbent!.worstMinor).toBe('22700000');
    const last = structuredClone(next);
    last.knowledgeAt = new Date(now + 2000).toISOString();
    last.jobs[0]!.observedAt = last.knowledgeAt;
    last.jobs[0]!.valueMinor = null;
    last.jobs[0]!.revision++;
    last.cutDigest = epistemicHash({ prior: next.cutDigest, comparison: 'WITHDRAWN' });
    last.setDigest = epistemicHash(last.jobs);
    const revised = certifyMandateSelection(last, snapshot, produceMandateAllocation(last, snapshot, now + 2000), now + 2000);
    expect(revised).toMatchObject({ coverage: 'SUBSET', excluded: [{ origin: 'A', reason: 'UNKNOWN_VALUE' }],
      incumbent: { worstMinor: '15900000' }, executionAuthorityGranted: false });
    expect(() => verifyMandateSelection(last, snapshot, credited, now + 2000)).toThrow(/independently/);
    expect([original.incumbent!.worstMinor, credited.incumbent!.worstMinor]).toEqual(['24700000', '22700000']);
  });

  it('keeps each accepted opening under a lost hour and never converts a pending S5 intent into a free slot', () => {
    for (const i of [1, 2]) {
      const { basis, snapshot, run, reseal } = crewCase(true, true, '11110');
      const j = basis.jobs[i]!;
      const quantities = ['1', '0', '0', '0', '0', '0'];
      snapshot.outstanding.push({ reservationRef: profitRef('intent', 'S5'), certificateRef: profitRef('prior', 'S5'),
        status: 'CONSUMPTION_PENDING', policyRefs: [profitRef(j.origin, 'S4')], effectRefs: [],
        envelopes: [{ resourceId: 'crew', unit: 'crew', kind: 'OCCUPANCY', horizon: basis.horizon,
          quantities, minimumQuantities: [...quantities] }] });
      basis.snapshotDigest = reseal();
      j.mandatory = true; j.reservationId = 'intent'; j.fixedStart = 0;
      const plan = run();
      expect(plan.incumbent!.worstMinor).toBe('20500000');
      expect(plan.incumbent!.slots.find(s => s.origin === j.origin)?.start).toBe(0);
      snapshot.outstanding[0]!.status = 'UNKNOWN_OUTCOME';
      basis.snapshotDigest = reseal();
      expect(run).toThrow(/stale/);
    }
  });
});
