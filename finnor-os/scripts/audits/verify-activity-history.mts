import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import pg from "pg";
import { closePool } from "@finnor/db";
import { startR1HttpFixture } from "../r1/http-fixture.mts";

const [out, mode = "source"] = process.argv.slice(2);
const adminUrl = process.env.ACTIVITY_ADMIN_URL;
const appUrl = process.env.DATABASE_URL;
const log = process.env.ACTIVITY_PG_LOG;
const pgData = process.env.ACTIVITY_PG_DATA;
assert(out && log && adminUrl && appUrl && process.env.NODE_ENV === "test");
assert([adminUrl, appUrl].every(value => new URL(value).hostname === "127.0.0.1"));
assert.equal(new URL(appUrl).username, "finnor_app");
assert(mode === "source" || mode === "built");

const repo = resolve(import.meta.dirname, "../../..");
const cohorts = [
  { label: "small", tenant: "00000000-0000-4000-8000-000000000101", actor: "00000000-0000-4000-8000-000000000111" },
  { label: "large", tenant: "00000000-0000-4000-8000-000000000102", actor: "00000000-0000-4000-8000-000000000112" },
] as const;
const cohortIndices = [0, 1] as const;
const suspended = "00000000-0000-4000-8000-000000000113";
const noMembership = "00000000-0000-4000-8000-000000000114";
const sources = {
  action_log: ["action_log", "timestamp"],
  workflow_step: ["workflow_steps", "updated_at"],
  computer_step: ["computer_steps", "created_at"],
  work_event: ["work_events", "created_at"],
  call: ["calls", "created_at"],
} as const;
const tables = [...Object.values(sources).map(([table]) => table), "domain_actions"];
const recent = "2026-10-31T23:59:56.500000Z";
const empty = "2026-11-02T00:00:00.000000Z";
const cursor = (at: string) => Buffer.from(JSON.stringify({ v: 1, at, id: cohorts[0].tenant })).toString("base64url");
const profiles = {
  initial: "?limit=20",
  catchup: `?limit=20&since=${cursor(recent)}`,
  empty: `?limit=20&since=${cursor(empty)}`,
};
const save = (name: string, value: unknown) => writeFile(join(out, name), JSON.stringify(value, null, 2) + "\n");
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const admin = new pg.Client({ connectionString: adminUrl });
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const quantile = (sorted: number[], p: number) => sorted[Math.ceil(sorted.length * p) - 1];
const stats = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { p50: quantile(sorted, .50), p95: quantile(sorted, .95), p99: quantile(sorted, .99), max: sorted.at(-1) };
};
let http: Awaited<ReturnType<typeof startR1HttpFixture>> | undefined;
await mkdir(out, { recursive: true });
await admin.connect();
const planConfig = async (enabled: boolean) => {
  await admin.query(enabled ? "ALTER ROLE finnor_app SET auto_explain.log_min_duration = 0" : "ALTER ROLE finnor_app RESET auto_explain.log_min_duration");
};

