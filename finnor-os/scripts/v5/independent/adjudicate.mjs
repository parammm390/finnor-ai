// L9. Offline only. Trust anchors are provided by the authorized external
// runner. This module has no signing keys, approval route or product imports.
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import { measures, floors, estimate, reconstruct, decide, exactDollars, firmYear, decideFirmYear } from "./measurements.mjs";

export const digest = (body) => createHash("sha256").update(JSON.stringify(body)).digest("hex");
const roles = [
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
];
const token = (x) => assert(typeof x === "string" && x.length > 0);
const hex = (x) => assert.match(x, /^[a-f0-9]{64}$/);
const sameSet = (xs, ys) => {
  assert.equal(new Set(xs).size, xs.length, "Duplicate identity");
  assert.deepEqual([...xs].sort(), [...ys].sort(), "Incomplete population");
};
const exactMap = (rows, units) => {
  const ids = rows.map((r) => r.id);
  sameSet(
    ids,
    units.map((r) => r.id),
  );
  return new Map(rows.map((r) => [r.id, r]));
};
const nonnegative = (x) => assert(Number.isSafeInteger(x) && x >= 0);

export function readers(trust) {
  const principals = new Set(trust.excludedPrincipals);
  const keys = new Set(trust.excludedKeys);
  assert(principals.size >= 2 && keys.size >= 2);
  for (const value of principals) token(value);
  for (const value of keys) hex(value);
  const trusted = new Map();
  for (const role of roles) {
    const { principal, publicKey } = trust[role];
    token(principal);
    const key = createPublicKey(publicKey);
    assert.equal(key.asymmetricKeyType, "ed25519");
    const fingerprint = createHash("sha256")
      .update(key.export({ type: "spki", format: "der" }))
      .digest("hex");
    assert(!keys.has(fingerprint) && !principals.has(principal), "Signer separation required");
    keys.add(fingerprint);
    principals.add(principal);
    trusted.set(role, key);
  }
  return (role, packet, context) => {
    const bytes = Buffer.from(JSON.stringify(["finnor-evaluation-v1", role, context, packet.body]));
    assert(
      verify(null, bytes, trusted.get(role), Buffer.from(packet.signature, "base64")),
      "Invalid independent signature",
    );
    return packet.body;
  };
}

export function unscored(reason) {
  return { status: "UNSCORED", reason, measures: measures.map(({ id }) => ({ id, status: "UNSCORED" })) };
}

function firstUse(unit, observed, local, money, asOf) {
  assert(unit.site && unit.windows.length > 0);
  let previous = unit.deadline;
  for (const [from, to] of unit.windows) {
    nonnegative(from);
    nonnegative(to);
    assert(from === previous && to > from && to <= asOf);
    previous = to;
  }
  const accepted = [];
  const seen = new Set();
  for (const e of local.uses) {
    token(e.id);
    assert(!seen.has(e.id));
    seen.add(e.id);
    nonnegative(e.at);
    assert(e.at >= unit.start && e.at <= asOf);
    if (e.independent === true && e.live === true && e.accepted === true && e.withdrawn === false) {
      assert(money.reconciled && money.receipts.includes(e.id));
      accepted.push(e);
    }
  }
  accepted.sort((a, b) => a.at - b.at);
  if (observed.status === "accepted") {
    const first = accepted[0];
    assert(first && observed.receipt === first.id && observed.at === first.at);
  } else assert(!accepted.some((e) => e.at <= unit.deadline));
  return unit.windows.every(([from, to]) => accepted.some((e) => e.at > from && e.at <= to));
}

