/** Reproduce employee endpoint verification on a new owned loopback cluster.
 * This is an integration check; the full loss-to-operation drill owns RTO timing.
 */
import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { closePool } from "@finnor/db";
import { migrate } from "../../packages/db/migrate";
import { disposablePostgres, fixturePassword } from "./disposable-postgres.mts";
import { createRecoveryFrontendBuild, createRecoveryIdentityProvider, seedRecoveryEmployeeFixture, startRecoveryEmployeeStack } from "./employee-verification.mts";
import { localManagedSecrets } from "../v2/local-managed-secrets.mts";

const root = await mkdtemp(join(tmpdir(), "finnor-employee-recovery-"));
const output = resolve(process.env.RECOVERY_EMPLOYEE_OUTPUT ?? join(root, "evidence"));
await mkdir(output, { recursive: true });
const postgres = await disposablePostgres(root, "employee");
let stack: Awaited<ReturnType<typeof startRecoveryEmployeeStack>> | undefined;
let secrets: Awaited<ReturnType<typeof localManagedSecrets>> | undefined;
let identityProvider: Awaited<ReturnType<typeof createRecoveryIdentityProvider>> | undefined;
try {
  await postgres.start(); await postgres.createDatabase();
  process.env.FINNOR_TEST_MANAGED_EXTENSIONS = "omit";
  process.env.FINNOR_ENVIRONMENT = "staging";
  await migrate(postgres.url());
  const admin = new pg.Client({ connectionString: postgres.url() }); await admin.connect();
  try {
    assert.equal(fixturePassword, "local-recovery-disposable-only");
    await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'local-recovery-disposable-only'");
    await admin.query("ALTER ROLE finnor_worker LOGIN PASSWORD 'local-recovery-disposable-only'");
  } finally { await admin.end(); }
  const fixture = await seedRecoveryEmployeeFixture({ adminUrl: postgres.url(), appUrl: postgres.url("finnor", "finnor_app") });
  identityProvider = await createRecoveryIdentityProvider(fixture);
  const originalSession = await identityProvider.captureOriginalSession();
  secrets = await localManagedSecrets({ DATABASE_URL: postgres.url("finnor", "finnor_app"), SUPABASE_SERVICE_ROLE_KEY: "disposable-fixture-public-key" });
  Object.assign(process.env, secrets.environment); process.env.NODE_ENV = "production";
  delete process.env.AUTH_DEV_BYPASS; delete process.env.ALLOW_PLAINTEXT_ENV_SECRETS;
  stack = await startRecoveryEmployeeStack({ databaseUrl: postgres.url("finnor", "finnor_app"), fixture, identityProviderOrigin: identityProvider.origin });
  const routes = await stack.verifySignedRoutes({ originalSessionToken: originalSession.token });
  await writeFile(join(output, "employee-routes.json"), JSON.stringify(routes, null, 2) + "\n");
  const frontendMode = process.env.RECOVERY_FRONTEND_MODE === "start" ? "start" : "dev-webpack";
  const repoRoot = resolve(import.meta.dirname, "../../..");
  const frontendBuild = frontendMode === "start" ? await createRecoveryFrontendBuild({ repoRoot, authOrigin: identityProvider.origin, outputDirectory: output }) : undefined;
  const browser = await stack.verifyBrowser({ repoRoot, outputDirectory: output, chromiumExecutable: process.env.RECOVERY_CHROMIUM_EXECUTABLE, timeoutMs: 240000, frontendMode });
  assert(secrets.observed.includes("DATABASE_URL") && secrets.observed.includes("SUPABASE_SERVICE_ROLE_KEY"));
  const report = { status: "PASS", qualification: "DISPOSABLE_EMPLOYEE_ENDPOINT_INTEGRATION_NOT_FULL_LOSS_REHEARSAL", routes, browser, identityProvider: identityProvider.manifest, ...(frontendBuild ? { frontendBuild } : {}), managedSecrets: { qualification: secrets.qualification, readNames: secrets.observed } };
  await writeFile(join(output, "employee-integration.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ status: report.status, routesElapsedMs: routes.elapsedMs, browserElapsedMs: browser.elapsedMs, output }));
} finally { await stack?.close(); await identityProvider?.close(); await secrets?.close(); await closePool(); await postgres.stop(); }
