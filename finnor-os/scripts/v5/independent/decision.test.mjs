import test from "node:test";
import assert from "node:assert/strict";
import { liquidity, decision, reconcile } from "./decision.mjs";

const identity = {
  tenant: "demo",
  work: "w",
  unit: "order",
  principal: "p",
  purpose: "review",
  rights: "r2",
  deadline: 28,
  reservation: "slot",
  attempt: "first",
};
const dependencies = {
  version: 18,
  workbook: "sheet-B",
  clause: "B1",
  mandate: "m",
  resource: "pool",
  voteBasis: "b2",
};
const oldVote = { id: "prior", version: 17 };
const original = {
  identity,
  dependencies,
  oldVote,
  answerBy: 8,
  decisionAt: 12,
  retained: 36,
  remaining: 9,
  nominations: ["both", "immediate", "fixed", "contingent"].flatMap((plan) =>
    ["early", "late", "absent"].map((t) => [18, plan, t]),
  ),
};
function sample() {
  const fact = (id, time) => ({
    id,
    identity,
    dependencies,
    allowed: true,
    admitted: true,
    effective: 1,
    learned: time,
    committed: time,
    expires: 29,
    revoked: null,
    route: "B",
    plan: "contingent",
  });
  const event = (at) => ({ at, identity, dependencies, vote: "fresh", remaining: 6 });
  return structuredClone({
    plan: "contingent",
    historicalVote: oldVote,
    answer: { ...fact("answer", 6), certified: true },
    term: {
      ...fact("term", 8),
      enforceable: true,
      deliveryEquivalent: true,
      trigger: "IRREVOCABLE_COLLECTION_62",
    },
    vote: { ...fact("fresh", 10), answer: "answer", term: "term" },
    dispatch: { ...fact("dispatch", 12), vote: "fresh", reserved: true, remaining: 9, cost: 3 },
    submissions: [event(12)],
    destination: { ...event(16), independent: true, final: true, id: "receipt" },
    posting: { ...event(20), id: "line", receipt: "receipt", state: "MATCHED" },
    corrections: [{ ...event(40), id: "reversal", supersedes: "line", state: "REVERSED" }],
  });
}
test("cash minima use every prefix, including the no-collection branch", () => {
  const vectors = [17, 18].map((v) =>
    ["both", "immediate", "fixed", "contingent"].map((plan) =>
      Math.min(...["early", "late", "absent"].map((t) => liquidity(v, plan, t).minimum)),
    ),
  );
  assert.deepEqual(vectors, [
    [84, 100, 99, 105],
    [81, 97, 96, 102],
  ]);
  assert.deepEqual(liquidity(18, "contingent", "absent").balances, [144, 141, 102]);
  assert.equal(liquidity(18, "fixed", "late").minimum, 96);
  assert.equal(liquidity(18, "fixed", "early").minimum, 102);
  assert.equal(decision({ ...original, retained: 39 }, sample()).status, "HOLD");
});
test("timely admission still requires fresh authority, terms and resources", () => {
  assert.equal(decision(original, sample()).status, "ELIGIBLE_FOR_OWNER_REVIEW");
  for (const mutate of [
    (d) => {
      d.answer = null;
    },
    (d) => (d.answer.learned = 9),
    (d) => (d.answer.revoked = 12),
    (d) => (d.answer.allowed = false),
    (d) => (d.vote.id = "prior"),
    (d) => (d.term.trigger = "EXPECTED"),
    (d) => (d.term.enforceable = false),
    (d) => (d.term.deliveryEquivalent = false),
    (d) => (d.term.effective = 11),
    (d) => (d.answer.certified = "no"),
    (d) => (d.dispatch = null),
    (d) => (d.vote.committed = 4),
    (d) => (d.dispatch.remaining = 10),
    (d) => (d.dispatch.cost = 10),
    (d) => (d.dispatch.reserved = false),
    (d) => (d.dispatch.route = "A"),
  ]) {
    const d = sample();
    mutate(d);
    assert.equal(decision(original, d).status, "HOLD");
  }
});
test("later reversal retains the original and cannot create a second effect", () => {
  assert.deepEqual(reconcile(original, sample()), {
    original: "line",
    head: "reversal",
    status: "REVERSED",
    recognized: null,
    cash: null,
  });
  for (const mutate of [
    (d) => d.submissions.push(d.submissions[0]),
    (d) => (d.posting.at = 29),
    (d) => (d.corrections[0].supersedes = "other"),
    (d) => (d.destination.final = false),
    (d) => (d.destination.remaining = 9),
    (d) => (d.historicalVote.version = 18),
  ]) {
    const d = sample();
    mutate(d);
    assert.throws(() => reconcile(original, d));
  }
  for (const key of Object.keys(identity)) {
    const d = sample();
    d.identity = { ...identity, [key]: "changed" };
    d.corrections[0].identity = { ...d.identity };
    assert.throws(() => reconcile(original, d));
  }
});

test("an asserted complete roster cannot hide the no-collection paths", () => {
  assert.throws(() =>
    decision(
      {
        ...original,
        historyComplete: true,
        nominations: original.nominations.filter((x) => x[2] !== "absent"),
      },
      sample(),
    ),
  );
});
