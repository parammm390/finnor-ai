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
  // Count the first supported acceptance only once. Revocation ends continuous use.
  if (local.withdrawnAt !== null) {
    nonnegative(local.withdrawnAt);
    assert(local.withdrawnAt >= unit.start && local.withdrawnAt <= asOf);
    assert(accepted.every((e) => e.at < local.withdrawnAt));
    if (local.withdrawnAt <= previous) return false;
  }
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
    assert.equal(record.block, unit.block);
    assert.equal(record.scheduledAt, unit.start);
    assert.equal(record.condition, unit.condition);
    assert.equal(local.status, record.status);
    const bill = at("cost");
    // The per-offer accounting already includes failed work and every retry.
    for (const name of [
      "personMs",
      "provisionedMs",
      "cpuMicros",
      "blockedMs",
      "installationMs",
      "supportMs",
      "attempts",
      "spillBytes",
      "deferredMs",
      "remoteMs",
      "recoveryMs",
      "discardedTokens",
    ])
      nonnegative(bill[name]);
    assert(bill.attempts >= dest.submissions && bill.personMs >= bill.installationMs + bill.supportMs);
    if (unit.load) {
      for (const name of ["backlogIn", "backlogOut", "oldestAge", "freshness", "ready", "fairWait"])
        nonnegative(record[name]);
    }
    if (unit.book === "C14") {
      assert(money.firstFullYear === true && bank.fixedTail === true);
      assert.equal(money.priorRevenueUSD, 100_000_000_000);
      assert.equal(money.perimeter, unit.perimeter);
      hex(unit.perimeter);
      assert.equal(bank.perimeter, unit.perimeter);
      assert(unit.start < unit.yearEnd && unit.yearEnd <= unit.tailEnd && unit.tailEnd <= study.asOf);
      assert.equal(money.cutoff, unit.yearEnd);
      assert.equal(bank.cutoff, unit.tailEnd);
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
    if (unit.book === "C11" && record.status === "accepted") {
      assert.equal(dest.release, digest(release), "Unmatched production observation");
      assert.equal(dest.materialChange, unit.economicId);
      assert.equal(dest.qualified, true);
      for (const id of unit.measures) {
        if (id === "C11-H1") continue;
        const witness = dest.milestones[id];
        assert.equal(witness.start, unit.clocks[id].start);
        assert.equal(witness.at, record.milestones[id]);
        assert.equal(witness.kind, {
          "C11-L1": "safe-serving", "C11-L2": "verified-production", "C11-L3": "reproduced-verdict",
        }[id]);
        hex(witness.evidence);
      }
    }
    if (unit.book === "C15") {
      assert.equal(local.eligibleAt, unit.start);
      assert.equal(local.grantIssuedAt, unit.start);
      if (record.status === "accepted") {
        assert(local.consentAt >= unit.start && local.consentAt <= record.at);
        assert(local.healthAt >= local.consentAt && local.healthAt <= record.at);
        assert.equal(local.integration, "healthy");
        assert.equal(local.harm, 0);
      }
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
        let sum = 0n, lower = 0n, upper = 0n;
        let complete = source.disputed === false;
        for (const entry of source.lines) {
          token(entry.id);
          const id = JSON.stringify([category, entry.id]);
          assert(!booked.has(id), "Reused ledger record");
          booked.add(id);
          assert.equal(entry.unit, unit.economicId);
          nonnegative(entry.at);
          assert(entry.at >= unit.start && entry.at <= source.cutoff && entry.final === true);
          const actual = exactDollars(entry.actual), baseline = exactDollars(entry.without);
          sum += actual - baseline;
          if (entry.withoutMin == null || entry.withoutMax == null) complete = false;
          else {
            const min = exactDollars(entry.withoutMin), max = exactDollars(entry.withoutMax);
            assert(min <= baseline && baseline <= max, "Invalid counterfactual envelope");
            lower += actual - max;
            upper += actual - min;
          }
        }
        assert.equal(exactDollars(source[category]), sum);
        finance[category + "Bounds"] = complete ? [lower, upper] : null;
        return sum.toString();
      };
      finance.profit = incremental(money, "profit");
      finance.cash = incremental(bank, "cash");
    }
    const row = reconstruct(unit, observation, at("cost"), finance);
    if (["PROGRAMME", "C14", "C15"].includes(unit.book))
      assert(row.settled, "Incomplete finance or cash tail");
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

