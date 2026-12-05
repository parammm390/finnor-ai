import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { readFile, writeFile, copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import pg from "pg";
import EmbeddedPostgres from "embedded-postgres";
import { build } from "esbuild";
import { acquireComputeResourceLeases,
  getPool, closePool, COMPUTE_CUTOVER_EPOCH, type ComputeResourceLease, type WorkloadClass } from "@finnor/db";
import { migrate } from "../../packages/db/migrate";
import { JobQueue } from "../../apps/worker/src/queue";
import { ResidentEngine, ns, addressLimit, type Ticket, type Trace } from "./engine.mjs";
import { launchSlot, executeUnit, stopSlot, type Unit, type EngineConfig } from "./resident-slot.mjs";
import { faultProbe } from "./resident-fault.mjs";
import { attachSeat, custodySchema, handbackSeat } from "./seat-custody.mjs";
import { resourceKey, enroll, jobTypes, append, checkpointBatch, digest, stage, unstage, validateDispatch,
  type Claim, type Progress } from "./resident-store.mjs";

type Job = { id: string; tenantId: string; workloadClass: WorkloadClass; arrival: number; deadline: number; units: number[]; priority: number };
type Queued = { task: Job; claim: Claim; progress: Progress; preparedFences: number[]; yielded?: boolean; settle: (error?: Error) => void };
type Event = Record<string, unknown>;
const classes: WorkloadClass[] = ["REALTIME", "INTERACTIVE", "BACKGROUND", "HEAVY"];
const recallGraceMs = 20;
const maxBorrowMs = 900;
const [priorArg, destArg, pythonArg, variants = "bursts-1,bursts-2,slow-1,crash-1"] = process.argv.slice(2);
assert(priorArg && destArg && pythonArg, "Usage: resident-replay.mts OLD_RECEIPTS NEW_DEST PINNED_PYTHON [pairs]");
assert(!process.env.DATABASE_URL && !process.env.POSTGRES_URL && !process.env.POSTGRES_URL_NON_POOLING);
assert.equal(process.platform, "linux");
process.env.NODE_ENV = "test";
process.env.FINNOR_TEST_MANAGED_EXTENSIONS = "omit";
process.env.LOG_LEVEL = "silent";

const prior = resolve(priorArg), output = resolve(destArg), python = resolve(pythonArg);
await mkdir(output, { mode: 0o700 });
const fixture = join(prior, "replay/score-bursts/inputs.json");
const fixtureBytes = await readFile(fixture);
const { units, metadata } = JSON.parse(fixtureBytes.toString()) as {
  units: Unit[]; metadata: { inputDigest: string; baselineCommit: string; node: string; python: string };
};
assert.equal(digest(units), metadata.inputDigest);
assert.equal(process.version, metadata.node, "Node differs from the matched baseline");
const pythonVersion = execFileSync(python, ["-I", "-c", "import sys, numpy, scipy; print(sys.version.split()[0], numpy.__version__, scipy.__version__)"],
  { encoding: "utf8" }).trim();
assert.equal(pythonVersion, metadata.python, "The native runtime differs from the matched baseline");
const base = execFileSync("git", ["rev-parse", "origin/main"], { encoding: "utf8" }).trim();
assert.equal(base, metadata.baselineCommit, "Use the frozen baseline checkout");
const engineDir = join(output, "engines");
await mkdir(engineDir);
await writeFile(join(engineDir, "package.json"), '{"type":"module"}\n');
const script = resolve("packages/epistemic-runtime/src/allocation-solver.py");
const scriptSha = createHash("sha256").update(await readFile(script)).digest("hex");
await copyFile("packages/epistemic-runtime/src/certified-state-reduction/checker.py", join(engineDir, "checker.py"));
await build({ entryPoints: ["scripts/compute-lending/resident-verifier.mts"], bundle: true, format: "esm",
  platform: "node", target: "node22", outfile: join(engineDir, "resident-verifier.js"), logLevel: "warning" });

async function freePort() {
  const socket = createServer();
  return new Promise<number>((ok, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const address = socket.address();
      assert(address && typeof address !== "string");
      socket.close(() => ok(address.port));
    });
  });
}

