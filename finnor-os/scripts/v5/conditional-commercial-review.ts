import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { OfficePackage, writeZip, xmlEscape } from "@finnor/ooxml";
import { sha256 } from "@finnor/planning";
import type { ExperimentRef } from "@finnor/shared-types";
import { withPayable } from "../../tests/helpers/payable-workbook";
import { withTermsWorksheet } from "../../tests/artifact-corpus/eligibility-distribution";
import { sourcingIndicationWorkbook } from "../../tests/artifact-corpus/sourcing-indication";
import { readPayableAmendment } from "../../packages/artifacts/src/workbook-literal";
import { initialAcquisitionUsage } from "../../packages/epistemic-runtime/src/state";
import { consumeActionBudget, informationActionFingerprint } from "../../packages/epistemic-runtime/src/information-actions";
import { testEvidence, testState } from "../../packages/epistemic-runtime/src/test-support";
import { canonicalJson, epistemicHash } from "../../packages/epistemic-runtime/src/source-precedence";
import { commercialTerms, proposeCommercialChoices } from "../../packages/orchestration/src/commercial-choices";
import { conditionalAnnex } from "../../packages/orchestration/src/commercial-annex";
import { supplierBasis, verifyCommercialProposal } from "../../packages/private-equity/src/supplier-underwriting";
import type { ReviewedRebateBasis } from "../../packages/private-equity/src/reviewed-rebate-basis";
import { ExperimentRefSchema } from "../../packages/epistemic-runtime/src/experiments";

const period = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const sheet = "Commercial alternatives TEST v1";

/** The negotiation space is workbook evidence. No selected plan, answer,
 * authority, collection outcome, issuer keys or approval is in the workbook. */
export function conditionalRebateWorkbook(workbook: Buffer, input: {
  entityId: string; contractId: string; currency: string; amount: string; deadline: string;
}) {
  const start = Date.parse(input.deadline) - 28_000;
  const quote = { availableAt: iso(start), expiresAt: input.deadline, disclosureMinor: "0", feeMinor: "0" };
  const terms = commercialTerms.parse({
    unit: input.contractId, currency: input.currency, commitBy: input.deadline,
    early: iso(start + period), fixedDue: iso(start + period * 2), late: iso(start + period * 3),
    start: "180", held: "36", dueNow: input.amount, floor: "100", minimumSurplus: "1",
    lossLimit: "45", spendingLimit: "80", maxInquiryLoss: "4",
    collection: { id: "contract-collection", amount: "62", irrevocable: true },
    histories: ["0","1"], reliefAvailable: 0, reliefUnitCost: "1",
    methods: [
      { ...quote, kind: "site", id: "late-site", position: 0, availableAt: input.deadline },
      { ...quote, kind: "binary", id: "customer-class" },
      { ...quote, kind: "substitute", id: "alternate", feeMinor: "5" },
    ],
    offers: [
      { id: "whole", kind: "acquisition", delivery: "all", price: "60", displaced: "0", expiresAt: input.deadline },
      { id: "shared", kind: "partnership", delivery: "select", price: "44", displaced: "0", expiresAt: input.deadline,
        flexibility: { reductions: ["5"], premium: "1", allowReceiptCondition: true, reserveRegardless: false } },
    ],
  });
  const template = new OfficePackage(sourcingIndicationWorkbook([]));
  const parts = new Map([...template.parts].map(([name, part]) => [name, part.bytes]));
  const part = "xl/worksheets/sheet1.xml";
  parts.set(part, Buffer.from(template.text(part).replace(/<sheetData>.*<\/sheetData>/,
    '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>' + xmlEscape(JSON.stringify(terms)) +
    '</t></is></c></row></sheetData>')));
  return withTermsWorksheet(withPayable(workbook,input), writeZip(parts), sheet);
}

