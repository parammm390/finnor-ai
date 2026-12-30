import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import pg from "pg";
import { eq, sql } from "drizzle-orm";
import { migrate } from "../../packages/db/migrate";
import { closePool, domainActions, externalOrganizations, receiveWork, tenants, users, withTenant, works } from "@finnor/db";
import { ELIGIBILITY_ACTION } from "../../packages/orchestration/src/eligibility-effect";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const API = join(process.cwd(), "apps/api/app/api");
const TENANT = randomUUID();
const OWNER = randomUUID();
const PEER = randomUUID();
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

// Every route under these directories names a Work or an instruction in its path.
// A same-tenant employee with no relationship to it must get exactly the answer
// a missing id gets, and must change nothing.
const FAMILIES = { "works/[id]": "work", "instructions/[id]": "instruction" } as const;

// A write route must pass its body schema before its access check can run.
const BODIES: Record<string, unknown> = {
  "POST works/[id]/investigation": { mode: "scenario" },
  "POST works/[id]": {
    statement: {
      schema: "commercial-financing.v1", keyId: PEER, tenantId: TENANT, principalId: PEER,
      workId: PEER, evidenceWorkId: PEER, entityId: PEER, rightsRevision: 1, revision: 1,
      effectiveAt: 1, expires: 2,
      source: { kind: "seller", cut: "sha256:" + "0".repeat(64), mandateRevision: 1, ref: "fixture", disposition: "binding" },
    },
    signature: "A".repeat(86),
  },
  "POST works/[id]/objective": { command: "interrupt" },
  "POST works/[id]/retry": { idempotencyKey: "foreign-employee-probe" },
  "POST works/[id]/handoff": { targetEmployeeId: PEER },
  "POST instructions/[id]/cancel": {},
};

type Handler = (req: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;

function routes(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? routes(join(directory, entry.name))
    : entry.name === "route.ts" ? [join(directory, entry.name)] : []);
}

const families = Object.entries(FAMILIES).map(([family, kind]) => ({
  kind, routes: routes(join(API, family)).map(file => ({ file, path: relative(API, file).replace(/\/route\.ts$/, "") })),
}));

async function databaseAvailable(): Promise<boolean> {
  const client = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2_000 });
  try { await client.connect(); await client.end(); return true; } catch { return false; }
}

async function call(handler: Handler, method: string, path: string, id: string, employee: string) {
  const body = BODIES[`${method} ${path}`];
  if (method !== "GET" && body === undefined) throw new Error(`Add a valid ${method} body for ${path} to BODIES so its access check runs.`);
  const response = await handler(new Request(`http://localhost/api/${path.replace("[id]", id)}`, {
    method,
    headers: { "content-type": "application/json", "x-tenant-id": TENANT, "x-user-id": employee, "x-user-role": "owner" },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  }), { params: Promise.resolve({ id }) });
  return { status: response.status, body: await response.json().catch(() => null) as unknown };
}

async function workState(workId: string) {
  const [row] = await withTenant(TENANT, db => db.select().from(works).where(eq(works.id, workId)));
  const [counts] = await withTenant(TENANT, db => db.execute<{ events: number; inputs: number; actions: number; instructionEvents: number }>(sql`
    SELECT (SELECT count(*)::int FROM finnor_os.work_events WHERE work_id=${workId}) AS events,
           (SELECT count(*)::int FROM finnor_os.work_inputs WHERE work_id=${workId}) AS inputs,
           (SELECT count(*)::int FROM finnor_os.domain_actions WHERE work_id=${workId}) AS actions,
           (SELECT count(*)::int FROM finnor_os.instruction_events e JOIN finnor_os.work_inputs i ON i.instruction_id=e.instruction_id WHERE i.work_id=${workId}) AS "instructionEvents"`).then(result => result.rows));
  return { row, counts };
}

const available = await databaseAvailable();

