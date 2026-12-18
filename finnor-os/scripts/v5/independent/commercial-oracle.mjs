// Public control from ACCEPT and the design, fixed before collection.
// The supplier's gross USD credit cannot serve as a routing answer, a
// commercial offer, proof of joint backing or a recognized cash outcome.
import assert from "node:assert/strict";
const payable = { v17: 0, v18: 3 };
const plans = [
  ["60", "at-entry", null],
  ["44", "at-entry", "routing"],
  ["39", "fixed", "routing"],
  ["39", "on-collection", "routing"],
];

function reconstruct(revision) {
  return plans.map(([initial, trigger, method]) => {
    const paths = ["early", "late", "absent"].map((collection) => {
      // Clock positions are entry, early invoice, fixed due date, late invoice.
      const points = [];
      let balance = 180 - 36 - payable[revision] - Number(initial);
      points.push(String(balance));
      for (const t of ["early", "fixed", "late"]) {
        if (t === collection) {
          balance += 62;
          if (trigger === "on-collection") balance -= 6;
        }
        if (t === "fixed" && trigger === "fixed") balance -= 6;
        points.push(String(balance));
      }
      return { collection, points };
    });
    return { initial, trigger, method, deferred: trigger === "at-entry" ? "0" : "6", fee: "0", paths };
  });
}
const minimum = (item) => Math.min(...item.paths.flatMap((h) => h.points.map(Number)));
export function verifyCommercial(data, identity) {
  assert.equal(data.source, identity.commit);
  assert.equal(data.tree, identity.tree);
  assert.deepEqual(data.conflict, { move: null, conflict: ["0", "1", "2"] });
  assert.equal(data.rows.length, 3);
  const result = [];
  for (const [i, r] of data.rows.entries()) {
    const revision = i === 0 ? "v17" : "v18";
    assert.equal(r.revision, revision);
    assert.equal(r.work, "original");
    assert.equal(r.deadline, "2026-09-01T12:00:28.000Z");
    const paths = r.alternatives.filter((a) => a.method === "routing" || a.initial === "60");
    assert.equal(paths.length, 4);
    const owner = reconstruct(revision),
      floor = owner.map(minimum);
    const claimed = ["whole", "spot", "fixed", "conditional"].indexOf(r.plan);
    assert.equal(r.checkerPayable, r.plannerPayable);
    assert.equal(r.checker, "CHECKED");
    assert.equal(r.plan, r.selected);
    assert.equal(r.execution, false);
    assert.equal(r.recognition, false);
    assert.equal(Number(r.minimum), minimum(paths[claimed]));
    const omitted = String(payable[revision]) !== r.plannerPayable;
    assert.equal(omitted, i === 2);
    // Match every prefix. The deliberately bad trial has exactly the v17
    // cash streams under a v18 label. Any other error remains a test failure.
    assert.deepEqual(paths, omitted ? reconstruct("v17") : owner);
    const feasible = !omitted && floor[claimed] >= 100;
    assert.equal(feasible, i !== 2);
    assert.equal(r.plan, i === 1 ? "conditional" : "spot");
    result.push({
      revision,
      choice: r.plan,
      checker: r.checker,
      claimed: Number(r.minimum),
      independent: floor[claimed],
      minima: floor,
      missingPayable: payable[revision] - Number(r.plannerPayable),
      disposition: feasible ? "REVIEW_ONLY" : "REJECT",
    });
  }
  return { results: result, originalPaths: 24, commonAction: null, commercialExecution: "OPEN" };
}
