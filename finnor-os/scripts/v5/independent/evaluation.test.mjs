import assert from "node:assert/strict";
import test from "node:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { adjudicate, digest, readers, unscored } from "./adjudicate.mjs";
import { costCategories, floors, measures, reconstruct, estimate, decide, firmYear, decideFirmYear } from "./measurements.mjs";

const registry = JSON.parse(readFileSync(new URL("../challengers/registry.json", import.meta.url)));
const identity = { commit: "a".repeat(40), tree: "b".repeat(40) };
const capabilities = [...new Set(measures.map((m) => m.capability))];
const metric = (id) => measures.find((m) => m.id === id);
const mapping = (keys, fn) => Object.fromEntries(keys.map((k) => [k, fn(k)]));
const fingerprint = (k) =>
  createHash("sha256")
    .update(k.export({ type: "spki", format: "der" }))
    .digest("hex");

// Disposable keys only. Two paired clusters are deliberately underpowered.
function fixture() {
  const keys = mapping(
    [
      "producer",
      "installer",
      "registrar",
      "release",
      "source",
      "destination",
      "operations",
      "cost",
      "controller",
      "treasury",
      "local",
      "evaluator",
    ],
    () => generateKeyPairSync("ed25519"),
  );
  const trust = {
    studyId: "test",
    evidenceDigest: digest("sample"),
    asOf: 100,
    excludedPrincipals: ["producer", "installer"],
    excludedKeys: ["producer", "installer"].map((k) => fingerprint(keys[k].publicKey)),
    ...mapping(Object.keys(keys), (role) => ({
      principal: role,
      publicKey: keys[role].publicKey.export({ type: "spki", format: "pem" }),
    })),
  };
  const packet = (role, ctx, body) => ({
    body,
    signature: sign(
      null,
      Buffer.from(JSON.stringify(["finnor-evaluation-v1", role, ctx, body])),
      keys[role].privateKey,
    ).toString("base64"),
  });
  const strata = ["ordinary", "adverse"],
    loads = [1, 2],
    units = [];
  for (const book of capabilities)
    for (const stratum of strata)
      for (const cluster of ["u", "v"])
        for (const load of book === "PROGRAMME" ? [0, ...loads] : [0])
          for (let i = 0; i < (load || 1); i++) {
            const id = String(units.length),
              labels = measures.filter((m) => m.capability === book).map((m) => m.id);
            units.push({
              id,
              book,
              stratum,
              cluster,
              load,
              site: "s" + id,
              scope: "operator",
              economicId: id,
              start: 3,
              deadline: 20,
              windows: [[20, 40]],
              weight: 1,
              severity: 4,
              policy: digest("policy"),
              authorizedWrites: 1,
              measures: labels,
              clocks: mapping(labels, () => ({ start: 3, deadline: 20 })),
              idle: 5,
            });
          }
  const study = {
    units,
    clusterCount: 2,
    strata,
    loads,
    supportMs: 100,
    asOf: 50,
    resources: { workers: 1 },
    limits: mapping(
      measures.map((m) => m.id),
      (id) => [
        [["C14-H1", "C14-H2"].includes(id) ? -9000000 : 0, 9000000],
        [0, 2000],
      ],
    ),
  };
  const registration = {
    closedAt: 1,
    firstExposure: 3,
    workload: digest(study),
    resources: digest(study.resources),
    registry: digest(registry),
    measures: digest(measures),
    method: "bounded-independent-clusters-v1",
    challengers: mapping(capabilities, () => ["team"]),
    frontiers: mapping(capabilities, (c) => ({
      bestMatched: true,
      comparison: digest(c),
      considered: registry.records[Number(c.slice(1)) - 1]?.contenders,
    })),
    ...mapping(
      ["rights", "clocks", "negatives", "holdout", "power", "stopping", "expectedReadbacks", "floors"],
      digest,
    ),
  };
  const key = digest(registration);
  const releases = mapping(["candidate", "X", "team"], (arm) => ({
    source: identity,
    live: true,
    qualifiedV5: true,
    sameTechniques: true,
    equipped: true,
    comparable: true,
    permissions: registration.rights,
    clocks: registration.clocks,
    resources: registration.resources,
    ...mapping(["image", "schema", "configuration", "runtime", "dataCut"], (k) =>
      digest([k, k === "dataCut" ? "same" : arm]),
    ),
  }));
  const release = packet("release", key, releases);
  const arms = mapping(Object.keys(releases), (arm) => {
    const ctx = [key, arm, releases[arm]];
    const rows = (role, f) =>
      packet(
        role,
        ctx,
        units.map((u) => ({ id: u.id, unit: u.id, ...f(u) })),
      );
    return {
      operations: rows("operations", (u) => ({
        site: u.site,
        start: 3,
        deadline: 20,
        status: "accepted",
        scope: u.scope,
        at: 10,
        receipt: u.id,
        stable: true,
        milestones: mapping(u.measures, () => 10),
        resources: study.resources,
      })),
      destination: rows("destination", (u) => ({
        submissions: 1,
        complete: true,
        duplicates: 0,
        independent: true,
        final: true,
        at: 9,
        receipt: u.id,
      })),
      local: rows("local", (u) => ({
        site: u.site,
        accepted: true,
        at: 10,
        receipt: u.id,
        eligibleAt: 3,
        grant: u.scope,
        uses: [{ id: u.id, at: 10, independent: true, live: true, accepted: true, withdrawn: false }],
      })),
      controller: rows("controller", (u) => ({
        reversed: false,
        reconciled: true,
        profit: 1,
        policy: u.policy,
        lines: [{ id: u.id, unit: u.id, at: 12, actual: 4, without: 3, final: true }],
        receipts: [u.id],
        currency: "USD",
        firstFullYear: true,
      })),
      treasury: rows("treasury", (u) => ({
        complete: true,
        cash: 1,
        policy: u.policy,
        lines: [{ id: u.id, unit: u.id, at: 15, actual: 3, without: 2, final: true }],
        currency: "USD",
        fixedTail: true,
      })),
      cost: rows("cost", () => ({
        cost: mapping(costCategories, () => 1),
        personMs: 3,
        provisionedMs: 1,
        cpuMicros: 1,
        loss: 1,
        wrongExposure: 0,
        blockedMs: 5,
        supportMs: 2,
        installationMs: 8,
        residentSamples: [10],
        matchedIdle: 5,
      })),
    };
  });
  const proof = {
    evidenceDigest: trust.evidenceDigest,
    commercialJourney: true,
    originalNegativeCases: true,
    currentRights: true,
    effectiveCorrections: true,
    recovery: true,
    offboarding: true,
    allCostsCharged: true,
    independentClusters: true,
    unseenSites: true,
    noInterference: true,
    withheldPassed: true,
    holdout: registration.holdout,
    noEarlyStop: true,
    strongestMatched: true,
    noOmissions: true,
    originalFloors: registration.floors,
    inherited: mapping(capabilities, () => true),
    floors: mapping(floors, () => true),
  };
  const bundle = {
    registration: packet("registrar", trust.studyId, registration),
    source: packet("source", key, study),
    release,
    arms,
    adjudication: packet("evaluator", [key, digest(release), digest(arms)], proof),
  };
  trust.registrationDigest = key;
  trust.offeredUnitIds = units.map(u => u.id);
  return { trust, bundle };
}

