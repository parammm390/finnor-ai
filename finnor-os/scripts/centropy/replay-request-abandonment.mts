import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

type Timing = { phase: string; at: number; id?: string; path?: string; status?: number; details?: unknown };
const now = () => performance.timeOrigin + performance.now();
const mark = (phase: string, detail: Omit<Timing, "phase" | "at"> = {}): Timing => ({ phase, at: now(), ...detail });
const readLockRetryHeader = "x-finnor-read-lock-retry";

function reply(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function incomingRequest(req: IncomingMessage, res: ServerResponse, base: string) {
  const disconnect = new AbortController();
  res.once("close", () => { if (!res.writableFinished) disconnect.abort(); });
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const part of req) {
    const data = Buffer.from(part);
    bytes += data.length;
    if (bytes > 2_000_000) throw new Error("Replay body exceeded its bound");
    parts.push(data);
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(name, value);
  }
  const method = req.method ?? "GET";
  return new Request(new URL(req.url ?? "/", base), { method, headers, signal: disconnect.signal,
    ...(method === "POST" ? { body: Buffer.concat(parts) } : {}) });
}

async function send(res: ServerResponse, result: Response) {
  if (res.destroyed) return;
  const body = Buffer.from(await result.arrayBuffer());
  if (res.destroyed) return;
  res.writeHead(result.status, Object.fromEntries(result.headers));
  res.end(body);
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", done); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined, label: string, timeoutMs = 15_000): Promise<T> {
  const expires = performance.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (performance.now() >= expires) throw new Error(`Timed out waiting for ${label}`);
    await delay(8);
  }
}

if (process.argv[2] === "--score") {
  const trial = Number(process.argv[4] ?? 0);
  assert.ok(Number.isSafeInteger(trial) && trial >= 0);
  process.exitCode = await score(resolve(process.argv[3] ?? "../test-results/centropy-abandonment/fixed"), trial);
} else if (process.argv[2] === "--api") {
  const dbUrl = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(dbUrl.hostname, "127.0.0.1");
  assert.equal(dbUrl.pathname, "/centropy_cancel");
  for (const endpoint of ["SUPABASE_URL", "GROQ_BASE_URL"]) assert.equal(new URL(process.env[endpoint] ?? "").hostname, "127.0.0.1");
  assert.equal(process.env.AUTH_DEV_BYPASS, "0");
  const [{ POST: brain }, { GET: work }, { POST: actions }, { GET: me }, db] = await Promise.all([
    import("../../apps/api/app/api/company-brain/[operation]/route"),
    import("../../apps/api/app/api/works/[id]/route"),
    import("../../apps/api/app/api/actions/route"),
    import("../../apps/api/app/api/me/route"),
    import("@finnor/db"),
  ]);
  const objectives = process.env.ABANDONMENT_OBJECTIVE === "1" ? (await import("../../apps/api/app/api/objectives/route")).POST : undefined;
  assert.equal((await db.getPool().query("SELECT current_user AS role")).rows[0]?.role, "finnor_app");
  let holdResponse = false, releaseResponse: (() => void) | undefined;
  let stallEntry = false;
  process.on("message", message => {
    if (message === "hold committed response") holdResponse = true;
    if (message === "release committed response") releaseResponse?.();
    if (message === "stall upstream entry") stallEntry = true;
  });
  const api = createServer(async (req, res) => {
    let id = randomUUID(), path = req.url ?? "/";
    try {
      const request = await incomingRequest(req, res, "http://127.0.0.1");
      path = new URL(request.url).pathname;
      id = request.headers.get("x-correlation-id") ?? id;
      const [, , family, resource] = path.split("/");
      const pool = db.getPool();
      process.send?.(mark("api entered", { id, path, details: { busy: pool.totalCount - pool.idleCount, queued: pool.waitingCount,
        deadlineAt: request.headers.get("x-finnor-read-deadline-at"), lockRetry: request.headers.get(readLockRetryHeader),
      } }));
      request.signal.addEventListener("abort", () => process.send?.(mark("api transport closed", { id, path })), { once: true });
      if (stallEntry) {
        stallEntry = false;
        await new Promise<void>(done => {
          const timer = setTimeout(done, 20_100);
          request.signal.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
        });
      }
      const result = family === "company-brain" && resource ? await brain(request, { params: Promise.resolve({ operation: resource }) })
        : family === "works" && resource ? await work(request, { params: Promise.resolve({ id: resource }) })
        : family === "actions" ? await actions(request)
        : family === "objectives" && objectives ? await objectives(request)
        : family === "me" ? await me(request) : new Response(null, { status: 404 });
      if (family === "actions" || family === "objectives") {
        const body = await result.clone().json();
        process.send?.(mark("action result committed", { id, path, status: result.status,
          details: { workId: body.objective?.workId ?? body.workId, instructionId: body.objective?.instructionId ?? body.instructionId,
            duplicate: body.objective?.duplicate ?? body.duplicate, error: body.error } }));
        if (holdResponse) {
          holdResponse = false;
          await new Promise<void>(done => { releaseResponse = done; });
          releaseResponse = undefined;
        }
      }
      await send(res, result);
      process.send?.(mark("api finished", { id, path, status: result.status, details: {
        busy: pool.totalCount - pool.idleCount, queued: pool.waitingCount,
        ...(result.headers.has(readLockRetryHeader) ? { lockRetry: result.headers.get(readLockRetryHeader) } : {}),
      } }));
    } catch (error) {
      process.send?.(mark("api error", { id, path, details: error instanceof Error ? error.message : String(error) }));
      if (!res.destroyed) reply(res, { error: "Replay API error" }, 500);
    }
  });
  process.send?.({ ready: await listen(api) });
  process.once("SIGTERM", () => { void db.closePool().finally(() => process.exit(0)); });
} else {
  await replay();
}

