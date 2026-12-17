// L6. Separate issuer, receiver and independent observer. All values synthetic.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { sha256 } from "../../packages/planning/src/canonical";
import { supplierQuestion, supplierRightForWork, verifySupplierResult } from "../../packages/tools/src/supplier-acceptance";
import { answerOwner, conditionalSupplier } from "../integration/fixtures/conditional-supplier";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.unstubAllEnvs(); });
const clock = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

function prepare() {
  const path = mkdtempSync(join(tmpdir(), "rebate-right-"));
  const supplier = conditionalSupplier(join(path, "commitments.sqlite"));
  cleanups.push(() => { supplier.close(); rmSync(path, { recursive: true }); });
  const economics = { contractId: "service", currency: "USD", grossMinor: "3200", costMinor: "1000",
    rebateScope: { operatingEntityId: "co", servicePeriodStart: "2025-01-01", servicePeriodEndExclusive: "2025-04-01" } };
  const subject = { tenantId: randomUUID(), workId: randomUUID(), principalId: randomUUID(), integrationId: randomUUID(),
    documentId: randomUUID(), versionId: randomUUID(), sourceByteSha256: "b".repeat(64), providerProfileDigest: "d".repeat(64),
    testCapacity: { owner: "S5", id: randomUUID(), contentDigest: "a".repeat(64), version: "1" }, ...economics };
  const right = supplier.issue(subject, clock(1), clock(25), clock(2));
  vi.stubEnv("FINNOR_DISPOSABLE_SUPPLIER_ISSUER", right.issuer);
  const config = { supplierRightByWork: { [subject.workId]: right } };
  const request = { effectId: randomUUID(), effectHash: "a".repeat(64), decisionDigest: sha256(subject), ...economics };
  const marker = { attemptId: randomUUID(), invocationId: randomUUID(),
    dispatchedAt: "2026-01-01T00:00:03.000001Z", deadline: "2026-01-01T00:00:28.000000Z" };
  const headers = { "if-match": '"' + sha256(right) + '"', "idempotency-key": request.effectId, "x-request-digest": sha256(request),
    "x-attempt-id": marker.attemptId, "x-invocation-id": marker.invocationId, "x-accept-before": marker.deadline };
  return { supplier, subject, config, right, request, marker, headers };
}

it("refuses a stale, untrusted, late, future or retargeted right before approval", () => {
  const { config, subject, right, supplier } = prepare();
  const check = (entry: unknown, time = clock(3)) => supplierRightForWork({ supplierRightByWork: { [subject.workId]: entry } }, subject, time).ok;
  expect(check(right)).toBe(true);
  expect(check(right, clock(0))).toBe(false);
  expect(check(right, clock(25))).toBe(false);
  expect(check(supplier.issue(subject, clock(3), clock(25), clock(2)))).toBe(false);
  expect(check({ ...right, revision: randomUUID() })).toBe(false);
  for (const field of Object.keys(subject)) expect(supplierRightForWork(config, { ...subject, [field]: randomUUID() }, clock(3)).ok).toBe(false);
  vi.stubEnv("FINNOR_DISPOSABLE_SUPPLIER_ISSUER", right.witness);
  expect(check(right)).toBe(false);
});

it.each(["lost acknowledgement", "withdrawal", "delayed past expiry"])("requires durable readback after %s", fault => {
  const { config, subject, right, supplier, request, marker, headers } = prepare();
  expect(supplierRightForWork(config, subject, clock(3)).ok).toBe(true);
  expect(supplier.read(request.effectId)).toBeUndefined();
  if (fault === "withdrawal") supplier.withdraw(right.revision);
  supplier.accept(subject, right, request, headers, () => clock(fault === "delayed past expiry" ? 25 : 4));
  supplier.restart();
  const receipt = supplier.read(request.effectId)!;
  expect(receipt.status).toBe(fault === "lost acknowledgement" ? "credit_posted" : "closed_unaccepted");
  expect(verifySupplierResult(right, request, marker, receipt, clock(27))).toBe(true);
  expect(verifySupplierResult(right, request, marker, receipt, clock(3))).toBe(false);
  expect(verifySupplierResult(right, request, { ...marker, attemptId: randomUUID() }, receipt, clock(27))).toBe(false);
  expect(verifySupplierResult(right, request, marker, { ...receipt, postedCreditMinor: "3100" }, clock(27))).toBe(false);
  expect(verifySupplierResult(right, request, marker, { ...receipt, supplierProof: undefined }, clock(27))).toBe(false);
  supplier.accept(subject, right, request, { ...headers, "x-invocation-id": randomUUID() }, () => clock(26));
  expect(supplier.read(request.effectId)).toEqual(receipt);
  const next = { ...request, effectId: randomUUID() };
  expect(() => supplier.accept(subject, right, next, { ...headers,
    "idempotency-key": next.effectId, "x-request-digest": sha256(next) }, () => clock(26))).toThrow();
  expect(supplier.read(next.effectId)).toBeUndefined();
});