test("15 capability gates and four separate programme claims never borrow a missing comparator", () => {
  assert.equal(capabilities.length, 16);
  assert.equal(measures.filter((x) => x.capability !== "PROGRAMME").length, 50);
  assert.equal(adjudicate(identity, null, undefined, registry).status, "UNSCORED");
  assert.equal(unscored("missing").measures.length, 54);
  const { trust, bundle } = fixture();
  const evaluation = adjudicate(identity, trust, bundle, registry);
  assert.equal(evaluation.measures.length, 54);
  assert(evaluation.measures.every((r) => r.status === "UNSCORED"));
  assert.throws(() => adjudicate({ ...identity, tree: "c".repeat(40) }, trust, bundle, registry));
  const changed = structuredClone(bundle);
  changed.arms.X.destination.body.pop();
  assert.throws(() => adjudicate(identity, trust, changed, registry), /signature/);
  delete bundle.arms.candidate.controller;
  assert.equal(adjudicate(identity, trust, bundle, registry).reason, "FINANCE_MISSING");
});
test("an installer, a producer and a renamed duplicate key cannot adjudicate", () => {
  const { trust } = fixture();
  for (const role of ["producer", "installer", "controller"]) {
    assert.throws(
      () => readers({ ...trust, evaluator: { ...trust[role], principal: "another name" } }),
      /separation/,
    );
  }
});
test("paused and reversed sites consume all hours and remain censored", () => {
  const sample = (id, status, ms) =>
    reconstruct(
      { id, weight: 1, severity: 7, start: 1, deadline: 12 },
      { id, status, at: status === "paused" ? null : 11, receipt: id, localReadback: true, sustained: true },
      { id, installationMs: ms, cost: mapping(costCategories, () => 1) },
      { id, reversed: id === "reversed" },
    );
  const group = [
    sample("a", "accepted", 3600000),
    sample("b", "paused", 7200000),
    sample("reversed", "accepted", 3600000),
  ];
  const calc = (id, limits) => estimate(metric(id), [group], limits, 1000);
  assert.throws(() =>
    calc("C15-H1", [
      [3600000, 3600000],
      [14400000, 14400000],
    ]),
  );
  assert.equal(
    calc("C15-H1", [
      [0, 10800000],
      [0, 14400000],
    ]).estimate,
    0.25,
  );
  assert.equal(
    calc("C15-H2", [
      [0, 3],
      [1, 1],
    ]).estimate,
    1,
  );
  assert.equal(calc("C15-L1").estimate, Infinity);
  assert.equal(
    calc("PROGRAMME-L3", [
      [0, 21],
      [3, 3],
    ]).estimate,
    14 / 3,
  );
  assert.equal(
    calc("PROGRAMME-L1", [
      [0, 300],
      [0, 3],
    ]).estimate,
    3 * costCategories.length,
  );
});
test("one hundred fold point improvement is insufficient when bounds cross", () => {
  const base = { estimate: 1, lower: 0.9, upper: 1.1 };
  assert.equal(decide(metric("C15-H1"), { estimate: 100, lower: 98, upper: 102 }, base), "INCONCLUSIVE");
  assert.equal(decide(metric("C15-H1"), { estimate: 150, lower: 125, upper: 160 }, base), "MET");
  assert.equal(decide(metric("PROGRAMME-L1"), { estimate: 0.007, lower: 0.006, upper: 0.008 }, base), "MET");
  assert.equal(decide(metric("PROGRAMME-L1"), base, { ...base, lower: 0 }), "UNSCORED");
});

