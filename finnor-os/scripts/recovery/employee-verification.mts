/** Disposable recovery acceptance through the ordinary authentication and product owners.
 * The IdP speaks the Supabase protocol on loopback; it is not a hosted IdP claim.
 * No business response is mocked, no test identity headers or auth bypass are used.
 */
import { strict as assert } from "node:assert";
import { createHash, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFile, copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { createClient } from "@supabase/supabase-js";
import { NextRequest } from "next/server";
import { closePool, createEmployeeConversationThread, receiveWork, transitionWork } from "@finnor/db";
import { groundedMemoBytes, ingestArtifact } from "@finnor/artifacts";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";

const password = "disposable-recovery-fixture-no-live-authority";
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const redactLog = (value: string) => value.replace(/Bearer [^\s\"]+/g, "Bearer [REDACTED]").replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED_JWT]").replace(/postgres(?:ql)?:\/\/[^@\s]+@/g, "postgres://[REDACTED]@");
const keys = ["DATABASE_URL", "AUTH_DEV_BYPASS", "FINNOR_AUTH_PROVIDER", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "RATE_LIMIT_PER_MINUTE", "RATE_LIMIT_IP_PER_MINUTE"];
const ignoredFrontendArtifactEntries = new Set(["cache", "dev", "diagnostics", "trace", "trace-build", "lock", "recovery-frontend.json"]);
export interface RecoveryIdentity { id: string; email: string; tenantId: string; kind: "employee" | "denied" | "foreign" }
export interface RecoveryEmployeeFixture {
  tenantId: string; employeeId: string; deniedEmployeeId: string; foreignEmployeeId: string;
  workId: string; workInputId: string; instructionId: string; instruction: string; threadId: string; deadlineAt: string;
  artifacts: Array<{ documentId: string; versionId: string; sha256: string; sizeBytes: number; versionOrdinal: number }>;
  identities: RecoveryIdentity[];
}

/** Identity/tenant rows are controlled fixture bootstrap. All Work, event, version,
 * exact content, semantic snapshot and conversation writes use their existing owners. */
export async function seedRecoveryEmployeeFixture(input: { adminUrl: string; appUrl: string }): Promise<RecoveryEmployeeFixture> {
  assertDisposableDatabaseTarget(input.adminUrl, "recovery employee seed");
  assertDisposableDatabaseTarget(input.appUrl, "recovery employee application");
  const tenantId = randomUUID(), foreignTenant = randomUUID();
  const identities: RecoveryIdentity[] = ["employee", "denied", "foreign"].map(kind => {
    const id = randomUUID();
    return { id, kind: kind as RecoveryIdentity["kind"], tenantId: kind === "foreign" ? foreignTenant : tenantId, email: `recovery-${kind}-${id}@example.test` };
  });
  const [employee, denied, foreign] = identities as [RecoveryIdentity, RecoveryIdentity, RecoveryIdentity];
  const admin = new pg.Client({ connectionString: input.adminUrl }); await admin.connect();
  try {
    await admin.query("BEGIN");
    for (const id of [tenantId, foreignTenant]) await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES($1,$2)", [id, "Disposable recovery " + id]);
    for (const user of identities) await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active')", [user.id, user.tenantId, user.email]);
    for (const [id, actor] of [[tenantId, employee.id], [foreignTenant, foreign.id]]) await admin.query("INSERT INTO finnor_os.tenant_vertical_assignments(tenant_id,vertical_key,version,source_system,created_by) VALUES($1,'private_equity',1,'fixture:recovery',$2)", [id, actor]);
    await admin.query("COMMIT");
  } catch (error) { await admin.query("ROLLBACK"); throw error; }
  finally { await admin.end(); }
  const prior = process.env.DATABASE_URL;
  await closePool(); process.env.DATABASE_URL = input.appUrl;
  try {
    const deadlineAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const instruction = "Recover this original employee Work and its exact cited artifact versions.";
    const intake = await receiveWork({ tenantId, userId: employee.id, instruction, channel: "text", idempotencyKey: "recovery:" + randomUUID(), requireExactIntake: true, authorityContext: { deadlineAt, fixture: "disposable-recovery" } });
    const actor = { tenantId, userId: employee.id, employeeId: employee.id, role: "owner" as const };
    const artifacts: RecoveryEmployeeFixture["artifacts"] = [];
    let documentId: string | undefined, parentVersionId: string | undefined;
    for (let ordinal = 1; ordinal <= 2; ordinal++) {
      const bytes = groundedMemoBytes("Recovery exact version fixture", [{ heading: "Acknowledged source revision " + ordinal, paragraphs: [{ text: `This disposable fixture records revision ${ordinal}; it has no external business authority.`, sourceRefs: ["work:" + intake.workId] }] }]);
      const result = await ingestArtifact(actor, { documentId, title: "Recovery exact version fixture.docx", bytes, origin: "finnor_generated", parentVersionId, expectedHead: parentVersionId ?? null, sourceSystem: "fixture:recovery" });
      documentId = result.documentId; parentVersionId = result.version.id;
      artifacts.push({ documentId, versionId: result.version.id, sha256: sha256(bytes), sizeBytes: bytes.length, versionOrdinal: result.version.version_ordinal });
      await transitionWork(tenantId, intake.workId, "received", ordinal === 1 ? "evidence_version_cited" : "evidence_version_observed", {
        sourceId: documentId, id: result.version.id, versionNumber: result.version.version_ordinal,
        contentHash: sha256(bytes), asOf: new Date(result.version.created_at).toISOString(),
      }, { expectedStatus: "received", expectedWorkInputId: intake.workInputId });
    }
    const thread = await createEmployeeConversationThread({ tenantId, ownerEmployeeId: employee.id, title: "Recovered Work", workId: intake.workId });
    return { tenantId, employeeId: employee.id, deniedEmployeeId: denied.id, foreignEmployeeId: foreign.id,
      ...intake, instruction, threadId: thread.id, deadlineAt, artifacts, identities };
  } finally { await closePool(); if (prior === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prior; }
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((yes, no) => { server.once("error", no); server.listen(0, "127.0.0.1", yes); });
  const address = server.address(); assert(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port;
}
async function closeServer(server: Server) { server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); }

async function untilAborted<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_yes, no) => { onAbort = () => no(signal.reason); if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true }); });
  try { return await Promise.race([operation, aborted]); }
  finally { signal.removeEventListener("abort", onAbort); }
}

