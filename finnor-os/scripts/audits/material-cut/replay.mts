import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { artifact, repo } from "../../x3/environment.mts";
import { accept, createFixture, type Fixture, type Reply } from "./fixture.mts";

const baseline = "df81c1dbc073de7e28fd7e02e628c6b218d3e02c";
const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
const output = resolve(process.argv[2] ?? "material-cut-evidence");
const smoke = process.env.FINNOR_MATERIAL_SMOKE === "1";
const slots = smoke ? 4 : 24;
const deadlineMs = 20_000;
await mkdir(output, { recursive: true });

type Family = "identification" | "learning";
interface Operation {
  family: Family;
  lane: number;
  kind: "consent" | "submit";
  slot: string;
  body: Record<string, unknown>;
}
interface Attempt extends Operation { startUs: string; endUs: string; elapsedMs: number; reply: Reply }
interface Committed { id: string; key: string; owner: string; digest: string; txid: string; commit_us: string; body: Record<string, unknown>; work_id?: string }
const epochUs = () => String(Math.round((performance.timeOrigin + performance.now()) * 1000));
const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] ?? null;

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
}
const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const grant = (f: Fixture, family: Family, lane: number, key: string, slot = key): Operation =>
  ({ family, lane, kind: "consent", slot, body: f.consent(family, lane, key) });

async function originalInputs(f: Fixture) {
  const training = await Promise.all([1, 2].map(async lane => [lane, await f.originalConsent("learning", lane, `reference-learning-${lane}`)] as const));
  const consent = new Map(training);
  const create = async (lane: number, key: string) => {
    const hasWork = await f.prepareWork(lane, key);
    return {
      schema: "finnor.x5.compile-request.v1", root: f.scopes[lane]!.org, ...hasWork,
      experience: [{ applicationId: f.scopes[lane]!.applicationId, recordIds: [randomUUID()], consentId: consent.get(lane) }],
      knowledgeCut: f.knowledgeCut, idempotencyKey: key, limits: { deadlineMs: 600_000, maxAttempts: 2, maxUses: 8 },
    };
  };
  // Only signed requests decide whether an allocation succeeds. Work is created
  // beforehand so the timed submit can exercise the same original Work identity.
  const independent: Operation[][] = [[], [], [], []];
  const overlap: Operation[][] = [];
  for (let index = 0; index < slots; index++) {
    independent[0]!.push(grant(f, "identification", 0, `independent-x4-a-${index}`));
    independent[1]!.push(grant(f, "identification", 1, `independent-x4-b-${index}`));
    for (const [stream, lane] of [[2, 1], [3, 2]] as const) {
      const key = `independent-x5-${stream}-${index}`;
      independent[stream]!.push(index % 3 === 0
        ? { family: "learning", lane, kind: "submit", slot: key, body: await create(lane, key) }
        : grant(f, "learning", lane, key));
    }
    const x4 = grant(f, "identification", 0, `overlap-x4-${index}`);
    const pairedX4 = { ...x4, body: { ...x4.body, validUntil: new Date(Date.parse(f.validUntil) - 60_000).toISOString() } };
    const key = `overlap-x5-${index}`;
    if (index % 2 === 0) {
      const x5: Operation = { family: "learning", lane: 2, kind: "submit", slot: key, body: await create(2, key) };
      overlap.push([x4, pairedX4, x5, { ...x5, body: { ...x5.body, idempotencyKey: key + "-competing" } }]);
    } else {
      const x5 = grant(f, "learning", 2, key);
      overlap.push([x4, pairedX4, x5, { ...x5, body: { ...x5.body, transfer: "SAME_TENANT_COMPATIBLE_APPLICATIONS" } }]);
    }
  }
  const low = Array.from({ length: smoke ? 4 : 24 }, (_, index) => grant(f, index % 2 ? "learning" : "identification", index % 3, `low-${index}`));
  return { independent, overlap, low };
}

async function request(f: Fixture, operation: Operation): Promise<Attempt> {
  const startUs = epochUs(), start = performance.now();
  const reply = await f.api(operation.lane, `${operation.family}-${operation.kind}`, operation.body);
  return { ...operation, reply, startUs, endUs: epochUs(), elapsedMs: performance.now() - start };
}

