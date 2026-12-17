// L9. Read-only version transition at the supervised unknown-outcome boundary.
// Keep the complete tenant roster. Do not select only the effect under test.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";
import {
  observationDisposition,
  qualifyDowngrade,
  type Site,
} from "../../packages/capability-evolution/src/site-qualification";

const hash = (input: string) => createHash("sha256").update(input).digest("hex");
export async function rehearseDowngrade(
  admin: pg.Client,
  tenant: string,
  work: string,
  effect: string,
  version: string,
  deadline: string,
  directory: string,
  label: string,
) {
  const capture = async () =>
    (
      await admin.query(
        `
    SELECT o.tenant_id AS tenant,a.work_id AS work,e.id AS effect,o.id AS operation,i.id AS invocation,
      u.reservation_id AS reservation, u.principal_id AS owner,s.status AS state,
      to_char(l.deadline_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deadline,
      jsonb_build_array(e.semantic_hash,e.effect,o.operation_key,i.request_hash,p.id,
        r.envelopes,s.effect_ref,l.id,l.max_steps-l.step_count,l.max_actions-l.action_count,
        l.max_queries-l.query_count,l.max_estimated_cost_micros-l.reserved_estimated_cost_micros,
        l.max_node_attempts-l.node_attempt_count,l.max_waits-l.wait_count)::text AS preimage
    FROM finnor_os.s5_consumption_states s
    JOIN finnor_os.s5_consumptions u USING(tenant_id,consumption_id)
    JOIN finnor_os.s5_reservations r USING(tenant_id,reservation_id)
    LEFT JOIN finnor_os.business_effects e ON e.tenant_id=s.tenant_id AND e.id::text=s.effect_ref->>'id'
    LEFT JOIN finnor_os.domain_actions a ON a.tenant_id=e.tenant_id AND a.id=e.domain_action_id
    LEFT JOIN finnor_os.work_objective_loops l ON l.tenant_id=a.tenant_id AND l.work_id=a.work_id
    LEFT JOIN finnor_os.external_operations o ON o.tenant_id=e.tenant_id AND o.business_effect_id=e.id
    LEFT JOIN finnor_os.provider_operation_attempts p ON p.tenant_id=o.tenant_id AND p.external_operation_id=o.id
    LEFT JOIN finnor_os.provider_invocations i ON i.tenant_id=p.tenant_id AND i.provider_operation_attempt_id=p.id
    WHERE s.tenant_id=$1 AND s.status='UNKNOWN_OUTCOME' ORDER BY s.consumption_id,i.id`,
        [tenant],
      )
    ).rows;
  const first = await capture();
  const target = first.find((r) => r.work === work && r.effect === effect);
  assert(target && target.preimage.includes(version));
  assert.equal(Date.parse(target.deadline), Date.parse(deadline));
  const site: Site = {
    tenant,
    connector: "signed-rebate",
    account: "loopback-supplier",
    currency: "USD",
    template: hash("supplier-rebate-v1"),
    purpose: "reconcile",
    fiscalStartMonth: 4,
    grantRevision: 1,
    finality: "terminal-read",
    reader: 2,
  };
  const original = {
    version: 1 as const,
    generation: 2,
    site,
    duties: first.map(({ preimage, ...r }) => ({ ...r, material: hash(preimage) })),
  };
  const file = join(directory, "inflight-" + label + ".json");
  await writeFile(file, JSON.stringify(original), { flag: "wx", mode: 0o600, flush: true });
  const predecessor = { ...site, reader: 1, grantRevision: 2, finality: "settled-statement" as const };
  const restore = (data: unknown) => qualifyDowngrade(original, data, predecessor, 3);
  assert.throws(() => restore({ ...original, duties: original.duties.slice(1) }));
  assert.throws(() => restore({ ...original, version: 99 }));
  assert.throws(() => qualifyDowngrade(original, original, site, 3));
  assert.throws(() => qualifyDowngrade(original, original, predecessor, 2));
  const restored = restore(JSON.parse(await readFile(file, "utf8")));
  // A new JS process gets only the immutable archive, hash and downgraded
  // configuration. It cannot inherit the reader, database or a dispatch grant.
  const cold = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--import=tsx",
        fileURLToPath(new URL("./recover-unknown.mts", import.meta.url)),
        file,
        hash(JSON.stringify(original)),
        JSON.stringify(predecessor),
      ],
      { encoding: "utf8", timeout: 5000, env: { PATH: process.env.PATH, NODE_ENV: "test" } },
    ),
  );
  assert.deepEqual(cold, restored);
  assert.equal(restored.admission, "FENCED");
  assert(restored.changed);
  assert.deepEqual(await capture(), first);
  const duty = restored.retain.find((d) => d.invocation === target.invocation)!;
  const read = {
    ...duty,
    observerEligible: true,
    account: site.account,
    finality: site.finality,
    excludesLaterExecution: false,
    status: "unknown" as const,
  };
  assert.equal(observationDisposition(site, duty, read), "HOLD");
  assert.equal(observationDisposition(site, duty, { ...read, status: "rejected" }), "HOLD");
  assert.equal(
    observationDisposition(site, duty, { ...read, status: "accepted", observerEligible: false }),
    "HOLD",
  );
  assert.equal(observationDisposition(predecessor, duty, { ...read, status: "accepted" }), "HOLD");
  assert.equal(observationDisposition(site, duty, { ...read, status: "conflict" }), "DISPUTED");
  return {
    generation: restored.generation,
    retained: restored.retain.length,
    admission: restored.admission,
    work,
    effect,
    invocation: duty.invocation,
    reservation: duty.reservation,
    originalDeadline: duty.deadline,
    material: duty.material,
  };
}