function readArm(arm, packet, study, key, read, release) {
  const context = [key, arm, release];
  const data = {};
  for (const role of ["destination", "operations", "cost", "controller", "treasury", "local"]) {
    const source = read(role, packet[role], context);
    data[role] = exactMap(source, study.units);
  }
  const booked = new Set();
  const receipts = new Set(),
    uses = new Set();
  const all = study.units.map((unit) => {
    const at = (role) => data[role].get(unit.id);
    const record = at("operations"),
      dest = at("destination"),
      money = at("controller"),
      bank = at("treasury"),
      local = at("local");
    assert.equal(record.start, unit.start);
    assert.equal(record.deadline, unit.deadline);
    assert.equal(record.scope, unit.scope);
    assert.deepEqual(record.resources, study.resources);
    assert.equal(record.site, unit.site);
    if (unit.book === "C14") {
      assert(money.firstFullYear === true && bank.fixedTail === true);
      assert.equal(money.currency, "USD");
      assert.equal(bank.currency, "USD");
    }
    assert.equal(local.site, unit.site);
    assert.equal(dest.unit, unit.economicId);
    assert.equal(money.unit, unit.economicId);
    assert.equal(bank.unit, unit.economicId);
    nonnegative(dest.submissions);
    assert(dest.submissions <= unit.authorizedWrites);
    if (record.status === "accepted") assert.equal(dest.submissions, unit.authorizedWrites);
    assert(dest.complete === true && dest.duplicates === 0);
    if (record.status === "accepted") {
      token(record.receipt);
      nonnegative(dest.at);
      nonnegative(local.at);
      assert(
        dest.independent === true &&
          dest.final === true &&
          dest.receipt === record.receipt &&
          dest.at >= unit.start &&
          dest.at <= record.at,
      );
      assert(local.accepted === true && local.receipt === record.receipt && local.at === record.at);
      assert(!receipts.has(record.receipt), "Duplicate acceptance");
      receipts.add(record.receipt);
    }
    const observation = { ...record, localReadback: local.accepted === true };
    if (unit.book === "C15") {
      assert.equal(local.eligibleAt, unit.start);
      assert.equal(local.grant, unit.scope);
      nonnegative(at("cost").installationMs);
      assert(at("cost").installationMs > 0);
      for (const e of local.uses) {
        assert(!uses.has(e.id), "Live use counted at multiple sites");
        uses.add(e.id);
      }
      observation.sustained = firstUse(unit, record, local, money, study.asOf);
    }
    const finance = { ...money, cash: bank.cash, tailComplete: bank.complete === true,
      disputed: money.disputed === true || bank.disputed === true };
    if (unit.book === "C14") {
      // Controller and treasury retain independent, signed ledgers against
      // the same without-product policy. Negative adjustments remain charged.
      const incremental = (source, category) => {
        hex(unit.policy);
        assert.equal(source.policy, unit.policy);
        if (!source.lines?.length)
          throw new assert.AssertionError({ message: "Incomplete finance or cash tail" });
        let sum = 0n;
        for (const entry of source.lines) {
          token(entry.id);
          const id = JSON.stringify([category, entry.id]);
          assert(!booked.has(id), "Reused ledger record");
          booked.add(id);
          assert.equal(entry.unit, unit.economicId);
          nonnegative(entry.at);
          assert(entry.at >= unit.start && entry.at <= study.asOf && entry.final === true);
          sum += exactDollars(entry.actual) - exactDollars(entry.without);
        }
        assert.equal(exactDollars(source[category]), sum);
        return sum.toString();
      };
      finance.profit = incremental(money, "profit");
      finance.cash = incremental(bank, "cash");
    }
    const row = reconstruct(unit, observation, at("cost"), finance);
    if (["PROGRAMME", "C14", "C15"].includes(unit.book)) assert(row.settled, "Incomplete finance or cash tail");
    if (record.at !== null) assert(record.at <= study.asOf);
    return row;
  });
  return new Map(all.map((r) => [r.id, r]));
}

const verdict = (states) =>
  states.includes("FAILED")
    ? "FAILED"
    : states.includes("UNSCORED")
      ? "UNSCORED"
      : states.includes("INCONCLUSIVE")
        ? "INCONCLUSIVE"
        : states.length
          ? "MET"
          : "UNSCORED";