type Vote = Omit<ReviewedRebateBasis, "icCaseId"|"decisionId"|"packetRevisionId">;
type Input = {
  vote: Vote; inputId: string; tenantId: string; actorId: string; legalEntityId: string;
  runId: string; inputHash: string; resultHash: string; currentBytes: Uint8Array;
  priorVersionId: string; priorBytes: Uint8Array; cap: string;
  declare: (resource: unknown) => Promise<ExperimentRef>;
};

/** Disposable fixture authorities. All signatures cover the actual question,
 * signed Work, source, exact run, owner terms and selected reservation basis.
 * No key is serialized by the planner or imported from a user document. */
export async function prepareConditionalReview(f: Input) {
  assert.equal(process.env.NODE_ENV,"test");
  assert(["127.0.0.1","localhost","[::1]"].includes(new URL(process.env.DATABASE_URL!).hostname));
  const { vote, tenantId, actorId, legalEntityId } = f;
  const deadline = Date.parse(vote.originalDeadlineAt);
  const identity = { entityId: "portfolio-co", contractId: "vendor-service-rebate", currency: "USD" };
  const previous = { documentId: vote.documentId, versionId: f.priorVersionId, parentVersionId: null,
    digest: hash(f.priorBytes), bytes: Buffer.from(f.priorBytes) };
  const current = { documentId: vote.documentId, versionId: vote.versionId, parentVersionId: f.priorVersionId,
    digest: vote.sourceByteSha256, bytes: Buffer.from(f.currentBytes) };
  const payable = await readPayableAmendment(previous, current, { ...identity, deadline });
  const fromSource = (bytes: Buffer, amount: string) => {
    const parsed = conditionalAnnex(bytes, identity.contractId, identity.currency, f.cap);
    assert(parsed && "terms" in parsed && parsed.terms && parsed.anchor, "Missing commercial evidence");
    assert.equal(parsed.terms.dueNow,amount);
    assert.equal(parsed.terms.commitBy,vote.originalDeadlineAt);
    return { terms:parsed.terms, anchor:parsed.anchor };
  };
  const prior = fromSource(previous.bytes,payable.previous.amount);
  const revised = fromSource(current.bytes,payable.current.amount);
  assert.deepEqual(revised.terms, { ...prior.terms, dueNow: payable.current.amount });
  const t = revised.terms;
  const evidenceDigest = epistemicHash({ payable, old:prior.anchor, current:revised.anchor });
  const rights = "cash:" + epistemicHash({tenantId,actorId,legalEntityId,work:vote.workId,evidenceDigest});
  const scope = { tenantId, principalId: actorId, workId:vote.workId, decisionId:f.runId };
  const budget = { maxActions:1, maxLatencyMs:5000, maxCostUnits:4, maxUserInterruptions:0, deadline:vote.originalDeadlineAt };
  const purpose = "portfolio_rebate";
  const context = { scope, purpose, rightsRevision:rights, basis:f.inputHash, budget, usage:initialAcquisitionUsage(), now:Date.now() };
  const unsigned = proposeCommercialChoices(t,context);
  const historical = proposeCommercialChoices(prior.terms, { ...context, basis:previous.digest });
  assert(unsigned.status === "proposal" && historical.status === "proposal");
  assert(unsigned.alternatives.every(v => v.method || v.reasons.length), "An unconditional route is still admissible");
  const oldChoice = historical.alternatives.find(a => a.key === historical.proposal);
  assert(oldChoice && unsigned.alternatives.some(a => a.method === oldChoice.method && a.offer === oldChoice.offer &&
    a.trigger === oldChoice.trigger && a.reasons.includes("liquidity")), "The old proposal was not defeated");
  const consent = ["release", "recipient-use", "observable-action"].map(kind=>epistemicHash({kind,scope,purpose,rights}));
  const mandate = {
    current: () => Date.now() < deadline,
    inquire: (q: { method: string }) => q.method === "customer-class" ?
      {authorizationRefs:consent,independentlyVerified:false} : null,
    boundTerm: () => null,
  };
  const pending = proposeCommercialChoices(t,context,mandate);
  assert(pending.status === "proposal");
  const method = pending.alternatives.find(a => a.key === pending.proposal)?.method;
  const action = pending.methods.find(m => m.method === method)?.action;
  assert(action && method && action.requiredInput.query.question === "0-if-member-else-1:0");
  const askedAt = Date.now();
  assert(askedAt < deadline);
  const owners = { demand: generateKeyPairSync("ed25519"), supplier: generateKeyPairSync("ed25519"),
    treasury: generateKeyPairSync("ed25519") };
  const questionDigest = epistemicHash(action.requiredInput.query);
  // The source holds the existing nomination. Only its permitted answer crosses the boundary.
  const nomination = "BBBBBAB";
  const bit = [...nomination].filter(x => x === "B").length >= 6 ? 1 : 0;
  const availableAt = Date.now();
  const response = { scope, rights, purpose, questionDigest, askedAt, availableAt, deadline, bit, consent };
  const responseBytes = Buffer.from(canonicalJson({ role:"demand", response }));
  const answerSignature = sign(null,responseBytes,owners.demand.privateKey);
  assert(verify(null,responseBytes,owners.demand.publicKey,answerSignature));
  const answerRef = epistemicHash({response,signature:answerSignature.toString("base64url")});
  const observedAt = iso(availableAt);
  const evidence = testEvidence({ state:testState(), tenantId, id:answerRef, propositionId:method, observedAt,
    ingestedAt:iso(Date.now()), value:bit, kind:"PROVIDER_OBSERVATION", confidence:"VERIFIED" });
  const usage = consumeActionBudget(context.usage, action, Date.now()-askedAt);
  const startAt = Date.parse(t.early)-period;
  const dates = [Date.now(), Date.parse(t.early),Date.parse(t.fixedDue),Date.parse(t.late),startAt+4*period];
  const exclusiveUntil = startAt+5*period;
  const signedTerms = [
    ["both","both","60","0","NONE"], ["spot","one","44","0","NONE"], ["fixed","one","39","6","FIXED"],
    ["conditional","one","39","6","ONLY_AGAINST_IRREVOCABLE_COLLECTION"],
  ].map(([id,routes,upfront,deferred,obligation])=>({id,routes,upfront,deferred,obligation,
    termRef:"term-"+id,availableAt:dates[0],bindingUntil:exclusiveUntil,enforceable:true}));
  const basis = supplierBasis.parse({ tenantId, principalId:actorId, entityId:legalEntityId, workId:vote.workId,
    originalDeadline:deadline, evidence:f.inputHash, rights, revision:"18", currency:t.currency,dates,
    opening:"180",prior:"36",floor:"100",amendment:payable.delta,lossLimit:"45",collection:"62",
    answer:{ref:answerRef,recipient:actorId,availableAt,expiresAt:deadline,allowed:true,route:bit ? "B":"A",fee:"0"},
    offers:signedTerms });
  const assumptionsDigest = sha256({terms:t,source:f.inputHash,purpose,rightsRevision:rights,scope,usage,budget});
  const binding = sha256({source:f.inputHash,terms:t,scope,purpose,rights,deadline:budget.deadline});
  const offers = new Map(basis.offers.map(o=>[sha256({ basis:binding,offer:o.routes==="both" ? "whole":"shared",
    method:o.routes==="both" ? null:method,now:o.upfront,deferred:o.deferred,
    trigger:o.obligation==="NONE" ? "at-entry":o.obligation==="FIXED" ? "fixed":"on-collection",
    triggerRef:o.obligation==="NONE" ? null:o.obligation==="FIXED" ? t.fixedDue:t.collection.id }),o]));
  const proposal = proposeCommercialChoices(t,{...context,now:Date.now(),usage},{
    ...mandate,
    boundTerm:(key,through)=>through === deadline ? offers.get(key)?.termRef ?? null : null,
    inquire:q=>q.action?.id===action.id && epistemicHash(q.action.requiredInput.query)===questionDigest ?
      {authorizationRefs:consent,independentlyVerified:true,observation:{actionId:action.id,adapterId:action.adapterId,
        tenantId,observedAt,outcome:"OBSERVED",propositionIds:[method],evidence:[evidence]}} : null,
  });
  assert(proposal.status==="proposal" && proposal.proposal, "No proposal after the observation");
  const selected = offers.get(proposal.proposal);
  assert(selected,"No binding supplier term");
  const discovery = { assumptionsDigest,boundKey:proposal.proposal,ownerOfferId:selected.id,
    inputId:f.inputId,askedAt,questionId:action.id,questionDigest,chargedFingerprint:informationActionFingerprint(action),
    evidenceDigest,proposalDigest:epistemicHash(proposal) };
  const check = verifyCommercialProposal(basis, proposal, Date.now(), discovery);
  assert.equal(check.status,"CHECKED",JSON.stringify(check));
  const ref = (id: string) => ({owner:"BUSINESS_OWNER",id,version:"fixture-1",contentDigest:hash(Buffer.from(id))});
  const cashRef = ExperimentRefSchema.parse(await f.declare({
    schema:"finnor.allocation-resource.v1",resourceId:"conditional-cash:"+vote.dealId,tenantId,ownerRef:ref(actorId),
    legalEntityRef:ref(legalEntityId),scopeRef:ref(legalEntityId),permittedRoots:[{entityType:"pe_deal",entityId:vote.dealId}],
    rightsRef:rights,sourceRef:ref(rights),unit:"USD",currency:"USD",kind:"STOCK",resourceClass:"CASH",
    horizon:{startAt:iso(startAt),periodMs:period,periods:4},asOf:iso(startAt),knowledgeAt:iso(Date.now()),
    validUntil:iso(exclusiveUntil),beliefPins:[],availability:dates.map(()=>({amount:basis.opening,basis:"REPORTED_AVAILABLE"})),
    existingUse:[String(BigInt(basis.prior)+BigInt(payable.delta)),"0","0","0","0"],safetyMargin:basis.floor,covenants:[],
    revoked:false,qualification:"AUTHENTICATED_OWNER_ASSERTION_UNADMITTED",
  }));
  const nominations = ["AAAAAAA","BBBBBBB"].flatMap(pattern=>[pattern,...Array.from({length:7},(_,i)=>
    pattern.slice(0,i)+(pattern[0]==="A"?"B":"A")+pattern.slice(i+1))]);
  const cut = { schema:"finnor.disposable.supplier-portfolio.v1",purpose:"DISPOSABLE_PORTFOLIO_REBATE",
    basis,discovery,cashRef,slotRef:vote.resourceRef,loopId:vote.objectiveLoopId,documentId:vote.documentId,
    versionId:vote.versionId,sourceHash:vote.sourceByteSha256,runId:f.runId,resultHash:f.resultHash,
    reviewId:vote.reviewId,dealId:vote.dealId,exclusiveUntil,
    collectionRight:epistemicHash([tenantId,legalEntityId,t.unit,t.collection.id]),
    book:{revision:basis.revision,decideAt:dates[0],deliverAt:deadline,deadline,joint:"CARTESIAN",
      programmes:[{id:vote.workId,earlyActor:actorId,deliveryActor:"dispatcher",sites:Array.from({length:7},(_,i)=>"plant-"+i),
        pattern:"AAAAAAA",exceptions:1,nominations,delivery:"OBSERVES_OWN_NOMINATION_AND_PLACEMENT",
        release:{kind:"pattern",recipient:actorId,availableAt,expiresAt:deadline,disposition:"guaranteed"}}]} };
  const keys:Record<string,string>={}, signatures:Record<string,string>={};
  for (const role of ["demand","supplier","treasury"] as const) {
    keys[role] = owners[role].publicKey.export({format:"der",type:"spki"}).toString("base64url");
    signatures[role] = sign(null,Buffer.from(canonicalJson({role,cut})),owners[role].privateKey).toString("base64url");
  }
  return { keys, memo:{cut,signatures,selected:selected.id,proposal},
    witness:{payable,prior:prior.anchor,revised:revised.anchor,oldChoice,response,answerSignature:answerSignature.toString("base64url")} };
}
