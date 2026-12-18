import assert from "node:assert/strict";
import test from "node:test";
import { histories, coverageOf, policy, demonstrate, informationSets } from "./history-oracle.mjs";
test("two exception roster is fixed without either solver", () => {
  const masks = (n) => [...histories("0000000", n)].map((r) => r.label + ":" + r.vector);
  const partial = masks(1),
    full = masks(2);
  assert.deepEqual(coverageOf("0000000", 2, partial), {
    status: "INCOMPLETE",
    expected: 58,
    missing: 42,
    extra: 0,
    duplicates: 0,
  });
  assert.equal(coverageOf("0000000", 2, [...full, full[0]]).status, "INCOMPLETE");
  assert.equal(coverageOf("0000000", 2, null).status, "UNRESOLVED");
  assert.equal(coverageOf("0000000", 2, full).status, "COMPLETE");
  assert.equal(demonstrate().large.total, 65536);
});

test("one useful permitted answer separates three pairwise feasible but jointly impossible choices", () => {
  const roots = ["AB", "BC", "AC"].map((s, i) => ({
    id: String(i),
    allowed: [...s],
    events: [
      {
        actor: "reviewer",
        authorized: true,
        learned: 4,
        committed: 3,
        effective: 3,
        expires: 6,
        revoked: null,
        subject: "permitted-class",
        value: i === 2,
      },
    ],
  }));
  const chosen = { 0: "B", 1: "B", 2: "A" };
  assert.equal(policy(roots, "reviewer", 4, chosen).length, 2);
  assert.deepEqual(informationSets(roots, "reader", 4)[0].lawful, []);
  for (const edit of [
    (e) => (e.learned = 5),
    (e) => (e.authorized = false),
    (e) => (e.revoked = 4),
    (e) => (e.expires = 4),
    (e) => (e.effective = 6),
    (e) => (e.committed = 5),
  ]) {
    const modified = structuredClone(roots);
    modified.forEach((r) => edit(r.events[0]));
    assert.throws(() => policy(modified, "reviewer", 4, chosen), /Future/);
    assert.throws(() => policy(modified, "reviewer", 4, { 0: "B", 1: "B", 2: "B" }), /lawful/);
  }
});
