import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { migrate } from '../../packages/db/migrate';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { beforeAll, expect, it, vi } from 'vitest';
import { closePool, withTenantTransaction } from '@finnor/db';
import { POST } from '../../apps/api/app/api/allocations/[operation]/route';
import { requireContext } from '../../apps/api/lib/auth';
import { createUpstreamFixtureSupport } from '../../scripts/s5/owner-fixture.mts';
import type { SelectionBasis } from '../../packages/shared-types/src/selection-v1';
import { prepareEnterpriseDurableObligation, readEnterpriseDurableObligation } from '../../packages/private-equity/src/enterprise-obligations';
import { readAllocationSnapshot } from '../../packages/private-equity/src/allocation-store';
import { selectMandatePlan, assessMandatePermissions, revalidateMandatePlanTx, reserveMandatePlan, prepareMandateIntent, revalidateMandateIntentTx,
  type MandateReview, type SelectionHandoff } from '../../packages/orchestration/src/mandate-selection';
import { epistemicHash } from '../../packages/epistemic-runtime/src/source-precedence';
import { verifyAllocationCertificate } from '../../packages/epistemic-runtime/src/allocation-checker';

function disposable(variable: string, role: string) {
  const url = new URL(process.env[variable]!);
  if (!['postgresql:', 'postgres:'].includes(url.protocol) || url.host !== '127.0.0.1:55404' ||
      url.pathname !== '/m17_04_test' || url.username !== role || url.search || url.hash ||
      process.env.NODE_ENV !== 'test' || process.env.AUTH_DEV_BYPASS || !process.env.FINNOR_S3_PYTHON ||
      !process.env.FINNOR_S5_PYTHON || !process.env.FINNOR_S4_POLICY_STORE || !process.env.FINNOR_S3_MODEL_STORE)
    throw new Error('Dedicated local selection test cluster and stores required');
  return url.href;
}

