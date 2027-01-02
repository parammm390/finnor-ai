import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { beforeEach, expect, it, afterEach } from "vitest";
import {
  BiTemporalEpistemicStore,
  collapseIndependentSources,
  normalizeIdentifier,
  validatePermittedScope,
  type DependentArtifact,
  type PermittedScope,
} from "../../packages/memory/src";

const at = (n: number) => `2031-01-01T00:00:00.${String(n).padStart(9, "0")}Z`;
const scope = { tenantId: "tenant", rootEntityId: "parent", allowedEntityIds: ["parent", "buyer"] };
const readScope = { tenantId: "tenant", requesterScope: scope };
const artifactKinds = ["summary", "search_hit", "cached_belief", "open_offer", "export", "notification"] as const;
let store: BiTemporalEpistemicStore;

beforeEach(() => { store = new BiTemporalEpistemicStore(); });
afterEach(() => { store.close(); });

const claim = (id: string, input: Partial<Parameters<BiTemporalEpistemicStore["recordClaim"]>[0]> = {}) =>
  store.recordClaim({
    tenantId: "tenant", id, subjectId: "buyer", predicate: "invoice.amount", value: 100, validAt: at(5),
    learnedAt: at(10), epistemicKind: "fact", sourceRef: `report/${id}`, sourceOriginHash: id, permittedScope: scope, ...input,
  });
const artifact = (kind: DependentArtifact["kind"], claimIds: string[], input: Partial<Parameters<BiTemporalEpistemicStore["registerDependentArtifact"]>[0]> = {}) =>
  store.registerDependentArtifact({
    tenantId: "tenant", id: kind, entityId: "buyer", kind, claimIds, credentialIds: [], permittedScope: scope, ...input,
  });
const replay = (valid: number, learned: number) => store.asOf({ ...readScope, validAt: at(valid), learnedAt: at(learned) });
const correction = (overrides: Partial<Parameters<BiTemporalEpistemicStore["correctClaim"]>[0]> = {}) =>
  store.correctClaim({ tenantId: "tenant", claimId: "invoice", newValue: 120, newSourceRef: "report/correction",
    newSourceOriginHash: "supplier-correction", reason: "Corrected invoice", learnedAt: at(20), correctedBy: "reviewer", ...overrides });

it("replays exactly at submillisecond learning, effective and retirement boundaries", () => {
  const previous = claim("invoice", { validUntil: at(30), dependsOnCredentialIds: ["cert"] });
  expect(replay(4, 10)).toEqual([]);
  expect(replay(5, 9)).toEqual([]);
  expect(replay(5, 10)).toEqual([previous]);
  expect(replay(30, 10)).toEqual([]);
  const replacement = correction({ validAt: at(15) });
  expect(replay(15, 19)).toEqual([previous]);
  expect(replay(14, 20)[0]).toMatchObject({ value: 100, validUntil: at(15) });
  expect(replay(15, 20)).toEqual([replacement]);
  expect(replay(29, 20)).toEqual([replacement]);
  expect(replay(30, 20)).toEqual([]);
  store.revokeCredential({ tenantId: "tenant", credentialId: " CERT ", reason: "Withdrawn", revokedAt: at(25), revokedBy: "issuer" });
  expect(replay(15, 24)).toEqual([replacement]);
  expect(replay(15, 25)).toEqual([]);
  expect(store.asOf({ ...readScope, validAt: "2031-01-01T01:00:00.000000015+01:00", learnedAt: at(19) })).toEqual([previous]);
});

it("evaluates aging, staleness, expiry and unknown without letting future status bleed backwards", () => {
  claim("invoice", { freshnessPolicy: { agingAt: at(12), staleAt: at(15), expiresAt: at(17) } });
  claim("unknown", { predicate: "delivery", epistemicKind: "unknown", value: null });
  for (const [n, freshness, state] of [[11, "fresh", "KNOWN"], [12, "aging", "KNOWN"],
    [15, "stale", "STALE"], [17, "expired", "STALE"]] as const) {
    expect(replay(5, n)).toMatchObject([{ freshness, epistemicState: state }, { epistemicState: "UNKNOWN" }]);
  }
  expect(() => claim("invalid", { learnedAt: at(20), freshnessPolicy: { agingAt: at(30), staleAt: at(25) } })).toThrow("out of order");
  expect(() => claim("invalid", { learnedAt: "2031-02-30T00:00:00Z" })).toThrow();
});