// Registered site identities are opaque codes, never commercial names.
// A signing fixture can exercise the arithmetic but cannot authorize a split.
export function checkSplit(study, registration) {
  const split = study.split;
  assert.equal(digest(split), registration.holdout);
  const { trainingSites, trainingThrough, blocks, sites } = split;
  sameSet(sites, [...new Set(study.units.map((u) => u.site))]);
  sameSet(trainingSites, [...new Set(trainingSites)]);
  assert(!trainingSites.some((x) => sites.includes(x)), "Training site reused");
  nonnegative(trainingThrough);
  assert(trainingThrough < registration.firstExposure);
  const windows = new Map();
  let previous = trainingThrough;
  for (const { id, start, end } of blocks) {
    token(id);
    nonnegative(start);
    nonnegative(end);
    assert(!windows.has(id) && start > previous && end >= start && end <= study.asOf);
    windows.set(id, { start, end });
    previous = end;
  }
  assert(windows.size > 0);
  const coverage = new Map();
  for (const u of study.units) {
    const window = windows.get(u.block);
    assert(window && u.start >= window.start && u.deadline <= window.end, "Unregistered time block");
    assert(["cold", "warm"].includes(u.condition));
    const group = JSON.stringify([u.book, u.stratum, u.load]);
    if (!coverage.has(group)) coverage.set(group, new Set());
    coverage.get(group).add(u.block);
  }
  for (const found of coverage.values()) sameSet([...found], [...windows.keys()]);
  return { sites: sites.length, timeBlocks: windows.size, clusters: new Set(study.units.map(u => u.cluster)).size };
}

// Maximise sustained output over a precommitted grid. Unfinished load,
// unfair waits or a growing queue cannot be silently declared sustainable.
function sustainable(clusters, limits) {
  for (const key of ["oldestAge", "ready", "freshness", "fairWait"]) nonnegative(limits[key]);
  return clusters.every((rows) => {
    let input = 0,
      output = 0;
    for (const { observation: r } of rows) {
      if (
        r.status === "unfinished" ||
        r.status === "paused" ||
        r.stable !== true ||
        r.oldestAge > limits.oldestAge ||
        r.fairWait > limits.fairWait ||
        r.freshness > limits.freshness ||
        r.ready > limits.ready
      )
        return false;
      input += r.backlogIn;
      output += r.backlogOut;
      assert(Number.isSafeInteger(input) && Number.isSafeInteger(output));
    }
    return output <= input;
  });
}

export function frontier(m, refs, byArm) {
  const ranked = (field) =>
    refs
      .filter((id) => Number.isFinite(byArm.get(id)?.[field]))
      .sort((a, b) => {
        const delta = byArm.get(a)[field] - byArm.get(b)[field];
        return (m.higher ? -delta : delta) || a.localeCompare(b);
      });
  const point = ranked("estimate"),
    binding = ranked(m.higher ? "upper" : "lower");
  return {
    point: point.length === refs.length ? point[0] : null,
    limitingBound: binding.length === refs.length ? binding[0] : null,
  };
}

// Sum simultaneous identification envelopes, not marginal confidence
// intervals. No independence between lines, strata, arms or books is assumed.
export function boundedYear(m, rows, ids) {
  const total = firmYear(m, rows, ids);
  const bounds = rows.map(r => r.finance[m.metric + "Bounds"]);
  if (total === null || bounds.some(b => !b)) return null;
  const [lower, upper] = [0, 1].map(i => bounds.reduce((sum, b) => sum + b[i], 0n).toString());
  return { total, lower, upper };
}

export function compareYear(m, candidate, ref) {
  if (!candidate || !ref) return "UNSCORED";
  const best = decideFirmYear(m, candidate.upper, ref.lower);
  if (best !== "MET") return best;
  return decideFirmYear(m, candidate.lower, ref.upper) === "MET" ? "MET" : "INCONCLUSIVE";
}