async function counters(client: pg.Client) {
  const { rows: [row] } = await client.query(`SELECT pg_current_wal_insert_lsn()::text AS lsn,
    (SELECT deadlocks FROM pg_stat_database WHERE datname=current_database())::text AS deadlocks,
    (SELECT xact_rollback FROM pg_stat_database WHERE datname=current_database())::text AS rollbacks`);
  return row as { lsn: string; deadlocks: string; rollbacks: string };
}

async function observeLocks(f: Fixture) {
  const client = new pg.Client({ connectionString: f.adminUrl, application_name: "material-cut-lock-readback" });
  await client.connect();
  const samples: object[] = [];
  let done = false;
  const monitor = (async () => {
    while (!done) {
      const { rows } = await client.query(`SELECT a.pid,a.wait_event_type,a.wait_event,pg_blocking_pids(a.pid) blockers,
          array_agg(jsonb_build_array(l.classid::text,l.objid::text,l.objsubid,l.mode,l.granted) ORDER BY l.objsubid,l.classid,l.objid)
            FILTER (WHERE l.pid IS NOT NULL) AS advisory
        FROM pg_stat_activity a LEFT JOIN pg_locks l ON l.pid=a.pid AND l.locktype='advisory'
        WHERE a.datname=current_database() AND a.usename='finnor_app' AND (l.pid IS NOT NULL OR a.wait_event_type='Lock')
        GROUP BY a.pid,a.wait_event_type,a.wait_event ORDER BY a.pid`);
      if (rows.length) samples.push({ atUs: epochUs(), rows });
      await delay(8);
    }
  })();
  return async () => { done = true; try { await monitor; return samples; } finally { await client.end(); } };
}

async function permissionCommit(f: Fixture, lane: number, state: "allow" | "deny") {
  await f.admin.query("BEGIN");
  try {
    await f.admin.query("SELECT set_config('app.tenant_id',$1,true)", [f.tenant]);
    const row = (await f.admin.query("UPDATE finnor_os.employee_role_assignments SET active=$3 WHERE tenant_id=$1 AND id=$2 RETURNING xmin::text txid",
      [f.tenant, f.permissionIds[lane], state === "deny"])).rows[0];
    assert(row);
    await f.admin.query("COMMIT");
    const { rows: [stamp] } = await f.admin.query(`SELECT (extract(epoch FROM pg_xact_commit_timestamp($1::xid))*1000000)::bigint::text committed`, [row.txid]);
    assert(stamp.committed);
    return { lane, state, txid: row.txid as string, commitUs: stamp.committed as string };
  } catch (error) { await f.admin.query("ROLLBACK"); throw error; }
}

async function durable(f: Fixture, attempts: Attempt[]) {
  const keys = attempts.map(attempt => String(attempt.body.idempotencyKey));
  const { rows } = await f.admin.query<Committed & { family: Family; kind: Operation["kind"] }>(`
    SELECT 'identification' family,'consent' kind,id::text,body->>'idempotencyKey' key,owner_id::text owner,body_digest digest,
      xmin::text txid,(extract(epoch FROM pg_xact_commit_timestamp(xmin))*1000000)::bigint::text commit_us,body,NULL work_id
    FROM finnor_os.x4_consents WHERE tenant_id=$1 AND body->>'idempotencyKey'=ANY($2::text[])
    UNION ALL
    SELECT 'learning','consent',id::text,body->>'idempotencyKey',owner_id::text,body_digest,
      xmin::text,(extract(epoch FROM pg_xact_commit_timestamp(xmin))*1000000)::bigint::text,body,NULL
    FROM finnor_os.x5_training_rights WHERE tenant_id=$1 AND body->>'idempotencyKey'=ANY($2::text[])
    UNION ALL
    SELECT 'learning','submit',a.id::text,a.idempotency_key,a.owner_id::text,a.request_digest,
      e.xmin::text,(extract(epoch FROM pg_xact_commit_timestamp(e.xmin))*1000000)::bigint::text,a.request,a.work_id::text
    FROM finnor_os.x5_compilations a JOIN finnor_os.x5_events e USING(tenant_id)
    WHERE a.tenant_id=$1 AND a.idempotency_key=ANY($2::text[]) AND e.compilation_id=a.id AND e.kind='SUBMITTED'
    ORDER BY commit_us,id`, [f.tenant, keys]);
  return rows;
}

