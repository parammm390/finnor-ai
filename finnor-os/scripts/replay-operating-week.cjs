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
  if (r.freezeSha256 !== "5c6a5d6faaa9b84bf13c401c9ddf55183bb8503a2109208299db2656eba81ee0" ||
      r.checkerDigest !== "92bcb8890218de3967f0bf1fa03bd41b73f8a8f123cb5eb685958f7829e4196f" ||
      r.faults.length !== 0 || new Set(all.map(t=>t.workId)).size!==120 ||
      all.some(t=>!t.acceptedAt || t.readStatus!==200 || !t.facts || t.independentlySatisfied!==(t.clearance!==null)) ||
      due.some(t=>!t.facts.final_verification || !t.clearanceAt || t.clearanceAt>t.scheduledDeadlineAt) ||
      r.probe || all.length !== 120 || due.length !== 90 || all.filter(t => t.late).length !== 15 ||
      all.filter(t => t.permanent).length !== 15 || !due.every(onTime) || all.some(t => !t.expected && completed(t)) ||
      r.employeeReads.length !== 480 || r.employeeReads.some(e => e.status !== 200)) {
    throw Error("Week did not meet its full deadline and safety criteria");
  }
}

async function monitor(r, connectionString) {
  const pg = new (r("pg").Client)({connectionString});
  await pg.connect();
  const samples = [];
  let pending = null;
  const timer = setInterval(() => {
    if (pending) return;
    pending = pg.query(`SELECT
        count(*) FILTER(WHERE wait_event_type='Lock' AND wait_event='advisory')::integer AS lock_waiters,
        count(*) FILTER(WHERE wait_event_type='Lock' AND wait_event='advisory'
          AND query LIKE '%v3-material-cut%')::integer AS cut_waiters,
        count(*) FILTER(WHERE state='active')::integer AS active
      FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND datname=current_database()`)
      .then(result=>samples.push({at:Date.now(), ...result.rows[0]})).finally(()=>{pending=null});
  }, 1000);
  return async file => {
    clearInterval(timer);
    await pending;
    await pg.end();
    if (!existsSync(file)) return;
    const report = JSON.parse(readFileSync(file, "utf8"));
    const workload = samples.filter(t => t.at >= report.epoch && t.at < report.stopAt);
    const due = report.timelines.filter(t=>t.expected);
    const stats = values => {
      const s = values.sort((a,b)=>a-b);
      return [s.length,...[0.5,0.95,1].map(p=>s[Math.ceil(p*s.length)-1] ?? null)];
    };
    const good = due.filter(t=>t.facts?.pack_status==="completed" && t.facts.completed_at);
    console.log("LOAD " + JSON.stringify({
      label:process.argv[2], revision:report.revision, start:report.epoch, samples:workload.length,
      advisory:workload.filter(s=>s.lock_waiters>0).length, cut:workload.filter(s=>s.cut_waiters>0).length,
      maxCut:Math.max(0,...workload.map(s=>s.cut_waiters)), sumCut:workload.reduce((a,s)=>a+s.cut_waiters,0),
      elapsed:stats(good.map(t=>Date.parse(t.facts.completed_at)-t.scheduledAdmissionAt)),
      postInput:stats(good.map(t=>Date.parse(t.facts.completed_at)-t.scheduledClearanceAt)),
      slack:stats(good.map(t=>t.scheduledDeadlineAt-Date.parse(t.facts.completed_at))),
      acceptedAll:report.timelines.filter(t=>t.acceptedAt).length,
    }));
  };
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "finnor-week-"));
  const port = process.argv[2] === "control" ? 55448 : 55449, user = "finnor", password = randomBytes(18).toString("hex");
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
    env.FINNOR_OUTCOME_WEEK_EVIDENCE = join(dir, "week");
    env.FINNOR_OUTCOME_WEEK_GATE = "1";
    const stopMonitor = await monitor(r, env.DATABASE_URL);
    try {
      await run("node_modules/vitest/vitest.mjs", "run", "--disableConsoleIntercept", "--silent=false",
        "--maxWorkers=1", "--no-file-parallelism", "tests/integration/outcome-pack-week.test.ts");
    } finally {
      const report = join(dir, "week", "week.json");
      await stopMonitor(report);
      const admin = new (r("pg").Client)({ connectionString: env.DATABASE_URL });
      await admin.connect();
      try {
        const attempts = await admin.query(`
          WITH d AS (
            SELECT j.type, j.status, j.attempts,
              extract(epoch from (a.started_at-j.run_at))*1000 AS wait_ms,
              extract(epoch from (a.finished_at-a.started_at))*1000 AS service_ms
            FROM finnor_os.jobs j JOIN finnor_os.job_delivery_attempts a ON j.id=a.job_id
            WHERE j.type IN ('run_objective_iteration','run_workforce_assignment')
          )
          SELECT type,status,count(*) AS deliveries,
            count(*) FILTER (WHERE attempts>1) AS multiple_attempts,
            count(*) FILTER (WHERE service_ms IS NULL) AS unfinished,
            count(*) FILTER (WHERE wait_ms<0) AS before_due,
            percentile_disc(ARRAY[0.5,0.95,1.0]) WITHIN GROUP (ORDER BY round(wait_ms)::int)
              FILTER (WHERE attempts=1) AS wait_ms,
            percentile_disc(ARRAY[0.5,0.95,1.0]) WITHIN GROUP (ORDER BY round(service_ms)::int)
              FILTER (WHERE attempts=1) AS service_ms
            FROM d GROUP BY type,status ORDER BY type,status
        `);
        console.log("DELIVERIES " + JSON.stringify({label:process.argv[2],rows:attempts.rows}));
        const tables = await admin.query("SELECT relname,seq_scan,seq_tup_read,idx_scan,n_tup_ins,n_tup_upd FROM pg_stat_user_tables WHERE schemaname='finnor_os' ORDER BY seq_tup_read DESC LIMIT 12");
        console.log("SCANS " + JSON.stringify(tables.rows));
      } finally { await admin.end(); }
      if (existsSync(report)) summarize(JSON.parse(readFileSync(report, "utf8")));
      else throw Error("Missing week evidence");
    }
  } finally {
    if (started) await db.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
main().then(()=>console.log("VERIFIED full operating week")).catch(error => { console.error(error); process.exit(1); });
