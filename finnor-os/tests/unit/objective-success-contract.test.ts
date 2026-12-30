import { describe, expect, it } from "vitest";
import { ControlObjectiveSchema, StartObjectiveSchema } from "@finnor/policy-schema";
import {
  defaultObjectiveSuccessCondition,
  evaluateObjectiveAssertion,
  parseObjectiveCompletionEvidence,
  parseObjectiveSuccessCondition,
} from "@finnor/orchestration";
import { evaluateObjectiveSuccessCondition, resolveCommercialIntake, privateEquityWorldObjectiveSuccessCondition, exactGrowthAndExitRequest, privateEquityObjectiveSuccessCondition } from "../../packages/orchestration/src/objective-success";
import openapi from "../../openapi.json";

describe("Objective business-success contract", () => {
  it("carries a wake across continuation plans once, never across objective revisions", async () => {
    const event = { id: "event", status: "matched", eventType: "document.source_revision", workId: "work" };
    const wait = { status: "satisfied", expectedEventType: event.eventType, matchedEventId: event.id,
      planRevisionId: "watch", objectiveRevision: 2 };
    const evaluate = (minimumCount: number, objectiveRevision?: number, source = event) =>
      evaluateObjectiveSuccessCondition({
        tenantId: "t", loopId: "loop", workId: "work", stepNumber: 2, planRevisionId: "continue", objectiveRevision,
        condition: { version: 1, mode: "all", source: "explicit", statement: "Verify document arrival",
          criteria: [{ kind: "matched_wait", minimumCount, eventType: event.eventType }] },
        inspection: { actions: [], operations: [], businessEffects: [], computerRuns: [], delegations: [],
          eventWaits: [{ ...wait, id: "one" }, { ...wait, id: "two" }], integrationEvents: [source] },
        evidence: [],
      });
    expect((await evaluate(1, 2)).state).toBe("verified");
    expect((await evaluate(2, 2)).state).toBe("unsatisfied");
    expect((await evaluate(1, 3)).state).toBe("unsatisfied");
    expect((await evaluate(1)).state).toBe("unsatisfied");
    expect((await evaluate(1, 2, { ...event, workId: "foreign" })).state).toBe("unsatisfied");
  });

  it("requires distinct current sources even if a planner repeats an event or varies a delegation claim", async () => {
    const event = { id: "e", status: "matched", eventType: "evidence.received", workId: "work" };
    const wait = { id: "w", status: "satisfied", expectedEventType: event.eventType, matchedEventId: event.id, planRevisionId: "current" };
    const claim = { kind: "matched_event", integrationEventId: event.id } as const;
    const delegation = { kind: "delegation", delegationId: "d", requiredStatus: "accepted" } as const;
    const evaluate = (events = [event], waits = [wait], minimumCount = 2, includeDelegation = false) =>
      evaluateObjectiveSuccessCondition({
        tenantId: "t", loopId: "loop", workId: "work", stepNumber: 1, planRevisionId: "current",
        condition: { version: 1, mode: "all", source: "explicit", statement: "Check independent responses",
          criteria: [{ kind: "decision_evidence", minimumCount, accepted: ["matched_event", "delegation"] }] },
        inspection: { actions: [], operations: [], businessEffects: [], computerRuns: [],
          delegations: [{ id: "d", status: "completed", acceptedAt: "2026-01-01" }], eventWaits: waits, integrationEvents: events },
        evidence: includeDelegation ? [claim, delegation, { ...delegation, requiredStatus: "completed" }] : [claim, claim],
      });
    expect((await evaluate()).state).toBe("unsatisfied");
    expect((await evaluate([event], [wait], 3, true)).state).toBe("unsatisfied");
    expect((await evaluate([event], [wait], 2, true)).state).toBe("verified");
    expect((await evaluate([event], [{ ...wait, planRevisionId: "old" }], 1)).state).toBe("unsatisfied");
    for (const change of [{ workId: "other" }, { status: "ignored" }, { eventType: "other" }]) {
      expect((await evaluate([{ ...event, ...change }], [wait], 1)).state).toBe("unsatisfied");
    }
  });

  it.each([
    ["Prepare a short summary of open closing conditions for Project Cedar", "closing_readiness"],
    ["Prepare a short summary of open findings for Project Cedar", "open_findings"],
    ["Summarize critical dependencies for Project Cedar", "critical_dependencies"],
    ["Prepare a short summary of open findings for this deal", "open_findings"],
  ])("verifies a standalone canonical read and keeps the effect guards: %s", (objective, intent) => {
    const dealId = "152e20ce-7cfc-48b4-9d65-a084ed2ce633";
    const condition = privateEquityObjectiveSuccessCondition({ objective, dealId });
    expect(parseObjectiveSuccessCondition(condition).criteria).toEqual([
      { kind: "no_open_execution" },
      { kind: "all_objective_effects_verified", minimumCount: 0 },
      { kind: "canonical_query", request: { intent, dealId }, assertion: { path: ["status"], operator: "eq", expected: "ok" } },
    ]);
  });

  it.each(["close of business", "COB"])("treats %s as a time qualifier, while still verifying an actual close request", qualifier => {
    const dealId = "152e20ce-7cfc-48b4-9d65-a084ed2ce633";
    const read = privateEquityObjectiveSuccessCondition({ objective: `Prepare a summary of open findings for Project Cedar as of ${qualifier} yesterday`, dealId });
    expect(read.criteria).toEqual(defaultObjectiveSuccessCondition(read.statement).criteria);
    const close = privateEquityObjectiveSuccessCondition({ objective: `Close the deal by ${qualifier} tomorrow`, dealId });
    expect(close.criteria).toContainEqual(expect.objectContaining({ kind: "private_equity_truth", requirement: { kind: "deal_closed" } }));
  });

  it.each([
    "Close the deal for Project Cedar",
    "Prepare a short summary of open closing conditions for Project Cedar and waive the lender condition",
    "Prepare a short summary of open closing conditions for Project Cedar waive the lender condition",
  ])("does not use a summary receipt for consequential or mixed Work: %s", objective => {
    const condition = privateEquityObjectiveSuccessCondition({ objective, dealId: "152e20ce-7cfc-48b4-9d65-a084ed2ce633" });
    expect(condition.criteria).toContainEqual(expect.objectContaining({ kind: "decision_evidence" }));
    expect(condition.criteria).not.toContainEqual(expect.objectContaining({ kind: "canonical_query" }));
  });

  it.each([
    "Prepare a short summary of open work items",
    "Prepare a short summary of open closing conditions for Project Cedar with owners",
    "Summarize open findings for Project Cedar by severity",
    "Summarize deal workstreams with deadlines for Project Cedar",
    "Prepare a short summary of open closing conditions for Project Cedar as of yesterday",
  ])("keeps requested fields outside the canonical projection on the strict path: %s", objective => {
    const condition = privateEquityObjectiveSuccessCondition({ objective, dealId: "152e20ce-7cfc-48b4-9d65-a084ed2ce633" });
    expect(condition.criteria).toContainEqual(expect.objectContaining({ kind: "decision_evidence" }));
    expect(condition.criteria).not.toContainEqual(expect.objectContaining({ kind: "canonical_query" }));
  });

  it("does not bind underwriting values from pasted note content", () => {
    expect(exactGrowthAndExitRequest("Summarize this note: growth down 50bps, exit at 7x. Then lower growth 300bps and exit at 9x"))
      .toBeNull();
  });

  it.each([
    "Set exit at 9x, but do not lower growth 300bps",
    "Set exit at 9x, but do not take growth down 300bps",
    "Take growth down 300bps and exit at 9x. Never change growth.",
    "Take growth down 300bps, but don't set exit at 9x",
    "Do not run growth -300bps and exit 9x",
    "Lower growth 300bps, but do not use an exit multiple at 9x",
    "Take growth down 300bps and exit at 9x, but do not\nuse an exit multiple at 9x",
    "Run growth -300bps and exit 9x, except when the base case is outdated",
    "Run growth -300bps and exit 9x, keeping the base case unchanged, but do not use a 9x exit multiple",
  ])("does not bind an exact scenario from a negated change: %s", instruction => {
    expect(exactGrowthAndExitRequest(instruction)).toBeNull();
  });

  it("binds both scenario changes while preserving the base case", () => {
    const objective = "Run growth -300bps and exit 9x without changing the base case";
    const condition = privateEquityObjectiveSuccessCondition({ objective, dealId: "152e20ce-7cfc-48b4-9d65-a084ed2ce633" });
    expect(condition.criteria).toContainEqual(expect.objectContaining({
      kind: "private_equity_underwriting_scenario", growthDecreaseBps: 300, exitMultiple: "9",
    }));
  });

  it.each([
    "Run growth -300bps, exit 9x, keeping the base case unchanged",
    "Run growth -300bps and exit 9x without changing the base run",
    "Run growth -300bps and exit 9x, and preserve the existing model intact",
    "Run growth -300bps and exit 9x; keep the current model as is",
    "Run growth -300bps and exit 9x; the existing model must remain unchanged",
  ])("binds the scenario and respects the safeguard: %s", instruction => {
    expect(exactGrowthAndExitRequest(instruction)).toEqual({ growthDecreaseBps: 300, exitMultiple: "9" });
  });

  it.each([
    "Summarize the memo, then run growth -300bps / exit 9x",
    "Summarize the memo. Then lower growth 300bps and exit at 9x",
    "Lower growth 300bps and exit at 9x, then explain the difference",
  ])("does not replace mixed Work with a scenario-only contract: %s", objective => {
    const condition = privateEquityObjectiveSuccessCondition({ objective, dealId: "152e20ce-7cfc-48b4-9d65-a084ed2ce633" });
    expect(condition.criteria).not.toContainEqual(expect.objectContaining({ kind: "private_equity_underwriting_scenario" }));
  });

  it("publishes the optional workbook decision kind accepted by Objective intake and redirect", () => {
    const condition = {
      version: 1, statement: "Verify a posted vendor credit", mode: "all", source: "explicit",
      documentDecisionKind: "portfolio_rebate",
      criteria: [{ kind: "manual_verification", reason: "Verify the posted credit" }],
    };
    expect(StartObjectiveSchema.parse({ objective: "Review the vendor rebate", successCondition: condition }).successCondition)
      .toMatchObject({ documentDecisionKind: "portfolio_rebate" });
    expect(ControlObjectiveSchema.parse({ command: "redirect", objective: "Review the vendor rebate", successCondition: condition }))
      .toMatchObject({ successCondition: { documentDecisionKind: "portfolio_rebate" } });
    expect(openapi.paths).not.toHaveProperty(["/api/objectives/{id}/control"]);
    const start = openapi.paths["/api/objectives"].post.requestBody.content["application/json"].schema.properties.successCondition;
    const workControl = openapi.paths["/api/works/{id}/objective"].post;
    expect(workControl).toMatchObject({ requestBody: { required: true }, responses: { "200": expect.any(Object), "202": expect.any(Object) } });
    const redirect = workControl.requestBody?.content["application/json"].schema.oneOf
      .find(branch => branch.properties.command.const === "redirect")?.properties.successCondition;
    for (const contract of [start, redirect]) {
      expect(contract).toMatchObject({
        additionalProperties: false,
        properties: { documentDecisionKind: { type: "string", enum: ["sourcing", "eligibility", "portfolio_rebate"] } },
      });
      expect(contract?.required).not.toContain("documentDecisionKind");
    }
  });

  it("evaluates bounded canonical assertions without a model judge", () => {
    const state = { operations: { tasks: [{ status: "open", count: 2 }, { status: "done", count: 1 }] } };
    expect(evaluateObjectiveAssertion(state, {
      path: ["operations", "tasks"],
      operator: "array_contains",
      expected: { status: "done", count: 1 },
    })).toMatchObject({ satisfied: true });
    expect(evaluateObjectiveAssertion(state, {
      path: ["operations", "tasks", 0, "count"],
      operator: "lte",
      expected: 1,
    })).toMatchObject({ satisfied: false, actual: 2 });
  });

  it("persists validated OQP requests and rejects model-invented query shapes", () => {
    expect(() => parseObjectiveSuccessCondition({
      version: 1,
      statement: "Task must be done",
      mode: "all",
      source: "explicit",
      criteria: [{ kind: "canonical_query", request: { intent: "invented_query" }, assertion: { path: ["done"], operator: "eq", expected: true } }],
    })).toThrow(/Invalid objective success query/);
    expect(() => parseObjectiveCompletionEvidence([{
      kind: "canonical_query",
      request: { intent: "invented_query" },
      assertion: { path: ["done"], operator: "eq", expected: true },
    }])).toThrow(/Invalid objective completion query evidence/);
  });

  it("does not let a generic outcome use a message or workflow receipt as sufficient completion evidence", () => {
    const condition = defaultObjectiveSuccessCondition("Get Peterson's installation unstuck and operational");
    const evidence = condition.criteria.find((criterion) => criterion.kind === "decision_evidence");
    expect(evidence).toMatchObject({ accepted: ["canonical_query"] });
  });
});

