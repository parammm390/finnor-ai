import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type pg from "pg";
import type { ComputeControlLease } from "../../packages/db/compute-control.ts";
import { classNames, RELEASE_SHA, sha256, type ClassName } from "./fixture.mts";
import { measuredDatabase } from "./local-postgres.mts";
import type { ActualControlCostMeasure } from "./paired-pressure-cost.mts";
import { loadComputeControlOwner, withControlQueryable } from "./control-owner-adapter.mts";

const VERIFIED_OWNER_SHA256 = "23a0c7dbc2e7c4710dfe68fe137d9ca772123538a825d159211a8e4cfec25494";
type PreparedPlan = { name: string; statement: string; generic_plans: number; custom_plans: number };
type BackendReceipt = { workloadClass: ClassName; generation: "initial" | "takeover"; backendPid: number;
  publicationWrites: number; leaseRenewals: number; before: PreparedPlan[]; after?: PreparedPlan[] };

/** Cost-only replay of the real owner functions. Historical payloads keep their
 * original source cuts and are never accepted or emitted as current metrics.
 * A fresh one-hour envelope reproduces the original batch cost fixture, then
 * actual ninety-second renewals execute in their own charged phase. */
export const measureActualControlCosts: ActualControlCostMeasure = async input => {
  const { db, publications, payloads, initialClassClients, currentClassClients, takeoverTick } = input;
  assert.equal(publications.length, payloads.length, "Every control write needs its original payload");
  assert.ok(Number.isInteger(takeoverTick) && takeoverTick >= 0);
  const ownerUrl = new URL("../../packages/db/compute-control.ts", import.meta.url);
  const ownerSource = await readFile(ownerUrl, "utf8");
  assert.equal(sha256(ownerSource), VERIFIED_OWNER_SHA256, "Reviewed actual control owner changed");
  const owner = await loadComputeControlOwner();
  const descriptors = [owner.COMPUTE_TELEMETRY_PUBLICATION_QUERY, owner.COMPUTE_CONTROL_RENEW_QUERY];
  for (const descriptor of descriptors) {
    assert.equal(descriptor.name, "fct_" + sha256(descriptor.text).slice(0, 56));
  }
  const clients = [initialClassClients, currentClassClients].flatMap(group => classNames.map(name => group[name]));
  assert.equal(new Set(clients).size, 8, "Each class and takeover needs its own retained backend");
  const records = new Map<pg.Client, BackendReceipt>();
  const identities = new Map<ClassName, { lease: ComputeControlLease; validUntil: string }>();
  let leaseAcquisitions = 0, publicationWrites = 0, leaseRenewals = 0;
  const route = (row: typeof publications[number]) => {
    assert.ok(classNames.includes(row.workloadClass));
    return row.tick < takeoverTick ? initialClassClients[row.workloadClass] : currentClassClients[row.workloadClass];
  };
  async function preparedPlans(client: pg.Client) {
    const result = await client.query<{ pid: number; plans: PreparedPlan[] }>(`
      SELECT pg_backend_pid() AS pid, COALESCE((
        SELECT jsonb_agg(jsonb_build_object('name',name,'statement',statement,
          'generic_plans',generic_plans,'custom_plans',custom_plans) ORDER BY name)
        FROM pg_prepared_statements WHERE name=ANY($1::text[])
      ),'[]'::jsonb) AS plans`, [descriptors.map(descriptor => descriptor.name)]);
    return result.rows[0]!;
  }
  const acquisition = await measuredDatabase(db, async () => {
    // These extra diagnostic reads and exact expiry reads are included in the
    // phase CPU. They establish two cold plan caches for every publisher class.
    for (const [generation, group] of [["initial", initialClassClients], ["takeover", currentClassClients]] as const) {
      for (const workloadClass of classNames) {
        const client = group[workloadClass], before = await preparedPlans(client);
        assert.deepEqual(before.plans, [], "Control plans must be cold on both retained backend generations");
        records.set(client, { workloadClass, generation, backendPid: Number(before.pid),
          publicationWrites: 0, leaseRenewals: 0, before: before.plans });
      }
    }
    assert.equal(new Set([...records.values()].map(record => record.backendPid)).size, 8,
      "Distinct client objects must resolve to distinct physical backends");
    for (const workloadClass of classNames) {
      const client = initialClassClients[workloadClass];
      const lease = await withControlQueryable(client,
        () => owner.acquireComputeControlLease(`telemetry:${workloadClass}`, "paired-publisher", 3600));
      assert.ok(lease, "An actual initial class lease acquisition failed");
      leaseAcquisitions++;
      const result = await client.query<{ valid_until: string }>(`
        SELECT expires_at::text AS valid_until FROM compute_control_leases
        WHERE lease_name=$1 AND owner_id=$2 AND lease_token=$3 AND fence=$4
          AND expires_at>clock_timestamp()`, [lease.leaseName, lease.ownerId, lease.token, lease.fence]);
      assert.equal(result.rowCount, 1, "Acquired control envelope must remain current");
      identities.set(workloadClass, { lease, validUntil: result.rows[0]!.valid_until });
    }
  });
  const writes = await measuredDatabase(db, async () => {
    for (const [index, row] of publications.entries()) {
      const client = route(row), identity = identities.get(row.workloadClass)!;
      assert.equal(await owner.writeComputeTelemetryPublication(client, identity.lease, {
        workloadClass: row.workloadClass, releaseSha: RELEASE_SHA, status: "healthy",
        snapshot: payloads[index], validUntil: identity.validUntil,
      }), true, "An offered historical cost-only durable write was rejected");
      publicationWrites++; records.get(client)!.publicationWrites++;
    }
  });
  const renewals = await measuredDatabase(db, async () => {
    for (const row of publications) {
      const client = route(row), identity = identities.get(row.workloadClass)!;
      for (let number = 0; number < 2; number++) {
        assert.equal(await withControlQueryable(client,
          () => owner.renewComputeControlLease(identity.lease, 90)), true, "An offered actual renewal was rejected");
        leaseRenewals++; records.get(client)!.leaseRenewals++;
      }
    }
    for (const client of clients) {
      const record = records.get(client)!, after = await preparedPlans(client);
      assert.equal(Number(after.pid), record.backendPid, "A control backend changed during its measured replay");
      record.after = after.plans;
      for (const [index, descriptor] of descriptors.entries()) {
        const plan = after.plans.find(value => value.name === descriptor.name);
        const offered = index === 0 ? record.publicationWrites : record.leaseRenewals;
        if (offered === 0) { assert.equal(plan, undefined); continue; }
        assert.ok(plan);
        assert.equal(plan.statement, descriptor.text, "Prepared control SQL differs from the actual owner descriptor");
        assert.equal(Number(plan.generic_plans) + Number(plan.custom_plans), offered,
          "Every offered control call must appear in its actual backend's plan counts");
      }
    }
  });
  assert.equal(leaseAcquisitions, 4);
  assert.equal(publicationWrites, publications.length);
  assert.equal(leaseRenewals, publications.length * 2);
  assert.equal(await readFile(ownerUrl, "utf8"), ownerSource, "Actual control owner changed during replay");
  return {
    leaseAcquisitionCpuMs: acquisition.cpuMs, durablePublicationCpuMs: writes.cpuMs,
    leaseRenewalCpuMs: renewals.cpuMs, leaseAcquisitions, publicationWrites, leaseRenewals,
    fenceSqlSha256: sha256(owner.COMPUTE_TELEMETRY_PUBLICATION_QUERY.text),
    renewalSqlSha256: sha256(owner.COMPUTE_CONTROL_RENEW_QUERY.text), ownerSourceSha256: sha256(ownerSource),
    controlOwnerAdapterSha256: sha256(await readFile(new URL("./control-owner-adapter.mts", import.meta.url), "utf8")),
    callbackSha256: sha256(await readFile(new URL(import.meta.url), "utf8")),
    acquisitionTtlSeconds: 3600, renewalTtlSeconds: 90, takeoverTick,
    backendRouting: "Four initial and four retained takeover class backends; tick < takeoverTick selects the initial class backend for each actual publication and both actual renewals.",
    backendPlans: [...records.values()],
    diagnosticQueriesCharged: { acquisitionPhase: 12, renewalPhase: 8 },
    wallMs: { acquisition: acquisition.wallMs, publications: writes.wallMs, renewals: renewals.wallMs },
    cpuByProcessIdNs: { acquisition: acquisition.cpuByProcessIdNs, publications: writes.cpuByProcessIdNs,
      renewals: renewals.cpuByProcessIdNs },
    scope: "Actual exported acquire/write/renew functions, all owner SQL and parameters, per-class initial and cold takeover plan caches. Cost-only fresh envelopes over unchanged historical payloads; no historical row is emitted as a current metric. Four acquisitions, one durable write and two renewals per publication; actual lease takeover/expiry faults are qualified separately. Phase CPU conservatively includes twenty diagnostic/expiry reads.",
  };
};