it("counts source origins not copies, preserves provenance, and confines contradictions to the knowable overlap", () => {
  for (let i = 0; i < 5; i++) claim(`copy-${i}`, { sourceOriginHash: i % 2 ? " SUPPLIER " : "supplier" });
  const cutoff = { requesterScope: scope, validAt: at(5), learnedAt: at(10) };
  expect(store.getIndependentSourceCount("tenant", "buyer", "invoice.amount", cutoff)).toBe(1);
  expect(collapseIndependentSources(replay(5, 10))).toEqual([
    { sourceOriginHash: "supplier", sourceRefs: ["report/copy-0", "report/copy-1", "report/copy-2", "report/copy-3", "report/copy-4"] },
  ]);
  expect(claim("matching", { sourceOriginHash: "bank", learnedAt: at(15), validAt: at(12) }).epistemicState).toBe("KNOWN");
  expect(claim("contradiction", { sourceOriginHash: "ledger", learnedAt: at(20), validAt: at(12), validUntil: at(22), value: 99 })
    .epistemicState).toBe("CONFLICTING");
  expect(replay(12, 19).every(row => row.epistemicState === "KNOWN")).toBe(true);
  expect(replay(12, 20).map(row => row.epistemicState)).toEqual(Array(7).fill("CONFLICTING"));
  expect(replay(22, 20).map(row => row.epistemicState)).toEqual(Array(6).fill("KNOWN"));
  expect(store.getIndependentSourceCount("tenant", "buyer", "invoice.amount", { ...cutoff, validAt: at(12), learnedAt: at(20) })).toBe(3);
  expect(store.getIndependentSourceCount("tenant", "buyer", "unobserved", cutoff)).toBe(0);
});

it("cascades certificate revocation in one zookie and survives closing and reopening the real journal", () => {
  const directory = mkdtempSync(join(tmpdir(), "finnor-epistemic-"));
  const path = join(directory, "ledger.sqlite");
  store.close();
  store = new BiTemporalEpistemicStore(path);
  try {
    claim("invoice", { dependsOnCredentialIds: ["CERT"] });
    claim("inferred", { dependsOnClaimIds: ["invoice"], epistemicKind: "inference" });
    claim("offer", { dependsOnClaimIds: ["inferred"], epistemicKind: "forecast" });
    claim("untouched");
    const untouched = artifact("summary", ["untouched"], { id: "other-summary" });
    for (const kind of artifactKinds) artifact(kind, ["offer"]);
    artifact("notification", [], { id: "direct", credentialIds: ["cert"] });
    const before = store.whatChangedAndDisproved(readScope);
    const observer = new BiTemporalEpistemicStore(path);
    try {
      const zookie = store.revokeCredential({ tenantId: "tenant", credentialId: "cert", reason: "Issuer withdrew", revokedAt: at(20), revokedBy: "issuer" });
      expect(zookie).toBe(before.currentZookie + 1);
      expect(observer.queryArtifacts(readScope)).toEqual([untouched]);
      const history = observer.whatChangedAndDisproved({ ...readScope, sinceZookie: before.currentZookie });
      expect(history).toMatchObject({ learned: [], corrected: [], currentZookie: zookie,
        revokedCredentials: [{ credentialId: "cert", reason: "Issuer withdrew" }] });
      expect(history.disproved.map(record => [record.claimId, record.zookie])).toEqual([["inferred", zookie], ["invoice", zookie], ["offer", zookie]]);
      expect(history.invalidatedArtifacts.map(row => row.kind).sort()).toEqual([...artifactKinds, "notification"].sort());
      expect(observer.queryArtifacts({ ...readScope, includeInvalidated: true })).toHaveLength(8);
      expect(() => observer.registerDependentArtifact({ ...untouched, id: "stale", expectedZookie: before.currentZookie })).toThrow("Stale epistemic cut");
      expect(() => artifact("summary", ["offer"], { id: "late-summary" })).toThrow("Claim dependency");
      expect(() => claim("late", { learnedAt: at(21), dependsOnCredentialIds: ["CERT"] })).toThrow("Credential dependency");
      expect(() => store.revokeCredential({ tenantId: "tenant", credentialId: "CERT", reason: "same", revokedAt: at(21), revokedBy: "issuer" })).toThrow("already revoked");
      store.close();
      store = new BiTemporalEpistemicStore(path);
      expect(store.whatChangedAndDisproved({ ...readScope, sinceZookie: before.currentZookie })).toEqual(history);
      expect(replay(5, 19).map(row => row.id)).toEqual(["inferred", "invoice", "offer", "untouched"]);
      expect(replay(5, 20).map(row => row.id)).toEqual(["untouched"]);
    } finally { observer.close(); }
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
    store = new BiTemporalEpistemicStore();
  }
});

