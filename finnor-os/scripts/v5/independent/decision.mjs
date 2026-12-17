// L9. A finite, integer-valued synthetic counterexample oracle. No effect port.
import assert from "node:assert/strict";

const plans = { both: 60, immediate: 44, fixed: 39, contingent: 39 };
const collection = { early: 1, late: 3, absent: Infinity };
export function liquidity(version, plan, timing, retained = 36) {
  assert([17, 18].includes(version) && Object.hasOwn(plans, plan) && Object.hasOwn(collection, timing));
  assert(Number.isSafeInteger(retained) && retained >= 36 && retained <= 180);
  const balances = [180 - retained];
  const apply = (delta) => balances.push(balances.at(-1) + delta);
  if (version === 18) apply(-3);
  apply(-plans[plan]);
  for (const date of [1, 2, 3]) {
    if (collection[timing] === date) {
      apply(62);
      if (plan === "contingent") apply(-6);
    }
    if (date === 2 && plan === "fixed") apply(-6);
  }
  return { balances, minimum: Math.min(...balances) };
}

// Recompute on every branch before inspecting the realized collection.
// All instants in this fixture are integer ticks on the original Work clock.
export function decision(original, records) {
  const { identity, dependencies, decisionAt, answerBy, oldVote, remaining, retained } = original;
  assert([17, 18].includes(dependencies.version));
  assert([decisionAt, answerBy, identity.deadline, remaining, retained].every(Number.isSafeInteger));
  assert(answerBy <= decisionAt && decisionAt < identity.deadline && remaining >= 0);
  for (const k of ["tenant", "work", "unit", "principal", "purpose", "rights", "reservation", "attempt"])
    assert(typeof identity[k] === "string" && identity[k].length > 0);
  for (const k of ["workbook", "clause", "mandate", "resource", "voteBasis"]) assert(dependencies[k]);
  // Compare each branch with the admitted event book, even if the submitted
  // history claims completeness. Neither producer field authorizes omission.
  const required = Object.keys(plans).flatMap((plan) =>
    Object.keys(collection).map((t) => [dependencies.version, plan, t]),
  );
  assert.deepEqual(original.nominations, required, "Original nomination set");
  assert.deepEqual(records.historicalVote, oldVote);
  const { plan, answer, term, vote, dispatch } = records;
  const worst = Math.min(
    ...Object.keys(collection).map((t) => liquidity(dependencies.version, plan, t, retained).minimum),
  );
  const observed = (fact, at) =>
    fact &&
    typeof fact.id === "string" &&
    fact.id.length &&
    fact.admitted === true &&
    fact.allowed === true &&
    [fact.committed, fact.effective, fact.learned, fact.expires].every(Number.isSafeInteger) &&
    Math.max(fact.committed, fact.effective, fact.learned) <= at &&
    fact.expires > decisionAt &&
    (fact.revoked === null || (Number.isSafeInteger(fact.revoked) && fact.revoked > decisionAt));
  const hold = (reason) => ({ status: "HOLD", reason, worst });
  if (worst < 100) return hold("LIQUIDITY");
  if (!observed(answer, answerBy) || answer.certified !== true || !["A", "B"].includes(answer.route))
    return hold("ANSWER");
  if (
    !observed(term, decisionAt) ||
    term.enforceable !== true ||
    term.plan !== plan ||
    term.route !== answer.route ||
    term.deliveryEquivalent !== true ||
    (plan === "contingent" && term.trigger !== "IRREVOCABLE_COLLECTION_62")
  )
    return hold("TERM");
  if (
    !observed(vote, decisionAt) ||
    vote.id === oldVote.id ||
    vote.plan !== plan ||
    vote.answer !== answer.id ||
    vote.term !== term.id ||
    vote.route !== answer.route ||
    Math.max(
      answer.learned,
      term.learned,
      term.committed,
      answer.committed,
      answer.effective,
      term.effective,
    ) > vote.committed
  )
    return hold("VOTE");
  if (!observed(dispatch, decisionAt)) return hold("DISPATCH");
  for (const item of [answer, term, vote, dispatch]) {
    assert.deepEqual(item.identity, identity);
    assert.deepEqual(item.dependencies, dependencies);
  }
  if (
    dispatch.committed !== decisionAt ||
    dispatch.reserved !== true ||
    dispatch.vote !== vote.id ||
    dispatch.plan !== plan ||
    dispatch.route !== answer.route ||
    dispatch.remaining !== remaining ||
    !Number.isSafeInteger(dispatch.cost) ||
    dispatch.cost < 0 ||
    dispatch.cost > remaining
  )
    return hold("DISPATCH");
  return { status: "ELIGIBLE_FOR_OWNER_REVIEW", worst, remaining: remaining - dispatch.cost };
}

// Original and corrective records must be separately owned, deduplicated
// and retained. Never infer recognition or cash from a gross posting.
export function reconcile(original, records) {
  const outcome = decision(original, records);
  assert.equal(outcome.status, "ELIGIBLE_FOR_OWNER_REVIEW");
  const { destination, posting, corrections, submissions } = records;
  assert.equal(submissions.length, 1);
  let when = original.decisionAt;
  for (const event of [submissions[0], destination, posting, ...corrections]) {
    assert.deepEqual(event.identity, original.identity);
    assert.deepEqual(event.dependencies, original.dependencies);
    assert.equal(event.vote, records.vote.id);
    assert.equal(event.remaining, outcome.remaining);
    assert(Number.isSafeInteger(event.at) && when <= event.at);
    when = event.at;
  }
  assert(destination.independent === true && destination.final === true && destination.id);
  assert.equal(posting.receipt, destination.id);
  assert(posting.id && posting.at <= original.identity.deadline);
  let head = posting;
  const ids = new Set([head.id]);
  for (const next of corrections) {
    assert(["MATCHED", "DISPUTED", "REVERSED"].includes(head.state));
    assert(next.id && next.supersedes === head.id && !ids.has(next.id));
    ids.add(next.id);
    head = next;
  }
  assert(["MATCHED", "DISPUTED", "REVERSED"].includes(head.state));
  return { status: head.state, original: posting.id, head: head.id, recognized: null, cash: null };
}