describe.skipIf(!available)("a Work or instruction id is not access to it", () => {
  const owned = { workId: "", instructionId: randomUUID() };

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.AUTH_DEV_BYPASS = "1";
    await migrate(DB_URL);
    await withTenant(TENANT, db => db.insert(tenants).values({ id: TENANT, name: "Employee Work visibility" }));
    await withTenant(TENANT, db => db.insert(users).values([
      { id: OWNER, tenantId: TENANT, role: "owner", email: `visibility-owner-${OWNER}@example.test` },
      { id: PEER, tenantId: TENANT, role: "owner", email: `visibility-peer-${PEER}@example.test` },
    ]));
    await withTenant(TENANT, db => db.execute(sql`
      INSERT INTO finnor_os.tenant_vertical_assignments(tenant_id,vertical_key,version,source_system,created_by)
      VALUES (${TENANT},'none',1,'integration:employee-work-visibility',${OWNER})
      ON CONFLICT (tenant_id) DO NOTHING
    `));
    owned.workId = (await receiveWork({ tenantId: TENANT, instruction: "Private Work", instructionId: owned.instructionId, channel: "text", userId: OWNER })).workId;
  });

  afterAll(async () => { await closePool(); });

  it("discovers every route in both families", () => {
    expect(families.flatMap(family => family.routes.map(route => route.path)).sort()).toEqual(expect.arrayContaining([
      "instructions/[id]", "instructions/[id]/cancel", "instructions/[id]/events",
      "works/[id]", "works/[id]/execution", "works/[id]/handoff", "works/[id]/objective", "works/[id]/replay", "works/[id]/retry",
    ]));
  });

  it("filters private eligibility actions before paging pending and blocked confirmations", async () => {
    const pending = randomUUID(), blocked = randomUUID();
    await withTenant(TENANT, db => db.insert(domainActions).values([
      { id: pending, tenantId: TENANT, workId: owned.workId, actionType: ELIGIBILITY_ACTION, initiatedBy: OWNER,
        status: "pending", payload: { contractId: "private", grossMinor: "3200", costMinor: "1000" } },
      { id: blocked, tenantId: TENANT, workId: owned.workId, actionType: ELIGIBILITY_ACTION, initiatedBy: OWNER,
        status: "needs_human_review", payload: { contractId: "private", grossMinor: "3200", costMinor: "1000" } },
    ]));
    const { GET } = await import("../../apps/api/app/api/actions/pending/route");
    for (const [filter, id] of [["pending", pending], ["blocked", blocked]]) {
      const poll = async (employee: string) => {
        const response = await GET(new Request(`http://localhost/api/actions/pending?filter=${filter}&limit=1`, {
          headers: { "x-tenant-id": TENANT, "x-user-id": employee, "x-user-role": "owner" },
        }));
        expect(response.status).toBe(200);
        return await response.json();
      };
      expect(await poll(OWNER)).toMatchObject({ actions: [{ id, payload: { contractId: "private" } }] });
      expect(await poll(PEER)).toEqual({ actions: [], page: { limit: 1, hasMore: false, complete: true, nextCursor: null } });
    }
  });

  it("finds exact names, duplicate names and typed references beyond the first 200 organizations", async () => {
    const { resolveParty } = await import("@finnor/read-models");
    const target = randomUUID();
    await withTenant(TENANT, db => db.insert(externalOrganizations).values([
      ...Array.from({ length: 220 }, (_, n) => ({ tenantId: TENANT, organizationKey: "research-" + n, name: "Andes Group " + n })),
      { tenantId: TENANT, id: target, organizationKey: "andes", name: "Ándes" },
      { tenantId: TENANT, organizationKey: "research-duplicate", name: "Andes Group 0" },
    ]));
    expect(await resolveParty(TENANT, { query: "Andes" })).toMatchObject({
      status: "resolved", method: "exact_name", party: { ref: { partyId: target } },
    });
    expect(await resolveParty(TENANT, { query: "Andes Group 0" })).toMatchObject({ status: "ambiguous" });
    expect((await resolveParty(TENANT, { ref: { partyType: "external_organization", partyId: target } })).party?.displayName).toBe("Ándes");
    expect((await resolveParty(TENANT, { ref: { partyType: "employee", partyId: target } })).status).toBe("not_found");
  });

  it("filters the work list before limiting it and reports additional matches", async () => {
    const { executeOperationalQuery } = await import("@finnor/read-models");
    const work = await receiveWork({ tenantId: TENANT, instruction: "Second work", instructionId: randomUUID(), channel: "text", userId: OWNER });
    const request = { intent: "work_list", section: "works", page: { limit: 1 } } as const;
    const owner = await executeOperationalQuery(TENANT, request, { employeeId: OWNER, maxRows: 20 });
    expect(owner.works).toHaveLength(1);
    expect(owner.page).toMatchObject({ returned: 1, hasMore: true, truncated: true, totalCountExact: false });
    expect(owner.truncated).toBe(true);
    const peer = await executeOperationalQuery(TENANT, request, { userId: PEER });
    expect(peer.works.some(w => w.id === owned.workId || w.id === work.workId)).toBe(false);
    expect(peer.page).toMatchObject({ returned: 0, hasMore: false, totalCountExact: true });
    const anchored = { intent: "company_context", anchor: { entityType: "work", entityId: work.workId } } as const;
    expect((await executeOperationalQuery(TENANT, anchored, { employeeId: OWNER })).context?.nodes[0]?.entityId).toBe(work.workId);
    expect((await executeOperationalQuery(TENANT, anchored, { employeeId: PEER })).context).toBeNull();
  });

  it("hides private delegated closing actions in both approval queues and direct decisions", async () => {
    const id = randomUUID();
    await withTenant(TENANT, db => db.insert(domainActions).values({
      id, tenantId: TENANT, workId: owned.workId, actionType: "financing_draw", initiatedBy: OWNER,
      status: "pending", payload: { programmeId: randomUUID(), nodeKey: "draw-debt" },
    }));
    const headers = { "x-tenant-id": TENANT, "x-user-id": PEER, "x-user-role": "owner" };
    const { GET } = await import("../../apps/api/app/api/actions/pending/route");
    const pending = await GET(new Request("http://localhost/api/actions/pending?limit=1", { headers }));
    expect(pending.status).toBe(200);
    expect(await pending.json()).toEqual({ actions: [], page: { limit: 1, hasMore: false, complete: true, nextCursor: null } });
    const routes = await Promise.all([
      import("../../apps/api/app/api/actions/[id]/confirm/route"),
      import("../../apps/api/app/api/actions/[id]/reject/route"),
      import("../../apps/api/app/api/actions/[id]/escalate/route"),
      import("../../apps/api/app/api/actions/[id]/revert/route"),
    ]);
    for (const { POST } of routes) {
      const decide = (id: string) => POST(new Request(`http://localhost/api/actions/${id}`, {
        method: "POST", headers, body: JSON.stringify({ expectedEffectHash: "0".repeat(64), typedConfirmation: true }),
      }), { params: Promise.resolve({ id }) });
      const response = await decide(id);
      const missing = await decide(randomUUID());
      expect(response.status).toBe(404);
      expect(response.status).toBe(missing.status);
      expect(await response.json()).toEqual(await missing.json());
    }
  });

  // Regression: 22d34006 67b7ef70 01313bb7 bd658c7c 69e2d438 cd1cdbba 6de8ac0b
  it("every mounted Work and instruction method preserves private Work for active and suspended unrelated employees", async () => {
    const receiptRoot = process.env.FINNOR_HISTORICAL_PROPERTY_EVIDENCE_DIR ?? tmpdir();
    await mkdir(receiptRoot, { recursive: true });
    const evidence = await mkdtemp(join(receiptRoot, "finnor-work-visibility-"));
    const results: Array<Record<string, unknown>> = [];
    try {
      for (const family of families) for (const route of family.routes) {
        const module = await import(route.file) as Partial<Record<(typeof METHODS)[number], Handler>>;
        const handlers = METHODS.flatMap(method => module[method] ? [[method, module[method]!] as const] : []);
        expect(handlers.length, route.path).toBeGreaterThan(0);
        const id = family.kind === "work" ? owned.workId : owned.instructionId;
        for (const [method, handler] of handlers) {
          const label = `${method} /api/${route.path}`;
          for (const status of ["active", "suspended"] as const) {
            await withTenant(TENANT, db => db.update(users).set({ status }).where(eq(users.id, PEER)));
            const before = await workState(owned.workId);
            const unrelated = await call(handler, method, route.path, id, PEER);
            const absent = await call(handler, method, route.path, randomUUID(), PEER);
            const after = await workState(owned.workId);
            results.push({ route: label, status, unrelated, absent, unchanged: JSON.stringify(before) === JSON.stringify(after) });
            expect(unrelated, label + " must apply the same privacy rule for every identifier").toEqual(absent);
            expect(unrelated.status, label).toBe(404);
            expect(after, label + " must leave Work intact").toEqual(before);
            if (method === "GET") expect(await call(handler, method, route.path, id, OWNER), label).not.toEqual(absent);
          }
        }
      }
    } finally {
      await withTenant(TENANT, db => db.update(users).set({ status: "active" }).where(eq(users.id, PEER)));
      await writeFile(join(evidence, "results.json"), JSON.stringify({ results, rerun: "cd finnor-os && npx vitest run tests/integration/employee-work-visibility.test.ts" }, null, 2) + "\n");
    }
  }, 60_000);
});
