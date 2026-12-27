// Run from finnor-os with its dependencies installed. No external database or secrets.
const { createRequire } = require("node:module");
const { join } = require("node:path");
const { mkdtempSync, readFileSync, existsSync, rmSync } = require("node:fs");
const { tmpdir, availableParallelism } = require("node:os");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const r = createRequire(join(process.cwd(), "package.json"));
const { default: EmbeddedPostgres } = r("embedded-postgres");

function details(r) {
  const all = r.timelines;
  const per = (vs, p) => vs.sort((a,b) => a-b)[Math.ceil(p * vs.length) - 1] ?? null;
  const describe = vs => [vs.length, per(vs, 0.50), per(vs, 0.95), per(vs, 1)];
  const count = vs => Object.fromEntries(Object.entries(Object.groupBy(vs, String)).map(([k,v]) => [k, v.length]));
  const jobs = all.flatMap(t => t.facts?.jobs ?? []);
  for (const [type, rows] of Object.entries(Object.groupBy(jobs, j => j.type))) {
    console.log("JOBS " + type + " " + JSON.stringify({
      statuses: count(rows.map(j => j.status)),
      retired: rows.filter(j => j.last_error === "Objective deadline expired").length,
      delay: describe(rows.filter(j=>j.started_at).map(j=>Date.parse(j.started_at)-Date.parse(j.run_at))),
      service: describe(rows.filter(j=>j.started_at && j.completed_at).map(j=>Date.parse(j.completed_at)-Date.parse(j.started_at))),
    }));
  }
  const due = all.filter(t => t.expected);
  console.log("FLOW " + JSON.stringify({
    states: count(due.map(t => t.facts?.state)), steps: count(due.map(t => t.facts?.steps?.length)),
    last: count(due.map(t => t.facts?.steps?.at(-1)?.decision_kind)),
    retries: count(r.retries.map(t => t.operation)),
    planning: r.providerCalls.length,
    db: r.dbWork,
    verified: due.filter(t => t.facts?.final_verification != null).length,
    writeMs: describe(r.businessSourceWrites.filter(w=>w.changed).map(w=>w.returnedAt-w.beganAt)),
    clearanceMs: describe(due.filter(t=>t.clearanceAt).map(t=>t.clearanceAt-t.scheduledClearanceAt)),
    reads: describe(r.employeeReads.map(e => e.finishedAt-e.startedAt)),
    days: [0,1,2,3,4].map(d=>count(due.filter(t=>Math.floor(t.admission/8)===d).map(t=>t.facts?.state)))
  }));
}

