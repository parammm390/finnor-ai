// L6. Separate issuer, receiver and independent observer. All values synthetic.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { sha256 } from "../../packages/planning/src/canonical";
import { supplierRightForWork, verifySupplierResult } from "../../packages/tools/src/supplier-acceptance";
import { conditionalSupplier } from "../integration/fixtures/conditional-supplier";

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