async function measureWriteCost(tenant: string) {
  await admin.query(`CREATE TEMP TABLE activity_write_work AS
    SELECT DISTINCT ON (work_id) * FROM finnor_os.work_events WHERE tenant_id=$1 ORDER BY work_id, seq LIMIT 128`, [tenant]);
  await admin.query(`CREATE TEMP TABLE activity_write_workflow AS
    SELECT DISTINCT ON (workflow_run_id) * FROM finnor_os.workflow_steps WHERE tenant_id=$1 ORDER BY workflow_run_id, sequence LIMIT 128`, [tenant]);
  await admin.query(`CREATE TEMP TABLE activity_write_computer AS
    SELECT DISTINCT ON (run_id) * FROM finnor_os.computer_steps WHERE tenant_id=$1 ORDER BY run_id, seq LIMIT 128`, [tenant]);
  const probes = {
    workEventInsert: `INSERT INTO finnor_os.work_events(tenant_id, work_id, seq, event_type, to_status, payload, created_at)
      SELECT tenant_id, work_id, 1001, 'execution_completed', 'completed', payload, statement_timestamp() FROM activity_write_work`,
    workflowStepInsert: `INSERT INTO finnor_os.workflow_steps (tenant_id, workflow_run_id, step_type, sequence, status, idempotency_key, evidence, payload)
      SELECT tenant_id, workflow_run_id, step_type, 1001, 'pending', idempotency_key || ':probe', evidence, payload FROM activity_write_workflow`,
    workflowStepUpdate: `UPDATE finnor_os.workflow_steps SET updated_at = statement_timestamp()
      WHERE id IN (SELECT id FROM activity_write_workflow)`,
    computerStepInsert: `INSERT INTO finnor_os.computer_steps (tenant_id, run_id, seq, phase, operation, status, summary, detail, completed_at)
      SELECT tenant_id, run_id, 1001, phase, operation, status, summary, detail, statement_timestamp() FROM activity_write_computer`,
  };
  const sizes = (await admin.query(`SELECT relname, pg_relation_size(oid) AS bytes FROM pg_class
    WHERE relnamespace='finnor_os'::regnamespace AND relname = ANY($1::text[])
    ORDER BY relname`, [(await admin.query(`SELECT indexrelid::regclass::text AS name FROM pg_index WHERE indrelid = ANY($1::regclass[])`,
    [tables.map(table => `finnor_os.${table}`)])).rows.map(row => row.name.split(".").at(-1))])).rows;
  const measured = [];
  for (const [probe, statement] of Object.entries(probes)) {
    const samples = [];
    for (let i = 0; i < 21; i++) {
      await admin.query("BEGIN");
      try {
        const result = await admin.query(`EXPLAIN (ANALYZE, BUFFERS, WAL, TIMING OFF, FORMAT JSON) ${statement}`);
        const { Plan: plan, "Execution Time": ms } = result.rows[0]["QUERY PLAN"][0];
        if (i > 0) samples.push({ ms, bytes: plan["WAL Bytes"] ?? 0, records: plan["WAL Records"] ?? 0,
          fullPageImages: plan["WAL FPI"] ?? 0, dirtied: plan["Shared Dirtied Blocks"] ?? 0 });
      } finally { await admin.query("ROLLBACK"); }
    }
    measured.push({ probe, batchSize: 128, ms: stats(samples.map(s => s.ms)), walBytes: stats(samples.map(s => s.bytes)), samples });
  }
  return { sizes, measured };
}