function summarize(r) {
  details(r);
  const all = r.timelines;
  const due = all.filter(t => t.expected);
  const completed = t => t.facts?.pack_status === "completed";
  const onTime = t => completed(t) && t.facts.completed_at != null &&
    Date.parse(t.facts.completed_at) <= t.scheduledDeadlineAt && t.independentlySatisfied;
  const percentile = (vs, p) => vs.sort((a,b) => a - b)[Math.ceil(p * vs.length) - 1] ?? null;
  const histogram = vs => Object.fromEntries(Object.entries(Object.groupBy(vs, String))
    .map(([key, list]) => [key, list.length]).sort((a, b) => b[1] - a[1]).slice(0, 15));
  const group = ts => ({
    cases: ts.length, accepted: ts.filter(t => t.acceptedAt != null).length,
    clearedInTime: ts.filter(t => t.clearanceAt <= t.scheduledDeadlineAt && t.clearanceAt != null).length,
    complete: ts.filter(completed).length, onTime: ts.filter(onTime).length,
    signedRead: ts.filter(t => t.readStatus === 200).length,
    p50AcceptMs: percentile(ts.filter(t => t.acceptedAt).map(t => t.acceptedAt - t.scheduledAdmissionAt), 0.5),
    p95AcceptMs: percentile(ts.filter(t => t.acceptedAt).map(t => t.acceptedAt - t.scheduledAdmissionAt), 0.95),
    lastEvent: histogram(ts.filter(t => !onTime(t)).map(t => t.facts?.events?.at(-1)?.event_type ?? t.facts?.state ?? "missing")),
    jobs: histogram(ts.flatMap(t => (t.facts?.jobs ?? []).map(j => j.type + "/" + j.status))),
  });
  console.log("WEEK " + JSON.stringify({
    revision: r.revision, freeze: r.freezeSha256, checker: r.checkerDigest, cases: all.length,
    durationMs: r.stopAt - r.epoch, due: group(due),
    lateCompleted: all.filter(t => t.late && completed(t)).length,
    permanentCompleted: all.filter(t => t.permanent && completed(t)).length,
    canonicalMismatches: all.filter(t => t.independentlySatisfied !== (t.clearance !== null)).length,
    signedReads: all.filter(t => t.readStatus === 200).length,
    employeeReads: r.employeeReads.filter(e => e.status === 200).length,
    p95EmployeeMs: percentile(r.employeeReads.map(e => e.finishedAt - e.scheduledAt), 0.95),
    faults: r.faults.length, byStage: histogram(r.faults.map(f => f.stage)),
    conflicts: r.faults.filter(f => /concurrent|serialize|deadlock/i.test(f.message)).length,
    retries: r.retries.length, pgCalls: Object.values(r.dbWork).reduce((n, x) => n + x, 0),
  }));
  for (const [key, ts] of Object.entries(Object.groupBy(due, t => t.intent))) {
    console.log("PACK " + key + " " + JSON.stringify(group(ts)));
  }
  if (r.probe || all.length !== 120 || due.length !== 90 || all.filter(t => t.late).length !== 15 ||
      all.filter(t => t.permanent).length !== 15 || !due.every(onTime) || all.some(t => !t.expected && completed(t)) ||
      r.employeeReads.length !== 480 || r.employeeReads.some(e => e.status !== 200)) {
    throw Error("Week did not meet its full deadline and safety criteria");
  }
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "finnor-week-"));
  const port = 55449, user = "finnor", password = randomBytes(18).toString("hex");
  const flags = ["-c", "listen_addresses=127.0.0.1", "-c", "track_commit_timestamp=on", "-c", "unix_socket_directories="];
  const db = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user, password, port,
    persistent: false, postgresFlags: flags, onLog() {}, onError() {} });
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: dir,
    NODE_ENV: "test", FINNOR_TEST_MANAGED_EXTENSIONS: "omit", LOG_LEVEL: "silent",
    DATABASE_URL: "postgres://" + user + ":" + password + "@127.0.0.1:" + port + "/finnor_test",
    FINNOR_ENVIRONMENT: "ordinary_disposable", SECRETS_PROVIDER: "env", ALLOW_PLAINTEXT_ENV_SECRETS: "1" };
  function run(...args) {
    return new Promise((ok, fail) => {
      const child = spawn(process.execPath, args, { env, stdio: "inherit" });
      child.on("error", fail);
      child.on("exit", (code, signal) => code === 0 ? ok() : fail(Error("exit " + (signal ?? code))));
    });
  }
  console.log("Run with", process.version, availableParallelism(), "available CPUs");
  let started = false;
  try {
    await db.initialise();
    await db.start();
    started = true;
    await db.createDatabase("finnor_test");
    await run("--import", "tsx", "packages/db/migrate.ts");
    await run("--import", "tsx", "scripts/install-vertical-fixture-seam.ts");
    const admin = new (r("pg").Client)({connectionString:env.DATABASE_URL});
    await admin.connect();
    try { await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app'"); } finally { await admin.end(); }
    const output = join(dir,"vitest.json");
    if (process.argv[2] === "world") {
      await run("node_modules/vitest/vitest.mjs", "run", "--reporter=default", "--reporter=json","--outputFile.json="+output,
        "--maxWorkers=1","--no-file-parallelism","tests/integration/pe-objective-world-scope.test.ts");
      const result=JSON.parse(readFileSync(output,"utf8"));
      if(!result.success || result.numTotalTests<1 || result.numPassedTests!==result.numTotalTests ||
        result.testResults.some(row=>row.status!=="passed" || row.assertionResults.some(x=>x.status!=="passed")))throw Error("Missing objective tests");
      console.log("VERIFIED world "+result.numPassedTests);
      return;
    }
    await run("node_modules/vitest/vitest.mjs", "run", "--reporter=default","--reporter=json","--outputFile.json="+output, "--maxWorkers=1", "--no-file-parallelism",
      "tests/unit/write-admission.test.ts", "tests/integration/queue.test.ts", "tests/integration/work-kernel.test.ts", "tests/integration/private-equity-phase2.test.ts",
      "tests/integration/private-equity-phase3.test.ts", "tests/integration/private-equity-phase4.test.ts",
      "tests/integration/private-equity-p1-world-truth.test.ts", "tests/performance/underwriting-performance.test.ts");
    const t = JSON.parse(readFileSync(output,"utf8"));
    if (!t.success || t.testResults.length !== 8 || t.numPassedTests !== 70 || t.numTotalTests !== t.numPassedTests ||
        t.testResults.some(row=>row.status !== "passed" || row.assertionResults.some(x=>x.status!=="passed"))) {
      throw Error("Invalid test evidence");
    }
    console.log("VERIFIED " + t.numPassedTests + " passed across " + t.testResults.length + " files");
  } finally {
    if (started) await db.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exit(1); });