function compare(study, arms, proof, challengers) {
  const strata = study.strata;
  sameSet(strata, [...new Set(study.units.map((u) => u.stratum))]);
  assert(strata.includes("ordinary") && strata.includes("adverse"));
  const grid = study.loads;
  assert(grid.length >= 2 && grid.every((x, i) => Number.isSafeInteger(x) && x > 0 && (!i || x > grid[i - 1])));
  // Two directions on both components plus tails, arms, grid and strata.
  const family = 8 * measures.length * arms.size * (grid.length + 1) * strata.length;
  const results = measures.map((m) => {
    const groups = [];
    const refs = ["X", ...challengers[m.capability]];
    if (["profit", "cash"].includes(m.metric)) {
      const ids = study.units.filter(u => u.book === m.capability && u.measures.includes(m.id)).map(u => u.id);
      const totals = Object.fromEntries(["candidate", ...refs].map(name => [
        name, proof.firmYearComplete === true ? firmYear(m, ids.map(id => arms.get(name).get(id)), ids) : null,
      ]));
      for (const ref of refs) groups.push({ ref, status: decideFirmYear(m, totals.candidate, totals[ref]) });
      if (proof.inherited[m.capability] !== true || !floors.every(f => proof.floors[f] === true)) groups.push({ status: "FAILED" });
      return { id: m.id, status: verdict(groups.map(g => g.status)), totals, groups };
    }
    const loads = m.metric === "capacity" ? grid : [0];
    for (const stratum of strata) {
      const byArm = new Map();
      for (const name of ["candidate", ...refs]) {
        const eligible = [];
        const rows = arms.get(name);
        for (const load of loads) {
          const units = study.units.filter(
            (u) =>
              u.book === m.capability &&
              u.load === load &&
              u.stratum === stratum &&
              (["C15", "PROGRAMME"].includes(m.capability) || u.measures.includes(m.id)),
          );
          const groups = new Map();
          const sites = new Set();
          for (const unit of units) {
            if (m.capability === "C15") {
              assert(!sites.has(unit.site), "Repeated installation site");
              sites.add(unit.site);
            }
            if (!groups.has(unit.cluster)) groups.set(unit.cluster, []);
            groups.get(unit.cluster).push(rows.get(unit.id));
          }
          const clusters = [...groups.values()];
          assert(clusters.length === study.clusterCount && clusters.length >= 2);
          if (load)
            assert(
              clusters.every((c) => c.length === load),
              "Demand curve changed",
            );
          if (m.capability === "C15")
            for (const c of clusters) {
              const support = c.reduce((n, r) => {
                nonnegative(r.meter.supportMs);
                return n + r.meter.supportMs;
              }, 0);
              assert(support <= study.supportMs);
            }
          const stable = clusters.every((c) => c.every((r) => r.observation.stable === true));
          const interval = estimate(m, clusters, study.limits[m.id], family);
          groupsForReport(name, load, stable, interval, clusters);
          if ((!load && !["C06", "C10"].includes(m.capability)) || stable) eligible.push(interval);
        }
        if (eligible.length && eligible.every((v) => v.lower !== null)) {
          const best = (field) => Math.max(...eligible.map((x) => x[field]));
          byArm.set(name, { lower: best("lower"), upper: best("upper"), estimate: best("estimate") });
        }
      }
      function groupsForReport(arm, load, stable, interval, clusters) {
        const rows = clusters.flat();
        groups.push({
          arm,
          stratum,
          load,
          stable,
          interval,
          offered: rows.length,
          accepted: rows.filter((r) => r.accepted).length,
          weight: rows.reduce((n, r) => n + (r.accepted ? r.weight : 0), 0),
          totalCost: rows.reduce((n, r) => n + r.cost, 0),
        });
      }
      for (const ref of refs) {
        const left = byArm.get("candidate"),
          right = byArm.get(ref);
        const state = left && right ? decide(m, left, right) : "UNSCORED";
        groups.push({ stratum, ref, status: state });
      }
    }
    const checks = groups.filter((r) => r.status).map((r) => r.status);
    if (proof.inherited[m.capability] !== true) checks.push("FAILED");
    if (!floors.every((f) => proof.floors[f] === true)) checks.push("FAILED");
    return { id: m.id, status: verdict(checks), groups };
  });
  return { status: verdict(results.map((r) => r.status)), measures: results, comparisons: family };
}