const port = await freePort();
const database = new EmbeddedPostgres({
  databaseDir: await mkdtemp(join(tmpdir(), "finnor-resident-")), port,
  user: "finnor", password: "finnor", persistent: false,
  postgresFlags: ["-c", "unix_socket_directories=", "-c", "listen_addresses=127.0.0.1",
    "-c", "max_connections=24", "-c", "shared_buffers=64MB",
    "-c", "shared_preload_libraries=pg_stat_statements"], onLog: () => undefined,
});
const connectionString = `postgres://finnor:finnor@127.0.0.1:${port}/resident_replay`;
const admin = new pg.Client({ connectionString });
const liveEngines = new Set<ResidentEngine>();
const engineConfig: EngineConfig = { fixture, script, scriptSha, python, verifier: join(engineDir, "resident-verifier.js") };

async function provision() {
  await admin.query("SET search_path=finnor_os,public");
  await admin.query("CREATE EXTENSION pg_stat_statements WITH SCHEMA public");
  await enroll(admin);
  await admin.query(custodySchema);
  const { rows: [db] } = await admin.query("SELECT version() AS version,current_setting('max_connections') max_connections,current_setting('shared_buffers') shared_buffers");
  await writeFile(join(output, "configuration.json"), JSON.stringify({ baseline: base,
    db, node: process.version, python: pythonVersion,
    source: scriptSha, inputDigest: metadata.inputDigest, executionCpu: [1, 2], controllerCpu: 0, addressLimit,
    seatLimit: 2, tenantLimit: 1, recallGraceMs, maxBorrowMs, poolLimit: getPool().options.max }) + "\n");
  await admin.query(`UPDATE compute_plane_cutover SET state='authoritative',accepted_job_epoch=$1,
    minimum_claim_epoch=$1,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,
    activated_release_sha=$2,activated_at=clock_timestamp() WHERE singleton=true`,
    [COMPUTE_CUTOVER_EPOCH, "a".repeat(40)]);
}

function evidenceFile(pair: string) {
  return join(prior, "replay", pair.startsWith("bursts") ? "score-bursts" : pair.startsWith("slow") ? "final-slow" : "final-crash",
    pair + "-baseline", "arm.json");
}