it.each([17, 18])("retains the prior hold and the independently due amount at v%i", version => {
  const start = 180n - 36n - (version === 18 ? 3n : 0n);
  const minimum = ([now, fixed, contingent]: bigint[], collection: "early" | "late" | "absent") => {
    let balance = start - now!, floor = balance;
    if (collection === "early") balance += 62n;
    balance -= fixed!;
    if (balance < floor) floor = balance;
    if (collection === "late") balance += 62n;
    if (collection !== "absent") balance -= contingent!;
    return balance < floor ? balance : floor;
  };
  const plans = [[60n, 0n, 0n], [44n, 0n, 0n], [39n, 6n, 0n], [39n, 0n, 6n]];
  const paths = (["early", "late", "absent"] as const).map(when => plans.map(plan => minimum(plan, when)));
  const worst = version === 17 ? [84n, 100n, 99n, 105n] : [81n, 97n, 96n, 102n];
  expect(paths).toEqual([[worst[0], worst[1], worst[3], worst[3]], worst, worst]);
});

it("the destination refuses a substituted revision even with a matching conditional header", () => {
  const { right, subject, supplier, request, headers } = prepare();
  supplier.withdraw(right.revision);
  const forged = { ...right, revision: randomUUID() };
  expect(() => supplier.accept(subject, forged, request, { ...headers, "if-match": '"' + sha256(forged) + '"' },
    () => clock(4))).toThrow();
  expect(supplier.read(request.effectId)).toBeUndefined();
});

it("refuses a new key carrying a malformed invocation or an unparseable deadline", () => {
  const { right, subject, supplier, request, headers } = prepare();
  for (const bad of [{ "x-attempt-id": "unbound" }, { "x-invocation-id": "unbound" }, { "x-accept-before": "later" }]) {
    expect(() => supplier.accept(subject, right, request, { ...headers, ...bad }, () => clock(4))).toThrow();
    expect(supplier.read(request.effectId)).toBeUndefined();
  }
});

it("rejects an accepted timestamp before the actual dispatch, even within the same millisecond", () => {
  const { right, subject, supplier, request, headers, marker } = prepare();
  supplier.accept(subject, right, request, headers, () => clock(4));
  const proof = supplier.read(request.effectId)!;
  expect(verifySupplierResult(right, request, { ...marker, dispatchedAt: clock(4).replace("Z","001Z") }, proof, clock(5))).toBe(false);
  expect(verifySupplierResult(right, request, marker, proof, "tomorrow")).toBe(false);
});

it("binds the checked demand answer, funding cut and collection right to one exact reservation", () => {
  const { supplier, subject } = prepare();
  const portfolio = { cutDigest:"a".repeat(64), collectionRight:"c".repeat(64), selectedId:"conditional",
    termRef:"vendor-terms-1", route:"B" as const, answerRef:"owner-1", answerBy:Date.parse(clock(27)),
    originalDeadlineAt:clock(28) };
  const issue = (p = portfolio) => supplier.issue(subject, clock(1), clock(25), clock(2), p);
  const valid = issue();
  expect(valid.portfolio).toEqual(portfolio);
  const check = (candidate: unknown) => supplierRightForWork({ supplierRightByWork:{ [subject.workId]: candidate } }, subject, clock(5)).ok;
  expect(check(valid)).toBe(true);
  for (const [k,v] of Object.entries({ cutDigest:"b".repeat(64), collectionRight:"e".repeat(64), selectedId:"fixed",
    termRef:"vendor-terms-2", route:"A", answerRef:"old", answerBy:Date.parse(clock(28)), originalDeadlineAt:clock(29) })) {
    expect(check({ ...valid, portfolio:{ ...portfolio, [k]:v } })).toBe(false);
  }
  expect(check(issue({ ...portfolio, answerBy:Date.parse(clock(5)) }))).toBe(false);
  expect(check(issue({ ...portfolio, originalDeadlineAt:clock(4) }))).toBe(false);
  expect(check(issue({ ...portfolio, answerRef:"" }))).toBe(false);
});

