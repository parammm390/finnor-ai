import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, configureTenantVertical, readableEmployeeWorkIds, receiveWork, workAggregate } from "@finnor/db";
import {
  companyBrainHistory,
  companyBrainObject,
  companyBrainProvenance,
  createStrategy,
  createDeal,
  attachWorkToDealGraph,
  listCompanyBrainRoots,
  loadCompanyBrainProjection,
  loadSemanticActivity,
  resolvePeOperatingContext,
  traverseCompanyBrain,
  type PeMutationContext,
} from "@finnor/private-equity";
import { migrate } from "../../packages/db/migrate";
import { loadPrivateEquityWorldState } from "../../packages/private-equity/src/world-state";
import { readCompanyBrainRoots } from "../../packages/private-equity/src/company-brain-roots";

const databaseUrl = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";

async function canConnect(): Promise<boolean> {
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2_000 });
  try { await client.connect(); return true; } catch { return false; } finally { await client.end().catch(() => undefined); }
}

const available = await canConnect();

describe.skipIf(!available)("Company Brain tenant isolation", () => {
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const ownerA = randomUUID();
  const peerA = randomUUID();
  const ownerB = randomUUID();
  const uniqueB = `Foreign-${randomUUID()}`;
  const ctxA: PeMutationContext = { auth: { tenantId: tenantA, userId: ownerA, employeeId: ownerA, role: "owner" }, provenance: { sourceSystem: "test:brain", createdBy: ownerA } };
  const ctxPeer: PeMutationContext = { auth: { tenantId: tenantA, userId: peerA, employeeId: peerA, role: "owner" }, provenance: { sourceSystem: "test:brain", createdBy: peerA } };
  const ctxB: PeMutationContext = { auth: { tenantId: tenantB, userId: ownerB, employeeId: ownerB, role: "owner" }, provenance: { sourceSystem: "test:brain", createdBy: ownerB } };
  let admin: pg.Client;
  let strategyA = "";
  let strategyB = "";

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    await migrate(databaseUrl);
    admin = new pg.Client({ connectionString: databaseUrl });
    await admin.connect();
    await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app'");
    await admin.query("SET app.test_vertical_mode = 'explicit'");
    await admin.query(
      `INSERT INTO finnor_os.tenants(id,client_key,name) VALUES ($1,$2,'Brain A'),($3,$4,'Brain B')`,
      [tenantA, `brain-a-${randomUUID()}`, tenantB, `brain-b-${randomUUID()}`],
    );
    await admin.query(
      `INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES
       ($1,$2,$3,'owner','active','Brain Owner A'),($4,$5,$6,'owner','active','Brain Owner B'),($7,$2,$8,'owner','active','Brain Peer A')`,
      [ownerA, tenantA, `brain-a-${randomUUID()}@test.invalid`, ownerB, tenantB, `brain-b-${randomUUID()}@test.invalid`, peerA, `brain-peer-${randomUUID()}@test.invalid`],
    );
    await closePool();
    await configureTenantVertical({ tenantId: tenantA, verticalKey: "private_equity", expectedVersion: 0, createdBy: ownerA, sourceSystem: "test:brain" });
    await configureTenantVertical({ tenantId: tenantB, verticalKey: "private_equity", expectedVersion: 0, createdBy: ownerB, sourceSystem: "test:brain" });
    strategyA = String((await createStrategy(ctxA, { name: "Tenant A strategy" })).row.id);
    strategyB = String((await createStrategy(ctxB, { name: uniqueB })).row.id);
  }, 120_000);

  afterAll(async () => {
    await closePool();
    await admin?.end();
  });

  it("fails closed for direct root reads and tenant-scoped search", async () => {
    await expect(loadCompanyBrainProjection(ctxA, { root: { entityType: "pe_strategy", entityId: strategyB } }))
      .rejects.toMatchObject({ code: "PE_ENTITY_NOT_FOUND" });
    expect(await listCompanyBrainRoots(ctxA, { query: uniqueB })).toEqual([]);
    expect(await readCompanyBrainRoots(ctxA, { query: uniqueB })).toEqual([]);
    const own = await readCompanyBrainRoots(ctxB, { query: uniqueB });
    expect(own).toMatchObject([{ ref: { id: strategyB }, label: uniqueB }]);
    expect(own).toEqual(await listCompanyBrainRoots(ctxB, { query: uniqueB }));
    await expect(loadSemanticActivity(ctxA, { root: { entityType: "pe_strategy", entityId: strategyB } }))
      .rejects.toMatchObject({ code: "PE_ENTITY_NOT_FOUND" });
  });

  it("refuses both standalone and repository searches when the tenant has no active PE vertical", async () => {
    const tenantId = randomUUID();
    const userId = randomUUID();
    const owner: PeMutationContext = { auth: { tenantId, userId, employeeId: userId, role: "owner" } };
    await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES ($1,$2,'Unconfigured')", [tenantId, tenantId]);
    await admin.query(
      "INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES ($1,$2,$3,'owner','active','Owner')",
      [userId, tenantId, userId + "@test.invalid"],
    );
    await expect(listCompanyBrainRoots(owner)).rejects.toMatchObject({ code: "PE_VERTICAL_INACTIVE" });
    await expect(readCompanyBrainRoots(owner, { entityType: "pe_deal" })).rejects.toMatchObject({ code: "PE_VERTICAL_INACTIVE" });
  });

  it("finds a specific deal behind a full page of more recent organizations", async () => {
    const companyId = randomUUID();
    const label = "North_10% acquisition";
    await admin.query(
      "INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES ($1,$2,$3,'North target','other')",
      [companyId, tenantB, randomUUID()],
    );
    const deal = await createDeal(ctxB, {
      targetOrganizationId: companyId, name: label, dealLeadEmployeeId: ownerB,
      signedLoiAt: new Date("2026-10-01T00:00:00Z"), targetClosingAt: new Date("2026-12-01T00:00:00Z"),
    });
    await admin.query(
      `INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind)
       SELECT gen_random_uuid(),$1,gen_random_uuid()::text,$2::text || ' ' || n,'other' FROM generate_series(1,51) AS n`,
      [tenantB, label],
    );
    const expected = [{ ref: { type: "pe_deal", id: deal.row.id }, label }];
    const mixed = await readCompanyBrainRoots(ctxB, { query: "North" });
    expect(mixed).toHaveLength(50);
    expect(mixed.some(row => row.ref.type === "pe_deal")).toBe(false);
    for (const query of ["", "North", "_10%", String(deal.row.id)]) {
      expect(await readCompanyBrainRoots(ctxB, { query, entityType: "pe_deal" })).toMatchObject(expected);
    }
    expect(await readCompanyBrainRoots(ctxB, { query: "North%a", entityType: "pe_deal" })).toEqual([]);
    expect(await readCompanyBrainRoots(ctxA, { query: label, entityType: "pe_deal" })).toEqual([]);
  });

  it("filters another employee's linked Work, instructions and evidence before Company Brain projection", async () => {
    // Two active employees can both inspect the same Deal, but sharing a Deal
    // is not permission to inspect each other's private Work attached to it.
    const companyId = randomUUID();
    await admin.query(
      "INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES ($1,$2,$3,'Brain Privacy Target','other')",
      [companyId, tenantA, `brain-privacy-${randomUUID()}`],
    );
    const created = await createDeal(ctxA, {
      targetOrganizationId: companyId, name: "Brain privacy acquisition",
      dealLeadEmployeeId: ownerA, signedLoiAt: new Date("2026-10-01T00:00:00Z"),
      targetClosingAt: new Date("2026-12-01T00:00:00Z"),
    });
    const dealId = String(created.row.id);
    const ownerSecret = `owner-private-work-${randomUUID()}`;
    const peerSecret = `peer-private-work-${randomUUID()}`;
    const mine = await receiveWork({ tenantId: tenantA, userId: ownerA, channel: "text", instruction: ownerSecret });
    const theirs = await receiveWork({ tenantId: tenantA, userId: peerA, channel: "text", instruction: peerSecret });
    for (const workId of [mine.workId, theirs.workId]) {
      await attachWorkToDealGraph(ctxA, {
        dealId, workId, entities: [{ entityType: "pe_deal", entityId: dealId, relationship: "about" }],
      });
    }

    // One bounded SQL read, identical participant predicate to canReadEmployeeWork.
    expect(await readableEmployeeWorkIds(tenantA, [mine.workId, theirs.workId], ownerA)).toEqual([mine.workId]);
    expect(await readableEmployeeWorkIds(tenantA, [mine.workId, theirs.workId], peerA)).toEqual([theirs.workId]);
    expect(await readableEmployeeWorkIds(tenantA, [mine.workId, theirs.workId], randomUUID())).toEqual([]);

    const root = { entityType: "pe_deal" as const, entityId: dealId };
    const ownerGraph = await loadCompanyBrainProjection(ctxA, { root });
    const peerGraph = await loadCompanyBrainProjection(ctxPeer, { root });
    const hasWork = (graph: typeof ownerGraph, id: string) => graph.nodes.some(node => node.ref.type === "work" && node.ref.id === id);
    expect(hasWork(ownerGraph, mine.workId)).toBe(true);
    expect(hasWork(ownerGraph, theirs.workId)).toBe(false);
    expect(hasWork(peerGraph, theirs.workId)).toBe(true);
    expect(hasWork(peerGraph, mine.workId)).toBe(false);
    expect(JSON.stringify(ownerGraph)).not.toContain(peerSecret);
    expect(JSON.stringify(ownerGraph)).not.toContain(theirs.workId);
    expect(JSON.stringify(peerGraph)).not.toContain(ownerSecret);
    expect(JSON.stringify(peerGraph)).not.toContain(mine.workId);

    // Test S1 itself, not only the graph renderer. A raw canonical-history
    // belief claim contains workId in both value and exactSnapshotJson, and
    // must be excluded before S1 computes its integrity and dependency digests.
    const [ownerWorld, peerWorld] = await Promise.all([
      loadPrivateEquityWorldState(ctxA, root),
      loadPrivateEquityWorldState(ctxPeer, root),
    ]);
    expect(ownerWorld.workLinks.some(link => link.workId === mine.workId)).toBe(true);
    expect(ownerWorld.workLinks.some(link => link.workId === theirs.workId)).toBe(false);
    expect(peerWorld.workLinks.some(link => link.workId === theirs.workId)).toBe(true);
    expect(peerWorld.workLinks.some(link => link.workId === mine.workId)).toBe(false);
    expect(ownerWorld.beliefView?.claims.some(claim => claim.ownerRef.entityType === "work_entity_link")).toBe(true);
    expect(peerWorld.beliefView?.claims.some(claim => claim.ownerRef.entityType === "work_entity_link")).toBe(true);
    expect(JSON.stringify(ownerWorld.beliefView)).not.toContain(theirs.workId);
    expect(JSON.stringify(peerWorld.beliefView)).not.toContain(mine.workId);
    expect(ownerWorld.beliefView?.coverage.reasons).toContain("EMPLOYEE_PRIVATE_WORK_LINKS_OMITTED");
    expect(peerWorld.beliefView?.coverage.reasons).toContain("EMPLOYEE_PRIVATE_WORK_LINKS_OMITTED");
    expect(ownerWorld.beliefView?.contentDigest).not.toBe(peerWorld.beliefView?.contentDigest);
    // Raw Work remains canonical and unchanged. This is a read visibility
    // boundary, not a destructive migration or projection rewrite.
    expect(await workAggregate(tenantA, mine.workId)).toMatchObject({ work: { initialInstruction: ownerSecret } });
    expect(await workAggregate(tenantA, theirs.workId)).toMatchObject({ work: { initialInstruction: peerSecret } });
  });

  it("cannot traverse, resolve provenance/history, or inspect a foreign ref", async () => {
    const projection = await loadCompanyBrainProjection(ctxA, { root: { entityType: "pe_strategy", entityId: strategyA } });
    const foreignRef = { namespace: "private_equity", owner: "@finnor/private-equity", type: "pe_strategy", id: strategyB } as const;
    expect(companyBrainObject(projection, foreignRef)).toBeNull();
    expect(() => traverseCompanyBrain(projection, foreignRef)).toThrow(/authenticated root projection/);
    expect(() => companyBrainProvenance(projection, foreignRef)).toThrow(/authenticated root projection/);
    await expect(companyBrainHistory(ctxA, { root: projection.root, ref: foreignRef })).rejects.toMatchObject({ code: "PE_ENTITY_NOT_FOUND" });
    expect(() => resolvePeOperatingContext(projection, { root: projection.root, selectedObject: foreignRef, workId: null })).toThrow(/not related/);
  });
  it("excludes stale Work projections from continuation and persisted checkpoints", async () => {
    const { loadEmployeeConversationThread } = await import("@finnor/db");
    const { hydrateConversationMemory, compactEmployeeConversation, loadWorkInputConversation } =
      await import("../../packages/orchestration/src/conversation-memory");
    const { createEmployeeConversationThread, appendEmployeeConversationMessage } = await import("@finnor/db");
    const instruction = "Review the current evidence.";
    const { workId, workInputId, instructionId } = await receiveWork({ tenantId:tenantA,userId:ownerA,channel:"text",instruction });
    const { id:threadId } = await createEmployeeConversationThread({tenantId:tenantA,ownerEmployeeId:ownerA,title:"Review"});
    const base = {tenantId:tenantA,ownerEmployeeId:ownerA,threadId,channel:"text" as const,workId,workInputId};
    await appendEmployeeConversationMessage({...base,instructionId,role:"user",originalText:instruction,idempotencyKey:randomUUID()});
    await appendEmployeeConversationMessage({...base,role:"assistant",originalText:"Outcome recorded for Work "+workId,
      outcomeRefs:[{kind:"work",id:workId}],idempotencyKey:randomUUID()});
    const link = {ctx:ctxA.auth,workId,workInputId};
    const first = { documentId:randomUUID(),version:{id:randomUUID()} };
    const beforeBusiness = {schema:"operating-cut.v1",cutDigest:randomUUID(),first};
    const privateCut = {tenantId:tenantA,ownerEmployeeId:ownerA,threadId:threadId};
    const thread = (await loadEmployeeConversationThread({...privateCut,messageLimit:10}))!;
    const reply = thread.messages.at(-1)!;
    expect(reply.role).toBe("assistant");
    expect(reply.outcomeRefs.length).toBeGreaterThan(0);
    const resume = (await loadWorkInputConversation(link))!;
    const staleText = JSON.stringify(beforeBusiness);
    // A continuation is bound to a new employee input. A prior assistant
    // response can be recalled only as history, never as the new instruction.
    await expect(hydrateConversationMemory({tenantId:tenantA,input:reply,lexicalOnly:true,context:resume}))
      .rejects.toThrow("conversation_binding_invalid");
    const { message: followUp } = await appendEmployeeConversationMessage({
      ...privateCut, workId, role:"user", channel:"text", originalText:"What changed since that review?", idempotencyKey:randomUUID(),
    });
    const continued = () => hydrateConversationMemory({tenantId:tenantA,input:followUp,lexicalOnly:true,context:{
      ...resume,thread:{...thread.thread,summary:staleText},
      olderRelevantMessages:[{...reply,originalText:staleText,hydratedText:staleText}],
      zepFacts:[{fact:staleText,source:"prior"},{fact:"The earlier difference was $100.",source:"unverified"}],
    }});
    const checkPrivate = (body:string) => {
      for (const secret of [first.documentId,first.version.id,beforeBusiness.cutDigest,"invoiceUnitPrice","operating-cut.v1"])
        expect(body).not.toContain(secret);
    };
    const staleResume = await continued();
    checkPrivate(JSON.stringify(staleResume));
    expect(staleResume.zepFacts).toEqual([]);
    const compacted = await compactEmployeeConversation({...privateCut,throughSequence:reply.sequence},{
      provider:{name:"fixture-extract",contextWindowTokens:128000,async complete(request){
        checkPrivate(request.user);
        expect(request.user).not.toContain("Outcome recorded for Work");
        return JSON.stringify({items:[],narrative:"Reopen the Work to review current evidence."});
      }},
      reviewer:{name:"fixture-review",contextWindowTokens:128000,async complete(request){
        checkPrivate(request.user);
        return JSON.stringify({approved:true,issues:[]});
      }},
    });
    expect(compacted.status).toBe("published");
    const stored = await admin.query(`SELECT state::text AS body FROM finnor_os.employee_conversation_checkpoints
      WHERE tenant_id=$1 AND thread_id=$2 AND owner_employee_id=$3`,[tenantA,threadId,ownerA]);
    expect(stored.rowCount).toBe(1);
    checkPrivate(stored.rows[0].body);
    expect(stored.rows[0].body).not.toContain("Outcome recorded for Work");
    const reopened = await continued();
    expect(reopened.memory?.checkpoint?.throughSequence).toBe(reply.sequence);
    checkPrivate(JSON.stringify(reopened));
    expect(reopened.zepFacts).toEqual([]);
    try {
      await admin.query("UPDATE finnor_os.users SET status='suspended' WHERE tenant_id=$1 AND id=$2",[tenantA,ownerA]);
      await expect(loadWorkInputConversation(link)).rejects.toThrow("conversation_owner_not_active");
      await expect(continued()).rejects.toThrow("conversation_owner_not_active");
    } finally {
      await admin.query("UPDATE finnor_os.users SET status='active' WHERE tenant_id=$1 AND id=$2",[tenantA,ownerA]);
    }
  }, 60000);
});
