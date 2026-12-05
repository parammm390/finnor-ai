/** Owns only disposable databases with the required prefix. Run with Node 22 and
 * a local PostgreSQL instance preloading auto_explain + pg_stat_statements.
 * The baseline checkout remains pinned; only this identical replay harness is
 * copied into its untracked scripts/retention directory. */
import { createHash } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, open, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import pg from "pg";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";

const flags = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) flags.set(process.argv[i]!, process.argv[i + 1]!);
const candidate = resolve(import.meta.dirname, "../.."), baselineFlag = flags.get("--baseline");
if (!baselineFlag) throw new Error("--baseline must name a disposable pinned finnor-os checkout");
const baseline = resolve(baselineFlag), output = resolve(flags.get("--output") ?? "../docs/retention/evidence/final-corpus");
const prefix = flags.get("--prefix") ?? "finnor_retention_cost_proof";
const group = flags.get("--group") ?? "retention_proof_";
if (!/^finnor_retention_cost_[a-z0-9_]{1,24}$/.test(prefix) || !/^retention_[a-z]+_$/.test(group)) throw new Error("Use disposable database and measurement prefixes");
const adminUrl = process.env.DATABASE_URL;
assertDisposableDatabaseTarget(adminUrl, "paired retention benchmark");
if (!adminUrl) throw new Error("DATABASE_URL required");
const baselineCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: baseline, encoding: "utf8" }).trim();
if (baselineCommit !== "df81c1dbc073de7e28fd7e02e628c6b218d3e02c") throw new Error("Baseline checkout must match the reviewed revision");
if (baseline === candidate) throw new Error("Baseline and candidate checkouts must differ");
await mkdir(output, { recursive: true });
const runtimeLogs = await mkdtemp(join(tmpdir(), "finnor-retention-"));
await mkdir(join(baseline, "scripts/retention"), { recursive: true });
await copyFile(join(candidate, "scripts/retention/cost-replay.mts"), join(baseline, "scripts/retention/cost-replay.mts"));
const admin = new pg.Client({ connectionString: adminUrl }); await admin.connect();
if ((await admin.query("SELECT 1 FROM pg_roles WHERE rolname='finnor_app' AND NOT rolsuper AND NOT rolbypassrls")).rowCount !== 1) {
  await admin.end(); throw new Error("Bootstrap the disposable cluster with a non-superuser, non-BYPASSRLS finnor_app role before running this replay");
}
const urlFor = (name: string) => { const url = new URL(adminUrl); url.pathname = `/${name}`; return url.toString(); };
const steps: Array<{ name: string; code: number | null; ms: number }> = [];
async function run(name: string, cwd: string, args: string[], database: string) {
  const file = await open(join(runtimeLogs, name + ".log"), "w");
  try {
    const start = performance.now();
    const code = await new Promise<number | null>((done, fail) => {
      const child = spawn(process.execPath, args, { cwd, env: { ...process.env, DATABASE_URL: urlFor(database), NODE_ENV: "test", LOG_LEVEL: "silent" }, stdio: ["ignore", file.fd, file.fd] });
      child.once("error", fail); child.once("close", done);
    });
    steps.push({ name, code, ms: performance.now() - start });
    await writeFile(join(output, "paired-steps.json"), JSON.stringify(steps, null, 2) + "\n");
    console.log(JSON.stringify(steps.at(-1)));
    if (code !== 0) throw new Error(`${name} failed: ${await readFile(join(runtimeLogs, name + ".log"), "utf8")}`);
  } finally { await file.close(); }
}
async function empty(name: string) {
  await admin.query(`CREATE DATABASE ${name}`);
  const client = new pg.Client({ connectionString: urlFor(name) }); await client.connect();
  try { await client.query("CREATE SCHEMA finnor_os; GRANT USAGE ON SCHEMA finnor_os TO finnor_app; ALTER DEFAULT PRIVILEGES IN SCHEMA finnor_os GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO finnor_app"); }
  finally { await client.end(); }
}
async function size(name: string) {
  const client = new pg.Client({ connectionString: urlFor(name) }); await client.connect();
  try { return (await client.query("SELECT pg_current_wal_insert_lsn()::text lsn,pg_database_size(current_database())::text bytes,(SELECT sum(pg_relation_size(indexrelid))::text FROM pg_stat_user_indexes WHERE schemaname='finnor_os') index_bytes")).rows[0]; }
  finally { await client.end(); }
}
async function replay(phase: string, scale: number, cwd: string, database: string, label = phase) {
  await run(`${label}-${scale}`, cwd, ["--import=tsx", "scripts/retention/cost-replay.mts", phase, join(output, `${label}-${scale}.json`), label === "baseline" || label === "candidate" ? `${group}${label}_${scale}` : `${label}_${scale}`, String(scale)], database);
}
try {
  await admin.query("ALTER SYSTEM SET log_line_prefix='%m [%p] %a '"); await admin.query("SELECT pg_reload_conf()");
  const settings = (await admin.query("SELECT name,setting FROM pg_settings WHERE name IN('server_version','shared_buffers','max_wal_size','fsync','shared_preload_libraries','track_io_timing') ORDER BY name")).rows;
  const hashes: Record<string, string> = {}, root = resolve(candidate, "..");
  const changed = execFileSync("git", ["diff", "--name-only"], { cwd: root, encoding: "utf8" }).trim().split("\n");
  const added = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" }).trim().split("\n");
  for (const file of [...new Set([...changed, ...added])].filter(file => /^(finnor-os\/(apps|packages|scripts|tests)\/|src\/)/.test(file) && /\.(ts|tsx|mts|sql)$/.test(file)).sort()) hashes[file] = createHash("sha256").update(await readFile(join(root, file))).digest("hex");
  const measurementRole = (await admin.query("SELECT current_user AS name,rolsuper AS superuser,rolbypassrls AS bypass_rls FROM pg_roles WHERE rolname=current_user")).rows[0];
  await writeFile(join(output, "environment.json"), JSON.stringify({ baselineCommit, candidate: "Uncommitted candidate on the pinned base; exact changed runtime/test/harness files recorded below", candidateFileSha256: hashes, settings, measurementRole, node: process.version, group,
    roleLimit: "EXPLAIN sessions use the same administrative role on both revisions to load auto_explain. Restricted application and worker roles are exercised by independent functional tests; these timings are not production worker-role latency claims.",
    corpus: "One frozen 1x source corpus cloned to 100x; only unrelated retained jobs/artifacts appended with all ordinary triggers enabled. Retained artifacts use a separate action/run and distinct second-source bytes/hash. Baseline and candidate then clone the same seed at each size." }, null, 2) + "\n");
  const small = `${prefix}_seed_1`, large = `${prefix}_seed_100`;
  await empty(small); await run("baseline-migration", baseline, ["--import=tsx", "packages/db/migrate.ts"], small);
  await replay("seed", 1, baseline, small); await replay("extend", 1, baseline, small);
  await admin.query(`CREATE DATABASE ${large} TEMPLATE ${small}`);
  await replay("grow", 100, baseline, large);
  for (const scale of [1, 100]) {
    const seed = scale === 1 ? small : large, old = `${prefix}_baseline_${scale}`, current = `${prefix}_candidate_${scale}`;
    await admin.query(`CREATE DATABASE ${old} TEMPLATE ${seed}`); await admin.query(`CREATE DATABASE ${current} TEMPLATE ${seed}`);
    const before = await size(current);
    await run(`candidate-migration-${scale}`, candidate, ["--import=tsx", "packages/db/migrate.ts"], current);
    const after = await size(current);
    const walBytes = (await admin.query("SELECT pg_wal_lsn_diff($1,$2)::text bytes", [after.lsn, before.lsn])).rows[0].bytes;
    await writeFile(join(output, `migration-cost-${scale}.json`), JSON.stringify({ before, after, walBytes }, null, 2) + "\n");
    await replay("run", scale, baseline, old, "baseline"); await replay("run", scale, candidate, current, "candidate");
    const a = JSON.parse(await readFile(join(output, `baseline-${scale}.json`), "utf8")), b = JSON.parse(await readFile(join(output, `candidate-${scale}.json`), "utf8"));
    for (const key of ["sourceDigest", "chunkDigest"]) if (a.retained[key] !== b.retained[key]) throw new Error(`Paired ${key} differed`);
    for (const key of ["jobs", "artifacts"]) if (a.retained[key].digest !== b.retained[key].digest) throw new Error(`Paired ${key} differed`);
    if (scale === 100) {
      const first = JSON.parse(await readFile(join(output, "baseline-1.json"), "utf8"));
      for (const key of ["sourceVersions", "held"]) if (JSON.stringify(first.retained[key]) !== JSON.stringify(a.retained[key])) throw new Error(`Affected ${key} differed between sizes`);
      for (const key of ["jobs", "artifacts"]) if (JSON.stringify(first.retained[key].affected) !== JSON.stringify(a.retained[key].affected)) throw new Error(`Affected ${key} differed between sizes`);
    }
    console.log(JSON.stringify({ scale, identicalRetainedReadback: true, baselineMs: a.purgeMs, candidateMs: b.purgeMs }));
  }
} finally { await admin.end(); }
