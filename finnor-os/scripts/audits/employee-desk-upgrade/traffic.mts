// Run this driver in a separate process for each pinned checkout and database role.
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import type { WorkStatus } from "@finnor/db";
import { sql } from "drizzle-orm";

const checkout = process.cwd();
const moduleAt = (who: string) => pathToFileURL(join(checkout, "finnor-os", who)).href;
const db: typeof import("@finnor/db") = await import(moduleAt("packages/db/index.ts"));
const { authenticatedApiFixture }: typeof import("../../frontier5/x1/authenticated-api-fixture.mts") =
  await import(moduleAt("scripts/frontier5/x1/authenticated-api-fixture.mts"));
const [tenantId, ...actors] = JSON.parse(process.env.DESK_TEST_IDENTITIES!) as string[];
const role = await db.withTenant(tenantId!, async conn =>
  (await conn.execute(sql`SELECT current_user AS role, session_user AS login`)).rows[0]);
const auth = process.env.DESK_TEST_WRITER_ONLY ? undefined :
  await authenticatedApiFixture(checkout, actors[0]!, entry => {
    if ((entry as { status?: number }).status === 500) console.error(JSON.stringify(entry));
  }, { additionalActors: actors.slice(1), maximumActors: actors.length });
const tokens = new Map([[actors[0], auth?.token]]);
for (const identity of auth?.additionalIdentities ?? []) {
  const response = await fetch(auth!.authOrigin + "/auth/v1/token?grant_type=password", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: identity.email, password: identity.password }),
  });
  assert.equal(response.status, 200);
  tokens.set(identity.actor, (await response.json()).access_token);
}

type Append = { workId: string; status: WorkStatus; actor: string; type: string; payload: Record<string, unknown> };
export type Command = { kind: "read"; actor?: string; path: string; warm?: number; count?: number }
  | { kind: "append"; streams: Append[][] }
  | { kind: "stop" };
interface Envelope { requestId: number; command: Command }

async function handle(command: Command) {
  if (command.kind === "stop") {
    await auth?.close();
    await db.closePool();
    process.disconnect?.();
    return null;
  }
  if (command.kind === "append") {
    const elapsed: number[] = [];
    await Promise.all(command.streams.map(async stream => {
      for (const row of stream) {
        const start = performance.now();
        await db.withTenantTransaction(tenantId!, { userId: row.actor }, conn =>
          db.transitionWorkTx(conn, tenantId!, row.workId, row.status, row.type, row.payload));
        elapsed.push(performance.now() - start);
      }
    }));
    return elapsed;
  }
  const token = tokens.get(command.actor);
  if (command.actor) assert(token);
  assert(auth);
  const count = command.count ?? 1, warm = command.warm ?? 0;
  const elapsed: number[] = [];
  let last: { status: number; body: unknown; cache: string | null } | undefined;
  for (let i = 0; i < warm + count; i++) {
    const start = performance.now();
    const response: Response = await fetch(auth.origin + command.path, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    const body = await response.json();
    const ms = performance.now() - start;
    last = { status: response.status, cache: response.headers.get("cache-control"), body };
    if (i >= warm) elapsed.push(ms);
    if (warm + count > 1) assert.equal(response.status, 200, JSON.stringify(body));
  }
  return { ...last, elapsed };
}

process.on("message", ({ requestId, command }: Envelope) => {
  void handle(command).then(value => {
    if (process.connected) process.send?.({ requestId, value });
  }).catch(error => process.send?.({ requestId, error: String(error.stack ?? error) }));
});
process.send?.({ ready: true, pid: process.pid, role, checkout, entry: fileURLToPath(import.meta.url) });
