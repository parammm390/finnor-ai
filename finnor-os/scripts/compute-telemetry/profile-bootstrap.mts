import assert from "node:assert/strict";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import type pg from "pg";
import { actualClaimSql, classNames, classTypes, createOwnerFixture, migrationUrl, sha256 } from "./fixture.mts";
import { cpuCounterDelta, measuredDatabase, postgresCpuCounters, withLocalPostgres } from "./local-postgres.mts";

const runnerUrl = new URL("./paired-pressure-cost.mts", import.meta.url);
const frozenRunnerSha256 = "9f50a443b91ece581718d2043876522e7da30f8ffb6db0223292f9e41203c730";
const frozenMigrationSha256 = "c77ae52987605ca824c40fbdaf3e7b4f01388a276cbd30f588801afe6af8418e";
const archiveUrl = new URL("../../verification/compute-telemetry/bootstrap-profile-evidence/", import.meta.url);

async function readArtifact(path: string) {
  if (path.endsWith(".gz")) return gunzipSync(await readFile(path)).toString("utf8");
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return gunzipSync(await readFile(path + ".gz")).toString("utf8");
  }
}

async function frozenSource(name: string, fallback: () => Promise<string>) {
  try { return gunzipSync(await readFile(new URL(name + ".gz", archiveUrl))).toString("utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return fallback();
  }
}

type Phase = { name: string; category: "source" | "instrumentation" | "claim-diagnostic"; cpuMs: number; wallMs: number; sourceSha256?: string };

async function durableJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = path + ".tmp", handle = await open(temporary, "w");
  try { await handle.writeFile(JSON.stringify(value, null, 2) + "\n"); await handle.sync(); }
  finally { await handle.close(); }
  await rename(temporary, path);
}

function uniqueOffset(source: string, literal: string) {
  const offset = source.indexOf(literal);
  assert.ok(offset >= 0 && source.indexOf(literal, offset + 1) === -1, `Migration boundary changed: ${literal}`);
  return offset;
}

/** The source slices concatenate to the original migration byte for byte. Only
 * the four-row bootstrap SELECT receives a cursor wrapper. FETCH 1 suspends its
 * unchanged volatile target expression after each original class call. Census
 * statements prove that calls are not eagerly executed by the first fetch.
 * Every wrapper/census cost remains inside the continuous CPU interval. */
export function migrationSlices(sql: string) {
  const timeStart = uniqueOffset(sql, "CREATE INDEX jobs_compute_telemetry_min_idx");
  const timeEnd = sql.indexOf(";", timeStart) + 1;
  const socketStart = uniqueOffset(sql, "CREATE INDEX worker_heartbeat_unresolved_realtime_idx");
  const socketEnd = sql.indexOf(";", socketStart) + 1;
  const bootstrapStart = uniqueOffset(sql,
    "SELECT finnor_os.reconcile_compute_telemetry(c,transaction_timestamp())\nFROM unnest(");
  const bootstrapEnd = sql.indexOf(";", bootstrapStart) + 1;
  assert.ok(timeEnd > timeStart && timeEnd < socketStart && socketEnd < bootstrapStart && bootstrapEnd > bootstrapStart);
  const slices = [
    { name: "tables-and-shard-function", sql: sql.slice(0, timeStart) },
    { name: "canonical-time-index", sql: sql.slice(timeStart, timeEnd) },
    { name: "between-index-comments", sql: sql.slice(timeEnd, socketStart) },
    { name: "unresolved-connection-index", sql: sql.slice(socketStart, socketEnd) },
    { name: "transition-functions-and-triggers", sql: sql.slice(socketEnd, bootstrapStart) },
    { name: "original-four-class-bootstrap-select", sql: sql.slice(bootstrapStart, bootstrapEnd) },
    { name: "permissions", sql: sql.slice(bootstrapEnd) },
  ];
  assert.equal(slices.map(slice => slice.sql).join(""), sql);
  return slices;
}

function originalSeed(runnerSource: string) {
  assert.equal(sha256(runnerSource), frozenRunnerSha256, "The scored source-seed owner changed");
  const match = /async function seed\(client:pg\.Client,population:number,base:string\) \{([\s\S]*?)\n\}\n\nasync function beats/.exec(runnerSource);
  assert.ok(match, "The frozen seed function boundary changed");
  // The extracted body is trusted, hash-pinned repository source, and contains
  // no TypeScript syntax. This avoids silently maintaining a second seed.
  const run = new Function("client", "population", "base", `return (async () => {${match[1]}\n})();`) as
    (client: pg.Client, population: number, base: string) => Promise<void>;
  return { run, bodySha256: sha256(match[1]!) };
}