async function scenario(pair: string, mode: "lending" | "unloaned" | "guard" = "lending") {
  const baseline = JSON.parse(await readFile(evidenceFile(pair), "utf8")) as {
    plan: Job[]; jobs: { name: string; id: string; status: string }[];
  };
  const plan = [...baseline.plan].sort((a, b) => a.arrival - b.arrival || b.priority - a.priority || a.id.localeCompare(b.id));
  assert(plan.every(task => task.units.length >= 1 && task.units.length <= 4 &&
    task.units.every(index => units[index]?.workload === "verify" || units[index]?.workload === "solve")),
  "Replay may loan only the bounded, pinned pure workloads");
  const byName = new Map(baseline.jobs.map(job => [job.name, job.id]));
  const directory = join(output, mode === "lending" ? pair : pair + "-" + mode);
  await mkdir(directory);
  await admin.query("TRUNCATE resident_replay_exec_events,resident_replay_admission,resident_replay_progress,resident_replay_seats,compute_resource_leases");
  await admin.query("DELETE FROM job_delivery_attempts WHERE job_id IN(SELECT id FROM jobs WHERE type=ANY($1::text[]))", [Object.values(jobTypes)]);
  await admin.query("DELETE FROM jobs WHERE type=ANY($1::text[])", [Object.values(jobTypes)]);
  await admin.query("DELETE FROM compute_tenant_claim_state");
  for (const tenant of new Set(plan.map(job => job.tenantId))) {
    await admin.query("INSERT INTO tenants(id,name) VALUES($1,'Resident replay') ON CONFLICT DO NOTHING", [tenant]);
    await admin.query(`INSERT INTO tenant_vertical_assignments(tenant_id,vertical_key,version,effective_from,source_system,created_by)
      VALUES($1,'private_equity',1,clock_timestamp(),'resident-replay','fixture') ON CONFLICT DO NOTHING`, [tenant]);
  }
  await admin.query("SELECT public.pg_stat_statements_reset()");

  const events: Event[] = [];
  const controllerStart = process.cpuUsage();
  const trace: Trace = record => events.push({ observedNs: ns().toString(), ...record });
  const acquire = async (slot: number) => {
    const [permit] = await acquireComputeResourceLeases({
      resourceKeys: [resourceKey], requiredResourceKeys: [resourceKey], workloadClass: "INTERACTIVE",
      tenantId: slot === 0 ? "resident-pool/ordinary" : "resident-pool/reserve", ownerId: "resident-pool:" + randomUUID(),
    });
    assert(permit);
    return permit;
  };
  const physical = await Promise.all([acquire(0), acquire(1)]);
  const lanes = await Promise.all([launchSlot(engineConfig, 1, directory, trace, liveEngines), launchSlot(engineConfig, 2, directory, trace, liveEngines)]);
  const custody = await Promise.all(lanes.map((lane, i) => attachSeat(lane.witness, physical[i]!, i + 1,
    [lane.verifier.process.pid!, lane.solver.process.pid!])));
  for (const seat of custody) trace({ kind: "custody_attached", seat: seat.seat, fence: seat.fence, id: seat.id });
  const ready: Queued[] = [];
  // The two command streams share one fixed CPU and one seat permit. Only
  // the reserve may stage a second job; ordinary capacity leaves queued
  // successors available to the first physically free seat.
  const active = [new Set<string>(), new Set<string>()];
  const advanced = new Set<string>();
  const streamDepth = 2;
  const activeTenants = new Set<string>();
  const failures: string[] = [];
  const logicalDone = new Set<string>(), issued = new Set<string>();
  const pending = new Set<Promise<unknown>>();
  const pendingByClass: Record<WorkloadClass, number> = { REALTIME: 0, INTERACTIVE: 0, BACKGROUND: 0, HEAVY: 0 };
  const running = new Map<string, Promise<unknown>>();
  const borrowedAt = new Map<string, number>();
  const stopping = new Set<string>();
  const loanIneligible = new Set<string>();
  const stagedTenants = new Set<string>();
  const wake = new Set<WorkloadClass>(classes);
  let arrivalIndex = 0;
  let reclaiming: Promise<void> | undefined;
  let recallAt: number | undefined;
  let faultDispatched = false;
  let fatal: unknown;
  const limits: Record<WorkloadClass, number> = { REALTIME: 1, INTERACTIVE: 2, BACKGROUND: 2, HEAVY: 4 };
  const workers = new Map<WorkloadClass, JobQueue>();

  const wallStart = Date.now(), startNs = ns();
  const t0 = wallStart + 1000, epochNs = startNs + 1000_000_000n;
  const relative = () => Number(ns() - epochNs) / 1e6;
  const deadlineFor = (task: Job) => t0 + task.deadline;
  const arrived = (task: Job) => relative() >= task.arrival;
  const foregroundDue = () => plan.some(task => (task.workloadClass === "REALTIME" || task.workloadClass === "INTERACTIVE") &&
    arrived(task) && !logicalDone.has(task.id) && Date.now() < deadlineFor(task));
  const originalDigest = (task: Job) => digest([metadata.inputDigest, task.id, task.tenantId, task.workloadClass, task.arrival, task.deadline, task.units, task.priority]);

  let pump: () => void;
  for (const kind of classes) {
    const queue = new JobQueue("resident:" + kind + ":" + randomUUID(), 6, kind);
    queue.register(jobTypes[kind], async (payload, claim) => {
      assert(claim && claim.retrySafety === "locally_idempotent");
      const task = payload as unknown as Job;
      assert.equal(claim.tenantId, task.tenantId);
      assert.equal(claim.jobId, byName.get(task.id));
      assert(arrived(task));
      let admitted: Progress | undefined;
      let preparedFences: number[] = [];
      while (!admitted) {
        claim.leaseLossSignal?.throwIfAborted();
        if (Date.now() >= deadlineFor(task)) throw new Error("Original deadline elapsed before stage");
        const permits = reclaiming ? [physical[0]!] : [...physical];
        try {
          admitted = await stage(claim, originalDigest(task), deadlineFor(task), permits);
        } catch (error) {
          if (!reclaiming && permits.every(permit => physical.includes(permit))) throw error;
        }
        preparedFences = permits.map(permit => permit.fence);
        if (!admitted) await sleep(1);
      }
      issued.add(task.id);
      stagedTenants.add(task.tenantId);
      trace({ kind: "staged", job: task.id, jobId: claim.jobId, tenant: task.tenantId, fence: claim.claimFence, cursor: admitted.cursor });
      try {
        await new Promise<void>((ok, fail) => {
          ready.push({ task, claim, progress: admitted, preparedFences, settle: error => error ? fail(error) : ok() });
          pump();
        });
      } finally {
        await unstage(claim);
        stagedTenants.delete(task.tenantId);
      }
      logicalDone.add(task.id);
      pump();
    }, { protocolVersions: [1], retrySafety: "locally_idempotent", leaseRecovery: "immediate_after_expiry" });
    workers.set(kind, queue);
  }

  await Promise.all([...workers.values()].map(queue => queue.warmAuthority()));
  const connections = await Promise.all(Array.from({ length: 4 }, () => getPool().connect()));
  for (const connection of connections) connection.release();

  const insert = plan.flatMap(task => [byName.get(task.id), task.tenantId, jobTypes[task.workloadClass], JSON.stringify(task),
    task.priority, t0 + task.arrival, originalDigest(task), deadlineFor(task)]);
  const parameters = plan.map((task, i) => {
    const n = i * 8;
    return `($${n+1}::uuid,$${n+2}::uuid,$${n+3}::text,$${n+4}::jsonb,
      $${n+5}::int,$${n+6}::bigint,$${n+7}::text,$${n+8}::bigint)`;
  }).join(",");
  await admin.query(`WITH inputs(id,tenant,type,payload,priority,arrival,digest,deadline) AS (VALUES ${parameters}),
    queued AS (
      INSERT INTO jobs(id,tenant_id,type,payload,idempotency_key,lane,priority,protocol_version,retry_safety,run_at)
      SELECT id,tenant,type,payload,'resident:'||(payload->>'id'),
        CASE WHEN type=ANY(ARRAY['resident_replay_realtime','resident_replay_interactive']) THEN 'interactive' ELSE 'batch' END,
        priority,1,'locally_idempotent',to_timestamp(arrival::float8/1000) FROM inputs RETURNING id
    )
    INSERT INTO resident_replay_progress(job_id,input_digest,chain,deadline_ms)
    SELECT q.id,i.digest,$${insert.length+1},i.deadline FROM queued q JOIN inputs i ON i.id=q.id`,
    [...insert, metadata.inputDigest]);
  assert(Date.now() < t0, "Replay setup crossed first recorded arrival");

  function eligible(kind: WorkloadClass) {
    return plan.filter(task => task.workloadClass === kind && arrived(task) && !issued.has(task.id) &&
      Date.now() < deadlineFor(task) && !stagedTenants.has(task.tenantId));
  }

  function prime() {
    while (arrivalIndex < plan.length && arrived(plan[arrivalIndex]!))
      wake.add(plan[arrivalIndex++]!.workloadClass);
    for (const kind of classes) {
      const worker = workers.get(kind)!;
      if (wake.delete(kind)) worker.observeCommittedWake();
      const eligibleTenants = new Set(eligible(kind).map(task => task.tenantId));
      const count = Math.min(limits[kind] - pendingByClass[kind], eligibleTenants.size);
      for (let i = 0; i < count; i++) {
        pendingByClass[kind]++;
        const operation = worker.tick().then(worked => { if (worked) wake.add(kind); })
          .catch(error => failures.push(String(error))).finally(() => {
          pendingByClass[kind]--;
          pending.delete(operation);
          if (wake.has(kind)) queueMicrotask(prime);
        });
        pending.add(operation);
      }
    }
  }

  function waitForTurn(entry: Queued) {
    const available = ready.filter(value => !activeTenants.has(value.task.tenantId));
    const urgent = available.find(value => value.task.workloadClass === "REALTIME") ??
      available.find(value => value.task.workloadClass === "INTERACTIVE");
    const low = available.find(value => value.task.workloadClass === "BACKGROUND") ??
      available.find(value => value.task.workloadClass === "HEAVY");
    if (entry === urgent && arrived(entry.task) && !reclaiming && active[1]!.size === 0) return 1;
    if (entry !== low) return;
    if (!arrived(entry.task)) return;
    const independentlyReady = lanes[1]!.solver.isReady || entry.task.units.slice(entry.progress.cursor)
      .some(index => units[index]!.workload === "verify");
    const canBorrow = mode !== "unloaned" && !reclaiming && independentlyReady && !foregroundDue() && entry.task.workloadClass === "HEAVY" &&
      !loanIneligible.has(entry.task.id);
    if (canBorrow && !active[1]!.size) return 1;
    if (!active[0]!.size) return 0;
    if (canBorrow && active[1]!.size < streamDepth && [...active[1]!].some(id => advanced.has(id))) return 1;
    return;
  }

  function processEntry(entry: Queued, slot: number) {
    const lane = lanes[slot]!, permit = physical[slot]!, seat = slot + 1;
    const { task, claim } = entry;
    const borrow = slot === 1 && task.workloadClass === "HEAVY";
    const scheduled = (epochNs + BigInt(task.arrival) * 1_000_000n).toString();
    const ticket: Ticket = { job: task.id, jobId: claim.jobId, fence: claim.claimFence, seatLeaseFence: permit.fence,
      tenant: task.tenantId, cursor: entry.progress.cursor, seat, borrow };
    assert(active[slot]!.size < streamDepth && !activeTenants.has(task.tenantId));
    ready.splice(ready.indexOf(entry), 1);
    active[slot]!.add(task.id);
    activeTenants.add(task.tenantId);
    if (borrow) borrowedAt.set(task.id, relative());
    trace({ kind: "slot_dispatch", ...ticket });

    function clearActive() {
      active[slot]!.delete(task.id);
      activeTenants.delete(task.tenantId);
      advanced.delete(task.id);
      borrowedAt.delete(task.id);
    }

    async function work() {
      let progress = entry.progress;
      const chains: string[] = [];
      const deadline = deadlineFor(task);
      // A freshly staged claim already checked both live physical permits.
      // A resumed or old descriptor needs the current durable fences again.
      if (entry.yielded || !entry.preparedFences.includes(permit.fence) || progress.cursor || Number(progress.claim_until_ms) - Date.now() < 2000)
        await validateDispatch(claim, permit, progress.input_digest, progress.cursor, seat);
      const requests = task.units.slice(progress.cursor).map(async (index, offset) => {
        const step = { ...ticket, cursor: entry.progress.cursor + offset };
        const unit = units[index]!;
        claim.leaseLossSignal?.throwIfAborted();
        const pauseAtMilp = mode === "guard" && borrow && !faultDispatched && unit.workload === "solve";
        if (pauseAtMilp) faultDispatched = true;
        const request = { index, deadline, notBeforeNs: scheduled, pauseAtMilp };
        const exact = await executeUnit(lane, unit, request, step);
        assert.deepEqual(exact, unit.expected, "Result differs from retained independent exact proof");
        // Out-of-order verified work can free a command window for the next
        // tenant. Only a consecutive prefix may advance the durable frontier.
        if (!advanced.has(task.id) && !stopping.has(task.id)) {
          advanced.add(task.id);
          pump();
        }
        return exact;
      });
      for (const request of requests) request.catch(() => undefined);
      try {
        for (const request of requests) {
          const exact = await request;
          if (Date.now() >= deadline) throw new Error("Original deadline elapsed during resident execution");
          const before = progress, chain = append(before.chain, exact);
          chains.push(chain);
          trace({ kind: "exact", ...ticket, cursor: before.cursor, chain });
          progress = { ...before, cursor: before.cursor + 1, chain };
        }
      } catch (error) {
        // A seat stays charged until both bounded command streams have ended.
        await Promise.allSettled(requests);
        if (chains.length) await checkpointBatch(claim, permit, entry.progress, chains, seat);
        if (borrow && stopping.has(task.id)) {
          clearActive();
          loanIneligible.add(task.id);
          trace({ kind: "slot_parked", ...ticket, cursor: progress.cursor, chain: progress.chain });
          ready.push({ ...entry, progress, yielded: true });
          pump();
          return;
        }
        throw error;
      }
      // Both command streams finished this job. Its ordered writes retain the
      // old fence and its tenant remains reserved until terminal acknowledgement.
      clearActive();
      trace({ kind: "slot_ready", ...ticket, cursor: progress.cursor, chain: progress.chain });
      pump();
      if (chains.length) await checkpointBatch(claim, permit, entry.progress, chains, seat);
      entry.settle();
    }
    const operation = work().catch(error => {
      if (active[slot]!.delete(task.id)) activeTenants.delete(task.tenantId);
      borrowedAt.delete(task.id);
      advanced.delete(task.id);
      failures.push(task.id + ": " + String(error));
      entry.settle(error instanceof Error ? error : new Error(String(error)));
      pump();
    }).finally(() => {
      if (running.get(task.id) === operation) running.delete(task.id);
    });
    running.set(task.id, operation);
  }

  pump = () => {
    for (const entry of [...ready]) {
      const slot = waitForTurn(entry);
      if (slot !== undefined && active[slot]!.size < streamDepth) processEntry(entry, slot);
    }
  };

  function monitorReserve() {
    if (reclaiming || !borrowedAt.size) {
      recallAt = undefined;
      return;
    }
    const now = relative(), demand = foregroundDue();
    if (demand && recallAt === undefined) {
      recallAt = now;
      trace({ kind: "recall_requested", seat: 2, jobs: [...borrowedAt.keys()] });
    } else if (!demand) recallAt = undefined;
    const recall = recallAt !== undefined && now - recallAt >= recallGraceMs;
    const exhausted = [...borrowedAt.values()].some(start => now - start >= maxBorrowMs);
    if (!recall && !exhausted) return;

    const lane = lanes[1]!, seat = custody[1]!;
    const interrupted = [...borrowedAt.keys()];
    for (const id of interrupted) stopping.add(id);
    trace({ kind: "loan_revocation", seat: 2, fence: seat.fence, reason: recall ? "foreground" : "slice_elapsed", jobs: interrupted });
    const writes = interrupted.map(id => running.get(id));
    reclaiming = (async () => {
      await stopSlot(lane, trace);
      await Promise.allSettled(writes);
      assert(await handbackSeat(directory, seat));
      trace({ kind: "custody_released", seat: 2, fence: seat.fence, id: seat.id, interrupted });
      liveEngines.delete(lane.verifier);
      liveEngines.delete(lane.solver);
      const permit = await acquire(1);
      const replacement = await launchSlot(engineConfig, 2, directory, trace, liveEngines, false);
      const next = await attachSeat(replacement.witness, permit, 2, [replacement.verifier.process.pid!, replacement.solver.process.pid!]);
      assert(Number(next.fence) > Number(seat.fence));
      lanes[1] = replacement;
      custody[1] = next;
      physical[1] = permit;
      trace({ kind: "custody_attached", seat: 2, fence: next.fence, id: next.id });
      void replacement.solver.ready.then(pump, error => { fatal = error; });
      for (const id of interrupted) stopping.delete(id);
    })();
    void reclaiming.then(() => { reclaiming = undefined; pump(); }, error => { fatal = error; });
  }

  // Warm the real claim statements while the frozen accepted rows are still
  // future-due. An empty probe cannot create a delivery attempt.
  assert((await Promise.all([...workers.values()].map(queue => queue.tick()))).every(result => !result));
  assert(Date.now() < t0, "Claim warmup crossed the first arrival");
  while (relative() < -1) await sleep(Math.max(1, Math.min(25, -relative() - 1)));
  while (relative() < 0) await sleep(0);
  trace({ kind: "arrival_pump", firstMs: relative() });
  let peakConnections = 0, sampledAt = 0;
  while (relative() < Math.max(...plan.map(task => task.deadline)) + 50) {
    if (fatal) throw fatal;
    monitorReserve();
    prime();
    pump();
    if (logicalDone.size === plan.length && !pending.size) break;
    const now = relative();
    if (now - sampledAt > 75) {
      sampledAt = now;
      const n = Number((await admin.query("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()")).rows[0].count);
      peakConnections = Math.max(peakConnections, n);
    }
    await sleep(1);
  }
  await Promise.allSettled(running.values());
  await Promise.allSettled(pending);
  for (const lane of lanes) {
    const done = await Promise.all([lane.verifier.end(), lane.solver.end()]);
    assert(done.every(row => row.code === 0), "Resident engine did not exit cleanly");
    liveEngines.delete(lane.verifier);
    liveEngines.delete(lane.solver);
  }
  for (const seat of custody) {
    assert(await handbackSeat(directory, seat));
    trace({ kind: "custody_released", seat: seat.seat, fence: seat.fence, id: seat.id });
  }
  const jobs = (await admin.query(`SELECT j.id,j.payload->>'id' name,j.tenant_id,j.status,j.attempts,j.claim_fence,j.last_error,
    p.cursor,p.chain,p.deadline_ms,extract(epoch FROM j.completed_at)*1000 completed_ms
    FROM jobs j JOIN resident_replay_progress p ON p.job_id=j.id ORDER BY name`)).rows;
  const proofs = (await admin.query("SELECT * FROM resident_replay_exec_events ORDER BY job_id,cursor")).rows;
  const attempts = (await admin.query(`SELECT job_id,claim_fence,outcome,failure_kind FROM job_delivery_attempts
    WHERE job_id IN(SELECT job_id FROM resident_replay_progress) ORDER BY started_at`)).rows;
  for (const job of jobs) {
    const original = plan.find(task => task.id === job.name)!;
    assert.equal(Number(job.deadline_ms), deadlineFor(original));
    assert.equal(job.id, byName.get(original.id));
    assert.equal(job.tenant_id, original.tenantId);
    const expected = original.units.slice(0, job.cursor).reduce((chain, step) => append(chain, units[step]!.expected), metadata.inputDigest);
    assert.equal(job.chain, expected);
    if (job.status === "completed") assert.equal(job.cursor, original.units.length);
  }
  const physicalLedger = (await admin.query(`
    SELECT l.owner_id,l.fence,extract(epoch FROM l.acquired_at)*1000 acquired_ms,
      extract(epoch FROM l.released_at)*1000 released_ms,s.seat,s.id
    FROM compute_resource_leases l JOIN resident_replay_seats s ON l.lease_token=s.token
    ORDER BY s.seat`)).rows;
  const sql = (await admin.query(`SELECT query,calls,total_exec_time,rows FROM public.pg_stat_statements
    WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) ORDER BY total_exec_time DESC`)).rows;
  if (mode === "guard") {
    assert(faultDispatched && events.some(event => event.kind === "loan_revocation"));
    assert(jobs.every(job => job.status === "completed" && Number(job.completed_ms) <= Number(job.deadline_ms)));
  }
  const profile = { pair, mode, t0, epochNs: epochNs.toString(), plan, jobs, proofs, attempts, events, failures, peakConnections,
    sql, physicalLedger, controllerCpu: process.cpuUsage(controllerStart) };
  await writeFile(join(directory, "candidate.json"), JSON.stringify(profile) + "\n");
  console.log(JSON.stringify({ pair, mode, accepted: plan.length, completed: jobs.filter(job => job.status === "completed").length,
    maxForegroundLatency: Math.max(...jobs.filter(job => job.completed_ms && job.name.startsWith("interactive"))
      .map(job => Number(job.completed_ms) - t0 - plan.find(task => task.id === job.name)!.arrival)),
    failures: failures.slice(0, 8), peakConnections }));
  return profile;
}

