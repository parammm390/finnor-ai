/** Local replay. Uses the production entry points with a disposable database
 * and a deterministic embedding adapter. No network provider or AWS spend. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createNativeOwnerDatabase } from "../s7/native-owner-database.mjs";

const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const harness = createHash("sha256").update(readFileSync(new URL(import.meta.url))).digest("hex");
const distribution = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { n: sorted.length, p50Ms: sorted[Math.ceil(sorted.length * .5) - 1], p95Ms: sorted[Math.ceil(sorted.length * .95) - 1] };
};
const tenant = randomUUID();
process.env.FINNOR_CAPABILITY_NATIVE_WORKER_ROLE = "0";
const { db, admin, stop, migrations } = await createNativeOwnerDatabase();
// The API loads the DB package through CommonJS under tsx. That instance
// can have a separate pool from the ESM owner of the disposable database.
const apiDb = createRequire(import.meta.url)("@finnor/db") as typeof import("@finnor/db");
try {
  const { embedManyCached, EMBEDDING_DIMENSIONS } = await import("../../packages/memory/src/semantic");
  const postgres = (await admin.query("SHOW server_version")).rows[0].server_version;
  await admin.query("INSERT INTO finnor_os.tenants (id,name) VALUES ($1,'Compute replay')", [tenant]);
  await admin.query("INSERT INTO finnor_os.tenant_llm_budgets VALUES ($1,10000)", [tenant]);
  const history = 100_000, today = 64;
  await admin.query(`INSERT INTO finnor_os.llm_calls
      (tenant_id,purpose,provider,model,status,input_tokens,output_tokens,detail,created_at)
    SELECT $1,'test','local','test','completed',10,5,'{"spendState":"SETTLED"}',
      statement_timestamp() - CASE WHEN n <= $2 THEN interval '2 days' ELSE interval '0 days' END
    FROM generate_series(1,$3::int) n`, [tenant, history, history + today]);
  await admin.query(`INSERT INTO finnor_os.llm_calls(tenant_id,purpose,provider,model,status,detail,created_at)
    VALUES ($1,'test','local','test','failed','{"spendState":"HELD","upperTokens":37}',now()-interval '2 days')`, [tenant]);
  await admin.query("ANALYZE finnor_os.llm_calls");

  const measurements = await db.withTenantClientTransaction(tenant, { readOnly: true }, async client => {
    const role = (await client.query("SELECT current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows[0];
    assert.deepEqual(role, { current_user: "finnor_app", rolsuper: false, rolbypassrls: false });
    const times: number[] = [];
    for (let i = -3; i < 30; i++) {
      const start = performance.now();
      const { used, held, available, unknown } = await db.modelBudgetEnvelopeTx(client, tenant);
      if (i >= 0) times.push(performance.now() - start);
      assert.deepEqual({ used, held, available, unknown }, { used: 960, held: 37, available: 9003, unknown: 0 });
    }
    // Isolate ordinary builder construction. No SQL is sent in this loop.
    const builds: number[] = [];
    const expected = db.transactionDb(client).select({ id: db.users.id }).from(db.users).toSQL();
    const perSample = 100;
    for (let i = -3; i < 30; i++) {
      const start = performance.now();
      for (let j = 0; j < perSample; j++) {
        const built = db.transactionDb(client).select({ id: db.users.id }).from(db.users).toSQL();
        assert.equal(built.sql, expected.sql);
      }
      if (i >= 0) builds.push(performance.now() - start);
    }
    return { role, budgetRead: { history, today, previousHold: 37, ...distribution(times) },
      buildSelect: { perSample, ...distribution(builds) } };
  });

  async function batch(count: number, distinct: number, run: number) {
    let providerInputs = 0;
    const provider = {
      name: `fixture-${distinct}-${run}`,
      async embed(text: string) {
        providerInputs++;
        const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
        vector[Number(text)] = 1;
        return vector;
      },
      async embedBatch(inputs: string[]) { return Promise.all(inputs.map(text => this.embed(text))); },
    };
    const texts = Array.from({ length: count }, (_, i) => String(i % distinct));
    const read = async () => {
      const start = performance.now();
      const vectors = await embedManyCached(tenant, texts, provider);
      const ms = performance.now() - start;
      assert.equal(vectors.length, count);
      vectors.forEach((v, i) => {
        assert.equal(v.length, EMBEDDING_DIMENSIONS);
        assert.equal(v[i % distinct], 1);
        assert.equal(v.reduce((total, n) => total + Math.abs(n), 0), 1);
      });
      return ms;
    };
    const coldMs = await read();
    const coldInputs = providerInputs;
    const warmMs = await read();
    assert.equal(providerInputs, coldInputs);
    return { coldInputs, warmInputs: providerInputs - coldInputs, coldMs, warmMs };
  }
  async function repeatedBatch(count: number, distinct: number) {
    const samples: Awaited<ReturnType<typeof batch>>[] = [];
    for (let run = 0; run < 7; run++) samples.push(await batch(count, distinct, run));
    assert(samples.every(s => s.coldInputs === samples[0]!.coldInputs && s.warmInputs === 0));
    return { count, distinct, coldInputs: samples[0]!.coldInputs, warmInputs: 0,
      cold: distribution(samples.map(s => s.coldMs)), warm: distribution(samples.map(s => s.warmMs)) };
  }
  const batches = [await repeatedBatch(1024, 8), await repeatedBatch(128, 128)];
  // Keep the active set fixed as prior model calls accumulate. This measures
  // the full intake pressure query, including checkout and queue eligibility.
  const { readComputePressureSignals } = await import("../../apps/api/lib/backpressure");
  assert.equal((await apiDb.getPool().query("SELECT current_user")).rows[0].current_user, "finnor_app");
  await admin.query(`INSERT INTO finnor_os.compute_resource_leases
    (resource_key,tenant_key,workload_class,owner_id,lease_token,fence,acquired_at,expires_at,released_at)
    SELECT 'model:global',$1,'INTERACTIVE','replay',gen_random_uuid(),n,now()-interval '2 days',
      now()-interval '1 day',now()-interval '1 day' FROM generate_series(1,$2::int) n`, [tenant, history]);
  await admin.query("ANALYZE finnor_os.compute_resource_leases");
  const pressure: number[] = [];
  for (let i = -3; i < 30; i++) {
    const start = performance.now();
    const signals = await readComputePressureSignals(tenant, "INTERACTIVE");
    if (i >= 0) pressure.push(performance.now() - start);
    assert.equal(signals.globalGovernorSaturated, false, signals.readError);
    assert.equal(signals.tenantGovernorSaturated, false, signals.readError);
    assert.equal(signals.eligibleQueued, 0);
  }
  console.log(JSON.stringify({ revision, harness, postgres, migrations: migrations.length, node: process.version,
    ...measurements, pressureRead: { released: history, ...distribution(pressure) }, batches,
    scope: "Disposable SQL and local adapter only. Inputs are not HTTP calls or spend." }));
} finally {
  try { await apiDb.closePool(); } finally { await stop(); }
}