function originalReconciliationSelect(sql: string) {
  const start = uniqueOffset(sql, "  SELECT workload_class,finnor_os.compute_telemetry_shard(id),type,protocol_version,required_compute_epoch,\n");
  const end = sql.indexOf(";\n  UPDATE finnor_os.compute_telemetry_shards", start);
  assert.ok(end > start);
  const original = sql.slice(start, end);
  return { original, explainable: original.replaceAll(/\bp_workload_class\b/g, "$1::text").replaceAll(/\bp_cut\b/g, "$2::timestamptz") };
}

export async function profileBootstrap(options: { ledger: string; output: string; smoke?: boolean }) {
  const ledgerPath = options.ledger.endsWith(".gz") ? options.ledger.slice(0, -3) : options.ledger;
  const ledgerBytes = await readArtifact(ledgerPath), ledger = JSON.parse(ledgerBytes);
  const million = ledger.populations.find((entry: { population: number }) => entry.population === 1_000_000);
  assert.ok(million, "The original complete million-row cohort is required");
  assert.equal(million.baseline.publications, 5_760); assert.equal(million.maintained.publications, 5_760);
  assert.equal(million.claimTail.baseline.samples, 240); assert.equal(million.claimTail.maintained.samples, 240);
  assert.ok(million.liveQualification, "The current-time qualification must have finished, including a recorded failure if any");
  const profilePopulation = options.smoke ? 1_000 : 1_000_000;
  const prefix = ledgerPath.slice(0, -"-ledger.json".length);
  assert.ok(ledgerPath.endsWith("-ledger.json"));
  const trace = JSON.parse(await readArtifact(prefix + "-1000000-source-trace.json"));
  const [sql, runnerSource, ownSource] = await Promise.all([
    frozenSource("original-migration.sql", () => readFile(migrationUrl, "utf8")),
    frozenSource("original-runner.mts", () => readFile(runnerUrl, "utf8")), readFile(new URL(import.meta.url), "utf8"),
  ]);
  assert.equal(sha256(sql), frozenMigrationSha256, "The original eight-stripe migration must remain unchanged for this profile");
  assert.equal(million.maintained.migrationSha256, frozenMigrationSha256);
  const slices = migrationSlices(sql), seed = originalSeed(runnerSource), reconciliation = originalReconciliationSelect(sql);
  const claimSql = await frozenSource("original-claim.sql", async () => (await actualClaimSql()).sql);
  const claimOwner = { sql: claimSql, querySha256: sha256(claimSql) };
  assert.equal(claimOwner.querySha256, ledger.source.claimQuerySha256);
  const protocol = {
    schema: "finnor.compute-telemetry.bootstrap-profile.protocol.v1", population: profilePopulation,
    smoke: options.smoke ?? false, postgresCpuAffinity: "0-3", driverCpuAffinity: "8",
    mainLedgerSha256: sha256(ledgerBytes),
    source: { migrationSha256: sha256(sql), runnerSha256: sha256(runnerSource),
      seedBodySha256: seed.bodySha256, profileSha256: sha256(ownSource), claimQuerySha256: claimOwner.querySha256 },
    historicalSeedBase: trace.base, maximumTotalWallMs: 12 * 60_000,
    instrumentation: "Exact migration source slices in the original transaction order; the unchanged bootstrap SELECT is cursor-wrapped and fetched once per original class. Cursor lifecycle and shard census are disclosed instrumentation; all costs remain in the continuous PostgreSQL interval.",
    nativeClaimDiagnostic: "Before and after migration, one verbatim INTERACTIVE CLASS_CLAIM_SQL warmup and one EXPLAIN ANALYZE/BUFFERS execute inside the same outer transaction, preserving now() and tenant state. Savepoint rollback releases row locks. These separate diagnostic phases are identified in the gross continuous total; no diagnostic CPU is silently reclassified as migration work.",
    comparison: "A separate diagnostic profile of the frozen migration; no replacement of the original scored bootstrap cost or performance gate.",
  };
  const affinity = /^Cpus_allowed_list:\s*(.+)$/m.exec(await readFile("/proc/self/status", "utf8"))?.[1]?.trim();
  assert.equal(affinity, "8", "Run the driver with taskset -c 8; PostgreSQL retains the original 0-3 affinity");
  await durableJson(options.output + "-protocol.json", protocol);
  const startedAt = new Date().toISOString(), started = performance.now();
  const deadline = () => assert.ok(performance.now() - started < protocol.maximumTotalWallMs, "Bootstrap profile exceeded its declared wall budget");
  const result = await withLocalPostgres(async db => {
    const client = await db.client();
    const phases: Phase[] = [], census: unknown[] = [];
    const setup = await measuredDatabase(db, () => createOwnerFixture(client, false));
    await client.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
    await client.query("SET statement_timeout='6min'");
    console.log(JSON.stringify({ phase: "bootstrap-profile-seed-start", population: profilePopulation }));
    const seeded = await measuredDatabase(db, () => seed.run(client, profilePopulation, trace.base));
    console.log(JSON.stringify({ phase: "bootstrap-profile-seed-finished", cpuMs: seeded.cpuMs, wallMs: seeded.wallMs }));
    deadline();
    const before = await postgresCpuCounters(db.postmasterPid), measuredStarted = performance.now();
    const phase = async <T,>(name: string, category: Phase["category"], run: () => Promise<T>, sourceSql?: string) => {
      deadline();
      const value = await measuredDatabase(db, run);
      phases.push({ name, category, cpuMs: value.cpuMs, wallMs: value.wallMs,
        ...(sourceSql === undefined ? {} : { sourceSha256: sha256(sourceSql) }) });
      console.log(JSON.stringify({ phase: "bootstrap-profile-statement", ...phases.at(-1) }));
      return value.result;
    };
    await phase("begin", "source", () => client.query("BEGIN"));
    const nativeClaimDiagnostics: Record<string, unknown> = {};
    const nativeArgs = [JSON.stringify([{ type: classTypes.INTERACTIVE, protocolVersion: 1 }]), "INTERACTIVE", 60, 2];
    const tenantState = async () => (await client.query(`SELECT row_to_json(s) AS state
      FROM compute_tenant_claim_state s WHERE workload_class='INTERACTIVE' ORDER BY tenant_key`)).rows;
    const fixedCut = (await phase("record-native-current-cut-and-tenant-state", "instrumentation", async () => ({
      cut: (await client.query("SELECT transaction_timestamp()::text AS cut")).rows[0].cut,
      tenants: await tenantState(),
    })));
    const claimDiagnostic = async (when: "before" | "after") => {
      const queryWithoutPersistentLocks = async (text: string) => {
        await client.query("SAVEPOINT telemetry_native_claim_profile");
        try { return await client.query(text, nativeArgs); }
        finally {
          await client.query("ROLLBACK TO SAVEPOINT telemetry_native_claim_profile");
          await client.query("RELEASE SAVEPOINT telemetry_native_claim_profile");
        }
      };
      const warmed = await phase("native-claim-" + when + "-warmup", "claim-diagnostic", () =>
        queryWithoutPersistentLocks(claimOwner.sql), claimOwner.sql);
      assert.equal(warmed.rows.length, 1);
      const explained = await phase("native-claim-" + when + "-explain", "claim-diagnostic", () =>
        queryWithoutPersistentLocks("EXPLAIN (ANALYZE,BUFFERS,VERBOSE,SETTINGS,FORMAT JSON) " + claimOwner.sql), claimOwner.sql);
      nativeClaimDiagnostics[when] = { selectedJobId: warmed.rows[0].id, selectedTenantKey: warmed.rows[0].tenantKey,
        plan: explained.rows[0]["QUERY PLAN"] };
    };
    let bootstrapCut = "";
    try {
      await claimDiagnostic("before");
      for (const slice of slices.slice(0, 5)) {
        // Comment-only source bytes are preserved and included with the next
        // index statement; an empty query is not introduced into the workload.
        if (slice.name === "between-index-comments") continue;
        const sourceSql = slice.name === "unresolved-connection-index"
          ? slices[2]!.sql + slice.sql : slice.sql;
        await phase(slice.name, "source", () => client.query(sourceSql), sourceSql);
      }
      const bootstrap = slices[5]!.sql;
      await phase("declare-original-bootstrap-cursor", "instrumentation", () =>
        client.query("DECLARE telemetry_bootstrap_profile NO SCROLL CURSOR FOR " + bootstrap));
      for (let index = 0; index < classNames.length; index++) {
        const workloadClass = classNames[index]!;
        const fetched = await phase("initial-reconciliation-" + workloadClass, "source", () =>
          client.query("FETCH FORWARD 1 FROM telemetry_bootstrap_profile"), bootstrap);
        assert.equal(fetched.rowCount, 1, "Each fetch must execute exactly one original class reconciliation");
        const observed = await phase("verify-single-class-cursor-progress-" + workloadClass, "instrumentation", () => client.query(`
          SELECT workload_class,count(*)::int AS shards,bool_and(initialized) AS initialized,
                 min(eligible_through)::text AS cut,max(eligible_through)::text AS max_cut,
                 min(generation)::text AS generation,max(generation)::text AS max_generation
          FROM compute_telemetry_shards GROUP BY workload_class ORDER BY workload_class`));
        const initialized = observed.rows.filter(row => row.initialized).map(row => row.workload_class).sort();
        assert.deepEqual(initialized, classNames.slice(0, index + 1).sort());
        for (const row of observed.rows) {
          assert.equal(row.shards, 8); assert.equal(row.cut, row.max_cut); assert.equal(row.generation, row.max_generation);
          if (row.initialized) {
            assert.equal(row.generation, "1");
            if (bootstrapCut) assert.equal(row.cut, bootstrapCut); else bootstrapCut = row.cut;
          }
        }
        census.push({ after: workloadClass, rows: observed.rows });
      }
      const exhausted = await phase("verify-bootstrap-cursor-exhausted", "instrumentation", () =>
        client.query("FETCH FORWARD 1 FROM telemetry_bootstrap_profile"));
      assert.equal(exhausted.rowCount, 0);
      await phase("close-bootstrap-cursor", "instrumentation", () => client.query("CLOSE telemetry_bootstrap_profile"));
      await phase("permissions", "source", () => client.query(slices[6]!.sql), slices[6]!.sql);
      await claimDiagnostic("after");
      await phase("verify-native-current-cut-and-tenant-state", "instrumentation", async () => {
        assert.equal((await client.query("SELECT transaction_timestamp()::text AS cut")).rows[0].cut, fixedCut.cut);
        assert.deepEqual(await tenantState(), fixedCut.tenants);
        const prior = nativeClaimDiagnostics.before as { selectedJobId: string; selectedTenantKey: string };
        const current = nativeClaimDiagnostics.after as { selectedJobId: string; selectedTenantKey: string };
        assert.equal(current.selectedJobId, prior.selectedJobId); assert.equal(current.selectedTenantKey, prior.selectedTenantKey);
        assert.equal(bootstrapCut, fixedCut.cut);
      });
      await phase("commit", "source", () => client.query("COMMIT"));
    } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
    await phase("settling-checkpoint", "source", () => client.query("CHECKPOINT"));
    const after = await postgresCpuCounters(db.postmasterPid), measuredWallMs = performance.now() - measuredStarted;
    const continuous = cpuCounterDelta(before, after);
    assert.deepEqual(continuous.exitedProcessIds, []);
    const phaseCpuMs = phases.reduce((sum, entry) => sum + entry.cpuMs, 0);
    assert.ok(continuous.cpuMs - phaseCpuMs >= -0.001, "Statement phases exceed continuous PostgreSQL CPU");
    const measurement = {
      continuous, measuredWallMs, phases, phaseCpuMs, unclassifiedCpuMs: continuous.cpuMs - phaseCpuMs,
      originalStatementPhaseCpuMs: phases.filter(entry => entry.category === "source").reduce((sum, entry) => sum + entry.cpuMs, 0),
      disclosedInstrumentationPhaseCpuMs: phases.filter(entry => entry.category === "instrumentation").reduce((sum, entry) => sum + entry.cpuMs, 0),
      excludedNativeClaimDiagnosticCpuMs: phases.filter(entry => entry.category === "claim-diagnostic").reduce((sum, entry) => sum + entry.cpuMs, 0),
      continuousIncludesNativeClaimDiagnostics: true,
      nativeClaimDiagnostics: { fixedCurrentCut: fixedCut.cut, querySha256: claimOwner.querySha256,
        tenantStateSha256: sha256(JSON.stringify(fixedCut.tenants)), ...nativeClaimDiagnostics },
      processCpuCounters: {
        before: Object.fromEntries([...before].map(([pid, value]) => [pid, String(value)])),
        after: Object.fromEntries([...after].map(([pid, value]) => [pid, String(value)])),
      }, bootstrapCut, cursorCensus: census,
    };
    await durableJson(options.output + "-measurement.json", { protocol, postgres: db.version, settings: db.settings,
      setup: { ...setup, result: setup.result }, seed: { cpuMs: seeded.cpuMs, wallMs: seeded.wallMs }, measurement });
    console.log(JSON.stringify({ phase: "bootstrap-profile-measurement-checkpoint", path: options.output + "-measurement.json",
      continuousCpuMs: continuous.cpuMs }));

    // Remaining scan and I/O observations are after the measured interval. Their CPU
    // is explicitly excluded from the migration profile and never replaces CPU
    // with pg_stat_statements planning/execution elapsed time.
    const diagnostic = await measuredDatabase(db, async () => {
      await client.query("SELECT pg_stat_force_next_flush()");
      const statementsBeforeExplain = (await client.query(`SELECT row_to_json(s) AS statistics FROM pg_stat_statements s
        WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) ORDER BY total_exec_time DESC LIMIT 50`)).rows;
      const databaseStats = (await client.query("SELECT row_to_json(s) AS statistics FROM pg_stat_database s WHERE datname=current_database()")).rows[0];
      const settings = (await client.query("SELECT name,setting,unit FROM pg_settings WHERE name=ANY($1::text[])", [[
        "maintenance_work_mem", "work_mem", "default_statistics_target", "lc_collate", "lc_ctype", "max_parallel_maintenance_workers",
      ]])).rows;
      const databaseCollation = (await client.query("SELECT datcollate,datctype,datlocprovider,datlocale FROM pg_database WHERE datname=current_database()")).rows[0];
      const indexDefinitions = (await client.query(`SELECT c.relname,c.relpages,c.reltuples,pg_relation_size(c.oid)::text AS bytes,
        pg_get_indexdef(c.oid) AS definition FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='finnor_os' AND c.relname IN('jobs_compute_telemetry_min_idx','worker_heartbeat_unresolved_realtime_idx') ORDER BY c.relname`)).rows;
      const counts = (await client.query(`SELECT workload_class,count(*)::int AS jobs,
        count(*) FILTER(WHERE run_at<=$1::timestamptz)::int AS eligible_at_original_logical_base,
        count(*) FILTER(WHERE run_at>$1::timestamptz)::int AS delayed_at_original_logical_base
        FROM jobs GROUP BY workload_class ORDER BY workload_class`, [trace.base])).rows;
      assert.equal(counts.reduce((sum, row) => sum + row.jobs, 0), profilePopulation);
      const plans: Record<string, unknown> = {};
      for (const workloadClass of classNames) {
        deadline();
        const explained = await client.query("EXPLAIN (ANALYZE,BUFFERS,VERBOSE,SETTINGS,FORMAT JSON) " + reconciliation.explainable,
          [workloadClass, bootstrapCut]);
        plans[workloadClass] = explained.rows[0]["QUERY PLAN"];
      }
      return { statementsBeforeExplain, databaseStats, settings, databaseCollation, indexDefinitions, counts,
        reconciliationSelectSha256: sha256(reconciliation.original), plans };
    });
    return { schema: "finnor.compute-telemetry.bootstrap-profile.v1", startedAt, completedAt: new Date().toISOString(),
      protocol, postgres: db.version, settings: db.settings, setup, seed: { cpuMs: seeded.cpuMs, wallMs: seeded.wallMs },
      measurement, diagnostics: { excludedCpuMs: diagnostic.cpuMs, wallMs: diagnostic.wallMs, ...diagnostic.result },
      limitations: [
        "Diagnostic source-preserving cursor execution adds statement/census overhead; all of it is disclosed, and this profile does not replace the original scored migration cost.",
        "Verbatim native-claim plan diagnostics surround the migration in one transaction for an identical now() cut. Their separately metered CPU remains visible in the gross continuous bound, and the pre-diagnostic can warm source pages. Direct index/reconciliation phases remain separately identified; neither elapsed plan time nor a proportional estimate replaces their measured CPU.",
        "The frozen historical seed makes the original delayed half already due at real migration time, just as in the scored bootstrap. The original historical clock alignment remains outside this profile.",
        "No source writes or claimants run concurrently with migration. Scan plans and temporary I/O are observations after the measured interval, with their CPU separate.",
        "The focused source-owner schema and original CPU, connection, memory and vacuum settings are retained; this is not a managed production database certificate.",
      ] };
  }, { cpuAffinity: "0-3" });
  await durableJson(options.output + ".json", result);
  return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    assert.ok(process.argv.includes("--main-cohort-complete"), "Wait for main cost, tail, live qualification, ledger and teardown before explicitly authorizing this diagnostic");
    const ledger = resolve(process.argv.find(arg => arg.startsWith("--ledger="))?.slice(9)
      ?? "verification/compute-telemetry/paired-ledger.json");
    const smoke = process.argv.includes("--smoke");
    const output = resolve(process.argv.find(arg => arg.startsWith("--output="))?.slice(9)
      ?? "verification/compute-telemetry/bootstrap-profile" + (smoke ? "-smoke" : ""));
    const result = await profileBootstrap({ ledger, output, smoke });
    console.log(JSON.stringify({ phase: "bootstrap-profile-complete", path: output + ".json",
      grossCpuIncludingClaimDiagnosticsMs: result.measurement.continuous.cpuMs, phases: result.measurement.phases }));
  } catch (error) { console.error(error); process.exitCode = 1; }
}