function frontendEnvironment(authOrigin: string, mode: "start" | "dev-webpack", apiOrigin?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: mode === "start" ? "production" : "development", NEXT_TELEMETRY_DISABLED: "1",
    NEXT_FONT_GOOGLE_MOCKED_RESPONSES: resolve(import.meta.dirname, "offline-font-fixture.cjs"),
    FINNOR_AUTH_PROVIDER: "supabase", SUPABASE_URL: authOrigin, SUPABASE_SERVICE_ROLE_KEY: "disposable-fixture-public-key",
    NEXT_PUBLIC_FINNOR_AUTH_PROVIDER: "supabase", NEXT_PUBLIC_SUPABASE_URL: authOrigin, NEXT_PUBLIC_SUPABASE_ANON_KEY: "disposable-fixture-public-key",
    // Existing config permits exactly this loopback issuer in CSP for an owned
    // ordinary-disposable installation. This grants no application authority.
    FINNOR_Z1_INSTALLED_DEVELOPMENT: "1", FINNOR_ENVIRONMENT: "ordinary_disposable", FINNOR_Z1_PROFILE: "ordinary_disposable",
    FINNOR_OS_API_URL: apiOrigin ?? "http://127.0.0.1:9" };
  for (const key of ["AUTH_DEV_BYPASS", "FINNOR_X1_FRONTEND_INSTALL", "FINNOR_Z1_FRONTEND_INSTALL", "FINNOR_W2_FRONTEND_INSTALL", "FINNOR_FRONTEND_STANDALONE", "CENTROPY_TEST_MODE", "CENTROPY_ADMIN_KEY", "NEXT_PUBLIC_OS_API_URL", "SENTRY_AUTH_TOKEN", "SENTRY_ORG", "SENTRY_PROJECT", "SENTRY_DSN", "NEXT_PUBLIC_SENTRY_DSN"]) delete env[key];
  return env;
}

async function stopChild(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>(yes => {
    const force = setTimeout(() => child.kill("SIGKILL"), 5000);
    const done = () => { clearTimeout(force); yes(); };
    child.once("exit", done); child.once("error", done); child.kill("SIGTERM");
  });
}

/** Hash the actual production server/client artifact, excluding mutable caches,
 * build traces and this marker. Every measured start verifies the same bytes. */
async function frontendArtifact(repoRoot: string) {
  const root = join(repoRoot, ".next"), files: Array<{ path: string; sizeBytes: number; sha256: string }> = [];
  async function visit(directory: string, prefix: string) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!prefix && ignoredFrontendArtifactEntries.has(entry.name)) continue;
      const path = prefix ? prefix + "/" + entry.name : entry.name;
      if (entry.isDirectory()) await visit(join(directory, entry.name), path);
      else { assert(entry.isFile(), "Unexpected non-file in production Next artifact: " + path); const bytes = await readFile(join(directory, entry.name)); files.push({ path, sizeBytes: bytes.length, sha256: sha256(bytes) }); }
    }
  }
  await visit(root, "");
  return { sha256: sha256(Buffer.from(JSON.stringify(files))), fileCount: files.length, sizeBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0) };
}

/** Next can generate incremental route files after start. Every replacement gets
 * private writable artifact bytes; it cannot mutate another arm or its source. */
