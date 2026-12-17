import assert from "node:assert/strict";
import test from "node:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { adjudicate, digest, readers, unscored, checkSplit, frontier, boundedYear, compareYear } from "./adjudicate.mjs";
import { costCategories, floors, measures, reconstruct, estimate, decide, exactDollars, firmYear, decideFirmYear } from "./measurements.mjs";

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
function fixture(editDestination = () => {}) {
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
        for (const load of ["PROGRAMME", "C06", "C10"].includes(book) ? [0, ...loads] : [0])
          for (let i = 0; i < (load || 1); i++) {
            const id = String(units.length),
              labels = measures
                .filter(
                  (m) =>
                    m.capability === book &&
                    (book === "PROGRAMME" || load > 0 === ["closures", "freshCommits"].includes(m.metric)),
                )
                .map((m) => m.id);
            units.push({
              id,
              book,
              stratum,
              cluster,
              block: cluster,
              condition: cluster === "u" ? "cold" : "warm",
              load,
              site: "s" + id,
              scope: "operator",
              economicId: id,
              start: cluster === "u" ? 3 : 23,
              deadline: cluster === "u" ? 20 : 40,
              perimeter: digest("demo"),
              yearEnd: 42,
              tailEnd: 48,
              windows: [[cluster === "u" ? 20 : 40, 50]],
              weight: 1,
              severity: 4,
              policy: digest("policy"),
              authorizedWrites: 1,
              measures: labels,
              clocks: mapping(labels, () => ({
                start: cluster === "u" ? 3 : 23,
                deadline: cluster === "u" ? 20 : 40,
              })),
              idle: 5,
            });
          }
  const study = {
    units,
    populations: mapping(measures.map(m => m.id), id => {
      const m = metric(id);
      const grid = ["capacity", "closures", "freshCommits"].includes(m.metric) ? loads : [0];
      return mapping(strata, stratum => mapping(grid, load => ({
        clusters: ["u", "v"],
        offered: units.filter(u => u.book === m.capability && u.stratum === stratum && u.load === load &&
          (u.book === "PROGRAMME" || u.measures.includes(id))).map(u => u.id),
      })));
    }),
    stability: { oldestAge: 10, ready: 10, freshness: 10, fairWait: 12 },
    split: {
      trainingSites: ["old"],
      trainingThrough: 2,
      sites: units.map((u) => u.site),
      blocks: [
        { id: "u", start: 3, end: 20 },
        { id: "v", start: 23, end: 40 },
      ],
    },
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
  trust.populationsDigest = digest(study.populations);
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
      considered: registry.records[Number(c.slice(1)) - 1]?.contenders ?? ["whole team"],
      disposition: (registry.records[Number(c.slice(1)) - 1]?.contenders ?? ["whole team"]).map(
        (name, i) => ({
          name,
          arm: i ? null : "team",
          exclusion: i ? "fixture-only" : null,
          evidence: digest(name),
        }),
      ),
    })),
    ...mapping(
      ["rights", "clocks", "negatives", "holdout", "power", "stopping", "expectedReadbacks", "floors"],
      digest,
    ),
  };
  registration.holdout = digest(study.split);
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
    ...mapping(["image", "schema", "configuration", "policy", "runtime", "dataCut"], (k) =>
      digest([k, k === "dataCut" ? "same" : arm]),
    ),
  }));
  const release = packet("release", key, releases);
  trust.comparisonArmsDigest = digest(releases);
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
        start: u.start,
        deadline: u.deadline,
        block: u.block,
        condition: u.condition,
        scheduledAt: u.start,
        backlogIn: 0,
        backlogOut: 0,
        oldestAge: 0,
        ready: 2,
        freshness: 3,
        fairWait: 1,
        status: "accepted",
        scope: u.scope,
        at: u.start + 7,
        receipt: u.id,
        stable: true,
        milestones: mapping(u.measures, () => u.start + 7),
        resources: study.resources,
      })),
      destination: rows("destination", (u) => {
        const result = {
          submissions: 1,
          complete: true,
          duplicates: 0,
          independent: true,
          final: true,
          at: u.start + 6,
          receipt: u.id,
        };
        if (u.book === "C11") Object.assign(result, {
          release: digest(releases[arm]), materialChange: u.economicId, qualified: true,
          milestones: mapping(["C11-L1", "C11-L2", "C11-L3"], id => ({
            start: u.start, at: u.start + 7, evidence: digest([u.id, id]),
            kind: { "C11-L1": "safe-serving", "C11-L2": "verified-production", "C11-L3": "reproduced-verdict" }[id],
          })),
        });
        editDestination(result, u);
        return result;
      }),
      local: rows("local", (u) => ({
        site: u.site,
        accepted: true,
        at: u.start + 7,
        receipt: u.id,
        eligibleAt: u.start,
        status: "accepted",
        grantIssuedAt: u.start,
        consentAt: u.start + 1,
        healthAt: u.start + 2,
        integration: "healthy",
        harm: 0,
        withdrawnAt: null,
        grant: u.scope,
        uses: [
          { id: u.id, at: u.start + 7, independent: true, live: true, accepted: true, withdrawn: false },
        ],
      })),
      controller: rows("controller", (u) => ({
        reversed: false,
        reconciled: true,
        profit: 1,
        policy: u.policy,
        lines: [{ id: u.id, unit: u.id, at: u.start + 9, actual: 4, without: 3, final: true }],
        receipts: [u.id],
        currency: "USD",
        firstFullYear: true,
        perimeter: u.perimeter,
        priorRevenueUSD: 100_000_000_000,
        cutoff: u.yearEnd,
      })),
      treasury: rows("treasury", (u) => ({
        complete: true,
        cash: 1,
        policy: u.policy,
        lines: [{ id: u.id, unit: u.id, at: u.start + 12, actual: 3, without: 2, final: true }],
        currency: "USD",
        fixedTail: true,
        perimeter: u.perimeter,
        cutoff: u.tailEnd,
      })),
      cost: rows("cost", () => ({
        cost: mapping(costCategories, () => 1),
        personMs: 12,
        attempts: 1,
        spillBytes: 0,
        deferredMs: 0,
        remoteMs: 0,
        recoveryMs: 0,
        discardedTokens: 0,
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
  for (const field of ["image", "schema", "configuration", "policy", "runtime", "dataCut"]) {
    const expected = structuredClone(bundle.release.body);
    expected.candidate[field] = digest("other");
    assert.throws(() => adjudicate(identity, { ...trust, comparisonArmsDigest: digest(expected) }, bundle, registry), /Unpinned release/);
  }
  const changed = structuredClone(bundle);
  changed.arms.X.destination.body.pop();
  assert.throws(() => adjudicate(identity, trust, changed, registry), /signature/);
  delete bundle.arms.candidate.controller;
  assert.equal(adjudicate(identity, trust, bundle, registry).reason, "FINANCE_MISSING");
});
test("a matching signature cannot replace a missing population or stale release observation", () => {
  const { trust, bundle } = fixture();
  const populations = structuredClone(bundle.source.body.populations);
  populations["C15-H1"].adverse[0].offered.push("missing");
  assert.throws(() => adjudicate(identity, { ...trust, populationsDigest: digest(populations) }, bundle, registry), /Wrong registered populations/);
  for (const change of [
    r => r.release = digest("previous"),
    r => r.milestones["C11-L2"].start++,
    r => r.milestones["C11-L1"].kind = "reproduced-verdict",
    r => r.qualified = false,
  ]) {
    const changed = fixture((r, u) => { if (u.book === "C11") change(r); });
    assert.throws(() => adjudicate(identity, changed.trust, changed.bundle, registry));
  }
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

test("unseen site and future block commitments cannot be replaced by evaluator flags", () => {
  const { bundle } = fixture();
  const study = bundle.source.body,
    reg = bundle.registration.body;
  assert.equal(checkSplit(study, reg).timeBlocks, 2);
  for (const change of [
    (s) => s.split.trainingSites.push(s.units[0].site),
    (s) => (s.split.trainingThrough = 3),
    (s) => (s.units[0].block = "v"),
    (s) => (s.split.blocks[1].start = 20),
    (s) => s.split.sites.pop(),
    (s) => s.units.pop() && (s.units = s.units.filter((x) => x.cluster !== "u")),
  ]) {
    const s = structuredClone(study);
    change(s);
    assert.throws(() => checkSplit(s, { ...reg, holdout: digest(s.split) }));
  }
});

test("strongest eligible point and simultaneous limiting contrast can differ", () => {
  const refs = ["X", "team", "specialist"];
  const arms = new Map([
    ["X", { estimate: 8, lower: 7, upper: 9 }],
    ["team", { estimate: 10, lower: 8, upper: 12 }],
    ["specialist", { estimate: 6, lower: 5, upper: 18 }],
  ]);
  assert.deepEqual(frontier(metric("C15-H1"), refs, arms), { point: "team", limitingBound: "specialist" });
  assert.deepEqual(frontier(metric("PROGRAMME-L2"), refs, arms), {
    point: "specialist",
    limitingBound: "specialist",
  });
  arms.delete("X");
  assert.equal(frontier(metric("C15-H2"), refs, arms).point, null);
});

test("zero events cannot certify a zero risk bound, a stalled offer cannot disappear", () => {
  const groups = Array.from({ length: 1000 }, () => [
    { failed: 0, unit: { severity: 1 }, accepted: true, elapsed: 5 },
  ]);
  const risk = estimate(
    metric("PROGRAMME-L3"),
    groups,
    [
      [0, 1],
      [1, 1],
    ],
    5400,
  );
  assert(risk.upper > 0 && risk.lower === 0);
  groups[0][0].elapsed = Infinity;
  const tail = estimate(metric("PROGRAMME-L2"), groups, undefined, 5400);
  assert.equal(tail.censored, 1);
  assert.equal(tail.acceptedOnlyN, 999);
  assert.equal(tail.acceptedOnlyP95, 5);
  assert.equal(tail.upper, Infinity);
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

test("paired registers cannot omit 42 original offers or collapse simultaneous firm-year uncertainty", () => {
  const m = metric("C14-H1");
  for (const value of [Number.MAX_SAFE_INTEGER + 1, "1".repeat(39), "-0", "1.0"]) assert.throws(() => exactDollars(value));
  const ids = Array.from({length: 58}, (_, i) => String(i));
  const rows = ids.map(id => ({ id, settled: true, finance: { profit: "100000000000000",
    profitBounds: [99999999999999n, 100000000000001n] } }));
  assert.equal(boundedYear(m, rows.slice(0, 16), ids), null);
  const full = boundedYear(m, rows, ids);
  assert.equal(full.total, "5800000000000000");
  assert.equal(full.lower, "5799999999999942");
  const ref = { lower: "58000000000000", upper: "58000000000000" };
  assert.equal(compareYear(m, full, ref), "INCONCLUSIVE");
  assert.equal(compareYear(m, { ...full, lower: full.total }, ref), "MET");
  assert.equal(compareYear(m, full, { ...ref, lower: "0" }), "UNSCORED");
  rows[0].finance.profitBounds = null;
  assert.equal(boundedYear(m, rows, ids), null);
});
