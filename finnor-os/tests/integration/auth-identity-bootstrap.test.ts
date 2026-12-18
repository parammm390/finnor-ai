import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { closePool, RequestReadCancelledError, withDatabaseExecutionDeadline } from "@finnor/db";
import { AuthVerificationError, verifyBearerToken } from "../../packages/security/src/auth";
import { migrate } from "../../packages/db/migrate";
import { seed, SEED_OWNER_EMAIL, SEED_TENANT_ID } from "../../packages/db/seed";

const SUPER_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const APP_URL = SUPER_URL.replace(/\/\/[^@]+@/, "//finnor_app:finnor_app@");

async function databaseAvailable(): Promise<boolean> {
  const client = new pg.Client({ connectionString: SUPER_URL, connectionTimeoutMillis: 2_000 });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    return false;
  }
}

const available = await databaseAvailable();

describe.skipIf(!available)("A5 authenticated identity bootstrap", () => {
  beforeAll(async () => {
    await migrate(SUPER_URL);
    await seed(SUPER_URL);
  });
  afterAll(async () => {
    await closePool();
  });

  it("lets the restricted role resolve only the verified identity before a tenant GUC exists", async () => {
    const client = new pg.Client({ connectionString: APP_URL });
    await client.connect();
    await client.query("SET search_path = finnor_os, public");
    const direct = await client.query("SELECT id FROM users WHERE email = $1", [SEED_OWNER_EMAIL]);
    expect(direct.rows).toHaveLength(0);
    const bootstrap = await client.query(
      "SELECT user_id, tenant_id, user_role FROM resolve_authenticated_identity($1)",
      [SEED_OWNER_EMAIL],
    );
    expect(bootstrap.rows).toEqual([{ user_id: expect.any(String), tenant_id: SEED_TENANT_ID, user_role: "owner" }]);
    await client.end();
  });
});

it("rechecks each signed read, keeps the bearer on the auth origin and releases a disconnected lookup", async () => {
  const id = randomUUID(), email = id + "@read.invalid";
  const key = randomBytes(32).toString("base64url");
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = encode({ sub: id, email, aud: "authenticated", exp: Math.floor(Date.now() / 1000) + 300 });
  const message = encode({ alg: "HS256", typ: "JWT" }) + "." + claims;
  const token = message + "." + createHmac("sha256", key).update(message).digest("base64url");
  const calls: string[] = [];
  let mode: "valid" | "revoked" | "redirect" | "malformed" | "held" | "body" = "valid";
  const server = createServer((req, res) => {
    calls.push(req.url ?? "");
    if (req.url !== "/auth/v1/user" || req.method !== "GET" ||
        req.headers.authorization !== "Bearer " + token || req.headers.apikey !== key) {
      res.writeHead(403).end();
      return;
    }
    if (mode === "redirect") {
      res.writeHead(302, { location: "/other" }).end();
      return;
    }
    if (mode === "malformed") {
      res.writeHead(600).end();
      return;
    }
    if (mode === "held" || mode === "body") {
      if (mode === "body") res.writeHead(200, { "content-type": "application/json" }).write('{"id":');
      res.once("close", () => server.emit("lookupClosed"));
      server.emit("lookupStarted");
      return;
    }
    const valid = mode === "valid";
    res.writeHead(valid ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(valid ? { id, email } : { message: "revoked" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing auth test listener");
    vi.stubEnv("FINNOR_AUTH_PROVIDER", "supabase");
    vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:" + address.port);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", key);
    const verify = (signal = new AbortController().signal) =>
      withDatabaseExecutionDeadline(performance.now() + 5000, () => verifyBearerToken(token), signal);
    await expect(verify()).resolves.toMatchObject({ provider: "supabase", email });
    mode = "revoked";
    await expect(verify()).rejects.toMatchObject({ status: 401 });
    mode = "redirect";
    await expect(verify()).rejects.toBeInstanceOf(AuthVerificationError);
    mode = "malformed";
    await expect(verify()).rejects.toMatchObject({ status: 503 });
    for (const phase of ["held", "body"] as const) {
      mode = phase;
      const controller = new AbortController();
      const started = once(server, "lookupStarted");
      const closed = once(server, "lookupClosed");
      const pending = verify(controller.signal);
      await started;
      controller.abort();
      await expect(pending).rejects.toBeInstanceOf(RequestReadCancelledError);
      await closed;
    }
    mode = "valid";
    await expect(verify()).resolves.toMatchObject({ provider: "supabase", email });
    expect(calls).toEqual(Array(7).fill("/auth/v1/user"));
  } finally {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    server.close();
  }
});
