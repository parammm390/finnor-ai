import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const [command, checkout, output, reference] = process.argv.slice(2);
if (!checkout || (command !== "bench-worker" && (command !== "signed" || !output))) {
  throw new Error("Usage: tsx scripts/work-history-replay.mts signed <finnor-os checkout> <output> [canonical signed capture]");
}

const owner = "work-history-owner@example.test";
const peer = "work-history-peer@example.test";
const other = "work-history-other@example.test";
const tenant = "10000000-0000-4000-8000-000000000001";
const historicalWork = "30000000-0000-4000-8000-000000000001";
const activeWork = "30000000-0000-4000-8000-000000000002";
const actor = "20000000-0000-4000-8000-000000000001";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicJwk = { ...publicKey.export({ format: "jwk" }), alg: "RS256", kid: "work-history-fixture", use: "sig" };

const auth = createServer((req, res) => {
  if (req.url === "/auth/v1/.well-known/jwks.json") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: [publicJwk] }));
  } else {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "Invalid or expired token" }));
  }
});
await new Promise<void>(resolve => auth.listen(0, "127.0.0.1", resolve));
const address = auth.address();
assert(address && typeof address !== "string");
const issuer = `http://127.0.0.1:${address.port}`;
process.env.SUPABASE_URL = issuer;
process.env.SUPABASE_SERVICE_ROLE_KEY = "synthetic-work-history-proof";
process.env.FINNOR_AUTH_PROVIDER = "supabase";
process.env.SECRETS_PROVIDER = "env";
process.env.RATE_LIMIT_PER_MINUTE = "100000";
process.env.RATE_LIMIT_IP_PER_MINUTE = "100000";
delete process.env.AUTH_DEV_BYPASS;

function encode(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function tokenFor(email: string) {
  const head = encode({ alg: "RS256", kid: publicJwk.kid, typ: "JWT" });
  const claims = encode({
    iss: `${issuer}/auth/v1`,
    aud: "authenticated",
    sub: actor,
    email,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const input = `${head}.${claims}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
}

const tokens = new Map([owner, peer, other].map(email => [email, tokenFor(email)]));
function request(path: string, email = owner) {
  return new Request(`http://localhost${path}`, {
    headers: { authorization: `Bearer ${tokens.get(email) ?? "invalid-token"}` },
  });
}
const moduleAt = (path: string) => pathToFileURL(resolve(checkout, path)).href;
const [{ GET: activity }, { GET: work }, { GET: replay }, { GET: desk }, db] = await Promise.all([
  import(moduleAt("apps/api/app/api/activity/route.ts")),
  import(moduleAt("apps/api/app/api/works/[id]/route.ts")),
  import(moduleAt("apps/api/app/api/works/[id]/replay/route.ts")),
  import(moduleAt("apps/api/app/api/me/desk/route.ts")),
  import(moduleAt("packages/db/index.ts")),
]);
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const cursorAt = (at: string) => encode({ v: 1, at, id: "00000000-0000-4000-8000-000000000000" });
const oldCursor = cursorAt("2023-01-01T00:00:00.000000Z");
const currentCursor = cursorAt("2026-11-10T08:00:00.000000Z");
const historyPath = `/api/works/${historicalWork}`;

async function body<T>(response: Response, status = 200): Promise<T> {
  const json = await response.json();
  assert.equal(response.status, status, JSON.stringify(json).slice(0, 400));
  return json as T;
}

type Page = { items: unknown[]; nextCursor: string | null };
async function page(since: string, limit: number, email = owner) {
  return body<Page>(await activity(request(`/api/activity?since=${encodeURIComponent(since)}&limit=${limit}`, email)));
}

async function pages(since: string, limit: number, count: number, email = owner) {
  const result: Page[] = [];
  for (let i = 0; i < count; i++) {
    const next = await page(since, limit, email);
    result.push(next);
    if (!next.nextCursor || next.items.length === 0) break;
    since = next.nextCursor;
  }
  assert.equal(result.length, count, "fixture page count");
  return result;
}

async function signedCapture() {
  return {
    old: await pages(oldCursor, 1, 19),
    current: await pages(currentCursor, 2, 5),
    scopedDesk: await body(await work(request(`${historyPath}?view=desk`), params(historicalWork))),
    signedWork: await body(await work(request(historyPath), params(historicalWork))),
    replay: await body<{ replay: { asOf?: string } }>(await replay(request(`${historyPath}/replay`), params(historicalWork))),
    deskPeer: await body(await desk(request("/api/me/desk", peer))),
    peerActivity: await pages(oldCursor, 2, 2, peer),
    otherActivity: await pages(oldCursor, 2, 2, other),
    deniedWork: await body(await work(request(historyPath, peer), params(historicalWork)), 404),
    deniedReplay: await body(await replay(request(`${historyPath}/replay`, peer), params(historicalWork)), 404),
    deniedToken: await body(await activity(request("/api/activity", "")), 401),
  };
}

const bench = {
  currentActivity: () => page(currentCursor, 2),
  archivedActivity: () => page(oldCursor, 2),
  activeDesk: async () => body(await work(request(`/api/works/${activeWork}?view=desk`), params(activeWork))),
  activeWork: async () => body(await work(request(`/api/works/${activeWork}`), params(activeWork))),
  archivedWork: async () => body(await work(request(historyPath), params(historicalWork))),
  append: () => db.transitionWork(tenant, activeWork, "received", "history_append_timing", {}),
};

try {
  if (command === "signed") {
    const result = await signedCapture();
    await writeFile(output!, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
    if (reference) {
      const expected = JSON.parse(await readFile(reference, "utf8")) as typeof result;
      delete result.replay.replay.asOf;
      delete expected.replay.replay.asOf;
      for (const key of Object.keys(result) as (keyof typeof result)[]) assert.deepEqual(result[key], expected[key], key);
    }
  } else {
    assert(process.send, "Start the benchmark worker with child_process.fork");
    await new Promise<void>((resolve, reject) => {
      process.on("message", async (message: { done?: boolean; request?: keyof typeof bench }) => {
        if (message.done) return resolve();
        try {
          assert(message.request && Object.hasOwn(bench, message.request), "known benchmark operation");
          const started = performance.now();
          await bench[message.request]();
          process.send!({ milliseconds: performance.now() - started });
        } catch (error) {
          process.send!({ error: error instanceof Error ? error.message : String(error) });
          reject(error);
        }
      });
      process.send!({ ready: true });
    });
  }
} finally {
  await db.closePool();
  auth.closeAllConnections();
  await new Promise<void>(resolve => auth.close(() => resolve()));
  if (process.connected) process.disconnect?.();
}