test("timing power is independent of exact consolidated firm-year money", () => {
  const timing = metric("PROGRAMME-L2");
  const upper = n => estimate(timing, Array.from({ length: n }, () => [{ elapsed: 10 }]), [], 7776).upper;
  assert.equal(upper(2390), Infinity);
  assert.equal(upper(2391), 10);
  const m = metric("C14-H1");
  const rows = Array.from({ length: 91 }, (_, i) => ({ id: String(i), settled: true, finance: { profit: "100000000000000" } }));
  const ids = rows.map(r => r.id);
  assert.equal(Number.isSafeInteger(90 * 1e14), true);
  assert.equal(Number.isSafeInteger(91 * 1e14), false);
  assert.equal(firmYear(m, rows, ids), "9100000000000000");
  assert.equal(firmYear(m, rows.slice(1), ids), null);
  assert.equal(firmYear(m, [{ ...rows[0], finance: { ...rows[0].finance, disputed: true } }, ...rows.slice(1)], ids), null);
  const x = "1400000000000";
  assert.equal(decideFirmYear(m, "140000000000000", x), "MET");
  assert.equal(decideFirmYear(m, "140000000000001", x), "MET");
  assert.equal(decideFirmYear(m, "139999999999999", x), "FAILED");
  assert.equal(decideFirmYear(m, "0", "0"), "UNSCORED");
  assert.equal(decideFirmYear(m, "0", x), "FAILED");
  assert.equal(decideFirmYear(m, null, x), "UNSCORED");
  assert.equal(decideFirmYear(metric("C14-H2"), "300", "3"), "MET");
});

test("agreement on the same source cannot replace the independent offer roster", () => {
  const { trust, bundle } = fixture();
  assert.equal(adjudicate(identity, { ...trust, offeredUnitIds: undefined }, bundle, registry).reason, "INDEPENDENT_OFFER_ROSTER_MISSING");
  assert.throws(() => adjudicate(identity, { ...trust, offeredUnitIds: [...trust.offeredUnitIds, "omitted"] }, bundle, registry), /Incomplete population/);
});