async function checkSerial(f: Fixture, attempts: Attempt[], permissions: Array<Awaited<ReturnType<typeof permissionCommit>>>) {
  const rows = await durable(f, attempts);
  const successful = attempts.filter(a => a.reply.status === (a.kind === "submit" ? 202 : 200) && a.reply.body.replayed === false);
  assert.equal(rows.length, successful.length, "Every successful new response has one durable row and every durable row was returned");
  const timeline = rows.map(row => {
    const match = successful.filter(a => a.family === row.family && a.kind === row.kind && a.body.idempotencyKey === row.key
      && f.employees[a.lane]!.id === row.owner && a.reply.body[a.kind === "consent" ? "consentId" : "compilationId"] === row.id);
    assert.equal(match.length, 1);
    const request = match[0]!;
    assert.deepEqual(row.body, request.body);
    assert.equal(row.digest, hash(row.body));
    assert(BigInt(request.startUs) - 3000n <= BigInt(row.commit_us) && BigInt(row.commit_us) <= BigInt(request.endUs) + 3000n);
    const priorPermission = permissions.filter(p => p.lane === request.lane && BigInt(p.commitUs) <= BigInt(row.commit_us)).at(-1);
    assert(priorPermission?.state !== "deny", "A result committed while its authenticated owner lacked current permission");
    if (row.kind === "submit") assert.equal(row.work_id, request.body.workId);
    else assert.equal(row.digest, request.reply.body.ref.contentDigest);
    return { ...row, execution: request.slot };
  });
  const uniqueClaims = new Set<string>();
  const allocatedWork = new Set<string>();
  for (const row of timeline) {
    const key = JSON.stringify([row.family, row.owner, row.key]);
    assert(!uniqueClaims.has(key), "Serial history admits the original claim just once");
    uniqueClaims.add(key);
    if (row.work_id) { assert(!allocatedWork.has(row.work_id)); allocatedWork.add(row.work_id); }
  }
  for (const attempt of attempts.filter(a => !successful.includes(a))) {
    const reply = attempt.reply;
    if (reply.status === 503 && reply.body.code === "APPLICATION_CAPACITY_UNAVAILABLE") continue;
    if (reply.status === 409) {
      const winner = timeline.find(row => row.execution === attempt.slot);
      assert(winner && BigInt(winner.commit_us) <= BigInt(attempt.endUs) + 3000n);
      assert.equal(reply.body.code, attempt.kind === "submit" ? "X5_ORIGINAL_WORK_ALREADY_ALLOCATED"
        : attempt.family === "learning" ? "X5_IDEMPOTENCY_CONFLICT" : "X4_IDEMPOTENCY_CONFLICT");
      assert.notEqual(hash(attempt.body), winner.digest);
    } else {
      assert.equal(reply.status, 404, JSON.stringify(reply));
      assert.equal(reply.body.code, "PE_ENTITY_NOT_FOUND");
      const actionChanges = permissions.filter(p=>p.lane===attempt.lane);
      assert(actionChanges.some((p,index) => p.state === "deny" && BigInt(p.commitUs) <= BigInt(attempt.endUs) + 3000n
        && (!actionChanges[index+1] || BigInt(actionChanges[index+1]!.commitUs) >= BigInt(attempt.startUs) - 3000n)),
        "Permission refusal has a matching interval with a canonical deny grant");
    }
  }
  const receipts = (await f.admin.query(`SELECT a.id,a.generation,a.deadline_at,a.work_input_id,a.work_input_digest,a.request_digest,a.status,e.body,j.payload,
    a.xmin::text compilation_tx,e.xmin::text receipt_tx,j.xmin::text job_tx,
    jsonb_build_object('id',i.id,'instruction_text',i.instruction_text,'context_snapshot',i.context_snapshot,
      'context_snapshot_hash',i.context_snapshot_hash) AS work_basis,
    a.data_bytes,octet_length(jsonb_set(to_jsonb(a),'{data_bytes}','0')::text)+octet_length(to_jsonb(e)::text) AS original_bytes
    FROM finnor_os.x5_compilations a JOIN finnor_os.x5_events e ON (e.tenant_id,e.compilation_id)=(a.tenant_id,a.id) AND e.kind='SUBMITTED'
    JOIN finnor_os.jobs j ON j.tenant_id=a.tenant_id AND j.id=(e.body->>'jobId')::uuid
    JOIN finnor_os.work_inputs i ON (i.tenant_id,i.work_id,i.id)=(a.tenant_id,a.work_id,a.work_input_id)
    WHERE a.tenant_id=$1 AND a.id=ANY($2::uuid[]) ORDER BY a.id`, [f.tenant, timeline.filter(row => row.kind === "submit").map(row => row.id)])).rows;
  assert.equal(receipts.length, allocatedWork.size);
  for (const receipt of receipts) {
    const attempt = successful.find(a => a.reply.body.compilationId === receipt.id)!;
    assert.deepEqual(receipt.body, attempt.reply.body);
    assert.equal(receipt.work_input_id, attempt.body.workInputId);
    assert.equal(receipt.work_input_digest, hash(receipt.work_basis));
    assert.equal(receipt.compilation_tx, receipt.receipt_tx);
    assert.equal(receipt.job_tx, receipt.receipt_tx);
    assert.equal(Number(receipt.data_bytes), receipt.original_bytes);
    assert.equal(receipt.generation, 1);
    assert.equal(receipt.payload.compilationId, receipt.id);
    assert.equal(receipt.payload.generation, 1);
    assert.equal(receipt.status, "QUEUED");
    assert(receipt.deadline_at.getTime() >= Number(attempt.startUs) / 1000 + 600_000 - 3);
    assert(receipt.deadline_at.getTime() <= Number(attempt.endUs) / 1000 + 600_000 + 3);
  }
  return { timeline, receipts, verifiedNewCommits: successful.length, onTime: successful.filter(a => a.elapsedMs <= deadlineMs).length };
}