it("rolls back a failed correction, records durable history, and retires an employee's dependent work", () => {
  claim("invoice", { validUntil: at(40), permittedScope: { ...scope, allowedPrincipals: ["analyst", "reviewer"] } });
  const audience = { ...scope, allowedPrincipals: ["analyst", "reviewer"] };
  const reviewer = { ...readScope, requesterScope: { ...scope, principalId: "reviewer" } };
  const analyst = { ...readScope, requesterScope: { ...scope, principalId: " ANALYST " } };
  const old = artifact("summary", ["invoice"], { permittedScope: audience });
  expect(() => correction({ validAt: at(40) })).toThrow("Validity window");
  expect(store.queryArtifacts(reviewer)).toEqual([old]);
  expect(store.whatChangedAndDisproved(reviewer)).toMatchObject({ corrected: [], disproved: [], currentZookie: old.zookie });
  const replacement = correction();
  claim("derived", { learnedAt: at(21), dependsOnClaimIds: [replacement.id], permittedScope: audience });
  artifact("notification", ["derived"], { permittedScope: audience });
  const unrelated = artifact("export", [], { id: "shared" });
  const zookie = store.revokeScope({ tenantId: "tenant", principalId: " ANALYST ", revokedAt: at(25), reason: "Employee offboarded", revokedBy: "owner" });
  expect(store.queryArtifacts(analyst)).toEqual([]);
  expect(store.queryArtifacts(reviewer)).toEqual([unrelated]);
  const history = store.whatChangedAndDisproved({ ...reviewer, sinceTime: at(20), untilTime: at(25) });
  expect(history).toMatchObject({
    learned: [{ id: "derived" }],
    corrected: [{ previousClaimId: "invoice", claim: { id: replacement.id }, reason: "Corrected invoice" }],
    disproved: [
      { claimId: "invoice", supersededByClaimId: replacement.id },
      { claimId: "derived", reason: "Employee offboarded" },
      { claimId: replacement.id, reason: "Employee offboarded" },
    ],
    invalidatedArtifacts: [{ id: "summary" }, { id: "notification" }],
    currentZookie: zookie,
  });
  expect(store.whatChangedAndDisproved(analyst)).toMatchObject({ learned: [], corrected: [], disproved: [], currentZookie: 0 });
  expect(() => store.revokeScope({ tenantId: "tenant", reason: "no target", revokedAt: at(26), revokedBy: "owner" })).toThrow("needs an entity or principal");
  expect(() => claim("late", { learnedAt: at(24) })).toThrow("cannot move backwards");
});

it("revokes only the lost entity within the root, even if the requester presents an old broader scope", () => {
  claim("invoice");
  const otherScope = { ...scope, allowedEntityIds: ["parent", "vendor"] };
  claim("other", { subjectId: "vendor", permittedScope: otherScope });
  artifact("export", ["invoice"]);
  const retained = artifact("export", ["other"], { id: "vendor-export", entityId: "vendor", permittedScope: otherScope });
  const reader = { ...readScope, requesterScope: { ...scope, allowedEntityIds: ["parent", "buyer", "vendor"] } };
  expect(store.queryArtifacts(reader)).toHaveLength(2);
  store.revokeScope({ tenantId: "tenant", entityId: " BUYER ", revokedAt: at(20), reason: "Mandate ended", revokedBy: "owner" });
  expect(store.queryArtifacts({ ...reader, includeInvalidated: true })).toEqual([retained]);
  expect(store.asOf({ ...reader, validAt: at(5), learnedAt: at(19) }).map(row => row.id)).toEqual(["other"]);
  expect(() => artifact("export", [], { id: "post-revocation" })).toThrow("perimeter has been revoked");
});