await database.initialise();
try {
  await database.start();
  await database.createDatabase("resident_replay");
  process.env.DATABASE_URL = connectionString;
  await migrate(connectionString);
  await admin.connect();
  await provision();
  for (const variant of variants.split(",")) {
    if (variant === "physical-slow" || variant === "physical-crash") {
      const mode = variant === "physical-slow" ? "slow" : "crash";
      const baseline = JSON.parse(await readFile(evidenceFile(mode + "-1"), "utf8"));
      for (const tenant of new Set<string>(baseline.plan.map((job: Job) => job.tenantId))) {
        await admin.query("INSERT INTO tenants(id,name) VALUES($1,'Resident fault replay') ON CONFLICT DO NOTHING", [tenant]);
        await admin.query(`INSERT INTO tenant_vertical_assignments(tenant_id,vertical_key,version,effective_from,source_system,created_by)
          VALUES($1,'private_equity',1,clock_timestamp(),'resident-replay','fixture') ON CONFLICT DO NOTHING`, [tenant]);
      }
      await faultProbe({ admin, mode, baseline, config: engineConfig, output, units, fixtureDigest: metadata.inputDigest });
    } else if (variant.startsWith("unloaned:")) await scenario(variant.slice("unloaned:".length), "unloaned");
    else if (variant.startsWith("guard:")) await scenario(variant.slice("guard:".length), "guard");
    else await scenario(variant);
  }
} finally {
  for (const engine of liveEngines) engine.process.kill("SIGKILL");
  await closePool();
  await admin.end().catch(() => undefined);
  await database.stop();
}