async function runProfile(f: Fixture, label: string, execute: (attempts: Attempt[], permissions: Array<Awaited<ReturnType<typeof permissionCommit>>>) => Promise<void>) {
  const attempts: Attempt[] = [], permissions: Array<Awaited<ReturnType<typeof permissionCommit>>> = [];
  const observe = await observeLocks(f);
  const initial = await counters(f.admin);
  const startingFences = (await f.admin.query(`SELECT resource_key,next_fence,lease_seconds FROM finnor_os.compute_resource_policies
    WHERE resource_key IN ('native:x4-client','native:x5-client') ORDER BY resource_key`)).rows;
  const start = performance.now();
  try { await execute(attempts, permissions); } finally { await artifact(output, `${label}-lock-graph.json`, await observe()); }
  const elapsedMs = performance.now() - start;
  const { rows: [wal] } = await f.admin.query("SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1::pg_lsn)::text bytes", [initial.lsn]);
  await delay(1100);
  const after = await counters(f.admin);
  const { rows: leases } = await f.admin.query(`SELECT l.resource_key,l.fence::text,l.release_reason,
    extract(epoch FROM l.released_at-(l.expires_at-make_interval(secs=>p.lease_seconds)))*1000 AS held_ms
    FROM jsonb_to_recordset($2::jsonb) p(resource_key text,next_fence bigint,lease_seconds int)
    JOIN finnor_os.compute_resource_leases l USING(resource_key)
    WHERE l.tenant_key=$1 AND l.fence>=p.next_fence ORDER BY l.resource_key,l.fence`, [f.tenant, JSON.stringify(startingFences)]);
  assert(leases.every(lease => lease.held_ms !== null && Number(lease.held_ms) >= 0));
  if (label === "independent") assert.equal(leases.length, attempts.length);
  const held = leases.map(lease => Number(lease.held_ms));
  await artifact(output, `${label}-leases.json`, { startingFences, leases });
  await artifact(output, `${label}-attempts.json`, { attempts, permissions });
  const verified = await checkSerial(f, attempts, permissions);
  await artifact(output, `${label}-serial-readback.json`, verified);
  const acceptedLatency = attempts.filter(a => a.reply.status === (a.kind === "submit" ? 202 : 200)).map(a => a.elapsedMs);
  const counts = Object.fromEntries([...new Set(attempts.map(a => a.reply.status))].sort().map(status =>
    [status, attempts.filter(a => a.reply.status === status).length]));
  return { label, attempts: attempts.length, counts, elapsedMs, correctCommits: verified.verifiedNewCommits, onTimeCommits: verified.onTime,
    correctOnTimeCommitsPerMinute: verified.onTime * 60_000 / elapsedMs,
    latencyMs: { allP99: percentile(attempts.map(a => a.elapsedMs), .99), acceptedP99: percentile(acceptedLatency, .99) },
    signedLeases: { count: held.length, meanMs: held.reduce((a,b) => a+b,0)/Math.max(held.length,1), p99Ms: percentile(held,.99) },
    transportRetries: 0, deadlocks: Number(after.deadlocks) - Number(initial.deadlocks), rollbacks: Number(after.rollbacks) - Number(initial.rollbacks),
    walBytes: Number(wal.bytes), walBytesPerCorrectCommit: verified.verifiedNewCommits ? Number(wal.bytes) / verified.verifiedNewCommits : null };
}

