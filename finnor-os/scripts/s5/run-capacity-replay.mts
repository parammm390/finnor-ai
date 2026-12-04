import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { gunzipSync } from 'node:zlib';
import pg from 'pg';
import { closePool } from '@finnor/db';
import { allocationRef as buildAllocationRef, epistemicHash, restoreInterventionControlAdapter, synthesizeContingentControl } from '@finnor/epistemic-runtime';
import { readEnterpriseControlDecisionContext } from '../../packages/private-equity/src/enterprise-control';
import { migrate } from '../../packages/db/migrate';
import { POST } from '../../apps/api/app/api/allocations/[operation]/route';
import { httpFixture } from '../r4/http-fixture.mjs';
import { createUpstreamFixtureSupport, ownerFixtureReference as ref } from './owner-fixture.mjs';

const [stage, root, lane = 'baseline', counts = '4,8,14,15,24,31,32,33,3200', repetitions = '3'] = process.argv.slice(2);
assert(root && stage && ['seed', 'extend', 'run'].includes(stage));
const baseUrl = process.env.S5_REPLAY_ADMIN_URL;
assert(baseUrl && ['127.0.0.1','localhost'].includes(new URL(baseUrl).hostname),
  'A dedicated local PostgreSQL replay cluster is required');
const target = Number(process.env.S5_REPLAY_POPULATION ?? 3200);
const url = (database: string, asApplication = false) => {
  const value = new URL(baseUrl);
  value.pathname = '/' + database;
  if (asApplication) {
    value.username = 'finnor_app';
    value.password = '';
  }
  return value.href;
};
const system = new pg.Client({ connectionString: url('postgres') });
await system.connect();
const database = stage === 'run' ? 's5_trial_' + randomUUID().replaceAll('-', '') : 's5_seed';
if (stage !== 'extend') {
  await system.query(stage === 'seed' ? 'CREATE DATABASE s5_seed' : `CREATE DATABASE ${database} TEMPLATE s5_seed`);
}
if (stage === 'seed') await migrate(url(database));
const admin = new pg.Client({ connectionString: url(database) });
await admin.connect();
await admin.query('ALTER ROLE finnor_app LOGIN');
await admin.query("SET app.test_vertical_mode='explicit'");
process.env.DATABASE_URL = url(database, true);
process.env.FINNOR_S4_POLICY_STORE = join(root, 'policy');
process.env.FINNOR_S3_MODEL_STORE = join(root, 'model');
const auth = await httpFixture(admin);
const write = async (name: string, value: unknown) => writeFile(join(root, name), JSON.stringify(value) + '\n');
const label = (i: number) => 'offer-' + String(i).padStart(4, '0');
const value = (i: number) => ((i * 7907 + 643) % 8191) * 8 + i % 8 + 1;
const offer = (i: number) => ({ label: label(i), group: i % 8, cash: 10, seats: 1, low: value(i), high: value(i) + 1 });
type Sql = { sql: string; from: number; to: number; backend: number; portfolioLock: boolean };
type Phase = { name: string; elapsedMs: number };
const queries = new AsyncLocalStorage<{ t: number; trace: Sql[]; phases: Phase[] }>();
channel('finnor.s5.clear.phase').subscribe(message => queries.getStore()?.phases.push(message as Phase));
const operations: Array<{op:string;http:number;state?:string;ms:number;nodeCpuMs:number;queries:number}> = [];
if (stage === 'run') {
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const tracker = queries.getStore();
    if (!tracker || typeof args.at(-1) === 'function') return Reflect.apply(original, this, args);
    const sql = String(typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string })?.text ?? '').replace(/\s+/g, ' ');
    const from = performance.now() - tracker.t;
    const backend=(this as unknown as {processID:number}).processID;
    const portfolioLock=Array.isArray(args[1])&&typeof args[1][0]==='string'&&args[1][0].startsWith('s5-portfolio:')&&sql.includes('pg_advisory_xact_lock');
    const result = Reflect.apply(original, this, args) as Promise<unknown>;
    return result.finally(() => tracker.trace.push({ sql, from, to: performance.now() - tracker.t, backend, portfolioLock }));
  } as typeof original;
}
let token: string | undefined;
async function api(f: { tenant: string; principal: string }, op: string, body: unknown, handler = POST, bearer?: string) {
  token ??= await auth.issue(f.tenant, f.principal);
  const encodedAt=performance.now();
  const bytes = JSON.stringify(body), trace: Sql[] = [], phases: Phase[] = [];
  const compressed=stage==='run'&&lane.startsWith('candidate')&&op==='clear'&&Buffer.byteLength(bytes)>2*1024*1024;
  const payload=compressed?gzipSync(bytes,{level:1}):bytes;
  const clientEncodeMs=performance.now()-encodedAt;
  const req = new Request('http://127.0.0.1/api/allocations/' + op, {
    method: 'POST', headers: { authorization: 'Bearer ' + (bearer ?? token), 'content-type': 'application/json', ...(compressed?{'content-encoding':'gzip'}:{}) }, body: payload,
  });
  const elapsed = performance.now(), cpu = process.cpuUsage();
  const reply = await queries.run({ t: elapsed, trace, phases }, () => handler(req, { params: Promise.resolve({ operation: op }) }));
  const json = await reply.text(), used = process.cpuUsage(cpu);
  const lock = trace.filter(row => row.portfolioLock);
  const commits = trace.filter(row => row.sql === 'COMMIT' || row.sql === 'ROLLBACK');
  const decoded=JSON.parse(json),ms=performance.now()-elapsed,nodeCpuMs=(used.user+used.system)/1000;
  if(stage==='run') operations.push({op,http:reply.status,state:decoded.status??decoded.code,ms,nodeCpuMs,queries:trace.length});
  return { http: reply.status, status: reply.status, body: decoded, ms, nodeCpuMs, clientEncodeMs, phases,
    nodePeakKiB:process.resourceUsage().maxRSS,
    inputBytes: Buffer.byteLength(bytes), wireBytes: Buffer.byteLength(payload), outputBytes: Buffer.byteLength(json),
    sql: { calls: trace.length, lockWaitMs: lock.map(row => row.to - row.from),
      lockHeldThroughCommitMs: lock.map(row => (commits.find(c => c.backend===row.backend && c.from >= row.to)?.to ?? row.to) - row.to), trace } };
}
const take = (r: Awaited<ReturnType<typeof api>>) => { assert.equal(r.http, 200, JSON.stringify(r.body).slice(0, 1500)); return r.body; };
function expected(offers: ReturnType<typeof offer>[], capacity: number) {
  // Independent partition-matroid rank reference on this corpus. Every programme
  // consumes one seat and ten cash. Both utility worlds have the same ordering.
  const ranked = [...offers].sort((a, b) => b.low - a.low);
  const groups = new Set<number>();
  const selected = ranked.filter(o => { if (groups.has(o.group)) return false; groups.add(o.group); return true; }).slice(0, capacity);
  return { labels: selected.map(o => o.label).sort(), objective: String(selected.reduce((sum, o) => sum + o.low, 0)) };
}
function enumerate(offers: ReturnType<typeof offer>[], capacity: number) {
  let best = 0;
  for (let mask = 0; mask < 2 ** offers.length; mask++) {
    const subset = offers.filter((_, i) => mask & (1 << i));
    if (subset.length > capacity || new Set(subset.map(o => o.group)).size !== subset.length) continue;
    const low = subset.reduce((sum, o) => sum + o.low, 0), high = subset.reduce((sum, o) => sum + o.high, 0);
    best = Math.max(best, Math.min(low, high));
  }
  return String(best);
}
try {
  if (stage !== 'run') {
    const day = 86400000, begin = new Date(Math.floor(Date.now() / day) * day - 128 * day).toISOString();
    const generated = spawnSync(process.env.FINNOR_S3_PYTHON!, ['scripts/s3/reference.py'], {
      input: JSON.stringify({ operation: 'equivalent' }), encoding: 'utf8',
    });
    assert.equal(generated.status, 0, generated.stderr);
    const helpers = createUpstreamFixtureSupport({ admin: () => admin, generatedRows: JSON.parse(generated.stdout).rows, begin, day,
      fixtures: {}, api, artifact: async (name: string, data: unknown) => { if (name.endsWith('scientific-input.json')) await write('scientific-input.json', data); } });
    const existing = stage === 'extend' ? JSON.parse(await readFile(join(root, 'frozen.json'),'utf8')) : null;
    const f = existing ? {...existing, name:'allocator-capacity', policies:[], labels:{}, model:{ref:existing.source},
      ctx:{auth:{tenantId:existing.tenant, userId:existing.principal, employeeId:existing.principal, role:'owner'}}}
      : await helpers.fixture('allocator-capacity', 1, [
        { id: 'cash', unit: 'USD', capacity: 60, totalLimit: 60 },
        { id: 'seat', unit: 'seat', capacity: 6, totalLimit: 6 },
    ]);
    if (!existing) {
      await helpers.policy(f, 'initial-hold', { cash: 20 }, { seat: 2 });
      await helpers.policy(f, 'late-A', { cash: 10 }, { seat: 1 });
      await helpers.policy(f, 'late-B', { cash: 10 }, { seat: 1 });
      await helpers.resource(f, 'cash', 'USD', 'STOCK', ['60', '60']);
      await helpers.resource(f, 'seat', 'seat', 'OCCUPANCY', ['6', '6']);
    }
    // Generate the portfolio by replaying S4 against one retained S3 kernel.
    // The owner issued the template, the opening hold and both late policies
    // via signed operations. Only fixture installation writes these files.
    const templateRef = existing ? existing.policies.find((p:any)=>p.label===label(0)).ref
      : (await helpers.policy(f, label(0), { cash: 10 }, { seat: 1 })).ref;
    const { policy:template, model, kernel } = await readEnterpriseControlDecisionContext(f.ctx, templateRef);
    const dynamics = restoreInterventionControlAdapter(model, kernel);
    const store = join(root, 'policy', f.tenant, f.principal);
    for (let i = existing?.offers.length??1; i < target; i++) {
      const proposal = label(i), problem = structuredClone(template.problem);
      problem.id = f.name + '-' + proposal;
      problem.actions.find((action: any) => action.kind === 'INTERVENE')!.id = 'programme-' + proposal;
      const input = { problem, protocols: [], kernelRef: kernel.ref, kernelCompute: kernel.compute };
      const digest = epistemicHash(input);
      const result = await synthesizeContingentControl({ mandate: f.mandate, problem, dynamics, instruments: [],
        inputArtifactRef: { owner: 'S4', id: 'control-input:' + digest, version: 's4-input-v1', contentDigest: digest },
        beliefPins: template.bindings.beliefPins, validUntilCap: template.validUntil });
      assert.equal(result.status, 'POLICY_AVAILABLE', JSON.stringify(result.reasons));
      assert(result.policy);
      await writeFile(join(store, 'inputs', digest + '.json'), JSON.stringify(input), { mode: 0o400, flag: 'wx' });
      await writeFile(join(store, 'policies', result.policy.ref.contentDigest + '.json'), JSON.stringify(result.policy), { mode: 0o400, flag: 'wx' });
      f.policies.push(result.policy); f.labels[result.policy.ref.id] = proposal;
      if ((i + 1) % 400 === 0) console.log('Replayed', i + 1, 'S4 offers from the frozen kernel');
    }
    f.policies = f.policies.map((p: any) => ({ ref: p.ref, model: p.bindings.modelRef, rootNodeId: p.rootNodeId,
      action: p.nodes.find((n: any) => n.id === p.rootNodeId)?.actionId, demandDigest: p.demand.contentDigest, label: f.labels[p.ref.id] }));
    if(existing)f.policies=[...existing.policies,...f.policies];
    assert(f.policies.every((p: any) => p.action === 'programme-' + p.label), 'Every offered policy consumes its fixture demand');
    await write('frozen.json', { tenant: f.tenant, principal: f.principal, mandate: f.mandate, resources: f.resources, policies: f.policies,
      opening: { cash: 60, seats: 6, openingHoldCash: 20, openingHoldSeats: 2 },
      proof: { exactIntegerOptimum: true, maximumNormalizedGap: f.mandate.scoring.maxRegret, deadlineMs: f.mandate.search.deadlineMs,
        nodes: f.mandate.search.maxExpansions, affinity: 'one CPU', benchmarkCases: [4, 8, 14, 15, 24, 31, 32, 33, 3200] },
      offers: Array.from({ length: target }, (_, i) => offer(i)), source: f.model.ref, settlementAllowed: false });
  } else {
    const f = JSON.parse(await readFile(join(root, 'frozen.json'), 'utf8'));
    const groups = new Map(f.policies.map((p: any) => [p.label, p]));
    const countList = counts.split(',').map(Number);
    function request(offers: ReturnType<typeof offer>[], key: string, forceLate = false) {
      const policies = offers.map(o => groups.get(o.label) as any);
      const body = { schema: 'finnor.joint-allocation-model.v1', tenantId: f.tenant, principalId: f.principal,
        mandateRef: f.mandate.ref, rightsRef: f.mandate.rightsRef, sourceRefs: [f.source],
        knowledgeAt: f.mandate.knowledgeAt, validUntil: f.mandate.validUntil,
        qualification: 'SUPPLIED_JOINT_FINITE_SCENARIOS_UNADMITTED', ambiguity: 'FIXED_COMPLETE_JOINT_PATHS_NO_PROBABILITIES',
        completeness: 'ALL_MATERIAL_INTERFERENCE_AND_COMPATIBILITY_DECLARED', assumptions: ['Signed S5 capacity replay fixed supplied payoffs.'],
        omittedModelGap: 'UNKNOWN', identificationGap: 'UNKNOWN',
        scenarios: ['low', 'high'].map(world => ({ id: world, sharedMechanismRef: ref('common-' + world), baseValue: '0',
          policyPaths: policies.map(p => ({ policyRef: p.ref, nodeIds: [p.rootNodeId] })),
          terms: offers.map((o, i) => ({ policyIds: [policies[i].ref.id], value: String(world === 'low' ? o.low : o.high), evidenceRef: ref('fixed-payoff', 'BUSINESS_OWNER') })) })),
        choiceConstraints: [...new Set(offers.map(o => o.group))].map(group => ({ id: 'exclusive-' + group,
          policyIds: policies.filter((_, i) => offers[i]!.group === group).map(p => p.ref.id), minimum: forceLate ? 1 : 0, maximum: 1,
          sourceRef: ref('fixed-exclusivity', 'BUSINESS_OWNER') })),
      };
      return { mandate: f.mandate, policyRefs: policies.map(p => p.ref), resourceRefs: f.resources.map((r: any) => r.ref),
        jointModel: { ...body, ref: buildAllocationRef('BUSINESS_OWNER', 'joint-allocation-model', body, 's5-joint-model-v1') },
        demandBindings: policies.flatMap(p => [{ policyRef: p.ref, dimensionId: 'cash', component: 'TOTAL', resourceId: 'cash', conversion: 'IDENTICAL_UNIT_NO_CONVERSION' },
          { policyRef: p.ref, dimensionId: 'seat', component: 'OCCUPANCY', resourceId: 'seat', conversion: 'IDENTICAL_UNIT_NO_CONVERSION' }]),
        funding: policies.map(p => ({ policyRef: p.ref, actionCostResourceId: null, terminalLiabilityResourceId: null, humanSecondsResourceId: null })),
        idempotencyKey: key };
    }
    const rejected=await api(f,'resources',{},POST,'not-a-jwt');
    assert.equal(rejected.http,401);
    const initial = take(await api(f, 'clear', request([{ label: 'initial-hold', group: 0, cash: 20, seats: 2, low: 100, high: 101 }], 'initial-hold')));
    assert.equal(initial.status, 'FEASIBLE');
    assert.equal(initial.reservation.envelopes.find((e: any) => e.resourceId === 'cash').quantities[0], '20');
    const elapsedCases: Array<{ n:number; proofPass:boolean }> = [];
    let scored: any;
    for (const n of countList) {
      const offers = (f.offers as ReturnType<typeof offer>[]).slice(0, n);
      assert.equal(offers.length, n);
      const reference = expected(offers, 4);
      if (n <= 16) assert.equal(enumerate(offers, 4), reference.objective);
      for (let repeat = 0; repeat < Number(repetitions); repeat++) {
        const key = 'portfolio-' + n + '-' + repeat, input = request(offers, key);
        const result = await api(f, 'clear', input);
        const { certificate, reservation, decisionUsage, compute } = result.body;
        const selected = new Set<string>(certificate?.check.selectedPolicyIds ?? []);
        const selectedLabels = offers.filter(o => selected.has((groups.get(o.label) as any).ref.id)).map(o => o.label).sort();
        const decision = { status: result.body.status ?? result.body.code, reasons: result.body.reasons ?? result.body.error, selectedLabels,
          objective: certificate?.check.objective, upper: certificate?.optimization.upperBound, strength: certificate?.optimization.strength,
          gap: certificate?.optimization.normalizedGapUpperBound, ref: certificate?.ref, reservation, decisionUsage, compute };
        const { body: _body, ...timing } = result;
        const proofPass = result.http === 200 && decision.status === 'FEASIBLE' && decision.objective === reference.objective &&
          typeof decision.upper==='string' && decision.upper.split('.')[0]===reference.objective &&
          Number(decision.gap) <= f.mandate.scoring.maxRegret && JSON.stringify(selectedLabels) === JSON.stringify(reference.labels) &&
          decisionUsage.elapsedMs < f.mandate.search.deadlineMs && result.ms < f.mandate.search.deadlineMs;
        const row = { n, repeat, reference, proofPass, decision, ...timing };
        elapsedCases.push(row);
        await appendFile(join(root, lane + '-trials.jsonl'), JSON.stringify(row) + '\n');
        console.log(JSON.stringify({ n, repeat, status: decision.status, selectedLabels, proofPass, ms: result.ms, cpu: result.nodeCpuMs, bytes: result.inputBytes, objective: decision.objective, upper: decision.upper }));
        if (reservation) {
          if(n===32&&repeat===0){
            const read=take(await api(f,'read',{allocationRef:certificate.ref}));
            assert.equal(read.problem.policies.length,32);
            assert(read.problem.policies.every((policy:any,i:number)=>policy.ref.id===input.policyRefs[i].id));
          }
          if (lane.startsWith('candidate') && n === target && repeat === Number(repetitions) - 1) scored = { input, decision, certificate };
          else take(await api(f, 'release', { allocationRef: certificate.ref, idempotencyKey: key + '-release' }));
        }
      }
    }
    if (scored) {
      const allocationRef = scored.certificate.ref;
      const validation = take(await api(f, 'validate', { allocationRef }));
      console.log(JSON.stringify({lifecycle:'validate',status:validation.status}));
      assert.equal(validation.status, 'CURRENT');
      const before = take(await api(f, 'read', { allocationRef }));
      assert.equal(before.reservation.status, 'RESERVED');
      const {ref: problemRef, evidenceArchive, ...original} = before.problem;
      const evidence = JSON.parse(gunzipSync(Buffer.from(evidenceArchive.base64,'base64')).toString('utf8'));
      assert.equal(evidence.policies.length,target);
      assert.deepEqual(evidence.policies.map((policy: any) => policy.ref),scored.input.policyRefs);
      assert.deepEqual(buildAllocationRef('S5','allocation-problem',{...original,...evidence}),problemRef);
      const retry = take(await api(f,'clear',scored.input));
      assert.deepEqual(retry.reservation.ref,before.reservation.ref);
      assert.equal(before.certificate.check.objective, expected(f.offers.slice(0, target), 4).objective);
      const late = ['late-A', 'late-B'].map((label, i) => ({ label, group: i, cash: 10, seats: 1, low: 200 + i, high: 201 + i }));
      const blocked = take(await api(f, 'clear', request(late, 'late-blocked', true)));
      assert.equal(blocked.status, 'INFEASIBLE'); assert.equal(blocked.reservation, null);
      const winner = groups.get(scored.decision.selectedLabels[0]) as any;
      const use = { allocationRef, policyRef: winner.ref, idempotencyKey: 'winner-one-use',
        decision: { knowledgeAt: new Date().toISOString(), period: 0, actionHistory: [], observations: [], rightsRef: f.mandate.rightsRef, obligations: [], allocationRefs: [allocationRef] } };
      console.log(JSON.stringify({lifecycle:'late-arrival',status:blocked.status}));
      const parallel = await Promise.all([api(f, 'consume', use), api(f, 'consume', use)]);
      const replay = take(await api(f, 'consume', use));
      const duplicate = await api(f, 'consume', { ...use, idempotencyKey: 'another-key-same-node' });
      assert(parallel.some(r => r.http === 200), JSON.stringify(parallel.map(r => r.body)).slice(0, 1200));
      for (const call of parallel.filter(r => r.http === 200)) assert.deepEqual(call.body.consumption.ref, replay.consumption.ref);
      assert.equal(duplicate.http, 409, JSON.stringify(duplicate.body));
      console.log(JSON.stringify({lifecycle:'duplicate-consumption',http:duplicate.http}));
      const after = take(await api(f, 'read', { allocationRef }));
      assert.equal(after.consumptions.length, 1); assert.equal(after.reservation.status, 'CONSUMPTION_PENDING');
      assert.deepEqual(after.reservation.envelopes, before.reservation.envelopes);
      const refusedRelease = await api(f, 'release', { allocationRef, idempotencyKey: 'unsafe-release' });
      assert.equal(refusedRelease.http, 422);
      const released = take(await api(f, 'release', { allocationRef: initial.certificate.ref, idempotencyKey: 'release-opening' }));
      assert.equal(released.reservation.status, 'RELEASED');
      const lateCleared = take(await api(f, 'clear', request(late, 'late-after-release', true)));
      assert.equal(lateCleared.status, 'FEASIBLE');
      assert.equal(lateCleared.reservation.envelopes.find((e: any) => e.resourceId === 'cash').quantities[0], '20');
      const { ref: current, revision: _r, priorRef: _p, ...resource } = f.resources.find((r: any) => r.resourceId === 'cash');
      const replacement = take(await api(f, 'resource', { resource: { ...resource, availability: resource.availability.map((row:any)=>({...row,amount:'55'})), sourceRef: ref('revised-cash-source', 'BUSINESS_OWNER') }, expectedRef: current }));
      const stale = take(await api(f, 'validate', { allocationRef: lateCleared.certificate.ref }));
      assert.equal(stale.status, 'STALE_INPUT');
      const staleUse = await api(f, 'consume', { ...use, allocationRef: lateCleared.certificate.ref, policyRef: (groups.get('late-A') as any).ref,
        idempotencyKey: 'stale-consumption', decision: { ...use.decision, knowledgeAt: new Date().toISOString(), allocationRefs: [lateCleared.certificate.ref] } });
      assert.equal(staleUse.http,409);
      const secondWinner=groups.get(scored.decision.selectedLabels[1]) as any;
      const staleScaledUse=await api(f,'consume',{...use,policyRef:secondWinner.ref,idempotencyKey:'scaled-stale-consumption',
        decision:{...use.decision,knowledgeAt:new Date().toISOString()}});
      assert.equal(staleScaledUse.http,409);
      const staleRead = take(await api(f, 'read', { allocationRef: lateCleared.certificate.ref }));
      assert.equal(staleRead.consumptions.length, 0); assert.deepEqual(staleRead.reservation.envelopes, lateCleared.reservation.envelopes);
      const staleReleased = take(await api(f, 'release', { allocationRef: lateCleared.certificate.ref, idempotencyKey: 'release-stale-untouched' }));
      assert.equal(staleReleased.reservation.status, 'RELEASED');
      f.resources = f.resources.map((r:any)=>r.resourceId==='cash'?replacement:r);
      const gapInput=request(f.offers.slice(0,33),'unproven-with-half-unit-lp-gap');
      const unproven = take(await api(f,'clear',gapInput));
      assert.equal(unproven.status,'SEARCH_EXHAUSTED',JSON.stringify(unproven.reasons));
      assert(unproven.reasons.includes('INDEPENDENT_GAP_EXCEEDS_MANDATE'));
      assert.equal(unproven.reservation,null);
      console.log(JSON.stringify({lifecycle:'revised-resource',validation:stale.status,retainedGap:unproven.status}));
      const { rows: reservations } = await admin.query('SELECT allocation_digest,status,envelopes,revocation_reason FROM finnor_os.s5_reservations WHERE tenant_id=$1 ORDER BY updated_at', [f.tenant]);
      const { rows: consumptions } = await admin.query('SELECT body FROM finnor_os.s5_consumptions WHERE tenant_id=$1', [f.tenant]);
      assert.equal(consumptions.length, 1);
      const held = reservations.filter(r => r.status !== 'RELEASED');
      assert.equal(held.length, 1); assert.equal(held[0].envelopes.find((e: any) => e.resourceId === 'cash').quantities[0], '40');
      const { rows: events } = await admin.query("SELECT body FROM finnor_os.s5_experience WHERE tenant_id=$1 AND body->>'type' IN ('REFUSAL','INVALIDATION') ORDER BY recorded_at", [f.tenant]);
      await write(lane + '-lifecycle.json', { validation, before: { certificate: before.certificate, reservation: before.reservation, consumptions: before.consumptions },
        blocked, parallel, replay, duplicate, after: { reservation: after.reservation, consumptions: after.consumptions }, refusedRelease, released, lateCleared,
        replacement, stale, staleUse, staleScaledUse, unproven, staleRead: { reservation: staleRead.reservation, consumptions: staleRead.consumptions }, staleReleased, reservations, consumptions, events });
      await write(lane + '-offered.json', { requestDigest: createHash('sha256').update(JSON.stringify(scored.input)).digest('hex'), input: scored.input,
        rows: f.offers.slice(0, target).map((o: ReturnType<typeof offer>) => ({ ...o, ...(groups.get(o.label) as any), status: scored.decision.selectedLabels.includes(o.label) ? 'SELECTED' : 'ELIGIBLE_NOT_SELECTED' })),
        check: scored.certificate.check, proof: scored.certificate.optimization, openingReservation: initial.reservation });
    }
    await write(lane + '-summary.json', { trials: elapsedCases, operations, realSignedRequests: operations.length, remoteIssuerUserCalls: auth.observed.authenticatedUsers });
    const expectedLimit = lane.startsWith('candidate') ? target : 32;
    assert(elapsedCases.filter(row=>row.n<=expectedLimit).every(row=>row.proofPass), 'Required clearing missed its proof or decision gate');
    if(lane.startsWith('candidate')&&countList.includes(target))assert(scored,'Scaled reservation and lifecycle required');
  }
} finally {
  await auth.close();
  await closePool();
  await admin.end();
  if (stage === 'run') await system.query(`DROP DATABASE ${database} WITH (FORCE)`);
  await system.end();
}
