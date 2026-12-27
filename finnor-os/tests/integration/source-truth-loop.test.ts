import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  closePool,
  configureTenantVertical,
  externalRefObservations,
  externalRefs,
  integrationSyncCheckpoints,
  reconciliationCases,
  withTenant,
} from "@finnor/db";
import { materializeSourceRecord, SourceTruthError } from "@finnor/data-platform";
import type { CanonicalSourceRecord } from "@finnor/shared-types";
import { migrate } from "../../packages/db/migrate";

const SUPER_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const APP_URL = SUPER_URL.replace(/\/\/[^@]+@/, "//finnor_app:finnor_app@");
const available = await (async () => {
  const client = new pg.Client({ connectionString: SUPER_URL, connectionTimeoutMillis: 2_000 });
  try { await client.connect(); await client.end(); return true; } catch { return false; }
})();

const tenantA = randomUUID();
const tenantB = randomUUID();
const ownerA = randomUUID();
const ownerB = randomUUID();
const strategyA = randomUUID();
const strategyB = randomUUID();
const opportunityA = randomUUID();
const opportunityAlternative = randomUUID();
const opportunityOrdered = randomUUID();
const opportunityConflict = randomUUID();
const opportunityDeleted = randomUUID();
const opportunityColliding = randomUUID();
const opportunityB = randomUUID();
const targetA = randomUUID();
const targetAlternative = randomUUID();
const targetB = randomUUID();
const integrationA = randomUUID();
const integrationB = randomUUID();

function observation(externalId: string, overrides: Partial<CanonicalSourceRecord> = {}): CanonicalSourceRecord {
  return {
    tenantId: tenantA,
    integrationId: integrationA,
    provider: "p1_vdr",
    sourceScope: "pipeline",
    externalObjectType: "opportunity",
    externalId,
    canonicalEntity: "pe_opportunity",
    materialization: "observe_only",
    candidateCanonicalIds: [opportunityA],
    sourceSequence: "100",
    observedAt: "2026-08-24T12:00:00.000Z",
    identityKey: `opportunity:${externalId}`,
    data: { state: "qualified", sourceLabel: externalId },
    ownership: { default: "external", direction: "inbound" },
    provenance: { fixture: "active-pe-source-truth" },
    ...overrides,
  };
}

