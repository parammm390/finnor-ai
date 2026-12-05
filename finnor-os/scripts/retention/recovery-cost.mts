/** Replays old snapshots from the same seed databases left by paired-cost.mts. */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, open, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import pg from "pg";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
const flags = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) flags.set(process.argv[i]!, process.argv[i + 1]!);
const prefix = flags.get("--prefix") ?? "finnor_retention_cost_proof", output = resolve(flags.get("--output") ?? "../docs/retention/evidence/recovery");
const instance = flags.get("--instance") ?? "";
if (!/^finnor_retention_cost_[a-z0-9_]{1,24}$/.test(prefix)) throw new Error("Owned disposable prefix required");
if (!/^[a-z0-9_]{0,8}$/.test(instance)) throw new Error("Invalid recovery instance suffix");
const adminUrl = process.env.DATABASE_URL; assertDisposableDatabaseTarget(adminUrl, "retention recovery replay");
if (!adminUrl) throw new Error("DATABASE_URL required");
const cwd = resolve(import.meta.dirname, "../.."), logs = await mkdtemp(join(tmpdir(), "finnor-recovery-"));
await mkdir(output, { recursive: true });
const admin = new pg.Client({ connectionString: adminUrl }); await admin.connect();
const urlFor = (name: string) => { const u = new URL(adminUrl); u.pathname = `/${name}`; return u.toString(); };
const steps: Array<{ name: string; code: number | null; ms: number; walBytes: string }> = [];
async function run(name: string, args: string[], database: string) {
  const file = await open(join(logs, name + ".log"), "w");
  try {
    const lsn = (await admin.query("SELECT pg_current_wal_insert_lsn()::text AS value")).rows[0].value, started = performance.now();
    const code = await new Promise<number | null>((done, fail) => {
      const child = spawn(process.execPath, ["--max-old-space-size=6144", ...args], { cwd, env: { ...process.env, DATABASE_URL: urlFor(database), NODE_ENV: "test", LOG_LEVEL: "silent" }, stdio: ["ignore", file.fd, file.fd] });
      child.once("error", fail); child.once("close", done);
    });
    const walBytes = (await admin.query("SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1)::text AS bytes", [lsn])).rows[0].bytes;
    steps.push({ name, code, ms: performance.now() - started, walBytes });
    await writeFile(join(output, "recovery-steps.json"), JSON.stringify(steps, null, 2) + "\n"); console.log(JSON.stringify(steps.at(-1)));
    if (code !== 0) throw new Error(`${name} failed: ${await readFile(join(logs, name + ".log"), "utf8")}`);
  } finally { await file.close(); }
}
try {
  for (const scale of [1, 100]) {
    const suffix = instance ? `_${instance}` : "";
    const source = `${prefix}_restore_source_${scale}${suffix}`, target = `${prefix}_restore_target_${scale}${suffix}`;
    await admin.query(`CREATE DATABASE ${source} TEMPLATE ${prefix}_seed_${scale}`);
    await admin.query(`CREATE DATABASE ${target}`);
    const targetAdmin = new pg.Client({ connectionString: urlFor(target) }); await targetAdmin.connect();
    await targetAdmin.query("CREATE SCHEMA finnor_os; GRANT USAGE ON SCHEMA finnor_os TO finnor_app; ALTER DEFAULT PRIVILEGES IN SCHEMA finnor_os GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO finnor_app"); await targetAdmin.end();
    await run(`source-migration-${scale}`, ["--import=tsx", "packages/db/migrate.ts"], source);
    await run(`target-migration-${scale}`, ["--import=tsx", "packages/db/migrate.ts"], target);
    await run(`restore-${scale}`, ["--import=tsx", "scripts/retention/restore-cost.mts", source, target, join(output, `restore-${scale}.json`), String(scale)], source);
  }
} finally { await admin.end(); }