type CpuSample = { request: string; trial: number; apiCpuNs: number; postgresCpuNs: number };
type CpuTrace = { evidence: { cpuRuns: CpuSample[]; verified: unknown } };

async function score(directory: string, trial: number): Promise<number> {
  const pairs = [1, 2, 3, 4, 5];
  const cases = ["Company Brain POST", "Work GET"];
  const requiredRatio = 0.01;
  async function load(cut: "canonical" | "candidate") {
    return await Promise.all(pairs.map(async pair => {
      const { evidence } = JSON.parse(await readFile(join(directory, `${pair}-${cut}`, "trace.json"), "utf8")) as CpuTrace;
      assert.ok(evidence.verified, `Missing uninterrupted readback for ${cut} pair ${pair}`);
      const cpuRuns = evidence.cpuRuns.filter(sample => sample.trial === trial);
      assert.deepEqual(cpuRuns.map(sample => sample.request), cases);
      return { ...evidence, cpuRuns };
    }));
  }
  const [baseline, changed] = await Promise.all([load("canonical"), load("candidate")]);
  for (const replay of [...baseline, ...changed]) assert.deepEqual(replay.verified, baseline[0]!.verified);
  const medianCpu = (runs: CpuTrace["evidence"][], measure: "apiCpuNs" | "postgresCpuNs", request: string) => {
    const values = runs.map(run => run.cpuRuns.filter(sample => sample.request === request || request === "Combined")
      .reduce((sum, sample) => sum + sample[measure], 0)).sort((a, b) => a - b);
    assert.ok(values.every(value => Number.isFinite(value) && value >= 0));
    return values[Math.floor(values.length / 2)]!;
  };
  const results = [...cases, "Combined"].flatMap(request => (["apiCpuNs", "postgresCpuNs"] as const).map(measure => {
    const canonical = medianCpu(baseline, measure, request), candidate = medianCpu(changed, measure, request);
    assert.ok(canonical > 0, `Zero baseline CPU for ${request} ${measure}`);
    const ratio = candidate / canonical;
    return { request, measure, canonical, candidate, ratio, passed: ratio <= requiredRatio };
  }));
  const passed = results.every(result => result.passed);
  console.log(JSON.stringify({ trial, requiredRatio, passed, results }, null, 2));
  return passed ? 0 : 1;
}

