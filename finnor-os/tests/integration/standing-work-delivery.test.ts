// A real bearer and PostgreSQL transaction at both ends of a delayed response.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ownedHttp } from "../../scripts/v5/owned-http.mts";
import { REQUEST_READ_DEADLINE_HEADER } from "@finnor/shared-types";
// Load this route with the others. Its first module compilation can consume
// the Work read deadline before the real signed session change is delivered.
// The HTTP call itself still runs after assembly and before the final check.
import "../../apps/api/app/api/live-controls/route";
import { GET as readWork } from "../../apps/api/app/api/works/[id]/route";
import { GET as readList } from "../../apps/api/app/api/me/desk/route";
import { GET as readChanges } from "../../apps/api/app/api/operational-deltas/route";
import { GET as readPending } from "../../apps/api/app/api/actions/pending/route";
import { GET as readInstruction } from "../../apps/api/app/api/instructions/[id]/route";
import * as desk from "../../apps/api/lib/employee-desk";
import * as authority from "@finnor/authority";
import { closePool } from "@finnor/db";

describe.skipIf(!process.env.DATABASE_URL)("signed Work delivery at the last owner cut", () => {
  const admin = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL });
  let http: Awaited<ReturnType<typeof ownedHttp>>;
  const tenant = randomUUID(), successor = randomUUID(), peer = randomUUID();
  const originalDesk = desk.readEmployeeDesk;

  async function user(id: string) {
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role) VALUES($1,$2,$3,'participant')",
      [id, tenant, id + "@example.test"]);
  }
  async function offer(owner: string) {
    const id = randomUUID();
    await admin.query(`INSERT INTO finnor_os.works(id,tenant_id,initial_channel,initial_instruction,created_by,current_owner_id)
      VALUES($1,$2,'console',$3,$4,$5)`, [id, tenant, "Restricted " + id, successor, owner]);
    return id;
  }
  const transfer = (id: string) => admin.query("UPDATE finnor_os.works SET current_owner_id=created_by WHERE id=$1",[id]);
  async function request(principal: string, path: string) {
    return new Request(http.origin + "/api/" + path, { headers: { authorization: "Bearer " + await http.issue(principal) } });
  }
  async function get(principal: string, id: string) {
    return readWork(await request(principal, "works/" + id + "?view=desk"), { params: Promise.resolve({ id }) });
  }
  beforeAll(async () => {
    await admin.connect();
    await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES($1,'Delivery fixture')", [tenant]);
    await user(successor);
    await user(peer);
    for (const key of ["AUTH_DEV_BYPASS","SUPABASE_URL","SUPABASE_SERVICE_ROLE_KEY","RATE_LIMIT_PER_MINUTE","RATE_LIMIT_IP_PER_MINUTE"]) {
      vi.stubEnv(key, process.env[key]);
    }
    vi.stubEnv("FINNOR_AUTH_PROVIDER","supabase");
    http = await ownedHttp(resolve(import.meta.dirname,"../../.."),admin);
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { await http?.close(); await admin.end(); await closePool(); vi.unstubAllEnvs(); });

  it("keeps a participant's own Desk readable without granting owner decision history", async () => {
    const actor = randomUUID();
    await user(actor);
    const id = await offer(actor);
    const basic = await get(actor, id);
    expect(basic.status).toBe(200);
    const { work } = await basic.json();
    expect(work.id).toBe(id);
    expect(work).not.toHaveProperty("review");
    expect(work).not.toHaveProperty("hasDecision");
    const denied = await readWork(await request(actor, "works/" + id + "?view=desk&history=decision"),
      { params: Promise.resolve({ id }) });
    expect(denied.status).toBe(404);
    expect(denied.headers.get("cache-control")).toContain("no-store");
    expect(await denied.text()).not.toContain("Restricted " + id);
  });

  it("withholds the Desk on an expired read deadline without ending an active session", async () => {
    const actor = randomUUID();
    await user(actor);
    const id = await offer(actor);
    const expired = await request(actor, "works/" + id + "?view=desk");
    expired.headers.set(REQUEST_READ_DEADLINE_HEADER, String(Date.now() - 1));
    const response = await readWork(expired, { params: Promise.resolve({ id }) });
    expect(response.status).toBe(504);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ error: "Read deadline exceeded" });
    expect((await get(actor, id)).status).toBe(200);
  });

  for (const change of ["reassigned", "ended", "reassigned and returned", "changed input"] as const) {
    it("discards the assembled Desk when " + change, async () => {
      const actor = randomUUID();
      await user(actor);
      const id = await offer(actor), other = await offer(peer);
      expect((await get(actor,id)).status).toBe(200);
      vi.spyOn(desk,"readEmployeeDesk").mockImplementationOnce(async (...args) => {
        const rows = await originalDesk(...args);
        expect(JSON.stringify(rows)).toContain("Restricted " + id);
        if (change === "ended") {
          const result = await http.call(actor,"live-controls",{operation:"end-delivery",input:{}});
          expect(result.status).toBe(200);
        } else if (change === "changed input") {
          await admin.query("UPDATE finnor_os.works SET initial_instruction='Updated' WHERE id=$1",[id]);
        } else {
          await transfer(id);
          if (change === "reassigned and returned") await admin.query("UPDATE finnor_os.works SET current_owner_id=$2 WHERE id=$1",[id,actor]);
        }
        return rows;
      });
      const response = await get(actor,id);
      expect(response.status).toBe(change === "reassigned" ? 404 : change === "ended" ? 403 : 409);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.text()).not.toContain(id);
      expect((await get(peer,other)).status).toBe(200);
      if (change === "reassigned") {
        expect((await get(actor,id)).status).toBe(404);
        const handoff = await readList(await request(successor,"me/desk"));
        expect((await handoff.json()).works.filter((work: {id:string}) => work.id === id)).toHaveLength(1);
      }
      if (change === "ended") {
        expect((await readPending(await request(actor,"actions/pending"))).status).toBe(403);
        expect((await readChanges(await request(actor,"operational-deltas"))).status).toBe(403);
      }
    });
  }

  it("withdraws a pending approval and list assembled before transfer", async () => {
    const actor = randomUUID();
    await user(actor);
    const id = await offer(actor);
    await admin.query(`INSERT INTO finnor_os.domain_actions(tenant_id,work_id,action_type,payload,status)
      VALUES($1,$2,'financing_draw','{}','pending')`,[tenant,id]);
    const eligible = authority.eligibleApproversForActions;
    vi.spyOn(authority,"eligibleApproversForActions").mockImplementationOnce(async (...args) => {
      const result = await eligible(...args);
      await transfer(id);
      return result;
    });
    const pending = await readPending(await request(actor,"actions/pending"));
    expect(pending.status).toBe(409);
    expect(await pending.text()).not.toContain(id);
    const next = await offer(actor);
    vi.spyOn(desk,"readEmployeeDesk").mockImplementationOnce(async (...args) => {
      const rows = await originalDesk(...args);
      expect(JSON.stringify(rows)).toContain(next);
      await transfer(next);
      return rows;
    });
    const list = await readList(await request(actor,"me/desk"));
    expect(list.status).toBe(409);
    expect(await list.text()).not.toContain(next);
    expect(await (await readPending(await request(actor,"actions/pending"))).text()).not.toContain(id);
  });

  it("refuses instruction text after the same delivery session has ended", async () => {
    const actor = randomUUID(), instruction = randomUUID(), privateText = "Private instruction " + randomUUID();
    await user(actor);
    const work = await offer(actor);
    await admin.query(`INSERT INTO finnor_os.instruction_sessions(id,tenant_id,work_id,user_id,instruction_text)
      VALUES($1,$2,$3,$4,$5)`, [instruction, tenant, work, actor, privateText]);
    const get = async () => readInstruction(await request(actor,"instructions/" + instruction), { params: Promise.resolve({ id: instruction }) });
    const active = await get();
    expect(active.status).toBe(200);
    expect(await active.text()).toContain(privateText);
    expect((await http.call(actor,"live-controls",{operation:"end-delivery",input:{}})).status).toBe(200);
    expect((await readList(await request(actor,"me/desk"))).status).toBe(403);
    const ended = await get();
    expect(ended.status).toBe(403);
    expect(ended.headers.get("cache-control")).toContain("no-store");
    expect(await ended.text()).not.toContain(privateText);
  });

  it("filters a private prefix while advancing an employee's retained recovery cursor", async () => {
    const actor = randomUUID();
    await user(actor);
    async function page(principal: string, cursor?: string) {
      const query = cursor ? "?limit=1&cursor=" + encodeURIComponent(cursor) : "";
      const response = await readChanges(await request(principal,"operational-deltas" + query));
      expect(response.status).toBe(200);
      return response.json();
    }
    const before = await page(actor);
    const old = await offer(actor);
    await transfer(old);
    const keep = await offer(actor);
    let cursor = before.cursor;
    let own = false;
    for (let turn = 0; turn < 10; turn++) {
      const next = await page(actor,cursor);
      expect(JSON.stringify(next)).not.toContain(old);
      if (JSON.stringify(next).includes(keep)) own = true;
      if (!next.hasMore) break;
      expect(next.cursor).not.toBe(cursor);
      cursor = next.cursor;
    }
    expect(own).toBe(true);
    expect(JSON.stringify(await page(successor,before.cursor))).toContain(old);
  });

  it("only returns deltas tied to visible Work for participants", async () => {
    const actor = randomUUID(), owner = randomUUID(), unrelated = randomUUID();
    await user(actor);
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role) VALUES($1,$2,$3,'owner')",
      [owner, tenant, owner + "@example.test"]);
    const initial = await readChanges(await request(actor,"operational-deltas"));
    const { cursor } = await initial.json();
    await admin.query(`WITH next AS (
      UPDATE finnor_os.tenant_operational_delta_cursors SET last_seq=last_seq+1 WHERE tenant_id=$1 RETURNING last_seq
    ) INSERT INTO finnor_os.operational_deltas(tenant_id,seq,change_type,entity_refs)
      SELECT $1,last_seq,'integration_truth.update',$2::jsonb FROM next`, [tenant, JSON.stringify([{ entityType: "integration", entityId: unrelated }])]);
    const own = await offer(actor);
    const path = "operational-deltas?cursor=" + encodeURIComponent(cursor);
    const ownerPage = await readChanges(await request(owner,path));
    expect(ownerPage.status).toBe(200);
    expect(await ownerPage.text()).toContain(unrelated);
    const participant = await readChanges(await request(actor,path));
    expect(participant.status).toBe(200);
    const page = await participant.json();
    expect(JSON.stringify(page)).toContain(own);
    expect(JSON.stringify(page)).not.toContain(unrelated);
    expect(page.cursor).not.toBe(cursor);
  });
});