it("authenticates a later contradiction without rewriting history or accepting twice", () => {
  const { right, subject, supplier, request, headers, marker } = prepare();
  supplier.accept(subject, right, request, headers, () => clock(4));
  const original = supplier.read(request.effectId)!;
  supplier.correct(request.effectId, "3100");
  supplier.correct(request.effectId, "3100");
  supplier.restart();
  const changed = supplier.read(request.effectId)!;
  expect(changed.postedCreditMinor).toBe("3100");
  expect(verifySupplierResult(right, request, marker, changed, clock(5))).toBe(true);
  expect(verifySupplierResult(right, request, marker, original, clock(5))).toBe(true);
  expect(supplier.readOriginal(request.effectId)).toEqual(original);
  const replacement = { ...request, effectHash:"b".repeat(64) };
  expect(() => supplier.accept(subject, right, replacement, { ...headers, "x-request-digest":sha256(replacement) },
    () => clock(6))).toThrow();
  expect(supplier.read(request.effectId)).toEqual(changed);
});

it("rejects a forged revision even if the requestor recomputes If-Match", () => {
  const { supplier, subject, right, request, headers } = prepare();
  const forged = { ...right, revision: randomUUID() };
  expect(() => supplier.accept(subject, forged, request,
    { ...headers, "if-match": '"' + sha256(forged) + '"' }, () => clock(4))).toThrow();
  expect(supplier.read(request.effectId)).toBeUndefined();
});

it("compares the strict upper bound at equal instants across SQL and JS precision", () => {
  const { supplier, subject, right, request, marker, headers } = prepare();
  supplier.accept(subject, right, request, headers, () => clock(4));
  const state = supplier.read(request.effectId)!;
  expect(verifySupplierResult(right, request, { ...marker, deadline: clock(4) }, state, clock(5))).toBe(false);
  expect(verifySupplierResult(right, request, marker, state, "2026-01-01T00:00:04.000001Z")).toBe(true);
});

function confirmed() {
  const one = prepare();
  const { subject, supplier, marker, request } = one;
  const allowed = { subject: sha256(subject), answerBy: clock(2), originalDeadlineAt: clock(28) };
  const question = supplierQuestion(allowed.subject, allowed.answerBy, allowed.originalDeadlineAt);
  const authority = answerOwner(allowed);
  const answer = authority.answer(question,clock(1));
  const right = supplier.bind(subject,answer,authority.key,clock(2),clock(2),clock(28),clock(25));
  vi.stubEnv("FINNOR_DISPOSABLE_SUPPLIER_ANSWER", authority.key);
  vi.stubEnv("FINNOR_DISPOSABLE_SUPPLIER_WITNESS", right.witness);
  const grant = { ...marker, deadline: "2026-01-01T00:00:06.000000Z", rightDigest:sha256(right),
    decisionDigest:request.decisionDigest,effectHash:request.effectHash,effectId:request.effectId };
  const headers = { ...one.headers, "if-match": '"' + sha256(right) + '"',
    "x-accept-before":grant.deadline, "x-dispatched-at":grant.dispatchedAt };
  return { ...one, legacy:one.right, right, headers, grant, question, answer, authority, allowed };
}

it("requires an independently authorized, affirmative, one-use answer before the original cutoff", () => {
  const { subject,supplier,right,legacy,authority,question,allowed,answer } = confirmed();
  const config = (r: unknown) => ({supplierRightByWork:{[subject.workId]:r}});
  const admits = (r:unknown) => supplierRightForWork(config(r),subject,clock(3)).ok;
  expect(admits(right)).toBe(true);
  expect(supplierRightForWork({},subject,clock(3)).ok).toBe(false);
  expect(admits(legacy)).toBe(false);
  expect(admits({...right,answer:{...answer,affirmed:false}})).toBe(false);
  expect(admits({...right,originalDeadlineAt:clock(29)})).toBe(false);
  expect(() => authority.answer(question,clock(2))).toThrow();
  expect(() => answerOwner(allowed).answer(sha256("other"),clock(1))).toThrow();
  const second = answerOwner(allowed);
  expect(() => supplier.bind(subject,second.answer(question,clock(1)),authority.key,clock(2),clock(2),clock(28))).toThrow();
  const negative = answerOwner(allowed);
  expect(() => supplier.bind(subject,negative.answer(question,clock(1),false),negative.key,clock(2),clock(2),clock(28))).toThrow();
  expect(() => supplier.bind(subject,answer,authority.key,clock(3),clock(2),clock(28))).toThrow();
  vi.stubEnv("FINNOR_DISPOSABLE_SUPPLIER_WITNESS", right.issuer);
  expect(admits(right)).toBe(false);
});

