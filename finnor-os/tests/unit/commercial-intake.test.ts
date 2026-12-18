import { expect, it } from "vitest";
import { DOCUMENT_SOURCE_REVISION_EVENT } from "@finnor/db";
import { privateEquityWorldObjectiveSuccessCondition, resolveCommercialIntake } from "../../packages/orchestration/src/objective-success";

it.each([
  "Do not submit an indication for a sourcing opportunity when terms change.",
  "Compare the revised sourcing indication and the vendor rebate.",
  "Summarize the revised vendor rebate.",
  "Assess the supplier rebate.",
  "Evaluate a sample revised sourcing indication.",
  "Decide whether to pay an invoice after a revision.",
])("keeps ambiguous or unrelated text outside commercial routing: %s", text => {
  const condition = privateEquityWorldObjectiveSuccessCondition(text);
  expect(resolveCommercialIntake(text, condition, false)).toBe(condition);
});

it("preserves explicit success criteria, category and unrelated waits", () => {
  const text = "Compare the revised supplier rebate and verify the posted credit.";
  const condition = privateEquityWorldObjectiveSuccessCondition(text);
  expect(resolveCommercialIntake(text, condition, true)).toBe(condition);
  condition.criteria.push({kind:"matched_wait",minimumCount:1,eventType:DOCUMENT_SOURCE_REVISION_EVENT});
  const inferred = resolveCommercialIntake(text,condition,true);
  expect(inferred.documentDecisionKind).toBe("portfolio_rebate");
  expect(inferred.criteria).toEqual(condition.criteria);
  const explicit = {...condition, documentDecisionKind:"eligibility" as const};
  expect(resolveCommercialIntake(text,explicit,true)).toBe(explicit);
});