async function stageRecoveryFrontend(repoRoot: string, artifact: Awaited<ReturnType<typeof frontendArtifact>>) {
  const began = performance.now(), directory = await mkdtemp(join(tmpdir(), "finnor-recovery-frontend-"));
  try {
    const source = join(repoRoot, ".next");
    await cp(source, join(directory, ".next"), { recursive: true, filter: path => !ignoredFrontendArtifactEntries.has(relative(source, path).split(/[\\/]/)[0]!) });
    await copyFile(join(repoRoot, "next.config.mjs"), join(directory, "next.config.mjs"));
    await copyFile(join(repoRoot, "package.json"), join(directory, "package.json"));
    await symlink(join(repoRoot, "node_modules"), join(directory, "node_modules"), "dir");
    await symlink(join(repoRoot, "public"), join(directory, "public"), "dir");
    assert.deepEqual(await frontendArtifact(directory), artifact, "Fresh replacement frontend copy differs from the pinned prepared artifact");
    return { directory, elapsedMs: performance.now() - began };
  } catch (error) { await rm(directory, { recursive: true, force: false }); throw error; }
}

/** Build once before declared loss, then use the identical artifact and surviving
 * issuer in every baseline/replacement trial. Build time is preparation cost. */
export async function createRecoveryFrontendBuild(options: { repoRoot: string; authOrigin: string; outputDirectory: string; timeoutMs?: number }) {
  const auth = new URL(options.authOrigin);
  assert(auth.protocol === "http:" && auth.hostname === "127.0.0.1" && auth.port && auth.origin === options.authOrigin);
  const began = performance.now(); await mkdir(options.outputDirectory, { recursive: true });
  const logFile = join(options.outputDirectory, "frontend-build.log"); await writeFile(logFile, "");
  const env = frontendEnvironment(options.authOrigin, "start");
  const child = spawn(process.execPath, [join(options.repoRoot, "node_modules/next/dist/bin/next"), "build", "--webpack"], { cwd: options.repoRoot, env, stdio: ["ignore", "pipe", "pipe"] });
  let writing = Promise.resolve();
  const capture = (chunk: Buffer) => { writing = writing.then(() => appendFile(logFile, redactLog(chunk.toString()))); };
  child.stdout!.on("data", capture); child.stderr!.on("data", capture);
  try {
    await new Promise<void>((yes, no) => {
      const timer = setTimeout(() => { child.kill("SIGTERM"); no(new Error("Production Next build exceeded its original deadline")); }, options.timeoutMs ?? 600000);
      child.once("error", error => { clearTimeout(timer); no(error); });
      child.once("exit", (code, signal) => { clearTimeout(timer); code === 0 ? yes() : no(new Error(`Production Next build failed: code=${code} signal=${signal}; see frontend-build.log`)); });
    });
    await writing;
    const artifact = await frontendArtifact(options.repoRoot);
    const buildId = (await readFile(join(options.repoRoot, ".next/BUILD_ID"), "utf8")).trim(); assert(buildId);
    const result = { status: "PASS", qualification: "ACTUAL_PREBUILT_PRODUCTION_NEXT_ARTIFACT_WITH_DISPOSABLE_IDP_AND_OFFLINE_FONT_FIXTURE", buildId, authOrigin: options.authOrigin, artifact,
      nodeVersion: process.version, preparationElapsedMs: performance.now() - began, measurementPhase: "COMMON_ARTIFACT_PREPARATION" };
    await writeFile(join(options.repoRoot, ".next/recovery-frontend.json"), JSON.stringify(result, null, 2) + "\n");
    await writeFile(join(options.outputDirectory, "frontend-build.json"), JSON.stringify(result, null, 2) + "\n"); return result;
  } finally { await stopChild(child); await writing; }
}

/** This loopback IdP is an independent dependency. Keep it alive across loss and
 * both restoration arms so original accounts, issuer, signing key and sessions
 * do not get regenerated while replacing the application database/processes. */
