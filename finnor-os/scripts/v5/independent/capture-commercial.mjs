// Candidate-side invocation only. Reuse the public native L3/L5 fixture
// contracts and pinning from scripts/s5/test-commercial-proposal.mjs.
// The deliberately truncated arm supplies neither side with the new payable.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
assert.equal(git("status", "--porcelain"), "");
const source = git("rev-parse", "HEAD"),
  tree = git("rev-parse", "HEAD^{tree}");
const target = (path) => import(pathToFileURL(resolve(path)).href);
const { sha256 } = await target("packages/planning/src/canonical.ts");
const { verifyCommercialProposal } = await target("packages/private-equity/src/supplier-underwriting.ts");
const { testEvidence, testState } = await target("packages/epistemic-runtime/src/test-support.ts");
const { consumeActionBudget } = await target("packages/epistemic-runtime/src/information-actions.ts");
const { proposeCommercialChoices } = await target("packages/orchestration/src/commercial-choices.ts");
const { commercialFixture } = await target("tests/helpers/commercial-choices.ts");
const { commonAction } = await target("packages/epistemic-runtime/src/commercial-inquiry.ts");
const choices = ["AB", "BC", "AC"].map((s, i) => ({ history: String(i), moves: [...s] }));
const conflict = commonAction(choices);
const rows = [];
for (const [revision, amendment] of [
  ["v17", "0"],
  ["v18", "3"],
  ["v18", "0"],
]) {
  const { scope, terms, at } = commercialFixture();
  terms.dueNow = amendment;
  scope.basis = revision;
  const rights = {
    current: () => true,
    inquire: () => ({ authorizationRefs: ["release"], independentlyVerified: false }),
    boundTerm: () => null,
  };
  const pending = proposeCommercialChoices(terms, scope, rights);
  const action = pending.methods[1].action;
  const usage = consumeActionBudget(scope.usage, action, 1000);
  const now = Date.parse(at(2));
  const receipt = testEvidence({
    state: testState(),
    tenantId: scope.scope.tenantId,
    id: "receipt",
    propositionId: "routing",
    observedAt: at(1),
    ingestedAt: at(1),
    value: 1,
    kind: "PROVIDER_OBSERVATION",
    confidence: "VERIFIED",
  });
  // Original signed terms and the mandate snapshot are built independently
  // of planner output. The supplier binds exact keys for eligible structures.
  const b = {
    ...scope.scope,
    entityId: "company",
    rights: "cash",
    originalDeadline: Date.parse(at(28)),
    evidence: scope.basis,
    revision: scope.basis,
    currency: "USD",
    dates: [2, 30, 40, 50, 60].map((n) => Date.parse(at(n))),
    opening: "180",
    prior: "36",
    floor: "100",
    amendment,
    collection: "62",
    lossLimit: "45",
    answer: {
      ref: "receipt",
      recipient: "analyst",
      availableAt: Date.parse(at(1)),
      expiresAt: Date.parse(at(25)),
      allowed: true,
      route: "B",
      fee: "0",
    },
    offers: [
      ["whole", "both", "60", "0", "NONE"],
      ["spot", "one", "44", "0", "NONE"],
      ["fixed", "one", "39", "6", "FIXED"],
      ["conditional", "one", "39", "6", "ONLY_AGAINST_IRREVOCABLE_COLLECTION"],
    ].map(([id, routes, upfront, deferred, obligation]) => ({
      id,
      routes,
      upfront,
      deferred,
      obligation,
      termRef: "term-" + id,
      availableAt: now,
      bindingUntil: Date.parse(at(61)),
      enforceable: true,
    })),
  };
  delete b.decisionId;
  const { basis: source, scope: identity, purpose, rightsRevision, budget } = scope;
  const assumptionsDigest = sha256({
    source,
    scope: identity,
    purpose,
    rightsRevision,
    terms,
    budget,
    usage,
  });
  const basis = sha256({
    source,
    terms,
    scope: identity,
    purpose,
    rights: rightsRevision,
    deadline: budget.deadline,
  });
  const bindings = new Map(
    b.offers.map((o) => [
      sha256({
        basis,
        offer: o.routes === "one" ? "shared" : "whole",
        method: o.routes === "one" ? "routing" : null,
        now: o.upfront,
        deferred: o.deferred,
        trigger: o.obligation === "FIXED" ? "fixed" : o.deferred === "0" ? "at-entry" : "on-collection",
        triggerRef: o.obligation === "FIXED" ? at(40) : o.deferred === "0" ? null : "invoice",
      }),
      o,
    ]),
  );
  const proposed = proposeCommercialChoices(
    terms,
    { ...scope, now, usage },
    {
      ...rights,
      boundTerm: (key, through) => (through === Date.parse(at(10)) ? bindings.get(key)?.termRef : null),
      inquire: () => ({
        authorizationRefs: ["release"],
        independentlyVerified: true,
        observation: {
          actionId: action.id,
          adapterId: action.adapterId,
          tenantId: identity.tenantId,
          observedAt: at(1),
          outcome: "OBSERVED",
          propositionIds: ["routing"],
          evidence: [receipt],
        },
      }),
    },
  );
  const ownerOfferId = bindings.get(proposed.proposal)?.id;
  assert.equal(ownerOfferId, amendment === "0" ? "spot" : "conditional");
  const pins = { assumptionsDigest, boundKey: proposed.proposal, ownerOfferId };
  const check = (p, atTime = now) => verifyCommercialProposal(b, p, atTime, pins);
  assert.equal(check(pending).status, "UNRESOLVED");
  const result = check(proposed);
  assert.equal(result.status, "CHECKED", result.reason);

  rows.push({
    revision,
    plannerPayable: proposed.assumptions.terms.dueNow,
    checkerPayable: b.amendment,
    plan: ownerOfferId,
    selected: result.selected.id,
    checker: result.status,
    execution: result.executionAuthorityGranted,
    recognition: result.recognitionGranted,
    minimum: result.selected.worst.balance,
    deadline: budget.deadline,
    work: identity.workId,
    alternatives: proposed.alternatives.map((item) => ({
      fee: item.fee,
      method: item.method,
      initial: item.dueNow,
      deferred: item.deferred,
      trigger: item.trigger,
      paths: item.histories.map((h) => ({
        collection: h.collection,
        points: h.points.map((p) => p.balance),
      })),
    })),
  });
}
assert.equal(source, git("rev-parse", "HEAD"));
assert.equal(git("status", "--porcelain"), "");
console.log(JSON.stringify({ source, tree, rows, conflict }));