try {
  assert.equal((await admin.query("SELECT count(*)::int AS count FROM finnor_os.tenants WHERE name LIKE 'Activity replay %'")).rows[0].count, 2);
  const version = (await admin.query("SELECT version(), current_setting('shared_buffers') AS shared_buffers, current_setting('plan_cache_mode') AS plan_cache_mode")).rows[0];
  const migrations = (await admin.query("SELECT name, source_sha256 FROM finnor_os._migrations ORDER BY name")).rows;
  const hasActivityIndexes = migrations.some(row => row.name === "0207_activity_tenant_keyset_indexes.sql");
  const role = (await admin.query("SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname='finnor_app'")).rows[0];
  assert.deepEqual(role, { rolname: "finnor_app", rolsuper: false, rolbypassrls: false });
  const relations = (await admin.query<{ oid: number; relname: string; path: string }>(`
    SELECT r.oid, r.relname, pg_relation_filepath(r.oid) AS path FROM pg_class r
    WHERE r.relnamespace = 'finnor_os'::regnamespace AND (r.relname = ANY($1::text[])
      OR r.oid IN (SELECT indexrelid FROM pg_index WHERE indrelid IN
        (SELECT oid FROM pg_class WHERE relnamespace = 'finnor_os'::regnamespace AND relname = ANY($1::text[]))))
    ORDER BY r.relname`, [tables])).rows;
  const cacheCold = async (osCold = false) => {
    const evicted = (await admin.query<{ skipped: string }>(`
      SELECT sum(buffers_skipped) AS skipped FROM unnest($1::oid[]) AS t(oid)
      CROSS JOIN LATERAL pg_buffercache_evict_relation(t.oid::regclass)`, [relations.map(r => r.oid)])).rows[0];
    assert(evicted);
    assert.equal(Number(evicted.skipped), 0);
    if (osCold && pgData) {
      execFileSync("python3", ["-c", `import glob, os, sys
for path in sys.argv[1:]:
    for file in [path, *glob.glob(path + '.[0-9]*')]:
        with open(file, 'rb') as handle:
            os.posix_fadvise(handle.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
`, ...relations.map(row => join(pgData, row.path))]);
    }
  };

  await planConfig(false);
  http = await startR1HttpFixture(repo, out, { builtApi: mode === "built" });
  const base = http.builtBase() ?? http.apiBase;
  for (const { label, actor } of cohorts) http.register(actor, `${label}@activity.example.test`);
  http.register(suspended, "suspended@activity.example.test");
  http.register(noMembership, "no-membership@activity.example.test");
  const tokens = await Promise.all(cohorts.map(c => http!.login(c.actor)));
  async function request(index: number, query: string, token = tokens[index], more: Record<string, string> = {}, origin = base) {
    const headers = { ...(token ? { authorization: `Bearer ${token}` } : {}), "accept-encoding": "identity", ...more };
    const start = performance.now();
    const response = await fetch(`${origin}/api/activity${query}`, { headers, signal: AbortSignal.timeout(20_000) });
    const buffer = Buffer.from(await response.arrayBuffer());
    return { ms: performance.now() - start, status: response.status, buffer, cache: response.headers.get("cache-control") };
  }
  const fixtureCounts = [];
  for (const [source, [table]] of Object.entries(sources)) {
    const count = await admin.query<{ count: number }>(`SELECT count(*)::int AS count FROM finnor_os.${table} WHERE tenant_id = $1`, [cohorts[0].tenant]);
    const larger = await admin.query<{ count: number }>(`SELECT count(*)::int AS count FROM finnor_os.${table} WHERE tenant_id = $1`, [cohorts[1].tenant]);
    const small = count.rows[0]?.count ?? 0;
    const large = larger.rows[0]?.count ?? 0;
    assert(small > 0);
    assert.equal(large, small * 100);
    fixtureCounts.push({ source, small, large });
  }
  const queryEvents = Object.entries(sources).map(([source, [table, instant]]) =>
    `SELECT '${source}' AS source, id, ${instant} AS at FROM finnor_os.${table} WHERE tenant_id=$1`).join(" UNION ALL ");
  const oracle = (tenant: string, since: string, limit: number) => admin.query<{ source: string; id: string; at: string }>(`
    SELECT source, id, to_char(at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
    FROM (${queryEvents}) events WHERE (at,id) > ($2::timestamptz,$4::uuid)
    ORDER BY events.at, id LIMIT $3`, [tenant, since, limit, cohorts[0].tenant]);
  const expectedChecksums: Record<string, string> = {};
  const verified = [];
  const fullMatchCounts = [];
  for (const [index, { label, tenant }] of cohorts.entries()) {
    for (const [name, query] of Object.entries(profiles)) {
      const response = await request(index, query);
      assert.equal(response.status, 200, response.buffer.toString());
      assert.equal(response.cache, "no-store");
      const { items, nextCursor } = JSON.parse(response.buffer.toString());
      const expected = (await oracle(tenant, name === "initial" ? "1900-01-01" : name === "catchup" ? recent : empty, 20)).rows;
      const matchCounts = (await admin.query(`SELECT source, count(*)::int AS matches FROM (${queryEvents}) events
        WHERE (at,id) > ($2::timestamptz,$3::uuid) GROUP BY source`,
      [tenant, name === "initial" ? "1900-01-01" : name === "catchup" ? recent : empty, cohorts[0].tenant])).rows;
      fullMatchCounts.push({ label, name, counts: Object.fromEntries(Object.keys(sources).map(source => [source,
        matchCounts.find(row => row.source === source)?.matches ?? 0])) });
      assert.deepEqual(items.map(({ id, source }: { id: string; source: string }) => ({ id, source })), expected.map(({ id, source }) => ({ id, source })));
      if (expected.length) {
        const last = expected.at(-1)!;
        assert.deepEqual(JSON.parse(Buffer.from(nextCursor, "base64url").toString()), { v: 1, at: last.at, id: last.id });
      } else assert.equal(nextCursor, cursor(empty));
      expectedChecksums[`${label}/${name}`] = sha(response.buffer);
      verified.push({ label, name, bytes: response.buffer.length, count: items.length, sha256: sha(response.buffer) });
    }
    for (const [since, cap] of [[recent, 500], ["1900-01-01", 105]] as const) {
      const expected = (await oracle(tenant, since, cap)).rows;
      const limit = 7;
      const seen = [];
      let next = since === recent ? cursor(since) : undefined;
      for (let i = 0; i <= Math.ceil(cap / limit); ++i) {
        const response = await request(index, `?limit=${limit}${next ? `&since=${next}` : ""}`);
        assert.equal(response.status, 200);
        const { items, nextCursor } = JSON.parse(response.buffer.toString());
        if (!items.length) { assert.equal(nextCursor, next); break; }
        assert.notEqual(nextCursor, next);
        seen.push(...items.map(({ id, source }: { id: string; source: string }) => ({ id, source })));
        next = nextCursor;
        if (since !== recent && seen.length >= cap) break;
      }
      assert.deepEqual(seen, expected.map(({ id, source }) => ({ id, source })));
      verified.push({ label, since, drained: seen.length, sha256: sha(JSON.stringify(seen)) });
    }
  }
  const denied = await Promise.all([
    request(0, "", ""),
    request(0, "", "invalid", { "x-tenant-id": cohorts[1].tenant }),
    request(0, "", await http.login(suspended)),
    request(0, "", await http.login(noMembership)),
    request(0, "?since=malformed"),
    request(0, "?limit=51"),
  ]);
  assert.deepEqual(denied.map(r => r.status), [401, 401, 403, 403, 400, 400]);
  assert.equal(sha((await request(0, profiles.initial, tokens[0], { "x-tenant-id": cohorts[1].tenant, "x-user-id": cohorts[1].actor })).buffer), expectedChecksums["small/initial"]);

  type ReadCut = { name: string; cache: "warm" | "cold" };
  const raw: (ReadCut & { label: string; elapsedMs: number; bytes: number })[] = [];
  const summaries: (ReadCut & { label: string; n: number } & ReturnType<typeof stats>)[] = [];
  const buffers: (ReadCut & { queries: pg.QueryResultRow[] })[] = [];
  const elapsedRequests = async (name: string, query: string, samples: number, cache: ReadCut["cache"]) => {
    await admin.query("SELECT pg_stat_statements_reset()");
    const measurements: [number[], number[]] = [[], []];
    for (let i = 0; i < samples; i++) {
      for (const index of cohortIndices) {
        if (cache === "cold") await cacheCold(Boolean(pgData));
        const response = await request(index, query);
        const label = cohorts[index].label;
        assert.equal(response.status, 200);
        assert.equal(sha(response.buffer), expectedChecksums[`${label}/${name}`]);
        measurements[index].push(response.ms);
        raw.push({ name, cache, label, elapsedMs: response.ms, bytes: response.buffer.length });
      }
    }
    for (const index of cohortIndices) summaries.push({ name, cache, label: cohorts[index].label, n: samples, ...stats(measurements[index]) });
    const exportStats = await admin.query(`SELECT query, calls, rows, shared_blks_hit, shared_blks_read, temp_blks_read, temp_blks_written, total_exec_time
      FROM pg_stat_statements WHERE userid = 'finnor_app'::regrole ORDER BY total_exec_time DESC`);
    buffers.push({ name, cache, queries: exportStats.rows });
  };
  for (const [name, query] of Object.entries(profiles)) {
    for (let i = 0; i < 40; i++) await request(i % 2, query);
    await elapsedRequests(name, query, 500, "warm");
    await elapsedRequests(name, query, 120, "cold");
    console.log(`Measured ${name} for both tenants`);
  }
  const pooled = (await admin.query("SELECT pid, backend_start, state FROM pg_stat_activity WHERE usename='finnor_app' ORDER BY pid")).rows;
  assert.equal(pooled.length, 1, "alternating sequential requests should use the same PostgreSQL backend");
  await save("route.json", { commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"), node: process.version, version, mode,
    role, cold: pgData ? "PostgreSQL relation buffers evicted and POSIX_FADV_DONTNEED on main relation files" : "PostgreSQL relation buffers evicted, OS cache uncontrolled",
    migrations: { count: migrations.length, sha256: sha(JSON.stringify(migrations)) }, pooled, fixtureCounts, fullMatchCounts,
    verified, denied: denied.map(r => r.status), auth: http.authObservations(), summaries, buffers });
  await save("samples.json", raw);

  await closePool();
  await admin.query("ALTER ROLE finnor_app SET auto_explain.log_analyze = on; ALTER ROLE finnor_app SET auto_explain.log_buffers = on; ALTER ROLE finnor_app SET auto_explain.log_timing = off; ALTER ROLE finnor_app SET auto_explain.log_format = 'json';");
  await planConfig(true);
  if (mode === "built") await http.restartApi();
  const planOrigin = http.builtBase() ?? base;
  const plans = [];
  for (const [name, query] of Object.entries(profiles)) {
    for (const cache of ["warm", "cold"] as const) {
      for (const [index, { label }] of cohorts.entries()) {
        if (cache === "cold") await cacheCold(Boolean(pgData));
        else await request(index, query, tokens[index], {}, planOrigin);
        const offset = (await stat(log)).size;
        assert.equal((await request(index, query, tokens[index], {}, planOrigin)).status, 200);
        const slice = (await readFile(log)).subarray(offset).toString();
        assert(slice.includes('"Plan"') && slice.includes('"Actual Rows"'), "auto_explain did not observe the route");
        if (hasActivityIndexes) {
          for (const indexName of ["work_events_tenant_created_id_idx", "workflow_steps_tenant_updated_id_idx", "computer_steps_tenant_created_id_idx"]) {
            assert(slice.includes(`"Index Name": "${indexName}"`), `${label}/${name}/${cache} did not use ${indexName}`);
          }
        }
        plans.push({ name, cache, label, log: slice });
      }
    }
  }
  await save("plans.json", plans);
  await save("write-cost.json", await measureWriteCost(cohorts[1].tenant));

  if (process.env.ACTIVITY_DRAIN_ALL === "1") {
    await planConfig(false);
    await closePool();
    if (mode === "built") await http.restartApi();
    const origin = http.builtBase() ?? base;
    const drained = [];
    for (const [index, { label, tenant }] of cohorts.entries()) {
      const expected = (await oracle(tenant, "1900-01-01", 1_000_000)).rows;
      let next: string | undefined;
      let offset = 0;
      let pages = 0;
      const hash = createHash("sha256");
      for (; pages <= Math.ceil(expected.length / 50); pages++) {
        const response = await request(index, next ? `?since=${next}` : "", tokens[index], {}, origin);
        assert.equal(response.status, 200);
        const { items, nextCursor } = JSON.parse(response.buffer.toString());
        const page = expected.slice(offset, offset + 50);
        assert.deepEqual(items.map(({ id, source }: { id: string; source: string }) => ({ id, source })), page.map(({ id, source }) => ({ id, source })));
        if (!items.length) { assert.equal(nextCursor, next); break; }
        const last = page.at(-1)!;
        assert.deepEqual(JSON.parse(Buffer.from(nextCursor, "base64url").toString()), { v: 1, at: last.at, id: last.id });
        next = nextCursor;
        offset += items.length;
        hash.update(response.buffer);
      }
      assert.equal(offset, expected.length);
      drained.push({ label, pages, items: offset, sha256: hash.digest("hex") });
    }
    await save("full-history.json", drained);
  }
} finally {
  try { await http?.close(); } finally {
    await closePool();
    try { await planConfig(false); } finally { await admin.end(); }
  }
}