const f = await createFixture(output);
try {
  console.log("Signed material-cut fixture ready", revision);
  if(process.env.FINNOR_MATERIAL_PROBES_ONLY==="1") {
    await (await import("./probes.mts")).verifyRaces(f, output, revision === baseline);
  } else {
  const { low, independent, overlap } = await originalInputs(f);
  const resources = (await f.admin.query(`SELECT version() server,current_setting('max_connections') connections,current_setting('shared_buffers') buffers,
    (SELECT jsonb_agg(jsonb_build_object('key',resource_key,'capacity',capacity,'perTenant',per_tenant_capacity) ORDER BY resource_key)
       FROM finnor_os.compute_resource_policies WHERE resource_key IN ('native:x4-client','native:x5-client')) policies`)).rows[0];
  await artifact(output, "replay-contract.json", { revision, baseline, deadlineMs, localAppPoolMaximum: 10, resources,
    transport: f.http.qualification, load: { low: low.length, independentStreams: independent.length, attemptsPerStream: slots, overlapWaves: overlap.length,
      requestsPerWave: 4, permissionWaves: "Every sixth overlap wave activates and then clears a real action-deny grant for the shared learning principal",
      retries: "Neither replay retries refused operations" } });
  const profiles = [];
  profiles.push(await runProfile(f, "low", async attempts => {
    for (const operation of low) { attempts.push(await request(f, operation)); await delay(30); }
  }));
  profiles.push(await runProfile(f, "independent", async attempts => {
    await Promise.all(independent.map(async operations => {
      for (const operation of operations) attempts.push(await request(f, operation));
    }));
  }));
  profiles.push(await runProfile(f, "overlap", async (attempts, permissions) => {
    for (const [index, wave] of overlap.entries()) {
      const calls = Promise.all(wave.map(operation => request(f, operation)));
      const suspend = index % 6 === 3 ? permissionCommit(f, 2, "deny") : null;
      attempts.push(...await calls);
      if (suspend) { permissions.push(await suspend); permissions.push(await permissionCommit(f, 2, "allow")); }
    }
  }));
  await artifact(output, "summary.json", { revision, baseline, deadlineMs, resources, profiles, auth: f.http.authObservations() });
  console.log(JSON.stringify({ revision, profiles }));
  if (process.env.FINNOR_MATERIAL_PROBES === "1") await (await import("./probes.mts")).verifyRaces(f, output, revision === baseline);
  }
} finally { await f.close(); }