// Each signed domain has a distinct authorized key. An externally timestamped
// registration freezes cases, negative controls, rights and stopping rules.
// Reissues of the registration or substitution of another build invalidate it.
export function adjudicate(identity, trust, bundle, registry) {
  if (!bundle?.arms?.X) return unscored("LIVE_X_MISSING");
  if (!bundle.arms.candidate) return unscored("CANDIDATE_MISSING");
  if (Object.values(bundle.arms).some((a) => !a?.controller || !a?.treasury))
    return unscored("FINANCE_MISSING");
  const read = readers(trust);
  const registration = read("registrar", bundle.registration, trust.studyId);
  const key = digest(registration);
  assert.equal(key, trust.registrationDigest);
  assert.equal(registration.registry, digest(registry));
  assert.equal(registration.measures, digest(measures));
  assert.equal(registry.records.length, 15);
  for (const x of [
    "rights",
    "clocks",
    "resources",
    "workload",
    "negatives",
    "holdout",
    "power",
    "stopping",
    "expectedReadbacks",
    "floors",
  ])
    hex(registration[x]);
  assert.equal(registration.method, "bounded-independent-clusters-v1");
  nonnegative(registration.closedAt);
  nonnegative(registration.firstExposure);
  assert(registration.closedAt < registration.firstExposure);
  const study = read("source", bundle.source, key);
  assert.equal(digest(study), registration.workload);
  assert.equal(digest(study.resources), registration.resources);
  if (!trust.offeredUnitIds) return unscored("INDEPENDENT_OFFER_ROSTER_MISSING");
  sameSet(study.units.map(u => u.id), trust.offeredUnitIds);
  nonnegative(study.asOf);
  nonnegative(study.supportMs);
  assert(study.supportMs > 0 && study.asOf <= trust.asOf);
  const ids = new Set(),
    economic = new Set(),
    installationSites = new Set(),
    sites = new Map();
  for (const u of study.units) {
    for (const name of ["id", "cluster", "site", "stratum", "economicId", "scope"]) token(u[name]);
    assert(!ids.has(u.id));
    ids.add(u.id);
    if (u.book !== "PROGRAMME") {
      assert(u.measures.length > 0);
      for (const id of u.measures) assert(measures.some((m) => m.id === id && m.capability === u.book));
    }
    if (u.book === "C15") {
      assert(!installationSites.has(u.site), "Repeated installation");
      installationSites.add(u.site);
    }
    if (sites.has(u.site)) assert.equal(sites.get(u.site), u.cluster, "One site was split across clusters");
    sites.set(u.site, u.cluster);
    const e = JSON.stringify([u.book, u.load, u.economicId]);
    assert(!economic.has(e), "Split economic unit");
    economic.add(e);
    assert(u.start >= registration.firstExposure && u.deadline <= study.asOf);
    assert(u.load === 0 || (u.book === "PROGRAMME" && study.loads.includes(u.load)));
    assert([0, 1].includes(u.authorizedWrites));
  }
  sameSet([...new Set(study.units.map((u) => u.book))], [...new Set(measures.map((m) => m.capability))]);
  const release = read("release", bundle.release, key);
  assert.deepEqual(release.candidate.source, identity);
  if (release.X?.live !== true || release.X.qualifiedV5 !== true || release.X.sameTechniques !== true)
    return unscored("LIVE_X_UNQUALIFIED");
  const arms = new Map();
  const challengers = registration.challengers;
  for (const capability of new Set(measures.map((m) => m.capability))) {
    const list = challengers[capability];
    assert(list.length > 0 && list.every((n) => n !== "candidate" && n !== "X"));
    sameSet(list, [...new Set(list)]);
    const contender = registration.frontiers[capability];
    hex(contender.comparison);
    assert(contender.bestMatched === true);
    if (capability !== "PROGRAMME") {
      const record = registry.records.find((r) => r.capability === Number(capability.slice(1)));
      sameSet(contender.considered, record.contenders);
    }
  }
  const names = ["candidate", "X", ...new Set(Object.values(challengers).flat())];
  sameSet(Object.keys(bundle.arms), names);
  for (const arm of names) {
    const descriptor = release[arm];
    if (!descriptor?.live || !descriptor?.comparable || !descriptor?.equipped)
      return unscored("UNQUALIFIED_ARM");
    for (const tag of ["image", "schema", "configuration", "runtime", "dataCut"]) hex(descriptor[tag]);
    assert(descriptor.live === true && descriptor.comparable === true && descriptor.equipped === true);
    assert.equal(descriptor.dataCut, release.candidate.dataCut);
    assert.equal(descriptor.permissions, registration.rights);
    assert.equal(descriptor.clocks, registration.clocks);
    assert.equal(descriptor.resources, registration.resources);
    try {
      arms.set(arm, readArm(arm, bundle.arms[arm], study, key, read, descriptor));
    } catch (error) {
      if (error instanceof assert.AssertionError && error.message === "Incomplete finance or cash tail")
        return unscored("FINANCE_INCOMPLETE");
      throw error;
    }
  }
  const proof = read("evaluator", bundle.adjudication, [key, digest(bundle.release), digest(bundle.arms)]);
  hex(trust.evidenceDigest);
  assert.equal(proof.evidenceDigest, trust.evidenceDigest);
  for (const k of [
    "commercialJourney",
    "originalNegativeCases",
    "currentRights",
    "effectiveCorrections",
    "recovery",
    "offboarding",
    "allCostsCharged",
  ])
    assert.equal(proof[k], true, "Missing independent evaluation");
  assert(proof.independentClusters === true && proof.unseenSites === true && proof.noInterference === true);
  assert(proof.withheldPassed === true && proof.holdout === registration.holdout && proof.noEarlyStop === true);
  assert(
    proof.strongestMatched === true &&
      proof.noOmissions === true &&
      proof.originalFloors === registration.floors,
  );
  return compare(study, arms, proof, challengers);
}