it("fences each surface by tenant, typed requester identity, root and allowed entities", () => {
  expect(normalizeIdentifier(" ENTITY ")).toBe("entity");
  expect(validatePermittedScope({ tenantId: " TENANT ", rootEntityId: "Parent", allowedEntityIds: ["PARENT", "BUYER"] })).toEqual(scope);
  const restricted = { ...scope, allowedPrincipals: ["Reviewer"] };
  claim("invoice", { permittedScope: restricted });
  for (const kind of artifactKinds) {
    artifact(kind, ["invoice"], { permittedScope: restricted });
    expect(() => artifact(kind, ["invoice"], { id: `${kind}-leak` })).toThrow("dependency is unavailable");
  }
  const request = { ...scope, principalId: " REVIEWER " };
  expect(store.queryArtifacts({ ...readScope, requesterScope: request })).toHaveLength(artifactKinds.length);
  expect(store.asOf({ ...readScope, requesterScope: request, validAt: at(5), learnedAt: at(10) })).toHaveLength(1);
  for (const denied of [
    { ...request, tenantId: "foreign" },
    { ...request, allowedEntityIds: ["parent"] },
    { ...request, rootEntityId: "other", allowedEntityIds: ["other", "parent", "buyer"] },
    { ...request, principalId: "unauthorized" },
    { ...request, principalId: undefined, allowedPrincipals: ["reviewer"] },
  ]) {
    expect(store.asOf({ ...readScope, requesterScope: denied, validAt: at(5), learnedAt: at(10) })).toEqual([]);
    for (const kind of artifactKinds) expect(store.queryArtifacts({ ...readScope, requesterScope: denied, kind })).toEqual([]);
  }
  for (const malformed of [
    { ...scope, allowedEntityIds: ["buyer"] },
    { ...scope, allowedEntityIds: ["parent", " PARENT "] },
    { ...scope, allowedEntityIds: ["parent", " "] },
    { ...scope, allowedPrincipals: ["Alice", "ALICE"] },
    { ...scope, rootEntityIds: ["parent", "other"] },
  ]) {
    expect(() => store.asOf({ ...readScope, requesterScope: malformed, validAt: at(5), learnedAt: at(10) })).toThrow();
    for (const kind of artifactKinds) expect(() => store.queryArtifacts({ ...readScope, kind, requesterScope: malformed })).toThrow();
  }
  expect(() => claim("foreign", { tenantId: "foreign" })).toThrow("outside the perimeter");
  expect(() => artifact("export", [], { entityId: "other" })).toThrow("outside the perimeter");
  const foreign: PermittedScope = { ...scope, tenantId: "foreign" };
  expect(() => claim("other", { tenantId: "foreign", permittedScope: foreign, dependsOnClaimIds: ["invoice"] })).toThrow("dependency");
  expect(store.whatChangedAndDisproved({ tenantId: "foreign", requesterScope: foreign }).currentZookie).toBe(0);
});

it("obeys both half-open time axes for generated independent cuts", () => {
  fc.assert(fc.property(
    fc.integer({ min: 1, max: 30 }), fc.integer({ min: 1, max: 30 }),
    fc.integer({ min: 0, max: 60 }), fc.integer({ min: 0, max: 60 }),
    (start, width, effectiveCut, knowledgeCut) => {
      store.close();
      store = new BiTemporalEpistemicStore();
      const original = claim("invoice", { validAt: at(start), validUntil: at(start + width) });
      const corrected = correction();
      const expected = effectiveCut < start || effectiveCut >= start + width || knowledgeCut < 10
        ? [] : [knowledgeCut < 20 ? original : corrected];
      expect(replay(effectiveCut, knowledgeCut)).toEqual(expected);
    },
  ), { seed: 2802, numRuns: 80 });
});