describe.skipIf(!available)("active PE Source Truth observe-only loop", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = SUPER_URL;
    await migrate(SUPER_URL);
    const admin = new pg.Client({ connectionString: SUPER_URL });
    await admin.connect();
    await admin.query("ALTER ROLE finnor_app LOGIN PASSWORD 'finnor_app'");
    await admin.query("SET app.test_vertical_mode = 'explicit'");
    await admin.query(
      `INSERT INTO finnor_os.tenants(id,client_key,name) VALUES
        ($1,$2,'Source Truth PE project A'),($3,$4,'Source Truth PE project B')`,
      [tenantA, `source-a-${tenantA}`, tenantB, `source-b-${tenantB}`],
    );
    await admin.query(
      `INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES
        ($1,$2,$3,'owner','active','Source Owner A'),
        ($4,$5,$6,'owner','active','Source Owner B')`,
      [ownerA, tenantA, `${ownerA}@test.invalid`, ownerB, tenantB, `${ownerB}@test.invalid`],
    );
    await admin.query(
      `INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES
        ($1,$4,'source-target-a','Source Target A','other'),
        ($2,$4,'source-target-alt','Source Target Alternative','other'),
        ($3,$5,'source-target-b','Source Target B','other')`,
      [targetA, targetAlternative, targetB, tenantA, tenantB],
    );
    await admin.end();

    process.env.DATABASE_URL = APP_URL;
    await closePool();
    await configureTenantVertical({
      tenantId: tenantA, verticalKey: "private_equity", expectedVersion: 0,
      createdBy: ownerA, sourceSystem: "integration:source-truth",
    });
    await configureTenantVertical({
      tenantId: tenantB, verticalKey: "private_equity", expectedVersion: 0,
      createdBy: ownerB, sourceSystem: "integration:source-truth",
    });

    const seeded = new pg.Client({ connectionString: SUPER_URL });
    await seeded.connect();
    await seeded.query("SET app.test_vertical_mode = 'explicit'");
    await seeded.query(
      `INSERT INTO finnor_os.pe_strategies(id,tenant_id,name,source_system,created_by) VALUES
        ($1,$2,'Source Strategy A','integration:source-truth',$3::text),
        ($4,$5,'Source Strategy B','integration:source-truth',$6::text)`,
      [strategyA, tenantA, ownerA, strategyB, tenantB, ownerB],
    );
    await seeded.query(
      `INSERT INTO finnor_os.pe_opportunities(
        id,tenant_id,strategy_id,target_organization_id,name,source_system,created_by
       ) VALUES
        ($1,$2,$3,$4,'Observed Opportunity A','integration:source-truth',$5::text),
        ($6,$2,$3,$7,'Observed Opportunity Alternative','integration:source-truth',$5::text),
        ($8,$9,$10,$11,'Observed Opportunity B','integration:source-truth',$12::text)`,
      [opportunityA, tenantA, strategyA, targetA, ownerA, opportunityAlternative, targetAlternative,
        opportunityB, tenantB, strategyB, targetB, ownerB],
    );
    await seeded.query(
      `INSERT INTO finnor_os.pe_opportunities(
        id,tenant_id,strategy_id,target_organization_id,name,source_system,created_by
       ) VALUES
        ($1,$4,$5,$6,'Ordered provider Opportunity','integration:source-truth',$7::text),
        ($2,$4,$5,$6,'Conflicting provider Opportunity','integration:source-truth',$7::text),
        ($3,$4,$5,$6,'Tombstoned provider Opportunity','integration:source-truth',$7::text),
        ($8,$4,$5,$6,'Local label collision','integration:source-truth',$7::text)`,
      [opportunityOrdered, opportunityConflict, opportunityDeleted, tenantA, strategyA, targetA, ownerA, opportunityColliding],
    );
    await seeded.query(
      `INSERT INTO finnor_os.tenant_integrations(id,tenant_id,capability,binding,mode) VALUES
        ($1,$2,'private_equity_source','p1_vdr','emulator'),
        ($3,$4,'private_equity_source','p1_vdr','emulator')`,
      [integrationA, tenantA, integrationB, tenantB],
    );
    await seeded.end();
  }, 120_000);

  afterAll(async () => {
    await closePool();
    process.env.DATABASE_URL = SUPER_URL;
  });

  it("records one mapped observation and an immutable duplicate without mutating canonical PE truth", async () => {
    const first = await withTenant(tenantA, (db) => materializeSourceRecord(db, observation("initial")), ownerA);
    const replay = await withTenant(tenantA, (db) => materializeSourceRecord(db, observation("initial")), ownerA);
    expect(first).toMatchObject({ status: "observed", canonicalEntityType: "pe_opportunity", canonicalEntityId: opportunityA });
    expect(replay).toMatchObject({ status: "duplicate", canonicalEntityId: opportunityA, sourceLinkId: first.sourceLinkId });
    const links = await withTenant(tenantA, (db) => db.select().from(externalRefs)
      .where(and(eq(externalRefs.tenantId, tenantA), eq(externalRefs.externalId, "initial"))), ownerA);
    const ledger = await withTenant(tenantA, (db) => db.select().from(externalRefObservations).where(and(
        eq(externalRefObservations.tenantId, tenantA),
        eq(externalRefObservations.externalId, "initial"),
      )), ownerA);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ mappingStatus: "mapped", syncStatus: "observed", internalId: opportunityA });
    expect(ledger.map((row) => row.materializationStatus)).toEqual(["observed", "duplicate"]);
    const canonical = await withTenant(tenantA, (db) => db.execute<{ name: string; state: string }>(sql`
      SELECT name,state FROM finnor_os.pe_opportunities WHERE id=${opportunityA}::uuid
    `), ownerA);
    expect(canonical.rows[0]).toEqual({ name: "Observed Opportunity A", state: "identified" });
  });

  it("accepts a strictly newer provider observation while leaving canonical state unchanged", async () => {
    const changed = await withTenant(tenantA, (db) => materializeSourceRecord(db, observation("initial", {
      sourceSequence: "200",
      observedAt: "2026-08-24T12:01:00.000Z",
      data: { state: "rejected", sourceLabel: "provider-only-update" },
    })), ownerA);
    expect(changed.status).toBe("observed");
    const [link] = await withTenant(tenantA, (db) => db.select().from(externalRefs)
      .where(and(eq(externalRefs.tenantId, tenantA), eq(externalRefs.externalId, "initial"))), ownerA);
    expect(link?.observedState).toEqual({ state: "rejected", sourceLabel: "provider-only-update" });
    const canonical = await withTenant(tenantA, (db) => db.execute<{ state: string }>(sql`
      SELECT state FROM finnor_os.pe_opportunities WHERE id=${opportunityA}::uuid
    `), ownerA);
    expect(canonical.rows[0]?.state).toBe("identified");
  });

  it("quarantines ambiguous deterministic candidates in existing reconciliation_cases", async () => {
    const result = await withTenant(tenantA, (db) => materializeSourceRecord(db, observation("ambiguous", {
      candidateCanonicalIds: [opportunityA, opportunityAlternative],
    })), ownerA);
    expect(result.status).toBe("ambiguous");
    const [link] = await withTenant(tenantA, (db) => db.select().from(externalRefs)
      .where(eq(externalRefs.id, result.sourceLinkId)), ownerA);
    const cases = await withTenant(tenantA, (db) => db.select().from(reconciliationCases).where(and(
        eq(reconciliationCases.tenantId, tenantA),
        eq(reconciliationCases.sourceLinkId, result.sourceLinkId),
      )), ownerA);
    expect(link).toMatchObject({ mappingStatus: "ambiguous", conflictState: "ambiguous", internalId: null });
    expect(cases).toEqual([expect.objectContaining({ caseType: "mapping_ambiguous", status: "open" })]);
  });

  it("rejects an older provider sequence without rolling the current projection backward", async () => {
    await withTenant(tenantA, (db) => materializeSourceRecord(db, observation("ordered", {
      sourceSequence: "500", candidateCanonicalIds: [opportunityOrdered],
      data: { state: "qualified", sourceLabel: "newest" },
    })), ownerA);
    const older = await withTenant(tenantA, (db) => materializeSourceRecord(db, observation("ordered", {
      sourceSequence: "499",
      candidateCanonicalIds: [opportunityOrdered],
      observedAt: "2026-08-24T12:02:00.000Z",
      data: { state: "screening", sourceLabel: "older" },
    })), ownerA);
    expect(older.status).toBe("out_of_order");
    const [link] = await withTenant(tenantA, (db) => db.select().from(externalRefs)
      .where(and(eq(externalRefs.tenantId, tenantA), eq(externalRefs.externalId, "ordered"))), ownerA);
    expect(link?.observedState).toEqual({ state: "qualified", sourceLabel: "newest" });
  });

  it("opens divergence at the same provider position instead of last-write-wins", async () => {
    await withTenant(tenantA, (db) => materializeSourceRecord(db, observation("conflict", {
      sourceSequence: "10", candidateCanonicalIds: [opportunityConflict], data: { state: "qualified" },
    })), ownerA);
    const conflict = await withTenant(tenantA, (db) => materializeSourceRecord(db, observation("conflict", {
      sourceSequence: "10", candidateCanonicalIds: [opportunityConflict], data: { state: "rejected" },
    })), ownerA);
    expect(conflict).toMatchObject({ status: "conflict", reason: "changed payload at the same provider position" });
    const [sourceCase] = await withTenant(tenantA, (db) => db.select().from(reconciliationCases).where(and(
      eq(reconciliationCases.tenantId, tenantA),
      eq(reconciliationCases.sourceLinkId, conflict.sourceLinkId),
    )), ownerA);
    expect(sourceCase).toMatchObject({ caseType: "external_drift", classification: "observe_only_divergent", status: "open" });
  });

  it("tombstones the provider projection while retaining canonical Opportunity truth", async () => {
    const created = await withTenant(tenantA, (db) => materializeSourceRecord(db, observation("deleted", {
      sourceSequence: "20", candidateCanonicalIds: [opportunityDeleted],
    })), ownerA);
    const deleted = await withTenant(tenantA, (db) => materializeSourceRecord(db, observation("deleted", {
      sourceSequence: "21",
      candidateCanonicalIds: [opportunityDeleted],
      observedAt: "2026-08-24T12:04:00.000Z",
      deleted: true,
      data: {},
    })), ownerA);
    expect(deleted).toMatchObject({ status: "tombstoned", canonicalEntityId: created.canonicalEntityId });
    const [link] = await withTenant(tenantA, (db) => db.select().from(externalRefs)
      .where(eq(externalRefs.id, deleted.sourceLinkId)), ownerA);
    expect(link).toMatchObject({ mappingStatus: "tombstoned", providerDeleted: true, syncStatus: "source_missing" });
    const canonical = await withTenant(tenantA, (db) => db.execute<{ count: number }>(sql`
      SELECT count(*)::int count FROM finnor_os.pe_opportunities WHERE id=${opportunityDeleted}::uuid
    `), ownerA);
    expect(canonical.rows[0]?.count).toBe(1);
  });

  it("fails closed on cross-tenant canonical candidates and checkpoint forgery", async () => {
    await expect(withTenant(tenantB, (db) => materializeSourceRecord(db, observation("forged", {
      tenantId: tenantB,
      integrationId: integrationB,
      candidateCanonicalIds: [opportunityA],
    })), ownerB)).rejects.toBeInstanceOf(SourceTruthError);
    await expect(withTenant(tenantB, (db) => db.insert(integrationSyncCheckpoints).values({
      tenantId: tenantB,
      integrationId: integrationA,
      sourceScope: "pipeline",
    }), ownerB)).rejects.toThrow();
    const foreign = await withTenant(tenantB, (db) => db.select().from(externalRefs)
      .where(eq(externalRefs.externalId, "forged")), ownerB);
    expect(foreign).toHaveLength(0);
    const localId = "SO-009/A";
    const other = await withTenant(tenantA, db => materializeSourceRecord(db, observation(localId, {
      candidateCanonicalIds:[opportunityColliding], data:{state:"distinct"},
    })),ownerA);
    const own = await withTenant(tenantB, (db) => materializeSourceRecord(db, observation(localId, {
      tenantId: tenantB,
      integrationId: integrationB,
      candidateCanonicalIds: [opportunityB],
    })), ownerB);
    expect(own).toMatchObject({ status: "observed", canonicalEntityId: opportunityB });
    expect(other).toMatchObject({status:"observed",canonicalEntityId:opportunityColliding});
    expect(own.sourceLinkId).not.toBe(other.sourceLinkId);
    for (const [tenant, owner, link] of [[tenantA,ownerA,other],[tenantB,ownerB,own]] as const) {
      const rows = await withTenant(tenant, db => db.select({ id:externalRefs.id }).from(externalRefs)
        .where(eq(externalRefs.externalId,localId)),owner);
      expect(rows).toEqual([{id:link.sourceLinkId}]);
    }
  });

  // Load the actual HTTP handlers during fixture setup. Cold compilation of
  // both route graphs must finish before measuring the signed replay.
  beforeAll(async () => {
    await Promise.all([
      import("../../apps/api/app/api/actions/route"),
      import("../../apps/api/app/api/works/[id]/route"),
      import("../../apps/api/app/api/threads/[id]/route"),
    ]);
  }, 90_000);

  it("replays signed operating evidence through a persisted invoice correction and revocation", async () => {
    const { browserHttpFixture } = await import("../../scripts/v2/browser-http-fixture.mjs");
    const { bindArtifact, createBlankArtifactBytes, ingestArtifact } = await import("@finnor/artifacts");
    const { OfficePackage, semanticHash } = await import("@finnor/ooxml");
    const { evaluateAuthorityTx } = await import("@finnor/authority");
    const { receiveWork, withTenantTransaction } = await import("@finnor/db");
    const { readWorkFinancialEvidence } = await import("../../packages/private-equity/src/document-financial-review");
    const { coverageForWork } = await import("../../packages/private-equity/src/capital-formation/commercial-records");
    const { generateKeyPairSync, sign } = await import("node:crypto");
    const admin = new pg.Client({ connectionString: SUPER_URL });
    await admin.connect();
    const role = randomUUID();
    const auth = { tenantId: tenantA, userId: ownerA, employeeId: ownerA, role: "owner" as const };
    const signed = await browserHttpFixture(admin, tenantA, ownerA, ownerA);
    try {
      await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Diligence')",
        [role, tenantA, randomUUID()]);
      await admin.query(`INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
        VALUES($1,$2,$3,'{"kind":"tenant"}')`, [tenantA, ownerA, role]);
      await admin.query(`INSERT INTO finnor_os.role_authority_grants
        (tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
        VALUES($1,$2,'*','*','allow','high',false)`, [tenantA, role]);
      const day = "2025-06-30";
      const metric = "operating.invoice-gap.v1";
      const business = "operating.business.v1";
      // The signed read uses the mounted API and a local synthetic identity issuer.
      // Each company has a separate Work, filing, custodian and register.
      type Row = [string,string,("count" | "currency")?,string?];
      type Parent = { documentId: string; version: { id: string } };
      async function setup(company: string) {
        const root = { entityType: "external_organization" as const, entityId: company };
        const basis = { ...root, periodStart: day + "T00:00:00.000Z", periodEnd: day + "T00:00:00.000Z",
          unit: "currency", currencyCode: "USD", frequency: "instant", calendar: "GREGORIAN",
          consolidation: "STANDALONE", instrument: "order-17/line-1", scale: "1", sign: "AS_RECORDED" } as const;
        const save = async (fields: Row[], parent?: Parent, hole = false, beforeCommit?: () => Promise<void>) => {
          const sheet = "xl/worksheets/sheet1.xml", main = "xl/workbook.xml";
          const blank = new OfficePackage(createBlankArtifactBytes("xlsx"));
          const header = "entityId metricKey value periodStart periodEnd currencyCode frequency unit calendar consolidation instrument scale sign";
          const data = [header.split(" "), ...fields.map(([name, value, unit = "currency", id = basis.instrument]) => [company, name, value, day, day,
            unit === "count" ? "NONE" : "USD", "instant", unit,
            "GREGORIAN", "STANDALONE", id, "1", "AS_RECORDED"])];
          const rows = data.map((values, i) => {
            const n = i + 1 + Number(hole && i > 2);
            return '<row r="' + n + '">' + values.map((v, j) => '<c r="' + String.fromCharCode(65+j) + n
              + '"' + (i && j === 2 ? '><v>' + v + '</v>' : ' t="inlineStr"><is><t>' + v + '</t></is>') + '</c>').join("") + '</row>';
          });
          const bytes = blank.patch(new Map([
            [main, Buffer.from(blank.text(main).replace('name="Sheet1"', 'name="Financials"'))],
            [sheet, Buffer.from(blank.text(sheet).replace('ref="A1"', 'ref="A1:M' + (rows.length + Number(hole)) + '"')
              .replace(/<sheetData>.*<\/sheetData>/, "<sheetData>" + rows.join("") + "</sheetData>"))],
          ]), [main, sheet]);
          const saved = await ingestArtifact(auth, { bytes, origin: "manual_upload", title: "Billing.xlsx",
            documentId: parent?.documentId, parentVersionId: parent?.version.id, expectedHead: parent?.version.id }, beforeCommit);
          const cell = saved.ir.nodes.find(n => n.id === "cell:1!C2")!;
          await bindArtifact(auth, saved.documentId, { versionId: saved.version.id, anchorId: cell.id, anchorHash: cell.hash,
            targetKind: "canonical_entity", targetId: company, targetEntityType: root.entityType });
          // Round up to the next DB millisecond so a JS Date never precedes the commit.
          const { rows: [stamp] } = await admin.query(`SELECT ceil(extract(epoch from clock_timestamp())*1000)::text AS ms`);
          return { ...saved, at: new Date(Number(stamp.ms)).toISOString(), occurrences:
            fields.map((_, i) => "xlsx:" + saved.version.id + ":" + (i + 2 + Number(hole && i >= 2)) + ":value") };
        };
        const filing = (price?: string, parent?: Parent, hole = false, competing?: string, beforeCommit?: () => Promise<void>) => {
          const fields: Row[] = [["contractUnitPrice", "12"], ["fulfilledUnits", "100","count"]];
          if (price) fields.push(["invoiceUnitPrice", price]);
          if (competing) fields.push(["invoiceUnitPrice", competing]);
          return save(fields, parent, hole, beforeCommit);
        };
        const order = await filing();
        const intake = await signed.request("actions", {
          instruction: "Identify conflicting financial figures across this company's documents. Show both values and their sources.",
          channel: "text", idempotencyKey: randomUUID(), activeContext: {
            version: 1, capturedAt: new Date().toISOString(), source: "text", selectedEntities: [], excludedEntities: [],
            businessRoot: root, surface: { id: "world", route: "/centropy", spatialState: "detail" }, filters: [],
          },
        });
        expect(intake.status).toBe(201);
        const evidenceWorkId: string = intake.body.workId;
        const { workId } = await receiveWork({ tenantId: tenantA, userId: ownerA, channel: "text", instruction: "Diligence register" });
        const { rows: [current] } = await admin.query("SELECT revision FROM finnor_os.authority_states WHERE tenant_id=$1", [tenantA]);
        const rightsRevision = Number(current.revision);
        // Fixture provisioning at the existing owner boundary. Retain the DB
        // guard, native authority decision and actual signature verifier.
        async function provision(kind: "custodian" | "register") {
          const { publicKey, privateKey } = generateKeyPairSync("ed25519");
          const keyId = randomUUID();
          await admin.query(`INSERT INTO finnor_os.commercial_signers
            (tenant_id,key_id,principal_id,work_id,evidence_work_id,entity_id,kind,owner_id,public_key,valid_from,valid_until)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour')`,
            [tenantA,keyId,ownerA,workId,evidenceWorkId,company,kind,randomUUID(),Buffer.from(publicKey.export({format:"jwk"}).x!, "base64url")]);
          let revision = 0;
          return { keyId, append: async (source: object) => {
            const statement = { schema:"commercial-financing.v1", keyId, tenantId:tenantA, principalId:ownerA, workId,
              evidenceWorkId, entityId:company, rightsRevision, revision:++revision, effectiveAt:Date.now(), expires:Date.now()+300_000,
              source: { kind, use:"diligence", ...source } };
            const envelope = { statement, signature:sign(null,Buffer.from(semanticHash(statement)),privateKey).toString("base64url") };
            await withTenantTransaction(tenantA, {userId:ownerA}, async (_, client) => {
              const decision = await evaluateAuthorityTx(auth, { operation:"durable_operation",
                capability:"private_equity:record_commercial_financing", risk:"high", workId:evidenceWorkId,
                resources:[{type:"work",id:workId},{type:"work",id:evidenceWorkId},{type:root.entityType,id:company}] }, client);
              expect(decision.outcome).toBe("allowed");
              await client.query(`INSERT INTO finnor_os.commercial_records
                (tenant_id,work_id,kind,key_id,revision,envelope,authority_decision_id) VALUES($1,$2,$3,$4,$5,$6,$7)`,
                [tenantA,workId,kind,keyId,revision,envelope,decision.id]);
            });
          }};
        }
        const custodian = await provision("custodian"), register = await provision("register");
        type Filing = typeof order;
        const certify = async (head: Filing, prior: Filing[] = [], complete = true, others: Filing[] = [],
          instrument: string = basis.instrument, history: {head:Filing;others:Filing[]}[] = []) => {
          const documents = [head,...others].map(f => ({ documentId:f.documentId, versionId:f.version.id, sha256:f.version.byte_sha256 }));
          await custodian.append({documents});
          const questions = [{metric,basis,complete,occurrences:head.occurrences},
            {metric:business,basis:{...basis,instrument},complete,occurrences:[head,...others].flatMap(f => f.occurrences)},
            {metric,basis:{...basis,currencyCode:"EUR"},complete,occurrences:head.occurrences},
            ...prior.flatMap(p => [metric,business].map(key => ({
              metric:key+"@"+p.at,basis,complete:true,occurrences:[...p.occurrences].reverse(),
            }))),
            ...history.map(h => ({metric:business+"@"+h.head.at,basis,complete:true,
              occurrences:[...h.others,h.head].flatMap(f => f.occurrences).reverse()}))];
          await register.append({ documents, questions, asOf:Date.now() });
        };
        const response = (key: string, currencyCode = "USD", instrument: string = basis.instrument) => signed.readResponse("works/"+evidenceWorkId,
          {view:"financial-evidence",metric:key,basis:JSON.stringify({...basis,currencyCode,instrument})});
        const read = async (key = metric) => {
          const r = await response(key);
          expect(r.status).toBe(200);
          expect(r.headers.get("cache-control")).toBe("private, no-store");
          return (await r.json()).evidence;
        };
        return { order, save, filing, certify, read, response, register, evidenceWorkId, basis, rightsRevision };
      }

      const a = await setup(targetA);
      const savedReview = async () => (await admin.query(`SELECT final_outcome FROM finnor_os.works
        WHERE tenant_id=$1 AND id=$2`, [tenantA,a.evidenceWorkId])).rows[0].final_outcome;
      const original = await savedReview();
      await a.certify(a.order);
      const early = await a.read();
      expect(early.operatingCut).toMatchObject({status:"UNKNOWN", amount:null,executable:false});
      const { dependencyDigest, reviewBindingDigest, currentDigest, reviewedDigest, reviewState, ...preimage } = early;
      expect(dependencyDigest).toBe(semanticHash(preimage));
      expect(reviewBindingDigest).toBe(semanticHash({ dependencyDigest, reviewedDigest, currentDigest, reviewState }));
      const missing = (await a.read(business)).operatingCut;
      expect(missing?.observations).toContainEqual(expect.objectContaining({
        decision:"billingDifference", missing:["invoiceUnitPrice"], owner:"billing",
      }));
      const first = await a.filing("11", a.order);
      await a.certify(first, [a.order]);
      const before = (await a.read()).operatingCut;
      expect(before).toMatchObject({status:"KNOWN",amount:{minor:"10000",currency:"USD",scale:2}});
      const unsupported = await a.response(metric, "EUR");
      expect(unsupported.status).toBe(200);
      expect((await unsupported.json()).evidence.operatingCut).toMatchObject({
        status:"PARTIAL",amount:null,facts:[],blocked:expect.arrayContaining(["UNSUPPORTED_LINE_BASIS"]),
      });
      const b = await setup(targetAlternative);
      const other = await b.filing("10", b.order);
      await b.certify(other);
      const control = (await b.read()).operatingCut;
      expect(control.amount.minor).toBe("20000");
      expect(control.scopeDigest).not.toBe(before.scopeDigest);
      type Cut = import("../../packages/shared-types/src/operating-cut-v1").OperatingCutV1;
      const result = (cut: Cut, key: string) => cut.results.find(r => r.decision === key)!;
      const readBusiness = async (company: typeof a, key = business): Promise<Cut> => (await company.read(key)).operatingCut;
      const beforeBusiness = await readBusiness(a);
      const otherBusiness = await readBusiness(b);
      expect(beforeBusiness.amount).toEqual(before.amount);
      expect(otherBusiness.amount).toEqual(control.amount);
      const { indexOperatingDependencies, recheckOperatingDependencies } =
        await import("../../packages/private-equity/src/operating-cut");
      // The only synthetic downstream inputs are the three sibling reference
      // IDs. Each pin, signed response, source event and revision is native.
      const dependents = (cut: Cut) => (["discovery","selection","assessment"] as const).map(kind => ({
        kind, id:randomUUID(), pin:cut.references.find(r => r.decision === "billingDifference")!,
      }));
      const affected = dependents(beforeBusiness), untouched = dependents(otherBusiness);
      const saved = JSON.stringify([...affected, ...untouched]);
      expect(beforeBusiness.references.every(p => p.sourceKeys.includes("document:"+first.documentId))).toBe(true);
      const restored: typeof affected = JSON.parse(saved);
      const index = indexOperatingDependencies(restored);
      // A caller changing its in-memory copy must not retarget the pinned set.
      restored[0]!.pin.sourceKeys.length = 0;
      restored[0]!.id = randomUUID();
      expect(index.get(beforeBusiness.bindingDigest+"/document:"+first.documentId)).toEqual(affected);
      const actor = {...auth,authorityRevision:a.rightsRevision};
      const revision = async () => (await admin.query(`SELECT revision::text FROM finnor_os.p4_source_revisions
        WHERE tenant_id=$1 AND key=$2`, [tenantA, "document:"+first.documentId])).rows[0].revision;
      expect(await revision()).toBe(before.sourceRevision);
      // The correction has a created_at before this read, but PostgreSQL has
      // not committed it. The real publication fence leaves its writer open.
      let during = "";
      const amended = await a.filing("11.80", first, false, undefined, async () => {
        const { rows: [barrier] } = await admin.query(`SELECT ceil(extract(epoch from clock_timestamp())*1000)::text AS ms`);
        during = new Date(Number(barrier.ms)).toISOString();
        expect((await a.read()).operatingCut.cutDigest).toBe(before.cutDigest);
      });
      const { rows: [visibility] } = await admin.query(`SELECT created_at <= $3::timestamptz AS recorded,
          pg_xact_commit_timestamp(xmin) > $3::timestamptz AS committed_later
        FROM finnor_os.document_versions WHERE tenant_id=$1 AND id=$2`, [tenantA,amended.version.id,during]);
      expect(visibility).toEqual({recorded:true,committed_later:true});
      const event = await admin.query(`SELECT payload FROM finnor_os.integration_events
        WHERE tenant_id=$1 AND resource_type='document' AND resource_id=$2 AND event_type='document.source_revision'
          AND source='artifact_custody' AND payload->>'previousVersionId'=$3`, [tenantA,first.documentId,first.version.id]);
      expect(event.rows.map(r => r.payload)).toEqual([{
        previousVersionId:first.version.id,versionId:amended.version.id,byteSha256:amended.version.byte_sha256,
      }]);
      // The last register still names the original. No stale positive answer.
      const stale = await a.response(metric);
      expect(stale.status).toBe(404);
      expect(await stale.json()).toEqual({error:"Work not found"});
      const oldQuestion = metric+"@"+first.at;
      await a.certify(amended, [a.order,first,{...first,at:during}]);
      const now = (await a.read()).operatingCut;
      expect(now).toMatchObject({status:"KNOWN",amount:{minor:"2000",currency:"USD",scale:2}});
      expect(now.scopeDigest).toBe(before.scopeDigest);
      expect(now.cutDigest).not.toBe(before.cutDigest);
      expect(now.sourceRevision).toBe(await revision());
      expect(BigInt(now.sourceRevision)).toBeGreaterThan(BigInt(before.sourceRevision));
      expect((await a.read()).operatingCut.cutDigest).toBe(now.cutDigest);
      // The unrelated direct metric still has the ordinary financial evidence shape.
      expect(await a.read("invoiceUnitPrice")).toMatchObject({
        status:"reported",facts:[{versionId:amended.version.id,value:"11.8"}],
      });
      expect(now.facts.find((f: {metric:string}) => f.metric==="invoiceUnitPrice")).toMatchObject({
        versionId:amended.version.id, supersedes:first.version.id,
      });
      expect((await a.read(metric+"@"+a.order.at)).operatingCut).toMatchObject({status:"UNKNOWN", amount:null});
      const concurrent = (await a.read(metric+"@"+during)).operatingCut;
      expect(concurrent).toMatchObject({cutDigest:before.cutDigest,amount:before.amount,knowledgeAt:during});
      const historical = (await a.read(oldQuestion)).operatingCut;
      expect(historical).toMatchObject({cutDigest:before.cutDigest,amount:before.amount,knowledgeAt:first.at});
      expect(historical.authorizationDigest).not.toBe(before.authorizationDigest);
      const unsigned = await a.response(metric+"@"+amended.at);
      expect(unsigned.status).toBe(404);
      expect(await unsigned.json()).toEqual({error:"Work not found"});
      expect((await b.read()).operatingCut.cutDigest).toBe(control.cutDigest);
      const change = await admin.query(`SELECT tenant_id AS "tenantId",source,event_type AS "eventType",
        jsonb_build_object('type',resource_type,'id',resource_id) AS resource,
        application_ref AS "applicationRef",trust_class AS "trustClass"
        FROM finnor_os.integration_events WHERE tenant_id=$1 AND source='artifact_custody'
          AND event_type='document.source_revision' AND resource_id=$2 AND payload->>'versionId'=$3`,
        [tenantA,first.documentId,amended.version.id]);
      expect(change.rowCount).toBe(1);
      const revisit = (state = index) => recheckOperatingDependencies({auth:actor}, a.evidenceWorkId,
        {metric:business,basis:a.basis,deadline:Date.now()+15_000},state,change.rows[0]);
      const impact = await revisit();
      expect(impact).toEqual({examined:3,affected:affected.map(({id,kind})=>({id,kind})),executable:false});
      expect(await revisit()).toEqual(impact);
      // Replay identical pins through the incumbent exhaustive filter and a
      // rebuilt reverse index. Include other companies and duplicate delivery.
      for (const size of [1,16,256]) {
        const pins = [...affected,...Array.from({length:size}, () => dependents(otherBusiness)).flat()];
        const target = "document:"+first.documentId;
        const then = performance.now();
        const scan = pins.filter(p => p.pin.bindingDigest === beforeBusiness.bindingDigest && p.pin.sourceKeys.includes(target));
        const afterScan = performance.now();
        const rebuilt = indexOperatingDependencies(pins);
        const built = performance.now();
        const bucket = rebuilt.get(beforeBusiness.bindingDigest+"/"+target);
        const lookedUp = performance.now();
        expect(bucket).toEqual(scan);
        const observed = await revisit(rebuilt);
        expect(observed).toEqual(impact);
        console.info("OPERATING_INVALIDATION",JSON.stringify({total:pins.length,examined:observed.examined,
          affected:observed.affected.length,scanMs:afterScan-then,buildMs:built-afterScan,lookupMs:lookedUp-built}));
      }
      await expect(recheckOperatingDependencies({auth:actor},a.evidenceWorkId,
        {metric:business,basis:a.basis,deadline:Date.now()+15_000},index,{...change.rows[0],tenantId:tenantB}))
        .rejects.toMatchObject({code:"PE_ENTITY_NOT_FOUND"});
      const correctedBusiness = await readBusiness(a);
      expect(correctedBusiness.amount).toEqual(now.amount);
      expect((await readBusiness(b)).references).toEqual(otherBusiness.references);
      expect((await readBusiness(a,business+"@"+first.at)).references).toEqual([]);
      const controller: Row[] = [
        ["signedAgreement","1","count"],["siteReady","1","count"],["powerReady","1","count"],
        ["equipmentReady","1","count"],["resourceReserved","1","count"],["customerReady","1","count"],
        ["activated","1","count"],["serviceTelemetry","1","count"],["customerAccepted","1","count"],
        ["serviceReceipt","150000"],["controllerPolicyApproved","1","count"],["bookedService","150000"],["ordinaryRevenue","50000"],
        ["incrementalCost","12000"],["comparisonAccepted","1","count"],
      ];
      const sales: Row[] = [["contractUnitPrice","12"],["orderedUnits","100","count"],["fulfilledUnits","100","count"],
        ["invoiceUnitPrice","11.80"],["offeredWindowEnd","5","count"],["invoiceCredit","20"],["collectedCash","1000"]];
      const supplier: Row[] = [["agreedRebateBps","250","count"],["eligiblePurchase","4000"],
        ["acceptedSupplierCredit","90"],["payableApplication","75"]];
      const supply = await a.save(supplier);
      const posted = await a.save([...sales,...controller,["postedCredit","0"]],amended);
      await a.certify(posted,[first],true,[supply]);
      const event9 = await readBusiness(a);
      expect(event9.sources).toHaveLength(2);
      expect(event9.sources.every(s => s.visibilityLagMs >= 0 && s.timeZone === "UTC")).toBe(true);
      expect(event9.binding).toMatchObject({workId:a.evidenceWorkId,entityId:targetA,principalId:ownerA,tenantId:tenantA});
      expect(result(event9,"serviceReadiness").status).toBe("KNOWN");
      expect(result(event9,"observedService").status).toBe("KNOWN");
      expect(result(event9,"windowAmendment").status).toBe("UNKNOWN");
      expect(result(event9,"receiptDifference").amount?.minor).toBe("0");
      expect(result(event9,"illustrativeContribution").amount?.minor).toBe("8800000");
      expect(result(event9,"openReceivable").amount?.minor).toBe("16000");
      expect(result(event9,"expectedRebate").amount?.minor).toBe("10000");
      expect(result(event9,"unacceptedRebate").amount?.minor).toBe("1000");
      expect(result(event9,"unappliedCredit").amount?.minor).toBe("1500");
      expect(event9.facts.some(f => f.metric === "acceptedWindowEnd")).toBe(false);
      const keepRebate = {kind:"assessment" as const,id:randomUUID(),
        pin:event9.references.find(r => r.decision === "expectedRebate")!};
      const revisitBoth = indexOperatingDependencies([keepRebate,...dependents(event9)]);
      const terms: Row[] = [...sales,["acceptedWindowEnd","5","count"],["acceptedAmendmentUnitPrice","12.25"]];
      const credited = await a.save([...terms,...controller,["postedCredit","20000"]],posted);
      await a.certify(credited,[first],true,[supply]);
      const event10 = await readBusiness(a);
      // All four pins name the same two-document population. This time the
      // billing terms changed, while the supplier evidence stayed identical.
      const refreshed = await revisit(revisitBoth);
      expect(refreshed.examined).toBe(4);
      expect(refreshed.affected).toHaveLength(3);
      expect(refreshed.affected.some(r => r.id === keepRebate.id)).toBe(false);
      expect(event10.amount?.minor).toBe("4500");
      expect(result(event10,"windowAmendment").status).toBe("KNOWN");
      expect(result(event10,"receiptDifference").amount?.minor).toBe("-2000000");
      expect(result(event10,"illustrativeContribution").amount?.minor).toBe("6800000");
      expect(result(event10,"netPosting").amount?.minor).toBe("13000000");
      const challenged: Row[] = controller.map(row => row[0] === "comparisonAccepted" ? ["comparisonAccepted","0","count"] : row);
      const withdrawn = await a.save([...terms,...challenged,["postedCredit","20000"]],credited);
      await a.certify(withdrawn,[first],true,[supply],a.basis.instrument,[{head:credited,others:[supply]}]);
      const event11 = await readBusiness(a);
      expect(result(event11,"illustrativeContribution")).toMatchObject({amount:null,status:"HELD"});
      expect(result(event11,"netPosting").amount?.minor).toBe("13000000");
      const replay10 = await readBusiness(a,business+"@"+credited.at);
      expect(replay10.cutDigest).toBe(event10.cutDigest);
      expect(result(replay10,"illustrativeContribution").amount?.minor).toBe("6800000");
      // Neither a matching document list nor a matching amount repairs a
      // missing source segment. A new complete signed population is required.
      await a.certify(withdrawn,[first],false,[supply]);
      expect((await readBusiness(a)).results.every(r => r.amount === null)).toBe(true);
      // Simulate a failed correction after the owner's writes, before commit.
      // Both the unresolved question and its source head must survive.
      const pendingRevision = await revision();
      await expect(a.save([...terms,["postedCredit","5000"]],withdrawn,false,async () => {
        throw new Error("correction_interrupted");
      })).rejects.toThrow("correction_interrupted");
      expect(await revision()).toBe(pendingRevision);
      const pending = await readBusiness(a);
      expect(pending.observations.some(o => o.reason === "COVERAGE")).toBe(true);
      expect(pending.references).toEqual([]);
      const competing = await a.save([...terms,["acceptedAmendmentUnitPrice","13"]],withdrawn);
      await a.certify(competing,[first],true,[supply]);
      const termsDispute = await readBusiness(a);
      expect(termsDispute.disputes).toContain("acceptedAmendmentUnitPrice");
      expect(result(termsDispute,"billingDifference").amount).toBeNull();
      expect(result(termsDispute,"grossInvoice").amount?.minor).toBe("118000");
      expect(result(termsDispute,"expectedRebate").dependencyDigest).toBe(result(event9,"expectedRebate").dependencyDigest);
      const contested = await a.filing("11.80", competing, false, "11.25");
      await a.certify(contested, [first], true, [supply]);
      const dispute = (await a.read()).operatingCut;
      expect(dispute).toMatchObject({status:"DISPUTED",amount:null,disputes:["invoiceUnitPrice"]});
      expect(dispute.facts.filter((f: {metric:string}) => f.metric==="invoiceUnitPrice")
        .map((f: {quantity:string}) => f.quantity).sort()).toEqual(["1125","1180"]);
      const incomplete = await a.filing("11.80", contested, true);
      await a.certify(incomplete, [first], true, [supply]);
      const partial = (await a.read()).operatingCut;
      expect(partial).toMatchObject({status:"PARTIAL",amount:null,facts:[],coverage:{complete:false,missing:[]}});
      expect(partial.blocked).toContain("RANGE_INCOMPLETE");
      expect(partial.sources.find((s: {documentId:string}) => s.documentId===first.documentId).range.missing).toEqual([{first:4,last:4}]);
      expect((await a.read(oldQuestion)).operatingCut.cutDigest).toBe(before.cutDigest);

      // Revoke *between* the two real owner lookups. Keep the signed historical
      // question intact so its absence cannot masquerade as a rights denial.
      const owners = coverageForWork(actor);
      let revoked = false;
      await expect(readWorkFinancialEvidence({auth:actor}, a.evidenceWorkId,
        {metric:oldQuestion,basis:a.basis,deadline:Date.now()+15_000}, {
          ...owners, async enumerate(scope) {
            const answer = await owners.enumerate(scope);
            if (answer && !revoked) {
              await admin.query("INSERT INTO finnor_os.commercial_revocations(tenant_id,key_id) VALUES($1,$2)",
                [tenantA,a.register.keyId]);
              revoked = true;
            }
            return answer;
          },
        })).rejects.toMatchObject({code:"PE_ENTITY_NOT_FOUND"});
      expect(revoked).toBe(true);
      await expect(revisit()).rejects.toMatchObject({code:"PE_ENTITY_NOT_FOUND"});
      const deniedBusiness = await a.response(business);
      expect(deniedBusiness.status).toBe(404);
      expect(await deniedBusiness.json()).toEqual({error:"Work not found"});
      const denied = await a.response(oldQuestion);
      expect(denied.status).toBe(404);
      expect(await denied.json()).toEqual({error:"Work not found"});
      const unchanged = (await b.read()).operatingCut;
      expect(unchanged.cutDigest).toBe(control.cutDigest);
      expect(unchanged.amount).toEqual(control.amount);
      expect(await savedReview()).toEqual(original);
      // Re-onboard the second company without a new parser or crosswalk.
      // Stable local posting IDs distinguish repeats, reversals and equal amounts.
      const local = "EUROPE:SO-009/A";
      let parent: Parent = other;
      for (const n of [1,16,128]) {
        const fields: Row[] = [
          ["unit_price_agreed","17.25","currency",local],["qty_delivered","7","count",local],
          ["unit_price_billed","16.5","currency",local],["supplier_bps","250","count",local],
          ["cash_applied","100","currency",local+"#rcpt.1"],["credit_note","4.5","currency",local+"#cn-1"],
          ["credit_note","-0.50","currency",local+"#void-1"],["credit_accepted","8","currency",local],
          ["ap_applied","7.50","currency",local],["eligible_spend","4","currency",local+"#p-0"],
          ...Array.from({length:n},(_,i): Row => ["eligible_spend","4","currency",local+"#p-"+i]),
        ];
        const next = await b.save(fields,parent);
        await b.certify(next,[],true,[],local);
        let digest: string | undefined;
        for (const pass of ["first","repeat"]) {
          console.info("OPERATING_SCALE",JSON.stringify({rows:fields.length,origins:n,pass}));
          const answer = await b.response(business,"USD",local);
          expect(answer.status).toBe(200);
          const cut: Cut = (await answer.json()).evidence.operatingCut;
          expect(cut.amount?.minor).toBe("525");
          const purchases = cut.reconciliation.find(r => r.metric === "eligiblePurchase")!;
          expect(purchases.originCount).toBe(n);
          expect(purchases.occurrences).toHaveLength(n+1);
          expect(purchases.amount?.minor).toBe(String(n*400));
          expect(result(cut,"expectedRebate").amount?.minor).toBe(String(n*10));
          expect(result(cut,"unappliedCredit").amount?.minor).toBe("50");
          expect(result(cut,"openReceivable").amount?.minor).toBe("1150");
          if (digest) expect(cut.cutDigest).toBe(digest);
          digest = cut.cutDigest;
        }
        parent = next;
      }
      const { rows:[binding] } = await admin.query(`SELECT thread_id, work_input_id FROM finnor_os.employee_conversation_messages
        WHERE tenant_id=$1 AND work_id=$2 AND owner_employee_id=$3 AND role='user'`, [tenantA,a.evidenceWorkId,ownerA]);
      const checkPrivate = (body:string) => {
        for (const secret of [first.documentId,first.version.id,beforeBusiness.cutDigest,"invoiceUnitPrice","operating-cut.v1"])
          expect(body).not.toContain(secret);
      };
      const threadRead = () => signed.readResponse("threads/"+binding.thread_id,{});
      const reopenedThread = await threadRead();
      expect(reopenedThread.status).toBe(200);
      checkPrivate(await reopenedThread.text());
      const citation = () => signed.readResponse("documents/"+first.documentId,
        {versionId:first.version.id,view:"version-access"});
      // A register withdrawal removes the derived question. The document has
      // its own grant. A user suspension must also close Work and the deep link.
      expect((await citation()).status).toBe(200);
      const deniedStatuses: number[] = [];
      try {
        await admin.query("UPDATE finnor_os.users SET status='suspended' WHERE tenant_id=$1 AND id=$2",[tenantA,ownerA]);
        for (const r of [await threadRead(),await a.response(oldQuestion),await signed.readResponse("works/"+a.evidenceWorkId,{}),await citation()]) {
          expect([401,403,404]).toContain(r.status);
          const body = await r.text();
          for (const secret of [first.documentId,first.version.id,before.cutDigest,"invoiceUnitPrice","operatingCut"])
            expect(body).not.toContain(secret);
          deniedStatuses.push(r.status);
        }
      } finally {
        await admin.query("UPDATE finnor_os.users SET status='active' WHERE tenant_id=$1 AND id=$2",[tenantA,ownerA]);
      }
      const audit = (cut:Cut) => ({
        digest:cut.cutDigest, sources:cut.sources.length, facts:cut.facts.length,
        results:Object.fromEntries(cut.results.map(r => [r.decision,r.amount ?? r.status])),
      });
      console.info("OPERATING_DECISIONS",JSON.stringify({
        event9:audit(event9), event10:audit(event10), event11:audit(event11), replay10:audit(replay10),
        missingInvoice:missing.observations.find((o:Cut["observations"][number]) => o.decision==="billingDifference"),
        amendmentDispute:audit(termsDispute), rolledBack:pending.blocked,
        correction:impact.affected.map(r => r.kind), unaffectedSupply:!refreshed.affected.some(r => r.id === keepRebate.id),
      }));
      const project = (c: import("../../packages/shared-types/src/operating-cut-v1").OperatingCutV1) => ({
        scopeDigest:c.scopeDigest,cutDigest:c.cutDigest,sourceRevision:c.sourceRevision,
        status:c.status,amount:c.amount,knowledgeAt:c.knowledgeAt,
      });
      console.info("OPERATING_EVIDENCE", JSON.stringify({
        effective:day,initial:project(early.operatingCut),before:project(before),corrected:project(now),replay:project(historical),
        visibility,during:project(concurrent),control:project(control),unchanged:project(unchanged),
        events:event.rowCount,stale:stale.status,suspended:deniedStatuses,
        unsigned:unsigned.status,competing:dispute.status,hole:partial.blocked,revokedInFlight:revoked,denied:denied.status,
      }));
    } finally {
      await signed.close();
      await admin.query("UPDATE finnor_os.employee_role_assignments SET active=false WHERE tenant_id=$1 AND role_id=$2",[tenantA,role]);
      await admin.end();
    }
  }, 90_000);
});
