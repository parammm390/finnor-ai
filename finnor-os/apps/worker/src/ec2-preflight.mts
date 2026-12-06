// Run as a one-off in the candidate worker service, never as its normal entrypoint.
import { getPool, parseWorkloadClass } from "@finnor/db";
import { ensureSecretsLoaded } from "@finnor/security";
import { initializeWorkerTaskIdentity } from "./heartbeat";

async function main() {
  const env = process.env;
  const [account, instance, region, ...extra] = process.argv.slice(2);
  if (extra.length || !/^\d{12}$/.test(account ?? "") ||
      !/^i-[a-f0-9]{17}$/.test(instance ?? "") ||
      !/^[a-z]{2}(-[a-z]+)+-\d+$/.test(region ?? "") ||
      env.FINNOR_WORKER_RUNTIME !== "ec2" || env.FINNOR_ENVIRONMENT !== "production" ||
      env.AWS_REGION !== region || env.SECRETS_PROVIDER !== "mounted-files" ||
      env.ALLOW_PLAINTEXT_ENV_SECRETS === "1" || env.DATABASE_URL !== undefined) {
    throw new Error("configuration");
  }
  const refs = JSON.parse(env.FINNOR_SECRET_IDS ?? "{}");
  if (typeof refs?.DATABASE_URL !== "string" || !refs.DATABASE_URL.trim()) {
    throw new Error("worker database mount");
  }
  const workload = parseWorkloadClass(env.FINNOR_WORKLOAD_CLASS);
  await ensureSecretsLoaded();
  if (!process.env.DATABASE_URL?.trim()) throw new Error("worker database mount");
  await initializeWorkerTaskIdentity();
  if (!env.FINNOR_WORKER_INSTANCE_ID?.startsWith(`ec2:${account}:${region}:${instance}:${workload}:`)) {
    throw new Error("wrong EC2 target");
  }
  const pool = getPool();
  try {
    const { rows } = await pool.query<{
      current_user: string; rolsuper: boolean; rolbypassrls: boolean; app_inherits_worker: boolean;
    }>(`SELECT current_user, rolsuper, rolbypassrls,
        pg_has_role('finnor_app', 'finnor_worker', 'MEMBER') AS app_inherits_worker
        FROM pg_roles WHERE rolname=current_user`);
    const actual = rows[0];
    if (rows.length !== 1 || actual?.current_user !== "finnor_worker" ||
        actual.rolsuper !== false || actual.rolbypassrls !== false || actual.app_inherits_worker !== false) {
      throw new Error("restricted database role");
    }
    const cutover = await pool.query("SELECT state FROM compute_plane_cutover WHERE singleton=true");
    if (cutover.rowCount !== 1) throw new Error("compute cutover row");
  } finally {
    await pool.end();
  }
  console.log(JSON.stringify({ ec2WorkerPreflight: "passed", workload }));
}

// Never print provider/driver errors: they may contain connection details.
const deadline = setTimeout(() => {
  console.error("EC2 worker preflight timed out");
  process.exit(1);
}, 20_000);
const safeErrors = new Set([
  "configuration", "worker database mount", "wrong EC2 target", "restricted database role", "compute cutover row",
]);
try {
  await main();
} catch (error) {
  const reason = error instanceof Error && safeErrors.has(error.message) ? error.message : "dependency check failed";
  console.error("EC2 worker preflight failed: " + reason);
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
}