export async function createRecoveryIdentityProvider(fixture: RecoveryEmployeeFixture) {
  const observed = { passwordLogins: 0, refusedLogins: 0, jwksReads: 0, providerUserSignatureChecks: 0 };
  const keyPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" }), kid = randomUUID();
  const jwk = { ...keyPair.publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "ES256" };
  const sessions = new Map(fixture.identities.map(user => [user.id, randomUUID()]));
  const userBody = (user: RecoveryIdentity) => ({ id: user.id, email: user.email, aud: "authenticated", role: "authenticated", app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() });
  let authOrigin = "";
  const issue = (user: RecoveryIdentity) => {
    const encode = (body: unknown) => Buffer.from(JSON.stringify(body)).toString("base64url"), now = Math.floor(Date.now() / 1000);
    const body = encode({ alg: "ES256", typ: "JWT", kid }) + "." + encode({ sub: user.id, email: user.email, aud: "authenticated", role: "authenticated", iat: now, exp: now + 3600, iss: authOrigin + "/auth/v1", session_id: sessions.get(user.id) });
    return body + "." + sign("sha256", Buffer.from(body), { key: keyPair.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  };
  const verifyToken = (authorization: string | undefined) => {
    const [h, p, s] = (authorization ?? "").replace(/^Bearer /, "").split(".");
    assert(h && p && s && verify("sha256", Buffer.from(h + "." + p), { key: keyPair.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url")));
    const claims = JSON.parse(Buffer.from(p, "base64url").toString());
    assert(claims.exp > Date.now() / 1000 && claims.iss === authOrigin + "/auth/v1");
    const user = fixture.identities.find(row => row.id === claims.sub); assert(user); observed.providerUserSignatureChecks++; return user;
  };
  const auth = createServer(async (req, res) => {
    const origin = String(req.headers.origin ?? "");
    if (/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) res.setHeader("access-control-allow-origin", origin);
    res.setHeader("access-control-allow-headers", "authorization,apikey,content-type,x-client-info,x-supabase-api-version");
    res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS"); res.setHeader("content-type", "application/json");
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/_recovery/observations" && req.method === "GET") { res.end(JSON.stringify(observed)); return; }
      if (url.pathname === "/auth/v1/.well-known/jwks.json" && req.method === "GET") { observed.jwksReads++; res.end(JSON.stringify({ keys: [jwk] })); return; }
      if (url.pathname === "/auth/v1/token" && req.method === "POST") {
        let body = ""; for await (const chunk of req) { body += chunk; assert(Buffer.byteLength(body) <= 4096); }
        const data = JSON.parse(body), grant = url.searchParams.get("grant_type");
        const user = fixture.identities.find(row => grant === "refresh_token" ? data.refresh_token === "fixture-refresh:" + sessions.get(row.id) : row.email === data.email);
        assert(user && ["password", "refresh_token"].includes(grant ?? "") && (grant === "refresh_token" || data.password === password));
        if (grant === "password") observed.passwordLogins++;
        res.end(JSON.stringify({ access_token: issue(user), token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: "fixture-refresh:" + sessions.get(user.id), user: userBody(user) })); return;
      }
      if (url.pathname === "/auth/v1/user") { res.end(JSON.stringify(userBody(verifyToken(req.headers.authorization)))); return; }
      if (url.pathname === "/auth/v1/logout" && req.method === "POST") { verifyToken(req.headers.authorization); res.writeHead(204); res.end(); return; }
      res.writeHead(404); res.end("{}");
    } catch { observed.refusedLogins++; res.writeHead(401); res.end('{"msg":"Invalid disposable identity"}'); }
  });
  authOrigin = await listen(auth);
  const identities = fixture.identities.map(({ id, tenantId, email }) => ({ id, tenantId, email })).sort((a, b) => a.id.localeCompare(b.id));
  const manifest = { provider: "supabase", revision: sha256(Buffer.from(JSON.stringify({ publicJwk: jwk, identities }))), identities,
    configuration: { origin: authOrigin, issuer: authOrigin + "/auth/v1", jwksSha256: sha256(Buffer.from(JSON.stringify({ keys: [jwk] }))), signingAlgorithm: "ES256", mode: "independent-retained-fixture" } };
  async function captureOriginalSession() {
    const employee = fixture.identities.find(user => user.kind === "employee")!;
    const client = createClient(authOrigin, "disposable-fixture-public-key", { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
    const { data, error } = await client.auth.signInWithPassword({ email: employee.email, password });
    assert.equal(error, null); assert(data.session && data.user?.id === employee.id);
    const token = data.session.access_token, claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
    return { token, tokenSha256: sha256(Buffer.from(token)), subjectId: employee.id, tenantId: employee.tenantId, sessionId: claims.session_id as string,
      capturedAt: new Date().toISOString(), expiresAt: new Date(claims.exp * 1000).toISOString() };
  }
  return { origin: authOrigin, manifest, captureOriginalSession,
    environment: { FINNOR_AUTH_PROVIDER: "supabase", SUPABASE_URL: authOrigin, SUPABASE_SERVICE_ROLE_KEY: "disposable-fixture-public-key" }, observed, close: () => closeServer(auth) };
}

export async function startRecoveryEmployeeStack(input: { databaseUrl: string; fixture: RecoveryEmployeeFixture; identityProviderOrigin?: string }) {
  assertDisposableDatabaseTarget(input.databaseUrl, "recovery signed-route application");
  const prior = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const ownedIdentityProvider = input.identityProviderOrigin ? undefined : await createRecoveryIdentityProvider(input.fixture);
  const authOrigin = input.identityProviderOrigin ?? ownedIdentityProvider!.origin;
  const identityUrl = new URL(authOrigin);
  assert(identityUrl.protocol === "http:" && identityUrl.hostname === "127.0.0.1" && identityUrl.port && identityUrl.origin === authOrigin, "Recovery IdP must be an exact owned loopback origin");
  const observed = { passwordLogins: 0, refusedLogins: 0, jwksReads: 0, providerUserSignatureChecks: 0, apiRequests: [] as Array<{ path: string; status: number }> };
  async function readIdentityObservations() {
    const response = await fetch(authOrigin + "/_recovery/observations", { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200); const counters = await response.json();
    for (const key of ["passwordLogins", "refusedLogins", "jwksReads", "providerUserSignatureChecks"] as const) { assert(Number.isSafeInteger(counters[key]) && counters[key] >= 0); observed[key] = counters[key]; }
  }
  await closePool();
  delete process.env.AUTH_DEV_BYPASS;
  Object.assign(process.env, { DATABASE_URL: input.databaseUrl, FINNOR_AUTH_PROVIDER: "supabase", SUPABASE_URL: authOrigin, SUPABASE_SERVICE_ROLE_KEY: "disposable-fixture-public-key", RATE_LIMIT_PER_MINUTE: "100000", RATE_LIMIT_IP_PER_MINUTE: "100000" });
  const apiDirectory = resolve(import.meta.dirname, "../../apps/api/app/api");
  const paths = (await readdir(apiDirectory, { recursive: true })).filter(path => path.endsWith("/route.ts")).map(file => ({ file: join(apiDirectory, file), segments: file.split("/").slice(0, -1) }))
    .sort((a, b) => a.segments.filter(s => s.startsWith("[")).length - b.segments.filter(s => s.startsWith("[")).length);
  const api = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1"), segments = url.pathname.split("/").filter(Boolean).slice(1);
      assert(url.pathname.startsWith("/api/") && segments.every(segment => /^[A-Za-z0-9_-]+$/.test(segment)));
      const route = paths.find(candidate => (candidate.segments.at(-1)?.startsWith("[...") ? segments.length >= candidate.segments.length : segments.length === candidate.segments.length) && candidate.segments.every((segment, i) => segment.startsWith("[") || segments[i] === segment));
      if (!route) { res.writeHead(404); res.end("{}"); return; }
      const params: Record<string, string | string[]> = {};
      route.segments.forEach((segment, i) => { if (segment.startsWith("[...")) params[segment.slice(4, -1)] = segments.slice(i); else if (segment.startsWith("[")) params[segment.slice(1, -1)] = segments[i]!; });
      const handler = (await import(pathToFileURL(route.file).href))[req.method ?? "GET"];
      if (typeof handler !== "function") { res.writeHead(405); res.end("{}"); return; }
      let body = ""; for await (const chunk of req) { body += chunk; assert(Buffer.byteLength(body) <= 1048576); }
      const headers = new Headers(); for (const [key, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(key, value);
      const response: Response = await handler(new NextRequest(url, { method: req.method, headers, ...(body ? { body } : {}) }), { params: Promise.resolve(params) });
      const responseHeaders: Record<string, string> = {}; response.headers.forEach((value, key) => { responseHeaders[key] = value; });
      res.writeHead(response.status, responseHeaders); res.end(Buffer.from(await response.arrayBuffer()));
      observed.apiRequests.push({ path: url.pathname + url.search, status: response.status });
    } catch (error) { observed.apiRequests.push({ path: req.url ?? "/", status: 500 }); console.error("RECOVERY_OWNER_ROUTE_FAILED", error instanceof Error ? error.message : "UNKNOWN"); res.writeHead(500); res.end('{"error":"Recovery owner route failed"}'); }
  });
  const apiOrigin = await listen(api);
  async function login(user: RecoveryIdentity) {
    const client = createClient(authOrigin, "disposable-fixture-public-key", { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
    const { data, error } = await client.auth.signInWithPassword({ email: user.email, password });
    assert.equal(error, null); assert(data.session && data.user?.id === user.id); return { client, token: data.session.access_token };
  }
  async function verifyOriginalSession(token: string) {
    assert(typeof token === "string" && token.length <= 8192, "Original token must be privately supplied");
    const headers = { authorization: "Bearer " + token };
    const response = await fetch(apiOrigin + "/api/me", { headers, signal: AbortSignal.timeout(30000) });
    assert.equal(response.status, 200, "Original pre-loss session did not survive replacement");
    const identity = await response.json(); assert.equal(identity.userId, input.fixture.employeeId); assert.equal(identity.tenantId, input.fixture.tenantId);
    // Read claims only after the actual product JWT verifier has accepted the
    // original bytes. This parse is report metadata, not authentication.
    const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
    assert.equal(claims.sub, input.fixture.employeeId); assert.equal(claims.iss, authOrigin + "/auth/v1"); assert(typeof claims.session_id === "string" && claims.session_id);
    const work = await fetch(apiOrigin + "/api/works/" + input.fixture.workId, { headers, signal: AbortSignal.timeout(30000) });
    assert.equal(work.status, 200); assert.equal((await work.json()).work.work.id, input.fixture.workId);
    return { status: "PASS", qualification: "ORIGINAL_PRE_LOSS_TOKEN_BYTES_VERIFIED_BY_PRODUCT_AUTH_AND_AUTHORIZED_WORK", tokenSha256: sha256(Buffer.from(token)),
      subjectId: claims.sub as string, tenantId: identity.tenantId as string, sessionId: claims.session_id as string, expiresAt: new Date(claims.exp * 1000).toISOString() };
  }
  async function verifySignedRoutes(options: { originalSessionToken?: string } = {}) {
    const began = performance.now(), checks: string[] = [];
    const originalSession = options.originalSessionToken ? await verifyOriginalSession(options.originalSessionToken) : undefined;
    if (originalSession) checks.push("original-pre-loss-session-survived");
    const users = Object.fromEntries(input.fixture.identities.map(user => [user.kind, user])) as Record<RecoveryIdentity["kind"], RecoveryIdentity>;
    const employee = await login(users.employee), denied = await login(users.denied), foreign = await login(users.foreign);
    const invalidPassword = await employee.client.auth.signInWithPassword({ email: users.employee.email, password: password + ":incorrect" });
    assert(invalidPassword.error); assert.equal(invalidPassword.data.session, null); checks.push("incorrect-password-denied");
    const call = (path: string, token: string) => fetch(apiOrigin + "/api/" + path, { headers: { authorization: "Bearer " + token }, signal: AbortSignal.timeout(30000) });
    const me = await call("me", employee.token); assert.equal(me.status, 200); const identity = await me.json(); assert.equal(identity.userId, input.fixture.employeeId); assert.equal(identity.tenantId, input.fixture.tenantId); checks.push("actual-password-sign-in-and-tenant-resolution");
    const threads = await call("threads?limit=30", employee.token); assert.equal(threads.status, 200); assert((await threads.json()).threads.some((thread: { id: string; activeWorkId: string }) => thread.id === input.fixture.threadId && thread.activeWorkId === input.fixture.workId)); checks.push("original-employee-conversation-relationship");
    const work = await call("works/" + input.fixture.workId, employee.token); assert.equal(work.status, 200); const aggregate = (await work.json()).work; assert.equal(aggregate.work.id, input.fixture.workId); assert.equal(aggregate.work.initialInstruction, input.fixture.instruction); assert.equal(aggregate.work.authorityContext.deadlineAt, input.fixture.deadlineAt); assert.equal(aggregate.work.createdBy, input.fixture.employeeId); assert(aggregate.inputs.some((row: { id: string; instructionId: string; createdBy: string }) => row.id === input.fixture.workInputId && row.instructionId === input.fixture.instructionId && row.createdBy === input.fixture.employeeId)); checks.push("authorized-original-Work-input-identity-and-deadline");
    const desk = await call("works/" + input.fixture.workId + "?view=desk", employee.token); assert.equal(desk.status, 200); const brief = (await desk.json()).work; assert.equal(brief.id, input.fixture.workId); assert.equal(brief.evidence[0].cited.id, input.fixture.artifacts[0]!.versionId); assert.equal(brief.evidence[0].current.id, input.fixture.artifacts[1]!.versionId); checks.push("historical-citation-and-current-version-kept-distinct");
    const forbidden = await call("works/" + input.fixture.workId, denied.token), missing = await call("works/" + randomUUID(), denied.token);
    assert.equal(forbidden.status, 404); assert.equal(missing.status, 404); assert.deepEqual(await forbidden.json(), await missing.json()); checks.push("same-tenant-unrelated-employee-denied");
    for (const artifact of input.fixture.artifacts) {
      const exact = "documents/" + artifact.documentId + "?versionId=" + artifact.versionId;
      const response = await call(exact, employee.token); assert.equal(response.status, 200); const bytes = new Uint8Array(await response.arrayBuffer());
      assert.equal(sha256(bytes), artifact.sha256); assert.equal(bytes.length, artifact.sizeBytes);
      const metadata = await call("documents/" + artifact.documentId + "/artifact?versionId=" + artifact.versionId, employee.token); assert.equal(metadata.status, 200); assert.equal((await metadata.json()).version.id, artifact.versionId);
      assert.equal((await call(exact, foreign.token)).status, 404);
    }
    checks.push("two-exact-artifact-byte-hashes", "cross-tenant-artifact-denial");
    const corrupted = employee.token.slice(0, -12) + "AAAAAAAAAAAA";
    assert.equal((await call("me", corrupted)).status, 401); checks.push("tampered-signature-denied");
    await readIdentityObservations();
    assert(observed.jwksReads > 0, "Actual getClaims JWKS verifier was not exercised");
    return { status: "PASS", qualification: "ACTUAL_PRODUCT_ROUTES_AND_SUPABASE_SDK_AGAINST_DISPOSABLE_IDP", elapsedMs: performance.now() - began, checks, ...(originalSession ? { originalSession } : {}), observed: structuredClone(observed), identityProviderCounters: "CUMULATIVE_FOR_INDEPENDENT_IDP_LIFETIME", independentIdentityProvider: Boolean(input.identityProviderOrigin), browser: "NOT_RUN" };
  }
  async function verifyBrowser(options: { repoRoot: string; outputDirectory: string; chromiumExecutable?: string; timeoutMs?: number; frontendMode?: "start" | "dev-webpack";
    onVerified?: (result: Record<string, unknown>, endpoints: { frontendOrigin: string; apiOrigin: string }) => Promise<void> }) {
    const began = performance.now(), deadline = Date.now() + (options.timeoutMs ?? 180000);
    const aborted = new AbortController();
    const remaining = () => { aborted.signal.throwIfAborted(); const ms = deadline - Date.now(); assert(ms > 0, "Recovery browser deadline exceeded"); return ms; };
    await mkdir(options.outputDirectory, { recursive: true });
    const frontendMode = options.frontendMode ?? "dev-webpack";
    let productionBuild: { buildId: string; artifact: Awaited<ReturnType<typeof frontendArtifact>>; authOrigin: string; nodeVersion: string } | undefined;
    let staged: Awaited<ReturnType<typeof stageRecoveryFrontend>> | undefined;
    let child: ChildProcess | undefined, browser: import("playwright").Browser | undefined, logs = "";
    let closingChild: ChildProcess | undefined, closingBrowser: import("playwright").Browser | undefined;
    let childClose: Promise<void> | undefined, browserClose: Promise<void> | undefined;
    const closeSurfaces = () => {
      if (browser && browser !== closingBrowser) { closingBrowser = browser; browserClose = browser.close(); }
      if (child && child !== closingChild) { closingChild = child; childClose = stopChild(child); }
      return Promise.allSettled([...(browserClose ? [browserClose] : []), ...(childClose ? [childClose] : [])]);
    };
    const terminate = () => { if (!aborted.signal.aborted) aborted.abort(new Error("Recovery browser aborted by SIGTERM")); void closeSurfaces(); };
    process.on("SIGTERM", terminate);
    try {
      if (frontendMode === "start") {
        productionBuild = JSON.parse(await readFile(join(options.repoRoot, ".next/recovery-frontend.json"), "utf8"));
        assert(productionBuild && productionBuild.authOrigin === authOrigin, "Production artifact was built for a different identity provider");
        assert.equal(productionBuild.nodeVersion, process.version, "Replacement Node version differs from the prepared artifact runtime");
        assert.deepEqual(await frontendArtifact(options.repoRoot), productionBuild.artifact, "Production frontend artifact bytes changed after preparation");
        staged = await stageRecoveryFrontend(options.repoRoot, productionBuild.artifact);
      }
      remaining();
      const port = await new Promise<number>((yes, no) => { const server = createNetServer(); server.once("error", no); server.listen(0, "127.0.0.1", () => { const address = server.address(); assert(address && typeof address !== "string"); server.close(() => yes(address.port)); }); });
      const env = frontendEnvironment(authOrigin, frontendMode, apiOrigin);
      child = spawn(process.execPath, [join(options.repoRoot, "node_modules/next/dist/bin/next"), ...(frontendMode === "start" ? ["start"] : ["dev", "--webpack"]), "-H", "127.0.0.1", "-p", String(port)], { cwd: staged?.directory ?? options.repoRoot, env, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout!.on("data", chunk => { if (logs.length < 1048576) logs += chunk; }); child.stderr!.on("data", chunk => { if (logs.length < 1048576) logs += chunk; });
      const origin = "http://127.0.0.1:" + port;
      const { chromium } = await import("playwright");
      for (;;) {
        assert(child.exitCode === null && child.signalCode === null, "Actual frontend exited");
          try { const ready = await fetch(origin + "/centropy/login", { signal: AbortSignal.any([aborted.signal, AbortSignal.timeout(Math.min(5000, remaining()))]) }); if (ready.ok) break; } catch { remaining(); }
          await delay(200, undefined, { signal: aborted.signal });
      }
      browser = await chromium.launch({ headless: true, timeout: Math.min(30000, remaining()), ...(options.chromiumExecutable ? { executablePath: options.chromiumExecutable } : {}), args: ["--no-sandbox", "--disable-dev-shm-usage"] });
      remaining();
      const context = await browser.newContext({ acceptDownloads: true });
      const productResponses: Array<{ path: string; status: number }> = [];
      context.on("response", response => { const url = new URL(response.url()); if (url.origin === origin && url.pathname.startsWith("/api/centropy/")) productResponses.push({ path: url.pathname + url.search, status: response.status() }); });
      await context.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.protocol === "data:" || url.protocol === "blob:") await route.continue();
        else await route.abort("blockedbyclient");
      });
      const page = await context.newPage();
      page.setDefaultTimeout(Math.min(60000, remaining()));
      const loginUser = input.fixture.identities.find(user => user.kind === "employee")!;
      await page.goto(origin + "/centropy/login", { timeout: remaining() });
      await page.getByLabel("Email", { exact: true }).fill(loginUser.email);
      await page.getByLabel("Password", { exact: true }).fill(password);
      const [signed] = await Promise.all([page.waitForResponse(response => new URL(response.url()).pathname === "/api/centropy/me" && response.request().method() === "GET", { timeout: remaining() }), page.getByRole("button", { name: "Sign in", exact: true }).click()]);
      assert.equal(signed.status(), 200);
      await page.goto(origin + "/centropy/desk/work?workId=" + input.fixture.workId, { timeout: remaining() });
      await page.getByText(input.fixture.instruction, { exact: true }).waitFor({ state: "visible", timeout: remaining() });
      await page.screenshot({ path: join(options.outputDirectory, "recovered-work.png"), fullPage: true });
      const downloads: Array<{ versionId: string; sha256: string; sizeBytes: number }> = [];
      for (const artifact of input.fixture.artifacts) {
        await page.goto(origin + "/centropy?artifactMode=draft&artifactDocumentId=" + artifact.documentId + "&artifactVersionId=" + artifact.versionId, { timeout: remaining() });
        const button = page.getByRole("button", { name: "Download exact version", exact: true });
        await button.waitFor({ state: "visible", timeout: remaining() });
        const [download] = await Promise.all([page.waitForEvent("download", { timeout: remaining() }), button.click()]);
        const path = await download.path(); assert(path); const bytes = await readFile(path);
        assert.equal(sha256(bytes), artifact.sha256); assert.equal(bytes.length, artifact.sizeBytes);
        downloads.push({ versionId: artifact.versionId, sha256: sha256(bytes), sizeBytes: bytes.length });
      }
      await page.screenshot({ path: join(options.outputDirectory, "recovered-artifact.png"), fullPage: true });
      await page.reload({ timeout: remaining() });
      await page.getByRole("button", { name: "Download exact version", exact: true }).waitFor({ state: "visible", timeout: remaining() });
      assert.equal(productResponses.filter(response => response.status >= 500).length, 0, "Recovered browser encountered product API 5xx");
      assert(productResponses.some(response => response.path.startsWith("/api/centropy/threads?") && response.status === 200), "Recovered conversation list did not succeed");
      if (productionBuild) assert.deepEqual(await frontendArtifact(options.repoRoot), productionBuild.artifact, "Shared prepared frontend changed while a replacement was running");
      remaining();
      const result = { status: "PASS", qualification: "ACTUAL_NEXT_LOGINFORM_WORK_DESK_ARTIFACTCANVAS_AND_BROWSER_DOWNLOAD_ON_DISPOSABLE_IDP", elapsedMs: performance.now() - began, downloads, restoredSessionAfterReload: true, productResponses, frontendMode,
        ...(productionBuild ? { productionBuild: { buildId: productionBuild.buildId, artifact: productionBuild.artifact, nodeVersion: productionBuild.nodeVersion } } : {}),
        ...(staged ? { frontendProvisioningMs: staged.elapsedMs, privateWritableFrontendCopy: true, copiedArtifactVerifiedBeforeStart: true, commonArtifactUnchangedAfterOperation: true } : {}),
        freshFrontendProcess: true, freshBrowserContext: true, browserVersion: browser.version(), independentIdentityProvider: Boolean(input.identityProviderOrigin),
        fontQualification: "OFFLINE_VISUAL_FIXTURE_REPOSITORY_SATOSHI_BYTES_NO_GOOGLE_FONT_AVAILABILITY_CLAIM", timingQualification: frontendMode === "start" ? "IDENTICAL_PREBUILT_PRODUCTION_NEXT_ARTIFACT_FRESH_PROCESS_AND_BROWSER_CONTEXT" : "SINGLE_INTEGRATION_ELAPSED_WITH_DEV_COMPILE_NOT_COMPARABLE_COLD_STACK_P95" };
      await writeFile(join(options.outputDirectory, "employee-browser.json"), JSON.stringify(result, null, 2) + "\n");
      if (options.onVerified) await untilAborted(options.onVerified(result, { frontendOrigin: origin, apiOrigin }), aborted.signal);
      remaining(); return result;
    } finally {
      try {
        const cleanup = await closeSurfaces();
        await writeFile(join(options.outputDirectory, "frontend.log"), redactLog(logs));
        if (staged) await rm(staged.directory, { recursive: true, force: false });
        aborted.signal.throwIfAborted();
        const failures = cleanup.filter((result): result is PromiseRejectedResult => result.status === "rejected");
        if (failures.length) throw new AggregateError(failures.map(result => result.reason), "Recovery browser cleanup failed");
      } finally { process.removeListener("SIGTERM", terminate); }
    }
  }
  return { apiOrigin, authOrigin, fixture: input.fixture, observed, verifySignedRoutes, verifyOriginalSession, verifyBrowser,
    environment: { FINNOR_AUTH_PROVIDER: "supabase", SUPABASE_URL: authOrigin, SUPABASE_SERVICE_ROLE_KEY: "disposable-fixture-public-key" },
    close: async () => { await closeServer(api); await ownedIdentityProvider?.close(); await closePool(); for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } },
  };
}
