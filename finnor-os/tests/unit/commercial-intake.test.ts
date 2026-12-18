import { expect, it } from "vitest";
import { DOCUMENT_SOURCE_REVISION_EVENT } from "@finnor/db";
import { privateEquityWorldObjectiveSuccessCondition, redirectedObjectiveSuccessCondition, resolveCommercialIntake } from "../../packages/orchestration/src/objective-success";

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

it.each([
  "Compare the revised supplier rebate and verify the posted credit.",
  "Please assess our updated service rebate against the existing agreement, then confirm that the credit has been posted.",
  "Should we claim this amended vendor rebate? Check the posted credit.",
])("requires an observed effect and restores world verification after redirect: %s", text => {
  const condition = resolveCommercialIntake(text, privateEquityWorldObjectiveSuccessCondition(text), false);
  expect(condition.criteria.some(c => c.kind === "manual_verification")).toBe(false);
  expect(condition.criteria).toContainEqual({ kind: "all_objective_effects_verified", minimumCount: 1 });
  expect(condition.criteria).toContainEqual({ kind: "decision_evidence", minimumCount: 1, accepted: ["business_effect"] });
  const redirected = redirectedObjectiveSuccessCondition(condition, "Validate the cash distribution for this portfolio company.");
  expect(redirected.criteria.some(c => c.kind === "manual_verification")).toBe(true);
});

it.each([
  "Compare the revised supplier rebate and verify the posted credit and send the invoice.",
  "Assess the amended service rebate, pay the vendor, then verify the posted credit.",
  "Compare the revised vendor rebate if savings exceed $500 and confirm the posted credit.",
  "Compare the revised vendor rebate and confirm the credit limit.",
  "Review a revised service rebate and verify the posted charges.",
  "Evaluate the revised supplier rebate and verify the posted credit for another company.",
  "Compare the revised vendor rebate and the supplier rebate, then check the posted credit.",
])("retains verification for every unsupported obligation: %s", text => {
  const condition = resolveCommercialIntake(text, privateEquityWorldObjectiveSuccessCondition(text), false);
  expect(condition.criteria.some(c => c.kind === "manual_verification")).toBe(true);
});

it.each([
  ["Could you please compare the revised supplier rebate and verify the posted credit?", "portfolio_rebate"],
  ["Can you assess the amended vendor rebate and verify the credit?", "portfolio_rebate"],
  ["Would you decide whether to submit a non-binding IOI when the seller revises its terms?", "sourcing"],
  ["Should we submit an indication of interest if the seller revises the terms?", "sourcing"],
  ["Decide whether to submit an indication for this sourcing opportunity when its terms change.", "sourcing"],
  ["Compare the revised sourcing quotes against our cash floor when the workbook changes.", "sourcing"],
])("routes a single decision without rewriting the original request: %s", (text, kind) => {
  const condition = resolveCommercialIntake(text, privateEquityWorldObjectiveSuccessCondition(text), false);
  expect(condition.documentDecisionKind).toBe(kind);
  expect(condition.statement).toBe(text);
  expect(condition.criteria.some(c => c.kind === "manual_verification")).toBe(!text.includes("posted credit"));
});

it.each([
  "Compare the revised vendor rebate and verify the posted credit and pay the vendor.",
  "Compare the revised vendor rebate and verify the credit. Send it.",
  "Compare the revised vendor rebate and verify the credit for another company.",
  "Compare the revised vendor rebate and verify the posted credit then email the supplier.",
  "Should we submit a revised IOI? Send the letter.",
  "Should we submit a revised IOI and verify the credit?",
])("does not infer a commercial decision for an additional obligation: %s", text => {
  const condition = privateEquityWorldObjectiveSuccessCondition(text);
  expect(resolveCommercialIntake(text, condition, false)).toBe(condition);
});