function compare(study, arms, proof, challengers) {
  const strata = study.strata;
  sameSet(strata, [...new Set(study.units.map((u) => u.stratum))]);
  assert(strata.includes("ordinary") && strata.includes("adverse"));
  const grid = study.loads;
  assert(
    grid.length >= 2 && grid.every((x, i) => Number.isSafeInteger(x) && x > 0 && (!i || x > grid[i - 1])),
  );
  // Two directions on both components plus tails, arms, grid and strata.
  const family = 8 * measures.length * arms.size * (grid.length + 1) * strata.length;
  const results = measures.map((m) => {
    const groups = [];
    const refs = ["X", ...challengers[m.capability]];
    if (["profit", "cash"].includes(m.metric)) {
      const units = study.units.filter(u => u.book === m.capability);
      const ids = units.map(u => u.id);
      assert(units.every(u => u.measures.includes(m.id)));
      const perimeter = u => [u.perimeter, u.yearEnd, u.tailEnd, u.policy];
      for (const unit of units) assert.deepEqual(perimeter(unit), perimeter(units[0]));
      for (const stratum of strata) {
        const cell = study.populations[m.id][stratum][0];
        const offered = units.filter(u => u.stratum === stratum);
        sameSet(offered.map(u => u.id), cell.offered);
        sameSet([...new Set(offered.map(u => u.cluster))], cell.clusters);
      }
      const totals = Object.fromEntries(["candidate", ...refs].map(name => [
        name, proof.firmYearComplete === true && proof.jointEnvelopes === true
          ? boundedYear(m, ids.map(id => arms.get(name).get(id)), ids) : null,
      ]));
      for (const ref of refs) groups.push({ ref, status: compareYear(m, totals.candidate, totals[ref]) });
      if (proof.inherited[m.capability] !== true || !floors.every(f => proof.floors[f] === true)) groups.push({ status: "FAILED" });
      const status = groups.some(g => g.ref === "X" && g.status === "UNSCORED")
        ? "UNSCORED" : verdict(groups.map(g => g.status));
      return { id: m.id, status, totals, groups };
    }
    const loads = ["capacity", "closures", "freshCommits"].includes(m.metric) ? grid : [0];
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
          const cell = study.populations[m.id][stratum][load];
          sameSet([...groups.keys()], cell.clusters);
          sameSet(units.map(u => u.id), cell.offered);
          assert(clusters.length >= 2);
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
          const stable = load
            ? sustainable(clusters, study.stability)
            : clusters.every((c) => c.every((r) => r.observation.stable === true));
          const interval = estimate(m, clusters, study.limits[m.id], family);
          groupsForReport(name, load, stable, interval, clusters);
          if (!load || stable) eligible.push(interval);
        }
        if (eligible.length && eligible.every((v) => v.lower !== null && v.upper !== null)) {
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
          clusters: clusters.length,
          blocks: [...new Set(rows.map((r) => r.unit.block))],
          offered: rows.length,
          originalStates: Object.fromEntries(
            [...new Set(rows.map((r) => r.observation.status))].map((x) => [
              x,
              rows.filter((r) => r.observation.status === x).length,
            ]),
          ),
          censored: rows.filter((r) => !r.accepted).length,
          installationHours: rows.reduce((n, r) => n + r.meter.installationMs, 0) / 3600000,
          supportHours: rows.reduce((n, r) => n + r.meter.supportMs, 0) / 3600000,
          sustained: rows.filter((r) => r.accepted && r.observation.sustained).length,
          attempts: rows.reduce((n, r) => n + r.meter.attempts, 0),
          accepted: rows.filter((r) => r.accepted).length,
          weight: rows.reduce((n, r) => n + (r.accepted ? r.weight : 0), 0),
          totalCost: rows.reduce((n, r) => n + r.cost, 0),
        });
      }
      groups.push({ stratum, strongest: frontier(m, refs, byArm) });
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
    const referenceUndefined = groups.some((g) => g.ref === "X" && g.status === "UNSCORED");
    return { id: m.id, status: referenceUndefined ? "UNSCORED" : verdict(checks), groups };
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
  hex(trust.populationsDigest);
  assert.equal(digest(study.populations), trust.populationsDigest, "Wrong registered populations");
  assert.equal(digest(study), registration.workload);
  assert.equal(digest(study.resources), registration.resources);
  if (!trust.offeredUnitIds) return unscored("INDEPENDENT_OFFER_ROSTER_MISSING");
  sameSet(study.units.map(u => u.id), trust.offeredUnitIds);
  nonnegative(study.asOf);
  nonnegative(study.supportMs);
  assert(study.supportMs > 0 && study.asOf <= trust.asOf);
  const heldOut = checkSplit(study, registration);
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
    assert(u.load === 0 || (["PROGRAMME", "C06", "C10"].includes(u.book) && study.loads.includes(u.load)));
    assert.equal(new Set(u.measures).size, u.measures.length);
    if (u.book !== "PROGRAMME") {
      for (const id of u.measures) {
        const metric = measures.find((m) => m.id === id);
        assert.equal(u.load > 0, ["closures", "freshCommits"].includes(metric.metric));
      }
    }
    assert([0, 1].includes(u.authorizedWrites));
  }
  sameSet([...new Set(study.units.map((u) => u.book))], [...new Set(measures.map((m) => m.capability))]);
  const release = read("release", bundle.release, key);
  hex(trust.comparisonArmsDigest);
  assert.equal(digest(release), trust.comparisonArmsDigest, "Unpinned release");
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
    // Every named contender has a frozen arm or a signed exclusion.
    sameSet(
      contender.disposition.map((x) => x.name),
      contender.considered,
    );
    for (const c of contender.disposition) {
      token(c.name);
      hex(c.evidence);
      if (c.arm === null) token(c.exclusion);
      else assert(list.includes(c.arm));
    }
    sameSet([...new Set(contender.disposition.map((x) => x.arm).filter((x) => x !== null))], list);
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
    for (const tag of ["image", "schema", "configuration", "policy", "runtime", "dataCut"]) hex(descriptor[tag]);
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
  assert(
    proof.withheldPassed === true && proof.holdout === registration.holdout && proof.noEarlyStop === true,
  );
  assert(
    proof.strongestMatched === true &&
      proof.noOmissions === true &&
      proof.originalFloors === registration.floors,
  );
  return { ...compare(study, arms, proof, challengers), heldOut };
}
