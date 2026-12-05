import assert from "node:assert/strict";
import { fork, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import { acquireComputeResourceLeases, type ComputeResourceLease, type WorkloadClass } from "@finnor/db";
import { JobQueue } from "../../apps/worker/src/queue";
import { allStopped, ns } from "./engine.mjs";
import { launchSlot, executeUnit, type EngineConfig, type Slot, type Unit } from "./resident-slot.mjs";
import { attachSeat, freeLocally, handbackSeat, type Seat } from "./seat-custody.mjs";
import { append, checkpoint, digest, jobTypes, resourceKey, stage, unstage, type Claim } from "./resident-store.mjs";

type Plan = { id: string; tenantId: string; workloadClass: WorkloadClass; arrival: number; deadline: number; units: number[]; priority: number };
type Baseline = { plan: Plan[]; jobs: { id: string; name: string }[] };
type Event = { kind: string; markedNs?: string; observedNs?: string; seat?: Seat; stderr?: string };

async function until<T>(find: () => T | undefined, description: string) {
  const stop = Date.now() + 12_000;
  while (Date.now() < stop) {
    const row = find();
    if (row !== undefined) return row;
    await sleep(2);
  }
  throw new Error("No observation for " + description);
}

export async function faultProbe(input: {
  admin: pg.Client; mode: "slow" | "crash"; baseline: Baseline;
  config: EngineConfig; output: string; units: Unit[]; fixtureDigest: string;
}) {
  const { admin, mode, baseline, config, output, units, fixtureDigest } = input;
  const directory = join(output, "physical-" + mode);
  await mkdir(directory, { mode: 0o700 });
  await admin.query("TRUNCATE resident_replay_exec_events,resident_replay_admission,resident_replay_progress,resident_replay_seats,compute_resource_leases");
  await admin.query("DELETE FROM job_delivery_attempts WHERE job_id IN(SELECT id FROM jobs WHERE type=ANY($1::text[]))", [Object.values(jobTypes)]);
  await admin.query("DELETE FROM jobs WHERE type=ANY($1::text[])", [Object.values(jobTypes)]);
  await admin.query("DELETE FROM compute_tenant_claim_state");
  const picked = [
    baseline.plan.find(task => task.id === "heavy-1")!,
    baseline.plan.find(task => task.id === "realtime-0")!,
    baseline.plan.find(task => task.id === "interactive-0-0")!,
  ];
  assert(picked.every(Boolean));
  const byName = new Map(baseline.jobs.map(row => [row.name, row.id]));
  const events: Event[] = [];
  const traced = (event: object) => events.push({ observedNs: ns().toString(), ...event } as Event);
  const ordinaryLane = await launchSlot(config, 1, directory, traced);
  let replacement: Slot | undefined;
  let subprocess: ReturnType<typeof fork> | undefined;
  const ownerEvents: Event[] = [];
  const t0 = Date.now() + 6000;
  const deadline = (job: Plan) => t0 + job.deadline;
  const originalDigest = (job: Plan) => digest([fixtureDigest, job.id, job.tenantId, job.workloadClass,
    job.arrival, job.deadline, job.units, job.priority]);
  const heavyId = byName.get(picked[0]!.id)!;
  const acquire = async (tenantId: string) => (await acquireComputeResourceLeases({
    resourceKeys: [resourceKey], requiredResourceKeys: [resourceKey], workloadClass: "INTERACTIVE",
    tenantId, ownerId: "resident-probe:" + randomUUID(),
  }))[0]!;

  const ordinary = await acquire("resident-fault/ordinary");
  const ordinarySeat = await attachSeat(ordinaryLane.witness, ordinary, 1,
    [ordinaryLane.verifier.process.pid!, ordinaryLane.solver.process.pid!]);
  try {
    for (const task of picked) {
      const jobId = byName.get(task.id)!;
      await admin.query(`INSERT INTO jobs(id,tenant_id,type,payload,idempotency_key,lane,priority,protocol_version,
        retry_safety,run_at) VALUES($1,$2,$3,$4::jsonb,$5,$6,$7,1,'locally_idempotent',to_timestamp($8::float8/1000))`,
      [jobId, task.tenantId, jobTypes[task.workloadClass], JSON.stringify(task), "resident-fault:" + task.id,
        task.workloadClass === "HEAVY" ? "batch" : "interactive", task.priority, t0 + task.arrival]);
      await admin.query("INSERT INTO resident_replay_progress(job_id,input_digest,chain,deadline_ms) VALUES($1,$2,$3,$4)",
        [jobId, originalDigest(task), fixtureDigest, deadline(task)]);
    }
    subprocess = fork(new URL("./resident-fault-owner.mts", import.meta.url), [], { execArgv: ["--import=tsx"],
      env: { ...process.env, LOG_LEVEL: "silent" }, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    const child = subprocess;
    child.stderr?.setEncoding("utf8").on("data", stderr => events.push({ kind: "owner_stderr", stderr: stderr.slice(0, 4096) }));
    child.on("message", item => ownerEvents.push(item as Event));
    const childClosed = new Promise<{ signal: string | null; code: number | null }>(ok =>
      child.once("close", (code, signal) => ok({ code, signal })));
    child.send({ config, directory, ordinary, deadline: deadline(picked[0]!), inputDigest: originalDigest(picked[0]!),
      firstArrival: t0, jobId: heavyId, mode });
    const { seat } = await until(() => ownerEvents.find(event => event.kind === "owner_ready"), "the native seat owner");
    assert(seat);
    await until(() => ownerEvents.find(event => event.kind === "retained_prefix"), "the real first checkpoint");
    await until(() => ownerEvents.find(event => event.kind === "fault_boundary"), "the native MILP fault boundary");
    await until(() => allStopped(seat.engines[1]!.pid) ? true : undefined, "the live stopped solver");

    const { rows: [priorClaim] } = await admin.query(`SELECT j.tenant_id,j.lease_owner,j.claim_token,j.claim_fence,a.id delivery_id
      FROM jobs j JOIN job_delivery_attempts a ON a.job_id=j.id AND a.claim_fence=j.claim_fence
      WHERE j.id=$1 AND j.status='running'`, [heavyId]);
    assert(priorClaim);
    const stale: Claim = { jobId: heavyId, tenantId: priorClaim.tenant_id, workerId: priorClaim.lease_owner,
      claimToken: priorClaim.claim_token, claimFence: Number(priorClaim.claim_fence), deliveryAttemptId: priorClaim.delivery_id,
      retrySafety: "locally_idempotent", protocolVersion: 1, leaseSeconds: 3, registerHeartbeat() { return () => undefined; } };
    await sleep(Math.max(0, t0 + picked[1]!.arrival - Date.now()));
    traced({ kind: "foreground_demand", jobId: byName.get(picked[1]!.id), released: freeLocally(directory, seat), wallMs: Date.now() });
    assert.equal(freeLocally(directory, seat), false);
    await assert.rejects(acquire("probe-foreground-while-held"), /Shared compute capacity is unavailable/);
    child.send({ action: "handback" });
    await until(() => ownerEvents.find(event => event.kind === "handback_ack"), "handback acknowledgement");
    if (mode === "crash") {
      assert(child.kill("SIGKILL"));
      assert.equal((await childClosed).signal, "SIGKILL");
      traced({ kind: "owner_died", pid: seat.owner.pid, capacityStillHeld: !freeLocally(directory, seat) });
      assert.equal(await handbackSeat(directory, seat, true), false);
      await assert.rejects(acquire("probe-foreground-after-owner-death"), /Shared compute capacity is unavailable/);
      const bytes = execFileSync(config.python, ["-I", resolve("scripts/compute-lending/custody-reap.py"),
        JSON.stringify(seat.engines)], { encoding: "utf8", timeout: 10000 });
      const observed = bytes.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
      assert(observed.some(item => item.pid === seat.engines[1]!.pid && item.oldState === "T"),
        "Independent witness failed to observe the stopped native process exit");
      for (const event of observed) traced(event);
      assert.equal(await handbackSeat(directory, seat, true), true);
      traced({ kind: "independent_release", jobId: heavyId });
    } else {
      assert.deepEqual(await childClosed, { code: 0, signal: null });
      assert(ownerEvents.some(event => event.kind === "local_release"));
    }

    const renewed = await acquire("resident-fault/replacement");
    replacement = await launchSlot(config, 2, directory, traced, undefined, false);
    const replacementSeat = await attachSeat(replacement.witness, renewed, 2,
      [replacement.verifier.process.pid!, replacement.solver.process.pid!]);
    assert(renewed.fence > Number(seat.fence));
    const active = replacement;
    const schedulers = new Map<WorkloadClass, JobQueue>();
    const observedCursors: number[] = [];
    let oldRefused = false;
    for (const key of ["HEAVY", "REALTIME", "INTERACTIVE"] as const) {
      const scheduler = new JobQueue("resident-fault-recovered:" + key, 3, key);
      scheduler.register(jobTypes[key], async (payload, live) => {
        assert(live);
        const job = payload as unknown as Plan;
        let p = await stage(live, originalDigest(job), deadline(job), [ordinary, renewed]);
        assert(p);
        if (key === "HEAVY") {
          assert.equal(live.jobId, heavyId);
          assert(live.claimFence > stale.claimFence);
          assert.equal(p.cursor, 1);
          observedCursors.push(p.cursor);
          await assert.rejects(checkpoint(stale, renewed, p, p.chain, 2), /continuation fence lost/);
          oldRefused = true;
          traced({ kind: "resumed", id: live.jobId, fence: live.claimFence, cursor: p.cursor, deadline: deadline(job) });
        }
        try {
          for (const [cursor, index] of job.units.entries()) {
            if (cursor < p.cursor) continue;
            const result = await executeUnit(active, units[index]!, { index, deadline: deadline(job) },
              { job: job.id, jobId: live.jobId, fence: live.claimFence, seatLeaseFence: renewed.fence,
                tenant: job.tenantId, cursor, seat: 2, borrow: false });
            assert.deepEqual(result, units[index]!.expected);
            const chain = append(p.chain, result);
            await checkpoint(live, renewed, p, chain, 2);
            p = { ...p, cursor: p.cursor + 1, chain };
          }
        } finally {
          await unstage(live);
        }
      }, { protocolVersions: [1], retrySafety: "locally_idempotent", leaseRecovery: "immediate_after_expiry" });
      schedulers.set(key, scheduler);
    }
    for (const key of ["REALTIME", "INTERACTIVE"] as const) {
      assert(await schedulers.get(key)!.tick());
      traced({ kind: "foreground_completed", workloadClass: key });
    }
    const recover = schedulers.get("HEAVY")!;
    if (mode === "crash") {
      let count = 0;
      for (let i = 0; i < 100 && count === 0; i++) {
        count = await recover.recoverExpiredRunningJobs();
        if (!count) await sleep(50);
      }
      assert.equal(count, 1, "The original queue did not recover exactly the abandoned job");
      const clean = await admin.query(`
        DELETE FROM resident_replay_admission a USING jobs j,resident_replay_seats s
          WHERE a.job_id=$1 AND a.claim_token=$2 AND a.claim_fence=$3 AND j.id=a.job_id AND j.status='queued'
            AND j.claim_fence=a.claim_fence AND s.token=$4 AND s.observed_closed_at IS NOT NULL`,
        [stale.jobId, stale.claimToken, stale.claimFence, seat.token]);
      assert.equal(clean.rowCount, 1, "Old staging remained fenced");
    }
    const oldRun = Number((await admin.query("SELECT extract(epoch FROM run_at)*1000 at_ms FROM jobs WHERE id=$1", [heavyId])).rows[0].at_ms);
    await sleep(Math.max(0, oldRun - Date.now()) + 2);
    assert(await recover.tick());
    assert(oldRefused && observedCursors.length === 1);
    const jobs = (await admin.query(`SELECT j.id,j.payload->>'id' name,j.status,j.claim_fence,p.cursor,p.deadline_ms,p.chain,
      extract(epoch FROM j.completed_at)*1000 completed_ms FROM jobs j JOIN resident_replay_progress p ON p.job_id=j.id ORDER BY name`)).rows;
    for (const job of jobs) {
      const task = picked.find(row => row.id === job.name)!;
      assert.equal(job.status, "completed");
      assert.equal(job.cursor, task.units.length);
      assert.equal(job.id, byName.get(task.id));
      assert.equal(Number(job.deadline_ms), deadline(task));
      assert(Number(job.completed_ms) <= deadline(task));
      assert.equal(job.chain, task.units.reduce((chain, index) => append(chain, units[index]!.expected), fixtureDigest));
    }
    await Promise.all([replacement.verifier.end(), replacement.solver.end()]);
    assert(await handbackSeat(directory, replacementSeat));
    await Promise.all([ordinaryLane.verifier.end(), ordinaryLane.solver.end()]);
    assert(await handbackSeat(directory, ordinarySeat));
    const attempts = (await admin.query(`SELECT job_id,claim_fence,outcome,failure_kind FROM job_delivery_attempts ORDER BY started_at`)).rows;
    await writeFile(join(directory, "proof.json"), JSON.stringify({ mode, t0, original: picked, jobs, attempts,
      events, ownerEvents, oldRefused, originalCursor: observedCursors[0] }) + "\n");
    console.log(JSON.stringify({ mode, exactOnTime: jobs.length, restoredCursor: observedCursors[0], staleFenceRejected: oldRefused }));
  } catch (error) {
    await writeFile(join(directory, "failure.json"), JSON.stringify({ mode, error: String(error), ownerEvents, events }) + "\n");
    throw error;
  } finally {
    if (subprocess?.connected) subprocess.kill("SIGKILL");
    for (const lane of [ordinaryLane, replacement]) {
      lane?.verifier.process.kill("SIGKILL");
      lane?.solver.process.kill("SIGKILL");
    }
  }
}