// The shared CI database runs with auth bypass. Keep this signed journey on
// its own loopback cluster, with a separate non-owner application connection.
beforeAll(async () => {
  if (process.env.FINNOR_04_EMBEDDED !== '1') return;
  const root = await mkdtemp(join(tmpdir(), 'mandate-selection-'));
  const password = randomUUID();
  const cluster = new EmbeddedPostgres({
    databaseDir: join(root, 'db'), user: 'postgres', password, port: 55404, persistent: false,
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1', '-c', 'unix_socket_directories=', '-c', 'track_commit_timestamp=on'],
    onLog: () => undefined,
  });
  let started = false;
  async function cleanup() {
    await closePool();
    if (started) await cluster.stop();
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
  try {
    await closePool();
    vi.stubEnv('AUTH_DEV_BYPASS', undefined);
    vi.stubEnv('FINNOR_TEST_MANAGED_EXTENSIONS', 'omit');
    vi.stubEnv('FINNOR_S3_MODEL_STORE', join(root, 'models'));
    vi.stubEnv('FINNOR_S4_POLICY_STORE', join(root, 'policies'));
    vi.stubEnv('FINNOR_S3_PYTHON', process.env.FINNOR_04_S3_PYTHON);
    vi.stubEnv('FINNOR_S5_PYTHON', process.env.FINNOR_04_S5_PYTHON);
    const target = '127.0.0.1:55404/m17_04_test';
    vi.stubEnv('ADMIN_DATABASE_URL', `postgres://postgres:${password}@${target}`);
    vi.stubEnv('DATABASE_URL', `postgres://finnor_app:${password}@${target}`);
    await cluster.initialise();
    await cluster.start();
    started = true;
    await cluster.createDatabase('m17_04_test');
    await migrate(disposable('ADMIN_DATABASE_URL', 'postgres'));
    const owner = cluster.getPgClient('m17_04_test', '127.0.0.1');
    await owner.connect();
    try {
      await owner.query(`ALTER ROLE finnor_app LOGIN PASSWORD '${password}'`);
    } finally {
      await owner.end();
    }
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}, 90000);

// The issuer is ephemeral. Only its public key is served. Every handler,
// including readback, verifies the token and resolves its actor from the DB.
it.skipIf(process.env.FINNOR_04_DISPOSABLE !== '1' && process.env.FINNOR_04_EMBEDDED !== '1')('serializes two signed S5 claims for one unit and invalidates the losing plan', async () => {
  disposable('DATABASE_URL', 'finnor_app');
  const admin = new pg.Client({ connectionString: disposable('ADMIN_DATABASE_URL', 'postgres') });
  const name = 'crew-' + randomUUID().slice(0, 8);
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomUUID(), iat = Math.floor(Date.now() / 1000);
  const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const text = encode({ alg: 'RS256', typ: 'JWT', kid }) + '.' + encode({
    email: name + '@s5.example.test', sub: randomUUID(), session_id: randomUUID(), aud: 'authenticated',
    role: 'authenticated', iat, exp: iat + 300,
  });
  const signature = sign('RSA-SHA256', Buffer.from(text), privateKey);
  const token = text + '.' + signature.toString('base64url');
  signature[0] = signature[0]! ^ 1;
  const corrupt = text + '.' + signature.toString('base64url');
  const issuer = createServer((req, res) => {
    if (req.method !== 'GET' || req.url?.split('?')[0] !== '/auth/v1/.well-known/jwks.json')
      return res.writeHead(401).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }],
    }));
  });
  const request = (op: string, body: unknown, bearer = token) => new Request('http://127.0.0.1/api/allocations/' + op, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + bearer },
    body: JSON.stringify(body),
  });
  async function api(_fixture: unknown, operation: string, body: unknown, handler = POST, bearer = token) {
    const result = await handler(request(operation, body, bearer), { params: Promise.resolve({ operation }) });
    return { status: result.status, body: await result.json() };
  }
  await admin.connect();
  try {
    issuer.listen(55405, '127.0.0.1');
    await once(issuer, 'listening');
    vi.stubEnv('SUPABASE_URL', 'http://127.0.0.1:55405');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', randomUUID());
    vi.stubEnv('FINNOR_AUTH_PROVIDER', 'supabase');
    await admin.query("SET app.test_vertical_mode='explicit'");
    const day = 86400000;
    const begin = new Date(Math.floor(Date.now() / day) * day - 128 * day).toISOString();
    const generatedRows = JSON.parse(execFileSync(process.env.FINNOR_S3_PYTHON!, ['scripts/s3/reference.py'], {
      input: JSON.stringify({ operation: 'equivalent' }), encoding: 'utf8', timeout: 30000,
    })).rows;
    const artifacts = new Map<string, unknown>();
    const { fixture, policy, resource, clearing, decision } = createUpstreamFixtureSupport({
      admin: () => admin, generatedRows, day, begin, fixtures: {}, api,
      artifact: async (k, v) => artifacts.set(k, v),
    });
    const f = await fixture(name, 1, [{ id: 'capacity', unit: 'crew', capacity: 1, totalLimit: 1 }]);
    const auth = await requireContext(request('read', {}));
    expect([auth.userId, auth.tenantId]).toEqual([f.principal, f.tenant]);
    const a = await policy(f, 'A', {}, { capacity: 1 });
    const b = await policy(f, 'B', {}, { capacity: 1 });
    expect(artifacts.size).toBe(3);
    await resource(f, 'capacity', 'crew', 'OCCUPANCY', ['1', '0']);
    const inputs = [a, b].map((p, index) => {
      const label = index ? 'B' : 'A';
      return clearing(f, { [label]: ['100'] }, [], [{ id: 'one', labels: [label], minimum: 1, maximum: 1 }], [p]);
    });
    const readHolds = () => withTenantTransaction(f.tenant, { userId: f.principal, readOnly: true }, async (_db, c) => {
      const role = (await c.query('SELECT rolname,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0];
      expect(role).toEqual({ rolname: 'finnor_app', rolsuper: false, rolbypassrls: false });
      return (await c.query(`SELECT r.status,r.envelopes,r.allocation_digest,o.reservation_id,p.certificate,
        (SELECT count(*)::int FROM finnor_os.s5_consumptions WHERE tenant_id=$1) AS consumptions
        FROM finnor_os.s5_reservations r JOIN finnor_os.s5_reservation_origins o
        USING(tenant_id,reservation_id,allocation_digest) JOIN finnor_os.s5_proposals p
        ON p.tenant_id=r.tenant_id AND p.content_digest=r.allocation_digest WHERE r.tenant_id=$1`, [f.tenant])).rows;
    });
    const workId = randomUUID(), inputId = randomUUID(), loopId = randomUUID();
    await admin.query(`INSERT INTO finnor_os.works(id,tenant_id,status,initial_channel,initial_instruction,execution_model,created_by)
      VALUES ($1,$2,'executing','console','Conditional capacity','objective',$3)`, [workId, f.tenant, f.principal]);
    await admin.query(`INSERT INTO finnor_os.work_inputs(id,tenant_id,work_id,instruction_id,channel,instruction_text,created_by)
      VALUES ($1,$2,$3,$4,'console','Compare reviewed options',$5)`, [inputId, f.tenant, workId, randomUUID(), f.principal]);
    await admin.query(`INSERT INTO finnor_os.work_objective_loops
      (id,tenant_id,work_id,objective,state,revision,deadline_at,created_by,initial_channel,success_condition)
      VALUES ($1,$2,$3,'Compare options','continue',1,now()+interval '1 day',$4,'console',$5::jsonb)`,
    [loopId, f.tenant, workId, f.principal, { version: 1, statement: 'Check capacity', mode: 'all', source: 'explicit', criteria: [] }]);
    const snapshot = await readAllocationSnapshot({ auth });
    const observedAt = new Date().toISOString(), expiresAt = f.mandate.validUntil;
    const mandate = { workId, inputId, loopId, revision: 1, mandateDigest: f.mandate.ref.contentDigest };
    const cut = { cutDigest: epistemicHash({ observedAt, resource: snapshot.resources[0]!.ref }) };
    const set = { ...cut, setDigest: epistemicHash([a.ref, b.ref]) };
    // Missing reviewed opportunity and mandate contracts are isolated here.
    // Only native S4 policies and the owner fixture's S5 inputs can clear.
    const basis: SelectionBasis = {
      ...mandate, ...set, schema: 'finnor.selection-basis.v1', tenantId: f.tenant, principalId: f.principal,
      purpose: 'PORTFOLIO_PLANNING', snapshotDigest: snapshot.snapshotDigest, knowledgeAt: observedAt, expiresAt,
      rightsRef: f.mandate.rightsRef, coverage: 'SUBSET', resourceId: 'capacity', horizon: f.mandate.horizon,
      ordinaryPeriods: 1, extension: null, entities: [{ entityId: f.root.entityId,
        grant: { ref: 'review', status: 'ACCEPTED', observedAt, validUntil: expiresAt } }],
      currency: 'USD', scale: 2, blockedMinor: '0', fundsMinor: '0', reservesMinor: '0', floorMinor: '0', worlds: ['common-0'],
      charges: [], search: 'RANKED', budget: { maxSubsets: 4, milliseconds: 2000 },
      jobs: [a, b].map(p => ({
        origin: p.ref.id, ownerId: f.principal, entityId: f.root.entityId, revision: 1, observedAt, expiresAt,
        review: 'ELIGIBLE', duration: 1, earliest: 0, verifyPeriods: 0, due: 1, amendment: null, mandatory: false,
        fixedStart: null, reservationId: null, requires: [], overlap: [], valueMinor: ['10000'],
        ownerCalendar: [true], requiredSigners: [], additionalCostMinor: ['0'],
        variableMinor: '0', capitalMinor: '0',
      })),
    };
    const ctx = { auth, readSelectionBasisTx: async () => basis };
    const signal = new AbortController().signal;
    const select = () => selectMandatePlan(ctx, mandate, cut, set, signal);
    await expect(selectMandatePlan({ auth }, mandate, cut, set, signal)).rejects.toMatchObject({ code: 'PERMITTED_CONTEXT_UNAVAILABLE' });
    await expect(selectMandatePlan(ctx, { ...mandate, revision: 2 }, cut, set, signal)).rejects.toMatchObject({ code: 'PERMITTED_CONTEXT_UNAVAILABLE' });
    await expect(selectMandatePlan(ctx, { ...mandate, inputId: randomUUID() }, cut, set, signal)).rejects.toMatchObject({ code: 'PERMITTED_CONTEXT_UNAVAILABLE' });
    const plan = await select();
    expect(plan).toMatchObject({ coverage: 'SUBSET', status: 'EXACT', incumbent: { worstMinor: '10000' }, reservesCapital: false });
    expect(plan.incumbent!.slots).toHaveLength(1);
    expect(await assessMandatePermissions(ctx, mandate, cut, set, signal)).toMatchObject({
      status: 'EXACT', coverage: 'SUBSET', baseMinor: '10000', recommendation: null, reservesCapital: false,
    });
    const review = () => withTenantTransaction(f.tenant, { userId: f.principal }, (_db, c) =>
      revalidateMandatePlanTx(ctx, c, mandate, cut, set, plan, signal));
    expect((await review()).planDigest).toBe(plan.planDigest);
    await withTenantTransaction(f.tenant, { userId: f.principal }, async (_db, c) => {
      await revalidateMandatePlanTx(ctx, c, mandate, cut, set, plan, signal);
      // Both work_inputs and work_events obtain a KEY SHARE lock by FK.
      await expect(admin.query('SELECT id FROM finnor_os.works WHERE tenant_id=$1 AND id=$2 FOR KEY SHARE NOWAIT',
        [f.tenant, workId])).rejects.toMatchObject({ code: '55P03' });
    });
    basis.jobs[0]!.valueMinor = ['10001'];
    await expect(review()).rejects.toMatchObject({ code: 'STALE_INPUT' });
    basis.jobs[0]!.valueMinor = ['10000'];
    expect(await readHolds()).toHaveLength(0);
    const lock = ['s5-portfolio:' + f.tenant];
    await admin.query('SELECT pg_advisory_lock(hashtextextended($1,0))', lock);
    const pending = Promise.all(inputs.map(input => api(f, 'clear', input)));
    let waiters = 0;
    try {
      for (let attempt = 0; attempt < 200 && waiters < 2; attempt++) {
        waiters = (await admin.query(`SELECT count(DISTINCT pid)::int AS waiting FROM pg_locks
          WHERE locktype='advisory' AND NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rows[0].waiting;
        if (waiters < 2) await delay(25);
      }
    } finally {
      await admin.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', lock);
    }
    const results = await pending;
    const outcomes = results.map(r => [r.status, r.body.status ?? r.body.code]);
    expect(waiters, JSON.stringify(outcomes)).toBe(2);
    const winners = results.filter(r => r.status === 200 && r.body.status === 'FEASIBLE');
    expect(winners, JSON.stringify(outcomes)).toHaveLength(1);
    const winner = results.indexOf(winners[0]!);
    const loser = results[1 - winner]!;
    expect(loser.status).toBe(200);
    expect(['STALE_INPUT', 'INFEASIBLE']).toContain(loser.body.status);
    if (loser.body.status === 'STALE_INPUT')
      expect(loser.body.reasons).toContain('RECLEAR_CURRENT_REVISIONS_WITHIN_OWNER_BUDGET');
    expect(loser.body.reservation ?? null).toBeNull();
    expect(winners[0]!.body.executionAuthorityGranted).toBe(false);
    await expect(review()).rejects.toMatchObject({ code: 'STALE_INPUT' });
    await expect(select()).rejects.toMatchObject({ code: 'STALE_INPUT' });
    const certificate = winners[0]!.body.certificate;
    const body = { allocationRef: certificate.ref };
    expect((await api(f, 'read', body, POST, corrupt)).status).toBe(401);
    const observed = await api(f, 'read', body);
    expect(observed.status).toBe(200);
    expect(observed.body.certificate).toEqual(certificate);
    expect(verifyAllocationCertificate(observed.body.problem, certificate).feasible).toBe(true);
    const replay = await api(f, 'clear', inputs[winner]);
    expect(replay.body.certificate.ref).toEqual(certificate.ref);
    const conflict = await api(f, 'clear', { ...inputs[1 - winner], idempotencyKey: inputs[winner]!.idempotencyKey });
    expect(conflict.status).toBe(409);
    const held = await readHolds();
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ status: 'RESERVED', consumptions: 0, allocation_digest: certificate.ref.contentDigest });
    expect(held[0].certificate).toEqual(certificate);
    expect(held[0].envelopes).toHaveLength(1);
    expect(held[0].envelopes[0].quantities).toEqual(['1', '0']);
    const validation = await api(f, 'validate', body);
    expect(validation.status).toBe(200);
    expect(validation.body.status, JSON.stringify(validation.body.reasons)).toBe('CURRENT');
    expect(validation.body.executionAuthorityGranted).toBe(false);
    await admin.query(`UPDATE finnor_os.work_objective_loops SET revision=revision+1 WHERE tenant_id=$1 AND id=$2`, [f.tenant, loopId]);
    await expect(review()).rejects.toMatchObject({ code: 'PERMITTED_CONTEXT_UNAVAILABLE' });
    expect(await readHolds()).toEqual(held);
    console.info('S5 signed local readback', JSON.stringify({ waiters, outcomes, replay: replay.status, conflict: conflict.status,
      validation: validation.body.status, committed: held.length, load: held[0].envelopes[0].quantities, consumed: held[0].consumptions }));
    // Retire only this test's generic, optional, never-used baseline. All
    // subsequent reservations are guarded and survive loop invalidation.
    const release = await api(f, 'release', { ...body, idempotencyKey: randomUUID() });
    expect(release.body.reservation.status).toBe('RELEASED');
    const empty = await readAllocationSnapshot({ auth });
    expect(empty.snapshotDigest).toBe(snapshot.snapshotDigest);
    const contenders = await Promise.all([a, b].map(async (p, i) => {
      const facts = structuredClone(basis);
      facts.revision = 2;
      facts.setDigest = epistemicHash([p.ref]);
      facts.jobs = facts.jobs.filter(j => j.origin === p.ref.id);
      const refs = { ...mandate, ...set, revision: 2, setDigest: facts.setDigest };
      const reader = { auth, readSelectionBasisTx: async () => facts };
      const selected = await selectMandatePlan(reader, refs, refs, refs, signal);
      const node = p.nodes.find((n: { id: string }) => n.id === p.rootNodeId);
      const action = p.problem.actions.find((v: { id: string }) => v.id === node.actionId);
      const effect = { policyRef: p.ref, modelRef: p.bindings.modelRef, entityId: f.root.entityId,
        nodeId: node.id, actionDigest: epistemicHash(action) };
      const approval: MandateReview = { reviewId: randomUUID(), planDigest: selected.planDigest, effect,
        request: inputs[i]!, expiresAt: selected.expiresAt, approvalDecisionIds: [] };
      const owner = { ...reader, readMandateReviewTx: async () => structuredClone(approval) };
      await expect(reserveMandatePlan(reader, refs, selected, signal)).rejects.toMatchObject({ code: 'PERMITTED_CONTEXT_UNAVAILABLE' });
      return { facts, refs, selected, effect, owner, approval, submit: () => reserveMandatePlan(owner, refs, selected, signal) };
    }));
    // A real independently solved S5 request is one cent below the reviewed
    // objective. A verified candidate reference must survive, with no hold.
    const control = contenders[0]!;
    const inflated = structuredClone(control.facts);
    inflated.jobs[0]!.valueMinor = ['10001'];
    inflated.setDigest = epistemicHash(inflated.jobs);
    const altered = { auth, readSelectionBasisTx: async () => inflated };
    const optimistic = await selectMandatePlan(altered, inflated, inflated, inflated, signal);
    await expect(reserveMandatePlan({ ...altered, readMandateReviewTx: async () => ({
      ...control.approval, planDigest: optimistic.planDigest, reviewId: 'wrong-net',
    }) }, inflated, optimistic, signal)).rejects.toMatchObject({ code: 'PERMITTED_CONTEXT_UNAVAILABLE' });
    const retained = await admin.query(`SELECT body->'detail' AS detail FROM finnor_os.s5_experience
      WHERE tenant_id=$1 AND principal_id=$2 AND body->>'revisionRef'=$3`,
    [f.tenant, f.principal, 'selection:' + optimistic.planDigest]);
    expect(retained.rows).toHaveLength(1);
    expect(retained.rows[0].detail).toMatchObject({ reservesCapital: false, executionAuthorityGranted: false,
      binding: { planDigest: optimistic.planDigest, workId, setDigest: inflated.setDigest } });
    expect((await readHolds()).filter(h => h.status !== 'RELEASED')).toHaveLength(0);
    const claimed = await Promise.allSettled(contenders.map(c => c.submit()));
    const result = claimed.find((r): r is PromiseFulfilledResult<SelectionHandoff> => r.status === 'fulfilled');
    expect(claimed.filter(r => r.status === 'fulfilled'), claimed.map(r =>
      r.status === 'fulfilled' ? 'RESERVED' : String(r.reason)).join(' / ')).toHaveLength(1);
    const index = claimed.indexOf(result!);
    const lost = claimed[1 - index]!;
    expect(lost).toMatchObject({ status: 'rejected', reason: { code: 'STALE_INPUT' } });
    const { facts, refs, selected, owner, effect, approval } = contenders[index]!;
    const receipt = result!.value;
    const live = async () => (await readHolds()).filter(row => row.status !== 'RELEASED');
    const one = await live();
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({ status: 'RESERVED', reservation_id: receipt.reservationRef.id, consumptions: 0 });
    const signed = await api(f, 'read', { allocationRef: receipt.allocationRef });
    expect(signed.status).toBe(200);
    expect(signed.body.reservation.ref).toEqual(receipt.reservationRef);
    expect(verifyAllocationCertificate(signed.body.problem, signed.body.certificate).feasible).toBe(true);
    expect(signed.body.certificate.check.selectedPolicyIds).toEqual([effect.policyRef.id]);
    const event = await admin.query(`SELECT body->'detail' AS detail FROM finnor_os.s5_experience
      WHERE tenant_id=$1 AND principal_id=$2 AND body->>'revisionRef'=$3`,
    [f.tenant, f.principal, 'mandate-selection:' + selected.planDigest]);
    expect(event.rows).toHaveLength(1);
    expect(epistemicHash(event.rows[0].detail.binding)).toBe(receipt.bindingDigest);
    expect(event.rows[0].detail.certificateRef).toEqual(receipt.allocationRef);
    // A fresh context gets the original hold even if the first reply was lost.
    const restored = JSON.parse(JSON.stringify(selected));
    expect(await reserveMandatePlan({ ...owner }, refs, restored, signal)).toEqual(receipt);
    const intent = () => prepareMandateIntent(owner, refs, restored, receipt, effect, signal);
    for (const other of [{ ...effect, entityId: randomUUID() }, { ...effect, actionDigest: epistemicHash('wrong') },
      contenders[1 - index]!.effect]) {
      await expect(prepareMandateIntent(owner, refs, restored, receipt, other, signal))
        .rejects.toMatchObject({ code: 'PERMITTED_CONTEXT_UNAVAILABLE' });
      await expect(prepareMandateIntent(owner, refs, restored, { ...receipt, effect: other }, other, signal))
        .rejects.toMatchObject({ code: 'PERMITTED_CONTEXT_UNAVAILABLE' });
    }
    const raw = await api(f, 'consume', { allocationRef: receipt.allocationRef, policyRef: effect.policyRef,
      decision: decision(f, receipt.allocationRef), idempotencyKey: randomUUID() });
    expect(raw.body.code).toBe('PERMITTED_CONTEXT_UNAVAILABLE');
    const unauthorizedRelease = await api(f, 'release', { allocationRef: receipt.allocationRef, idempotencyKey: randomUUID() });
    expect(unauthorizedRelease.body.code).toBe('BLOCKED_AUTHORITY');
    const changed = { ...facts, jobs: facts.jobs.map(j => ({ ...j, revision: j.revision + 1 })) };
    let reads = 0;
    await expect(prepareMandateIntent({ ...owner, readSelectionBasisTx: async () => ++reads === 1 ? facts : changed },
      refs, restored, receipt, effect, signal)).rejects.toMatchObject({ code: 'STALE_INPUT' });
    expect(reads).toBe(2);
    expect(await live()).toEqual(one);
    const stopped = { ...owner, readMandateReviewTx: async () => null };
    await expect(prepareMandateIntent(stopped, refs, restored, receipt, effect, signal))
      .rejects.toMatchObject({ code: 'PERMITTED_CONTEXT_UNAVAILABLE' });
    expect(await live()).toEqual(one);
    const fresh = await readAllocationSnapshot({ auth });
    const replan: SelectionBasis = { ...changed, snapshotDigest: fresh.snapshotDigest,
      cutDigest: epistemicHash(changed.jobs), setDigest: epistemicHash([changed.jobs, fresh.snapshotDigest]),
      jobs: [{ ...changed.jobs[0]!, mandatory: true, fixedStart: 0, reservationId: receipt.reservationRef.id },
        ...contenders[1 - index]!.facts.jobs] };
    const recovery = await selectMandatePlan({ auth, readSelectionBasisTx: async () => replan }, replan, replan, replan, signal);
    expect(recovery.choice).toBe('OBLIGATIONS_ONLY');
    expect(recovery.incumbent!.slots.map(s => s.origin)).toEqual([effect.policyRef.id]);
    expect(await live()).toEqual(one);
    // The fault-injection contexts above cannot supply the original reviewed
    // context. This positive control reads its own unchanged source.
    const accepted = await intent();
    expect(accepted).toMatchObject({ reservationRef: receipt.reservationRef, status: 'INTENDED_PENDING_S6',
      executionAuthorityGranted: false });
    expect(await intent()).toEqual(accepted);
    const pendingHold = await live();
    expect(pendingHold).toHaveLength(1);
    expect(pendingHold[0]).toMatchObject({ status: 'CONSUMPTION_PENDING', consumptions: 1 });
    const read = await api(f, 'read', { allocationRef: receipt.allocationRef });
    expect(read.body.consumptions).toHaveLength(1);
    expect(read.body.consumptions[0]).toMatchObject({ ref: accepted.consumptionRef, effectRef: null,
      reservationRef: receipt.reservationRef, policyRef: effect.policyRef, nodeId: effect.nodeId, status: 'INTENDED_PENDING_S6' });
    const beforeJoin = (proof: typeof accepted) => withTenantTransaction(f.tenant, { userId: f.principal }, (_db, c) =>
      revalidateMandateIntentTx(owner, c, refs, restored, receipt, proof, signal));
    await expect(beforeJoin({ ...accepted, interventionRef: { ...accepted.interventionRef, contentDigest: epistemicHash('other') } }))
      .rejects.toMatchObject({ code: 'PERMITTED_CONTEXT_UNAVAILABLE' });
    expect(await beforeJoin(accepted)).toMatchObject({ workId, workInputId: inputId, revision: 2,
      executionAuthorityGranted: false });
    // Independent native S6 positive control in disposable storage only.
    // Compile one unadmitted draft. No provider, no approval, no attempt.
    const native = { allocationRef: accepted.allocationRef, preparationRef: accepted.preparationRef,
      consumptionRef: accepted.consumptionRef };
    const obligation = await prepareEnterpriseDurableObligation({ auth }, native, { workId });
    expect(obligation).toMatchObject({ status: 'PREPARED_UNADMITTED', executionAuthorityGranted: false,
      reservationRef: receipt.reservationRef, consumptionRef: accepted.consumptionRef, interventionRef: accepted.interventionRef,
      workLineage: { workId, workInputId: inputId } });
    expect((await prepareEnterpriseDurableObligation({ auth }, native, { workId })).ref).toEqual(obligation.ref);
    expect(await readEnterpriseDurableObligation({ auth }, obligation.ref)).toEqual(obligation);
    await expect(prepareEnterpriseDurableObligation({ auth }, { ...native, preparationRef: effect.policyRef }, { workId }))
      .rejects.toThrow();
    const linked = await admin.query(`SELECT e.status,e.semantic_hash,s.effect_ref,e.id, a.work_id,a.status AS action_status
      FROM finnor_os.s5_consumption_states s JOIN finnor_os.business_effects e
        ON e.tenant_id=s.tenant_id AND e.id::text=s.effect_ref->>'id'
      JOIN finnor_os.domain_actions a ON a.tenant_id=e.tenant_id AND a.id=e.domain_action_id
      WHERE s.tenant_id=$1`, [f.tenant]);
    expect(linked.rows).toHaveLength(1);
    expect(linked.rows[0]).toMatchObject({ status: 'compiled', action_status: 'draft', work_id: workId,
      semantic_hash: obligation.effectRef.semanticHash, id: obligation.effectRef.id,
      effect_ref: { id: obligation.effectRef.id, contentDigest: obligation.effectRef.semanticHash } });
    await expect(beforeJoin(accepted)).rejects.toMatchObject({ code: 'STALE_INPUT' });
    const active = await readAllocationSnapshot({ auth });
    expect(active.outstanding).toHaveLength(1);
    expect(active.outstanding[0]!.status).toBe('CONSUMPTION_PENDING');
    await admin.query('UPDATE finnor_os.work_objective_loops SET revision=revision+1 WHERE tenant_id=$1 AND id=$2', [f.tenant, loopId]);
    await expect(intent()).rejects.toMatchObject({ code: 'PERMITTED_CONTEXT_UNAVAILABLE' });
    await expect(beforeJoin(accepted)).rejects.toMatchObject({ code: 'PERMITTED_CONTEXT_UNAVAILABLE' });
    await expect(reserveMandatePlan(owner, refs, selected, signal)).rejects.toMatchObject({ code: 'PERMITTED_CONTEXT_UNAVAILABLE' });
    const updated = { ...replan, revision: 3, snapshotDigest: active.snapshotDigest };
    expect((await selectMandatePlan({ auth, readSelectionBasisTx: async () => updated }, updated, updated, updated, signal))
      .choice).toBe('OBLIGATIONS_ONLY');
    expect(await live()).toEqual(pendingHold);
    expect(approval.planDigest).toBe(receipt.planDigest);
    console.info('Reviewed plan through S4/S5 and S6 preflight', JSON.stringify({ claims: claimed.map(c => c.status),
      signed: signed.status, active: one.length, raw: raw.body.code, release: unauthorizedRelease.body.code,
      changedAtWrite: reads, recovery: recovery.choice, replayedIntents: read.body.consumptions.length,
      stored: pendingHold[0].status, effectBeforeJoin: read.body.consumptions[0].effectRef, bound: linked.rows.length,
      action: linked.rows[0].action_status, effect: linked.rows[0].status, executed: obligation.executionAuthorityGranted }));
  } finally {
    vi.unstubAllEnvs();
    issuer.close();
    await admin.end();
  }
}, 150000);