async function replay() {
  const [{ NextRequest }, { chromium }, { default: EmbeddedPostgres }] = await Promise.all([
    import("next/server"), import("playwright"), import("embedded-postgres"),
  ]);
  const out = resolve(process.argv[2] ?? "../test-results/centropy-abandonment");
  const cases = Number(process.env.ABANDONMENT_TRIALS ?? 5);
  const checks = process.env.ABANDONMENT_CHECKS === "1";
  const waves = Number(process.env.ABANDONMENT_WAVES ?? (checks ? 1 : 4));
  assert.ok(Number.isSafeInteger(cases) && cases >= 0 && Number.isSafeInteger(waves) && waves >= 0);
  const trace: Timing[] = [];
  const directory = await mkdtemp(join(tmpdir(), "finnor-cancel-replay-"));
  await mkdir(out, { recursive: true });
  const meter = join(directory, "cpu-counters");
  execFileSync("cc", ["-O2", fileURLToPath(new URL("./abandonment-cpu.c", import.meta.url)), "-o", meter]);
  const readings = (pids: number[]) => new Map(execFileSync(meter, pids.map(String), { encoding: "utf8" }).trim().split("\n").map(line => {
    const [pid, cpu, children] = line.split(" ").map(Number);
    return [pid!, { cpu: cpu!, children: children! }] as const;
  }));
  const secret = randomBytes(32);
  const tenantId = "a1020000-0000-4000-8000-000000000001", actor = "a1020000-0000-4000-8000-000000000002";
  const deal = "a1020000-0000-4000-8000-000000000003", target = "a1020000-0000-4000-8000-000000000004";
  const works = Array.from({ length: 12 }, (_, i) => `a1020000-0000-4000-8000-${(100 + i).toString().padStart(12, "0")}`);
  const email = "owner@centropy-cancel.invalid";
  const model = "openai/gpt-oss-120b";
  const host = "127.0.0.1";
  const password = randomBytes(16).toString("hex"), pgPort = Number(process.env.ABANDONMENT_PG_PORT ?? 55450);
  const pgLines: string[] = [];
  const databaseDirectory = join(directory, "postgres");
  const postgres = new EmbeddedPostgres({ databaseDir: databaseDirectory, user: "cancel_admin", password, port: pgPort, persistent: true,
    postgresFlags: ["-c", "log_line_prefix=%m [%p] ", "-c", "log_min_error_statement=error"],
    onLog: line => { if (/canceling statement|ROLLBACK|STATEMENT/.test(line)) pgLines.push(line); } });
  const adminUrl = `postgres://cancel_admin:${password}@${host}:${pgPort}/centropy_cancel`;
  const admin = new pg.Client({ connectionString: adminUrl, application_name: "cancel_fixture" });
  const gate = new pg.Client({ connectionString: adminUrl, application_name: "cancel_gate" });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let api: ReturnType<typeof fork> | undefined;
  let worker: ReturnType<typeof fork> | undefined;
  const workerLogs: string[] = [];
  let proxy: Server | undefined, services: Server | undefined;
  let postgresStarted = false, adminReady = false, gateReady = false;
  let token = "", modelRelease: (() => void) | undefined;
  let waitForModel = false;
  let finished: unknown;
  try {
    await postgres.initialise(); await postgres.start(); postgresStarted = true;
    const postmaster = Number((await readFile(join(databaseDirectory, "postmaster.pid"), "utf8")).split("\n")[0]);
    assert.ok(postmaster > 0);
    await postgres.createDatabase("centropy_cancel");
    process.env.FINNOR_TEST_MANAGED_EXTENSIONS = "omit";
    await (await import("../../packages/db/migrate")).migrate(adminUrl);
    await admin.connect(); adminReady = true;
    await gate.connect(); gateReady = true;
    await admin.query("SET app.test_vertical_mode='explicit'");
    await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES($1,'Request cancellation replay')", [tenantId]);
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role) VALUES($1,$2,$3,'owner')", [actor, tenantId, email]);
    await admin.query("INSERT INTO finnor_os.tenant_vertical_assignments(tenant_id,vertical_key,source_system,created_by) VALUES($1,'private_equity','cancel-replay',$2)", [tenantId, actor]);
    await admin.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,'cancel-target','Replay Target','other')", [target, tenantId]);
    await admin.query(`INSERT INTO finnor_os.pe_deals(id,tenant_id,target_organization_id,name,deal_lead_employee_id,
      signed_loi_at,target_closing_at,source_system,created_by) VALUES($1,$2,$3,'Replay Deal',$4::uuid,now(),now()+interval '1 day','cancel-replay',$4::uuid::text)`,
      [deal, tenantId, target, actor]);
    await admin.query(`INSERT INTO finnor_os.works(id,tenant_id,status,initial_channel,initial_instruction,created_by)
      SELECT id,$1,'completed','console','Read the verified closing snapshot',$2 FROM unnest($3::uuid[]) id`, [tenantId, actor, works]);
    await admin.query(`INSERT INTO finnor_os.work_entity_links(tenant_id,work_id,entity_type,entity_id,relationship)
      SELECT $1,id,'pe_deal',$2,'about' FROM unnest($3::uuid[]) id`, [tenantId, deal, works]);
    await admin.query(`INSERT INTO finnor_os.work_events(tenant_id,work_id,seq,event_type,from_status,to_status,payload)
      SELECT $1,work_id,number,'document_review_recorded','completed','completed',jsonb_build_object('passage',
       (SELECT string_agg(md5(work_id::text||':'||number||':'||offset_number),'') FROM generate_series(1,128) offset_number))
      FROM unnest($2::uuid[]) work_id CROSS JOIN generate_series(1,192) number`, [tenantId, works]);

    services = createServer(async (req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (path === "/auth/v1/user") {
        const [header, claims, signature] = String(req.headers.authorization ?? "").replace(/^Bearer /, "").split(".");
        const signed = createHmac("sha256", secret).update(`${header}.${claims}`).digest("base64url");
        if (signature !== signed || req.headers.authorization !== `Bearer ${token}`) return reply(res, { error: "Invalid fixture JWT" }, 401);
        return reply(res, { id: actor, email, aud: "authenticated", role: "authenticated", app_metadata: {}, user_metadata: {} });
      }
      if (!path.endsWith("/chat/completions")) return reply(res, {}, 404);
      // Consume the real provider request so a disconnected socket is observable.
      for await (const _part of req) { /* drain */ }
      trace.push(mark("provider received", { path, details: { timeout: req.headers["x-stainless-timeout"] } }));
      res.once("close", () => trace.push(mark("provider socket closed", { path, details: { completed: res.writableFinished } })));
      if (waitForModel) {
        waitForModel = false;
        await Promise.race([new Promise<void>(done => { modelRelease = done; }), delay(4_000)]);
      }
      if (!res.destroyed) {
        trace.push(mark("provider usage", { path, details: { prompt_tokens: 12, completion_tokens: 5 } }));
        reply(res, { id: "disposable-completion", object: "chat.completion", created: 1, model,
          choices: [{ index: 0, message: { role: "assistant", content: "Hello. The replay workspace is ready." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } });
      }
    });
    const issuer = await listen(services);
    const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const signed = `${base64({ alg: "HS256", typ: "JWT" })}.${base64({ sub: actor, email, aud: "authenticated", exp: Math.floor(Date.now() / 1000) + 3600, iss: `${issuer}/auth/v1` })}`;
    token = `${signed}.${createHmac("sha256", secret).update(signed).digest("base64url")}`;
    const restricted = new URL(adminUrl);
    restricted.searchParams.set("options", "-c role=finnor_app");
    restricted.searchParams.set("application_name", "centropy_cancel_api");
    const serviceEnv = {
      PATH: process.env.PATH, TMPDIR: process.env.TMPDIR,
      DATABASE_URL: restricted.href, AUTH_DEV_BYPASS: "0", FINNOR_AUTH_PROVIDER: "supabase",
      TSX_TSCONFIG_PATH: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)),
      SUPABASE_URL: issuer, SUPABASE_SERVICE_ROLE_KEY: "local-cancellation-fixture", SECRETS_PROVIDER: "env",
      ALLOW_PLAINTEXT_ENV_SECRETS: "1", NODE_ENV: "test", RATE_LIMIT_IP_PER_MINUTE: "20000", RATE_LIMIT_PER_MINUTE: "20000",
      RATE_LIMIT_INTAKE_PER_MINUTE: "20000", GROQ_BASE_URL: issuer, GROQ_API_KEY: "disposable-local-model",
      ABANDONMENT_OBJECTIVE: process.env.ABANDONMENT_OBJECTIVE,
      GROQ_MODEL: model, GROQ_FALLBACK_MODELS: model,
      FINNOR_LLM_CONTEXT_WINDOWS: JSON.stringify({ [`groq:${createHash("sha256").update(issuer).digest("hex")}:${model}`]: 32768 }),
      LLM_PROVIDER_ANSWER: "groq", LLM_PROVIDER_CLASSIFICATION: "groq", LLM_PROVIDER_PLANNING: "groq",
    };
    api = fork(fileURLToPath(import.meta.url), ["--api"], { execArgv: ["--import", "tsx"], env: serviceEnv });
    let upstream: string | undefined;
    api.on("message", message => {
      if (message && typeof message === "object" && "ready" in message && typeof message.ready === "string") upstream = message.ready;
      else trace.push(message as Timing);
    });
    await until(() => {
      if (api?.exitCode != null) throw new Error(`The fixture API exited with code ${api.exitCode}`);
      return upstream;
    }, "the restricted API process", 35_000);
    assert.ok(upstream && api.pid);
    const apiPid = api.pid;
    process.env.FINNOR_OS_API_URL = upstream;
    const handler = await import("../../../src/app/api/centropy/[...path]/route");
    let gateway = "";
    proxy = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", gateway);
        if (!url.pathname.startsWith("/api/centropy/")) {
          res.writeHead(200, { "content-type": "text/html" }); res.end("<title>Disposable Centropy replay</title>"); return;
        }
        const request = new NextRequest(await incomingRequest(req, res, gateway));
        const path = url.pathname;
        trace.push(mark("browser to gateway", { path }));
        request.signal.addEventListener("abort", () => trace.push(mark("browser navigation or abort", { path })), { once: true });
        const params = { params: Promise.resolve({ path: path.slice("/api/centropy/".length).split("/") }) };
        const result = request.method === "POST" ? await handler.POST(request, params) : await handler.GET(request, params);
        const correlation = result.headers.get("x-correlation-id");
        trace.push(mark("gateway finished", { id: correlation ?? undefined, path, status: result.status }));
        await send(res, result);
      } catch (error) {
        trace.push(mark("gateway error", { details: error instanceof Error ? error.message : String(error) }));
        if (!res.destroyed) reply(res, { error: "Replay gateway error" }, 500);
      }
    });
    gateway = await listen(proxy);
    browser = await chromium.launch({ channel: process.env.ABANDONMENT_CHROME_CHANNEL || "chrome", headless: true });
    const page = await browser.newPage();
    await page.goto(gateway);
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const brainPath = "/api/centropy/company-brain/projection";
    const workPath = "/api/centropy/works/" + works[0];
    const root = { root: { entityType: "pe_deal", entityId: deal } };

    async function request(path: string, body?: unknown, signal?: AbortSignal) {
      const result = await fetch(gateway + path, { headers, signal, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
      return { status: result.status, body: await result.json() };
    }
    async function initiate(path: string, body?: unknown) {
      await page.evaluate(({ path, headers, body }) => {
        void fetch(path, { headers, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) }).then(response => response.arrayBuffer()).catch(() => undefined);
      }, { path, headers, body });
    }
    async function activity() {
      return (await admin.query(`SELECT pid,application_name,state,wait_event_type,wait_event,query FROM pg_stat_activity
        WHERE application_name='centropy_cancel_api' ORDER BY pid`)).rows;
    }
    async function cpu() {
      const { rows } = await admin.query<{ pid: number }>(`SELECT pid FROM pg_stat_activity
        WHERE application_name NOT IN ('cancel_fixture','cancel_gate')`);
      const samples = readings([apiPid, postmaster, ...rows.map(row => row.pid)]);
      const rootCpu = samples.get(postmaster);
      assert.ok(rootCpu && samples.has(apiPid));
      const apiCpu = samples.get(apiPid)!.cpu;
      samples.delete(apiPid);
      return { api: apiCpu, postgres: [...samples.values()].reduce((total, row) => total + row.cpu, rootCpu.children) };
    }
    const warmedBrain = await request(brainPath, root);
    assert.equal(warmedBrain.status, 200, JSON.stringify(warmedBrain.body).slice(0, 700));
    assert.equal(warmedBrain.body.root.entityId, deal);
    assert.ok(warmedBrain.body.nodes.some((node: { ref: { id: string } }) => node.ref.id === works[0]));
    const warmedWork = await request(workPath);
    assert.equal(warmedWork.status, 200, JSON.stringify(warmedWork.body).slice(0, 700));
    assert.equal(warmedWork.body.work.work.id, works[0]);
    assert.equal(warmedWork.body.work.events.length, 192);
    const passages = warmedWork.body.work.events.map((row: { payload: { passage: string } }) => row.payload.passage);
    const expected = Array.from({ length: 192 }, (_, index) => Array.from({ length: 128 }, (_, offset) =>
      createHash("md5").update(`${works[0]}:${index + 1}:${offset + 1}`).digest("hex")).join(""));
    assert.deepEqual(passages, expected);
    const workPassageDigest = createHash("sha256").update(passages.join("\n")).digest("hex");
    const linkedWorkIds = warmedBrain.body.nodes.filter((node: { ref: { type: string } }) => node.ref.type === "work")
      .map((node: { ref: { id: string } }) => node.ref.id).sort();
    assert.deepEqual(linkedWorkIds, works);

    async function lock(table: "work_events" | "pe_deals") {
      await gate.query("BEGIN");
      await gate.query(`LOCK TABLE finnor_os.${table} IN ACCESS EXCLUSIVE MODE`);
    }
    function deferred(item: Timing): boolean {
      const detail = item.details;
      return item.phase === "api finished" && item.status === 503 && typeof detail === "object" && detail !== null
        && "lockRetry" in detail && detail.lockRetry === "once";
    }
    async function blocked(label: string, from: number, apiPath: string) {
      return until(async () => {
        const rows = await activity();
        if (trace.slice(from).some(row => row.path === apiPath && deferred(row))) return { stage: "released", rows };
        const waiting = rows.filter(row => row.wait_event_type === "Lock");
        return waiting.length ? { stage: "held", rows: waiting } : undefined;
      }, label);
    }
    const cpuRuns = [];
    for (let trial = 0; trial < cases; trial++) for (const input of [
      { label: "Company Brain POST", path: brainPath, body: root, table: "pe_deals" as const, apiPath: "/api/company-brain/projection" },
      { label: "Work GET", path: workPath, table: "work_events" as const, apiPath: "/api/works/" + works[0] },
    ]) {
      await lock(input.table);
      const start = trace.length;
      try {
        const admitted = await cpu();
        await initiate(input.path, input.body);
        const waiting = await blocked(input.label, start, input.apiPath);
        const before = await cpu();
        const departedAt = now();
        await page.goto(gateway + "/left");
        await delay(30);
        const waitingAfter = await activity();
        await gate.query("COMMIT");
        const ended = await until(() => {
          const rows = trace.slice(start);
          const completed = rows.filter(item => item.path === input.apiPath && item.phase === "api finished");
          const apiAttempts = rows.filter(item => item.path === input.apiPath && item.phase === "api entered").length;
          const gatewayFinished = rows.find(item => item.path === input.path && item.phase === "gateway finished");
          if (gatewayFinished && apiAttempts > 0 && apiAttempts === completed.length) return { api: completed.at(-1)!, gateway: gatewayFinished, apiAttempts };
        }, input.label + " settlement");
        const after = await cpu();
        const cleanup = await activity();
        assert.ok(cleanup.every(row => !String(row.state).startsWith("idle in transaction")));
        cpuRuns.push({ trial, request: input.label, id: ended.api.id, apiStatus: ended.api.status, gatewayStatus: ended.gateway.status,
          apiAttempts: ended.apiAttempts, departureStage: waiting.stage, departedAt, endedAt: Math.max(ended.api.at, ended.gateway.at),
          apiCpuNs: after.api - before.api, postgresCpuNs: after.postgres - before.postgres,
          totalApiCpuNs: after.api - admitted.api, totalPostgresCpuNs: after.postgres - admitted.postgres,
          waitingBefore: waiting.rows, waitingAfter, cleanup, trace: trace.slice(start) });
      } catch (error) { await gate.query("ROLLBACK").catch(() => undefined); throw error; }
    }

    const foreground: number[] = [];
    for (let wave = 0; wave < waves; wave++) {
      await lock("pe_deals");
      const markFrom = trace.length;
      const controllers = Array.from({ length: 12 }, () => new AbortController());
      const abandoned = controllers.map(controller => request(brainPath, root, controller.signal).catch(() => undefined));
      try {
        await blocked("burst SQL", markFrom, "/api/company-brain/projection");
        controllers.forEach(controller => controller.abort());
        await gate.query("COMMIT");
        const light = "/api/centropy/works/" + works[1];
        for (let index = 0; index < 5; index++) await Promise.all(Array.from({ length: 5 }, async () => {
          const start = performance.now();
          const response = await request(light);
          assert.equal(response.status, 200);
          assert.equal(response.body.work.work.id, works[1]);
          foreground.push(performance.now() - start);
        }));
        await Promise.all(abandoned);
        await until(async () => {
          const activitySlice = trace.slice(markFrom);
          const activeHandlers = activitySlice.filter(row => row.phase === "api entered").length
            - activitySlice.filter(row => row.phase === "api finished" || row.phase === "api error").length;
          return activeHandlers || (await activity()).some(row => row.state === "active") ? undefined : true;
        }, `burst ${wave} drain`);
        trace.push(mark("foreground wave", { details: { wave, startedBrainReads: trace.slice(markFrom).filter(row => row.phase === "api entered" && row.path === "/api/company-brain/projection").length } }));
      } catch (error) { await gate.query("ROLLBACK").catch(() => undefined); throw error; }
    }

    const actionProofs = [];
    const contendedReads = [];
    let objectiveProof: unknown;
    if (checks) {
      for (const input of [
        { path: brainPath, apiPath: "/api/company-brain/projection", body: root, table: "pe_deals" as const },
        { path: workPath, apiPath: "/api/works/" + works[0], body: undefined, table: "work_events" as const },
      ]) {
        await lock(input.table);
        const start = trace.length;
        const result = request(input.path, input.body);
        try {
          await blocked("uninterrupted " + input.path, start, input.apiPath);
          const waiting = await until(async () => {
            const rows = trace.slice(start).filter(row => row.phase === "api entered" && row.path === input.apiPath);
            const first = rows[0]?.details;
            const usesRetry = typeof first === "object" && first !== null && "lockRetry" in first && first.lockRetry === "once";
            const expectedAttempts = usesRetry ? 2 : 1;
            const sql = (await activity()).find(row => row.wait_event_type === "Lock");
            if (sql && rows.length === expectedAttempts) return { rows, sql, usesRetry };
          }, input.path + " live lock wait");
          await gate.query("COMMIT");
          const completed = await result;
          assert.equal(completed.status, 200);
          if (input.table === "work_events") {
            assert.equal(completed.body.work.work.id, works[0]);
            assert.deepEqual(completed.body.work.events.map((row: { payload: { passage: string } }) => row.payload.passage), expected);
          } else {
            assert.deepEqual(completed.body.root, warmedBrain.body.root);
            const workIds = completed.body.nodes.filter((node: { ref: { type: string } }) => node.ref.type === "work")
              .map((node: { ref: { id: string } }) => node.ref.id).sort();
            assert.deepEqual(workIds, linkedWorkIds);
          }
          if (waiting.usesRetry) {
            const [first, second] = waiting.rows;
            assert.ok(first && second);
            assert.equal(first.id, second.id);
            assert.equal((first.details as { deadlineAt: string }).deadlineAt, (second.details as { deadlineAt: string }).deadlineAt);
            assert.ok(trace.slice(start).some(deferred));
          }
          contendedReads.push({ path: input.path, ...waiting, trace: trace.slice(start) });
        } catch (error) { await gate.query("ROLLBACK").catch(() => undefined); throw error; }
      }
      for (const pauseModel of [true, false]) {
        const start = trace.length;
        const acceptedAfter = new Date();
        const instructionId = randomUUID();
        const original = { instruction: "Hello!",
          instructionId, idempotencyKey: instructionId, channel: "text" };
        if (pauseModel) waitForModel = true;
        else { api.send("hold committed response"); await delay(15); }
        await initiate("/api/centropy/actions", original);
        await until(() => trace.slice(start).find(row => row.phase === (pauseModel ? "provider received" : "action result committed")), "the durable action boundary");
        const accepted = (await admin.query(`SELECT w.id, w.status, w.created_at, i.id AS input_id
          FROM finnor_os.work_inputs i JOIN finnor_os.works w ON w.id=i.work_id
          WHERE i.tenant_id=$1 AND i.instruction_id=$2`, [tenantId, instructionId])).rows;
        assert.equal(accepted.length, 1);
        const departedAt = now();
        await page.goto(gateway + "/left");
        modelRelease?.(); modelRelease = undefined;
        api.send("release committed response");
        const landed = await until(() => trace.slice(start).find(row => row.phase === "action result committed"), "the exact accepted Work result");
        assert.equal(landed.status, 201, JSON.stringify(landed.details));
        const countBeforeRetry = trace.filter(row => row.phase === "provider received").length;
        const retry = await request("/api/centropy/actions", original);
        assert.equal(retry.status, 200, JSON.stringify(retry.body));
        assert.equal(retry.body.workId, accepted[0].id);
        assert.equal(retry.body.duplicate, true);
        assert.ok(JSON.stringify(retry.body).includes("Hello. The replay workspace is ready."));
        const originals = (await admin.query("SELECT count(*)::int AS count FROM finnor_os.work_inputs WHERE tenant_id=$1 AND instruction_id=$2", [tenantId, instructionId])).rows[0].count;
        assert.equal(originals, 1);
        const usage = trace.slice(start).filter(row => row.phase === "provider usage");
        if (pauseModel) assert.ok(usage.some(row => row.at > departedAt));
        assert.equal(trace.filter(row => row.phase === "provider received").length, countBeforeRetry);
        const metering = (await admin.query(`SELECT trace_id,purpose,provider,status,input_tokens,output_tokens,created_at
          FROM finnor_os.llm_calls WHERE tenant_id=$1 AND created_at>=$2 ORDER BY created_at`, [tenantId, acceptedAfter])).rows;
        assert.ok(metering.some(row => row.status === "completed" && row.input_tokens === 12 && row.output_tokens === 5));
        actionProofs.push({ instructionId, accepted, departedAt, committed: landed, usage, metering,
          retry: { workId: retry.body.workId, duplicate: retry.body.duplicate } });
      }
      if (process.env.ABANDONMENT_OBJECTIVE === "1") {
        const workerId = "request-abandonment-" + randomUUID();
        const workerUrl = new URL(adminUrl);
        workerUrl.searchParams.set("options", "-c role=finnor_worker");
        workerUrl.searchParams.set("application_name", "centropy_cancel_worker");
        worker = fork(fileURLToPath(new URL("../../apps/worker/src/index.ts", import.meta.url)), [], {
          execArgv: ["--import", "tsx"], stdio: ["ignore", "pipe", "pipe", "ipc"], env: {
            ...serviceEnv, DATABASE_URL: workerUrl.href, FINNOR_WORKER_INSTANCE_ID: workerId,
            FINNOR_ENVIRONMENT: "staging", P3_DISABLE_PROACTIVE_SCHEDULER: "1",
          },
        });
        worker.stdout?.on("data", data => workerLogs.push(String(data)));
        worker.stderr?.on("data", data => workerLogs.push(String(data)));
        await until(async () => {
          if (worker?.exitCode != null) throw new Error("The disposable worker exited at startup");
          const result = await admin.query("SELECT instance_id FROM finnor_os.service_release_heartbeats WHERE instance_id=$1 AND service='worker'", [workerId]);
          return result.rows[0];
        }, "the real worker heartbeat", 25_000);
        // Leave the original iteration available in PostgreSQL across the lost
        // response and its retry, so its identity and deadline can be read back.
        assert.ok(worker.kill("SIGSTOP"));
        const start = trace.length;
        const instructionId = randomUUID();
        const deadlineAt = new Date(Date.now() + 15 * 60_000).toISOString();
        const path = "/api/centropy/objectives";
        const original = {
          objective: "Verify the required evidence on this deal before closing.",
          instructionId, idempotencyKey: instructionId, channel: "text",
          budgets: { deadlineAt, maxSteps: 2, maxActions: 0 },
        };
        api.send("hold committed response");
        await delay(15);
        await initiate(path, original);
        const accepted = await until(() => trace.slice(start).find(row => row.phase === "action result committed" && row.path === "/api/objectives"), "the original objective receipt");
        assert.equal(accepted.status, 202, JSON.stringify(accepted.details));
        const observed = async () => (await admin.query(`SELECT l.id,l.work_id,l.deadline_at,l.revision,
          ARRAY(SELECT j.id::text FROM finnor_os.jobs j WHERE j.tenant_id=$1 AND j.type='run_objective_iteration'
            AND j.payload->>'objectiveLoopId'=l.id::text ORDER BY j.id) AS jobs
          FROM finnor_os.work_objective_loops l WHERE l.tenant_id=$1 AND l.work_id=$2`, [tenantId, instructionId])).rows;
        const before = await observed();
        assert.equal(before.length, 1);
        assert.equal(before[0].deadline_at.toISOString(), deadlineAt);
        assert.equal(before[0].jobs.length, 1);
        await page.goto(gateway + "/left");
        api.send("release committed response");
        const retry = await request(path, original);
        assert.equal(retry.status, 200, JSON.stringify(retry.body));
        assert.equal(retry.body.objective.workId, instructionId);
        assert.equal(retry.body.objective.objectiveLoopId, before[0].id);
        assert.equal(retry.body.objective.duplicate, true);
        const mountedRead = await request(`/api/centropy/works/${instructionId}`);
        assert.equal(mountedRead.status, 200);
        assert.equal(mountedRead.body.work.objectiveLoop.deadlineAt, deadlineAt);
        const after = await observed();
        assert.deepEqual(after, before);
        objectiveProof = { instructionId, workerId, originalDeadline: deadlineAt, before, after, trace: trace.slice(start) };
        worker.kill("SIGCONT");
      }
      api.send("stall upstream entry");
      await delay(15);
      const bounded = await request(brainPath, root);
      assert.equal(bounded.status, 504, JSON.stringify(bounded.body));
      trace.push(mark("upstream timeout observed", { status: bounded.status }));
    }

    foreground.sort((a, b) => a - b);
    const p99Ms = foreground.length ? foreground[Math.ceil(0.99 * foreground.length) - 1] : null;
    finished = { cpuRuns, foreground: { count: foreground.length, p99Ms, samplesMs: foreground },
      verified: { brainRoot: warmedBrain.body.root, linkedWorkIds, workId: warmedWork.body.work.work.id, workEventCount: passages.length, workPassageDigest },
      actionProofs, contendedReads, objectiveProof };
    console.log(JSON.stringify({ settled: cpuRuns.length, foregroundP99Ms: p99Ms,
      apiCpuNs: cpuRuns.map(run => run.apiCpuNs), postgresCpuNs: cpuRuns.map(run => run.postgresCpuNs) }));
  } finally {
    await writeFile(join(out, "trace.json"), JSON.stringify({ evidence: finished, trace, postgres: pgLines, workerLogs }, null, 2) + "\n");
    await browser?.close();
    proxy?.closeAllConnections(); proxy?.close();
    services?.closeAllConnections(); services?.close();
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const closed = new Promise<void>(done => worker?.once("exit", () => done()));
      worker.kill("SIGCONT");
      worker.kill();
      const stop = setTimeout(() => { worker?.kill("SIGKILL"); }, 5_000);
      await closed;
      clearTimeout(stop);
    }
    if (api && api.exitCode === null) {
      api.kill();
      await new Promise<void>(done => { api?.once("exit", () => done()); });
    }
    if (gateReady) await gate.end();
    if (adminReady) await admin.end();
    if (postgresStarted) await postgres.stop();
    await rm(directory, { recursive: true, force: true });
  }
}
