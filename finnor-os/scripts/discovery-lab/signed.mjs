// node scripts/discovery-lab/signed.mjs [new-observation.json]
// Uses only the disposable native harness. Requires Node 22+, installed test
// dependencies, a Git checkout and a non-root account for embedded PostgreSQL.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const venture = process.argv[2] === "--venture";
const test = venture ? "discovers a venture from dated issuer disclosures" : "discovers fulfillment from signed raw records";
const args = process.argv.slice(venture ? 3 : 2);
if (args.length > 1) throw Error("Expected at most one new JSON output path");
const output = args[0] && resolve(args[0]);
const root = fileURLToPath(new URL("../../", import.meta.url));
const vitest = join(dirname(fileURLToPath(import.meta.resolve("vitest/package.json"))), "vitest.mjs");
const json = async file => JSON.parse(await readFile(file, "utf8"));

process.chdir(root);
process.umask(0o077);
const scratch = await mkdtemp(join(tmpdir(), "discovery-signed-"));
const receipts = join(scratch, "receipts");
const report = join(scratch, "report.json");
const env = { HOME: scratch, TMPDIR: scratch, PATH: process.env.PATH, CI: "1", LOG_LEVEL: "silent" };
let lab;
try {
  // Keep inherited service URLs, secrets, auth overrides and PG settings out
  // of both the migration harness and the signed HTTP/worker test process.
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  await import("tsx");
  const { createNativeOwnerDatabase } = await import("../s7/native-owner-database.mjs");
  lab = await createNativeOwnerDatabase();
  const child = spawn(process.execPath, [vitest, "run", "--maxWorkers=1", "--reporter=json",
    "--outputFile=" + report, "tests/integration/pe-objective-world-scope.test.ts", "-t", test], {
    stdio: "inherit",
    env: { ...env, DATABASE_URL: "postgres://finnor:finnor@127.0.0.1:" + lab.port + "/finnor",
      FINNOR_TEST_MANAGED_EXTENSIONS: "omit", FINNOR_PE_OBJECTIVE_EVIDENCE_DIR: receipts },
  });
  const [code, signal] = await once(child, "close");
  if (signal) throw Error("Signed test terminated by " + signal);
  const result = await json(report);
  const matches = result.testResults.flatMap(s => s.assertionResults).filter(a => a.title.includes(test));
  if (code !== 0 || !result.success || result.numPassedTests !== 1 || matches.length !== 1 || matches[0].status !== "passed")
    throw Error("Signed discovery failed or skipped. " + (matches[0]?.failureMessages?.[0] ?? "Check fixture setup."));
  const files = (await readdir(receipts)).filter(f => /^world-scope-.*\.json$/.test(f));
  if (files.length !== 1) throw Error("Expected one signed evidence bundle");
  const { observations } = await json(join(receipts, files[0]));
  const proof = observations.filter(o => o.step === (venture ? "signed-venture-discovery" : "signed-fulfillment-discovery"));
  if (proof.length !== 1 || !(venture ? proof[0].value?.first?.leads?.length : proof[0].value?.first?.fulfillment)) throw Error("Missing unique discovery result");
  // Do not export source snapshots, environment, auth setup, or unrelated records.
  if (output) await writeFile(output, JSON.stringify(proof[0].value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  if (venture) console.log("Signed venture research passed with", proof[0].value.first.leads.length, "lead(s).");
  else console.log("Signed discovery passed. Candidate contribution in cents:", proof[0].value.first.fulfillment.contributionCents);
} finally {
  try { await lab?.stop(); }
  finally { await rm(scratch, { recursive: true, force: true }); }
}