it("rejects a different decision, invitation, authority window or invocation before recording anything", () => {
  const {subject,supplier,right,request,headers,grant} = confirmed();
  const changed = {...request,decisionDigest:sha256("a different decision")};
  expect(() => supplier.accept(subject,right,changed,{...headers,"x-request-digest":sha256(changed)},()=>clock(4),grant)).toThrow();
  expect(() => supplier.accept(subject,right,request,headers,()=>clock(4))).toThrow();
  for (const key of Object.keys(grant)) {
    expect(() => supplier.accept(subject,right,request,headers,()=>clock(4),{...grant,[key]:randomUUID()})).toThrow();
  }
  expect(() => supplier.accept(subject,right,request,{...headers,"x-accept-before":clock(25)},()=>clock(4),grant)).toThrow();
  expect(supplier.read(request.effectId)).toBeUndefined();
});

it("rejects an unapproved field or a pre-right dispatch even if the request digest or header is updated", () => {
  const {subject,supplier,right,request,headers,grant} = confirmed();
  const changed = {...request, destination:"another-account"};
  expect(() => supplier.accept(subject,right,changed,{...headers,"x-request-digest":sha256(changed)},()=>clock(4),grant)).toThrow();
  for (const dispatchedAt of [clock(1).replace("Z","999Z"),"not-a-time"]) {
    expect(() => supplier.accept(subject,right,request,{...headers,"x-dispatched-at":dispatchedAt},
      ()=>clock(4),{...grant,dispatchedAt})).toThrow();
  }
  expect(supplier.read(request.effectId)).toBeUndefined();
});

it.each(["accepted","withdrawn","expired"])("retains a single %s outcome over restart, key rotation and delayed reads", status => {
  const {subject,supplier,right,request,headers,grant} = confirmed();
  if(status==="withdrawn") supplier.withdraw(right.revision);
  supplier.accept(subject,right,request,headers,()=>clock(status==="expired"?6:4),grant);
  if(status==="accepted") supplier.withdraw(right.revision);
  supplier.restart();
  vi.stubEnv("FINNOR_DISPOSABLE_SUPPLIER_ISSUER",right.witness);
  expect(supplierRightForWork({supplierRightByWork:{[subject.workId]:right}},subject,clock(5)).ok).toBe(false);
  const retained = supplier.read(request.effectId)!;
  expect(retained.status).toBe(status==="accepted"?"credit_posted":"closed_unaccepted");
  if(status!=="accepted") expect(retained.reason).toBe(status);
  expect(verifySupplierResult(right,request,grant,retained,clock(32))).toBe(true);
  expect(verifySupplierResult(right,request,{...grant,deadline:clock(20)},retained,clock(32))).toBe(false);
  supplier.accept(subject,right,request,headers,()=>clock(7),grant);
  expect(supplier.read(request.effectId)).toEqual(retained);
  const replacement = randomUUID();
  expect(() => supplier.accept(subject,right,request,{...headers,"x-invocation-id":replacement},
    ()=>clock(7),{...grant,invocationId:replacement})).toThrow();
  expect(supplier.readOriginal(request.effectId)).toEqual(retained);
  if (status==="accepted") {
    const dispute = supplier.conflictingRead(request.effectId);
    expect(verifySupplierResult(right,request,grant,dispute,clock(32))).toBe(true);
    expect(dispute.postedCreditMinor).not.toBe(request.grossMinor);
    expect(supplier.read(request.effectId)).toEqual(retained);
    supplier.correct(request.effectId,"3100");
    supplier.restart();
    expect(supplier.read(request.effectId)).toEqual(dispute);
    expect(supplier.readOriginal(request.effectId)).toEqual(retained);
  }
});

it("another revision or effect key cannot double-credit an already posted service period", () => {
  const {supplier,subject,right,request,headers} = prepare();
  supplier.accept(subject,right,request,headers,()=>clock(4));
  supplier.restart();
  const replacement = supplier.issue({...subject,versionId:randomUUID()},clock(2),clock(25));
  const next = {...request,effectId:randomUUID()};
  const retry = {...headers,"idempotency-key":next.effectId,"if-match":'"'+sha256(replacement)+'"',"x-request-digest":sha256(next)};
  expect(() => supplier.accept(subject,replacement,next,retry,()=>clock(5))).toThrow();
  const other = supplier.issue(subject,clock(2),clock(25));
  expect(() => supplier.accept(subject,other,next,{...retry,"if-match":'"'+sha256(other)+'"'},()=>clock(5))).toThrow();
  expect(supplier.read(next.effectId)).toBeUndefined();
});
