import { generateKeyPairSync, randomInt, randomUUID, sign } from "node:crypto";
import type pg from "pg";
import { expect, vi } from "vitest";
import { bindArtifact, createBlankArtifactBytes, ingestArtifact } from "@finnor/artifacts";
import { OfficePackage, semanticHash } from "@finnor/ooxml";
import type { browserHttpFixture } from "../../scripts/v2/browser-http-fixture.mjs";
import type { readCommercialReview } from "../../packages/orchestration/src/commercial-review";

type Signed = Awaited<ReturnType<typeof browserHttpFixture>>;
type Active = NonNullable<Awaited<ReturnType<typeof readCommercialReview>>>;

export async function exerciseCommercialFinancing(admin: pg.Client, signed: Signed, active: Active,
    foreignTenant: string, foreignActor: string, partialCustody: boolean, fund: { entityId:string; entityType:string }) {
  const { tenantId, employeeId: principalId, workId, authorityRevision: rightsRevision } = active;
  const actor = { tenantId, userId: principalId, role: "owner" as const, correlationId: randomUUID() };
  const company = randomUUID();
  await admin.query(`INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind)
    VALUES($1,$2,$3,'Synthetic financing target','other')`, [company, tenantId, randomUUID()]);
  const root = { entityType: "external_organization", entityId: company } as const;
  const path = "works/" + workId;
  const steps: unknown[] = [];
  const reopen = async () => {
    const r = await signed.readResponse(path, { view: "commercial-review" });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toMatchObject({ workId, remaining: active.remaining, deadlineAt: active.deadlineAt,
      authorityGranted: false, priorVoteAppliesToProposal: false });
    if (body.financing) {
      const { mandateDigest, revision, cut, recommendation, dispositions, latestExclusive, result, winningFact,
        terms, startBy, missing, authorityGranted, assumptions } = body.financing;
      steps.push({ mandateDigest, revision, cut, recommendation, dispositions, latestExclusive, winningFact,
        terms, startBy, missing, authorityGranted, assumptions, result,
        bindings: body.financing.evidence.map(({ field, reviewBindingDigest }: { field: string; reviewBindingDigest: string }) =>
          ({ field, reviewBindingDigest })) });
    }
    return body.financing;
  };
  const verifyDelivery = async (recommendation: "pursue" | "negotiate", seller: "binding" | "withdrawn") => {
    const expected = { workId, workInputId:active.workInputId, decisionId:active.decisionDigest, recommendation,
      authorityGranted:false, priorVoteApplies:false, permittedAction:"internal-review-only",
      dispositions:expect.arrayContaining([expect.objectContaining({ kind:"seller", status:seller })]) };
    const desk = await signed.readResponse(path, {view:"desk",history:"decision"});
    expect(desk.status).toBe(200);
    const brief = (await desk.json()).work.review;
    expect(brief?.commercial?.financing).toMatchObject(expected);
    expect(brief.commercial.financing).not.toHaveProperty("terms");
    const canvas = await signed.request("company-brain/canvas-cut",{root:fund,workId,icCaseId:null,icAsOf:false});
    expect(canvas.status).toBe(200);
    const view = canvas.body.sources?.work?.canvasChoices?.financing;
    expect(view, JSON.stringify({missing:canvas.body.manifest?.unavailable,graph:!!canvas.body.sources?.projection,
      work:!!canvas.body.sources?.work, complete:canvas.body.sources?.work?.read?.complete, docs:canvas.body.manifest?.versions?.projection?.documents?.length,
      active:canvas.body.sources?.work?.work?.activeContext})).toMatchObject(expected);
    expect(view.cut).toBe(brief.commercial.financing.cut);
  };
  expect(await reopen()).toBeNull();

  const metrics = ["grossDebt","nettedCash","baseEbitda","supportedAdditions","eligibleCharges"];
  const amounts = ["450000000","30000000","70000000","26300000","34300000"];
  const date = "2025-12-31";
  const basis = { ...root, periodStart: date + "T00:00:00.000Z", periodEnd: date + "T00:00:00.000Z",
    currencyCode: "USD", frequency: "instant", unit: "currency", calendar: "GREGORIAN",
    consolidation: "STANDALONE", instrument: "acquisition", scale: "1", sign: "AS_RECORDED" };
  const basisFor = (metric: string) => metric === "grossDebt" || metric === "nettedCash" ? basis
    : { ...basis, frequency: "annual", periodStart: "2025-01-01T00:00:00.000Z" };
  const rows = [
    "entityId metricKey value periodStart periodEnd currencyCode frequency unit calendar consolidation instrument scale sign".split(" "),
    ...metrics.map((m,i) => [company,m,amounts[i],basisFor(m).periodStart.slice(0,10),date,"USD",basisFor(m).frequency,"currency","GREGORIAN","STANDALONE","acquisition","1","AS_RECORDED"]),
  ].map((values,i) => '<row r="' + (i+1) + '">' + values.map((v,j) => '<c r="' + String.fromCharCode(65+j) + (i+1)
    + '"' + (i && j===2 ? '><v>' + v + '</v>' : ' t="inlineStr"><is><t>' + v + '</t></is>') + '</c>').join("") + '</row>');
  const book = new OfficePackage(createBlankArtifactBytes("xlsx"));
  const main = "xl/workbook.xml", sheet = "xl/worksheets/sheet1.xml";
  const bytes = book.patch(new Map([
    [main, Buffer.from(book.text(main).replace('name="Sheet1"', 'name="Financials"'))],
    [sheet, Buffer.from(book.text(sheet).replace('ref="A1"', 'ref="A1:M6"').replace(/<sheetData>.*<\/sheetData>/,
      "<sheetData>" + rows.join("") + "</sheetData>"))],
  ]), [main,sheet]);
  const source = await ingestArtifact(actor, { bytes, origin: "manual_upload", title: "Financing.xlsx" });
  const anchor = source.ir.nodes.find(n => n.id === "cell:1!C2")!;
  await bindArtifact(actor, source.documentId, { versionId: source.version.id, anchorId: anchor.id, anchorHash: anchor.hash,
    targetKind: "canonical_entity", targetId: company, targetEntityType: root.entityType });
  let second;
  if (partialCustody) {
    const copy = new OfficePackage(bytes);
    second = await ingestArtifact(actor, { origin: "manual_upload", title: "Supplement.xlsx",
      bytes: copy.patch(new Map([[sheet, Buffer.from(copy.text(sheet).replace(amounts[0]!, "455000000"))]]), [sheet]) });
    const cell = second.ir.nodes.find(n => n.id === "cell:1!C2")!;
    await bindArtifact(actor, second.documentId, { versionId: second.version.id, anchorId: cell.id, anchorHash: cell.hash,
      targetKind: "canonical_entity", targetId: company, targetEntityType: root.entityType });
  }
  const intake = await signed.request("actions", {
    instruction: "Identify conflicting financial figures across this company's documents. Show both values and their sources.",
    channel: "text", idempotencyKey: randomUUID(), activeContext: {
      version: 1, capturedAt: new Date().toISOString(), source: "text", selectedEntities: [], excludedEntities: [],
      businessRoot: root, surface: { id: "world", route: "/centropy", spatialState: "detail" }, filters: [],
    },
  });
  expect(intake.status, JSON.stringify(intake.body)).toBe(201);
  const evidenceWorkId: string = intake.body.workId;
  expect(evidenceWorkId).not.toBe(workId);
  const evidencePath = "works/" + evidenceWorkId;
  const evidence = async () => {
    const r = await signed.readResponse(evidencePath, { view: "financial-evidence", metric: "grossDebt", basis: JSON.stringify(basis) });
    expect(r.status).toBe(200);
    return (await r.json()).evidence;
  };
  expect(await evidence()).toMatchObject({ authenticated: false, boundary: { complete: false }, reviewState: "as_reviewed" });

  const provision = async (kind: string, foreign = false) => {
    const keyId = randomUUID(), owner = randomUUID();
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const x = publicKey.export({ format: "jwk" }).x!;
    const a = foreign ? randomUUID() : workId, b = foreign ? randomUUID() : evidenceWorkId, organization = foreign ? randomUUID() : company;
    if (foreign) {
      await admin.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,'Other','other')",
        [organization, foreignTenant, randomUUID()]);
      await admin.query(`INSERT INTO finnor_os.works(id,tenant_id,initial_channel,initial_instruction,created_by)
        VALUES($1,$3,'text','Foreign Work',$4),($2,$3,'text','Foreign evidence',$4)`, [a,b,foreignTenant,foreignActor]);
    }
    await admin.query(`INSERT INTO finnor_os.commercial_signers
      (tenant_id,key_id,principal_id,work_id,evidence_work_id,entity_id,kind,owner_id,public_key,valid_from,valid_until)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour')`,
      [foreign ? foreignTenant : tenantId,keyId,foreign ? foreignActor : principalId,a,b,organization,kind,owner,Buffer.from(x,"base64url")]);
    return { keyId, privateKey };
  };
  const custodian = await provision("custodian"), register = await provision("register"), issuer = await provision("mandate");
  const seller = await provision("seller"), lender = await provision("lender"), other = await provision("seller",true);
  const expires = Date.now() + 300_000;
  const seal = (key: typeof issuer, revision: number, source: object) => {
    const statement = { schema:"commercial-financing.v1", keyId: key.keyId, tenantId, principalId, workId,
      evidenceWorkId, entityId: company, rightsRevision, revision, effectiveAt: Date.now(), expires, source };
    return { statement, signature: sign(null, Buffer.from(semanticHash(statement)), key.privateKey).toString("base64url") };
  };
  const documents = [{ documentId: source.documentId, versionId: source.version.id, sha256: source.version.byte_sha256 }];
  const post = async (target: string, envelope: ReturnType<typeof seal>, status = 200) => {
    const r = await signed.request(target, envelope);
    expect(r.status, JSON.stringify([envelope.statement.source,r.body])).toBe(status);
    return r.body;
  };
  const authentication = seal(custodian, 1, { kind:"custodian", use:"diligence", documents });
  expect((await signed.request(evidencePath, authentication, "anonymous")).status).toBe(401);
  expect((await signed.request(evidencePath, authentication, "other")).status).toBe(404);
  await post(evidencePath, { ...authentication, statement:{...authentication.statement, expires:expires+1} }, 404);
  await post(evidencePath, authentication);
  if (second) {
    const denied = await evidence();
    const all = [...documents, {documentId:second.documentId, versionId:second.version.id, sha256:second.version.byte_sha256}];
    expect(denied.boundary.sources).toHaveLength(2);
    expect(denied.boundary.sources).toEqual(expect.arrayContaining(all));
    expect(denied).toMatchObject({ authenticated:false, authentication:null, status:"disputed",
      singleOccurrence:"refuted", boundary:{complete:false}, executable:false });
    const corrected = seal(custodian, 2, {kind:"custodian", use:"diligence", documents:all});
    await post(evidencePath, corrected);
    expect(await evidence()).toMatchObject({authenticated:true, boundary:{complete:false},status:"disputed",executable:false});
    expect(await reopen()).toBeNull();
    return {workId,evidenceWorkId, claimed:documents.length, actual:all.length, authenticated:denied.authenticated,
      custody:semanticHash(authentication.statement), corrected:semanticHash(corrected.statement), status:denied.status};
  }
  expect(await evidence()).toMatchObject({ authenticated:true, boundary:{ complete:false } });
  const questions = metrics.map((metric,i) => ({ metric, basis:basisFor(metric), complete:true, occurrences:["xlsx:"+source.version.id+":"+(i+2)+":value"] }));
  const enumeration = seal(register,1,{ kind:"register", use:"diligence", documents, asOf:Date.now(), questions });
  await post(evidencePath, enumeration);
  const cut = await evidence();
  expect(cut).toMatchObject({ authenticated:true, boundary:{complete:true}, singleOccurrence:"supported", facts:[{value:amounts[0]}] });
  const terms = { addBackCapBps:3000, lender:{leverageBps:42500, coverageBps:27500}, committee:{leverageBps:42000,coverageBps:28000},
    fundCash:"34000000", protectedCash:"15000000", priorOutflow:"5000000", otherwiseDue:"2500000", cashRepayment:"0",
    freshEquity:"11500000", concession:"4100000", debtFundedFees:"0", priceStep:"100000" };
  const mandate = { tenantId, principalId, workId, workInputId:active.workInputId, decisionId:active.decisionDigest,
    rightsRevision, evidenceWorkId, entityId:company, currency:"USD", constraintsRef:randomUUID(), expires,
    originalDeadline:Date.parse(active.deadlineAt), optionDeadline:Date.parse(active.latestExclusive),
    packMinutes:0, voteMinutes:0, handoffMinutes:0, sellerMinutes:0, lenderMinutes:0, sharedPartner:true, terms,
    displaced:{unit:randomUUID(),net:"200000"}, economics:{netAfterCosts:"380000",downsideWithinMandate:true,ref:randomUUID()} };
  const issue = (revision:number, changes:Partial<typeof terms>, economics = mandate.economics, cash = basis) => seal(issuer,revision,{
    kind:"mandate", mandate:{...mandate, optionDeadline:mandate.optionDeadline - (revision > 1 ? 1000 : 0),
      terms:{...terms,...changes},economics}, reviewedDigest:cut.reviewedDigest,
    bases:Object.fromEntries(metrics.map(metric=>[metric,metric === "nettedCash" ? cash : basisFor(metric)])),
  });
  const stale = "2019-12-31T00:00:00.000Z";
  for (const cash of [{...basis, periodStart:stale, periodEnd:stale}, {...basis, consolidation:"CONSOLIDATED"}]) {
    const denied = await post(path, issue(1,{},mandate.economics,cash), 422);
    expect(denied).toMatchObject({ evidenceGap: { metric:"nettedCash" } });
    expect(denied).not.toHaveProperty("recommendation");
  }
  const initial = issue(1,{concession:"0"});
  const receipt = await post(path,initial);
  expect(receipt.link.mandate.evidenceWorkId).toBe(evidenceWorkId);
  expect(Object.keys(receipt.link.pins).sort()).toEqual([...metrics].sort());
  expect(await reopen()).toMatchObject({recommendation:"restructure",latestExclusive:mandate.optionDeadline,
    result:{committee:{debtRoom:"-4040000"}}});
  const improved = issue(2,{});
  await Promise.all([post(path,improved),post(path,improved)]);
  const proposed = await reopen();
  expect(proposed).toMatchObject({recommendation:"negotiate",missing:expect.arrayContaining(["seller-concession","eligible-lender-terms"])});
  const bind = (kind:string, disposition="binding", target=proposed) =>
    ({kind, disposition, cut:target.cut, mandateRevision:target.revision, ref:randomUUID()});
  await post(path,seal(other,1,bind("seller")),404);
  await post(path,seal(seller,1,{...bind("seller"),cut:"sha256:"+"0".repeat(64)}),404);
  await post(path,seal(seller,1,bind("seller")));
  await post(path,seal(lender,1,bind("lender")));
  const meterReview = async () => {
    const pg = (await import("pg")).default;
    const parser = await import("../../packages/private-equity/src/evidence-execution/documents-parser");
    const queries = vi.spyOn(pg.Client.prototype, "query");
    const parses = vi.spyOn(parser, "parseRegisteredFinancialDocument");
    const start = performance.now();
    try {
      const answer = await reopen();
      const measurements = { ms: Math.round(performance.now() - start), calls: queries.mock.calls.length,
        begins: queries.mock.calls.filter(([q]) => /^BEGIN\b/i.test(typeof q === "string" ? q : (q as {text?:string})?.text ?? "")).length,
        parses: parses.mock.calls.length };
      expect(measurements.parses).toBe(1);
      console.info("SIGNED_FINANCING_MEASUREMENT", JSON.stringify(measurements));
      return answer;
    } finally {
      parses.mockRestore();
      queries.mockRestore();
    }
  };
  const positive = await meterReview();
  expect(positive).toMatchObject({recommendation:"pursue",result:{committee:{debtRoom:"60000",coverageRoom:"260000"},remaining:"0"},
    latestExclusive:mandate.optionDeadline-1000, authorityGranted:false,priorVoteApplies:false,
    missing:["funding-reservation","fresh-vote","destination-acceptance"]});
  await verifyDelivery("pursue", "binding");
  await post(path,seal(seller,2,bind("seller","withdrawn")));
  expect(await reopen()).toMatchObject({recommendation:"negotiate",terms:{seller:null}});
  await verifyDelivery("negotiate", "withdrawn");
  await post(path,initial,404);
  await post(path,issue(3,{otherwiseDue:"0"}),404);
  await post(path,issue(3,{debtFundedFees:"100000"}));
  expect(await reopen()).toMatchObject({recommendation:"restructure",result:{committee:{debtRoom:"-40000"},lender:{leveragePass:true}},
    terms:{seller:null,lender:null}, assumptions:{priorOutflow:"5000000",otherwiseDue:"2500000"}});
  const equity = randomInt(9600000,10200000), concession = randomInt(61,68)*100000;
  await post(path,issue(4,{freshEquity:String(equity),concession:String(concession),cashRepayment:String(randomInt(1,30000000))}));
  const neighbor = await reopen();
  expect(neighbor).toMatchObject({recommendation:"negotiate",result:{
    committee:{debtRoom:String(equity+concession-15540000)},remaining:String(11500000-equity)}});
  await post(path,seal(lender,2,bind("lender","binding",neighbor)));
  await post(path,seal(seller,3,bind("seller","binding",neighbor)));
  expect(await reopen()).toMatchObject({recommendation:"pursue",result:{remaining:String(11500000-equity)}});
  const revocation = (await admin.query("INSERT INTO finnor_os.commercial_revocations(tenant_id,key_id) VALUES($1,$2) RETURNING key_id,revoked_at::text",
    [tenantId,lender.keyId])).rows[0];
  await post(path,seal(lender,3,bind("lender","binding",neighbor)),404);
  expect(await reopen()).toMatchObject({recommendation:"negotiate",terms:{lender:null},missing:expect.arrayContaining(["eligible-lender-terms"])});
  await post(path,issue(5,{},{...mandate.economics,downsideWithinMandate:false}));
  expect(await reopen()).toMatchObject({recommendation:"walk",winningFact:"downside-or-displaced-return"});
  expect((await admin.query("SELECT count(*)::int AS n FROM finnor_os.commercial_records WHERE tenant_id=$1 AND work_id=$2 AND kind='mandate'",
    [tenantId,workId])).rows[0].n).toBe(5);
  await expect(admin.query("DELETE FROM finnor_os.commercial_records WHERE tenant_id=$1 AND work_id=$2", [tenantId,workId]))
    .rejects.toThrow(/immutable|append.only/i);
  const omitted = seal(register,2,{kind:"register", use:"diligence", documents, asOf:Date.now(), questions:questions.slice(1)});
  await post(evidencePath,omitted);
  expect(await evidence()).toMatchObject({boundary:{complete:false}});
  expect((await signed.readResponse(path,{view:"commercial-review"})).status).toBe(404);
  return { workId, evidenceWorkId, reviewedDigest:cut.reviewedDigest, steps,
    custodian:semanticHash(authentication.statement), register:semanticHash(enumeration.statement),
    omitted:semanticHash(omitted.statement), revocation:semanticHash(revocation) };
}