describe("Fund decision admission", () => {
  const decide = (text: string) => resolveCommercialIntake(text, privateEquityWorldObjectiveSuccessCondition(text), false);
  it("selects by requested decision and retains independent verification", () => {
    const term = decide("Should we submit an IOI when the seller changes terms?");
    expect(term.documentDecisionKind).toBe("sourcing");
    expect(term.criteria).toEqual(expect.arrayContaining([
      { kind: "matched_wait", minimumCount: 1, eventType: "document.source_revision" },
      expect.objectContaining({ kind: "manual_verification" }),
    ]));
    const rebate = decide("Assess whether to claim the updated supplier rebate and verify the credit.");
    expect(rebate.documentDecisionKind).toBe("portfolio_rebate");
    expect(rebate.criteria).toContainEqual({ kind: "all_objective_effects_verified", minimumCount: 1 });
  });
  it.each([
    "Explain whether to submit an indication after terms change.",
    "Do not decide whether to claim the revised supplier rebate.",
    "Should we submit an indication or claim the amended supplier rebate?",
    "Should we submit an indication?",
    "Should we accept the revised supplier rebate and email the seller?",
    'Translate "Decide whether to exercise the revised vendor rebate."',
  ])("does not attach a specialist to an ambiguous or unrelated request: %s", text => {
    expect(decide(text).documentDecisionKind).toBeUndefined();
  });
  it("keeps explicit contracts and unrelated wait predicates intact", () => {
    const text = "Should we file an indication when terms change?";
    const original = parseObjectiveSuccessCondition({ ...defaultObjectiveSuccessCondition(text), source: "explicit",
      criteria: [{ kind: "matched_wait", minimumCount: 1, eventType: "other" }] });
    expect(resolveCommercialIntake(text, original, true)).toEqual(original);
    const typed = { ...original, documentDecisionKind: "eligibility" as const };
    expect(resolveCommercialIntake(text, typed, true)).toEqual(typed);
  });
});
