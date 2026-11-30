import type { Db, domainActions } from "@finnor/db";
import type { BusinessEffectSet } from "@finnor/shared-types";
import { ELIGIBILITY_TEST_PROVIDER, ELIGIBILITY_TEST_TOOL } from "../../tools/src/eligibility-test-provider";
import { SOURCING_TEST_PROVIDER, SOURCING_TEST_TOOL } from "../../tools/src/sourcing-test-provider";
import { ELIGIBILITY_ACTION, eligibilityEffectViolationTx, eligibilityProviderInputForEffect } from "./eligibility-effect";
import { SOURCING_ACTION, sourcingEffectViolationTx, sourcingProviderInputForEffect } from "./sourcing-effect";

/** Native source-bound delegated decisions whose only effect is one disposable
 * test provider operation, approved by exact digest and read back independently. */
export const DELEGATED_TEST_ACTIONS = [ELIGIBILITY_ACTION, SOURCING_ACTION] as const;

export function isDelegatedTestAction(actionType: string | null | undefined): boolean {
  return (DELEGATED_TEST_ACTIONS as readonly string[]).includes(actionType ?? "");
}

export function delegatedTestDispatch(actionType: string) {
  if (actionType === ELIGIBILITY_ACTION) {
    return { tool: ELIGIBILITY_TEST_TOOL, provider: ELIGIBILITY_TEST_PROVIDER, input: eligibilityProviderInputForEffect, label: "eligibility award" };
  }
  if (actionType === SOURCING_ACTION) {
    return { tool: SOURCING_TEST_TOOL, provider: SOURCING_TEST_PROVIDER, input: sourcingProviderInputForEffect, label: "sourcing indication" };
  }
  return null;
}

export async function delegatedEffectViolationTx(db: Db, action: Pick<typeof domainActions.$inferSelect,
  "id" | "actionType" | "tenantId" | "workId" | "initiatedBy">, effect: BusinessEffectSet, approver?: string): Promise<string | null> {
  return (await eligibilityEffectViolationTx(db, action, effect, approver)) ?? sourcingEffectViolationTx(db, action, effect, approver);
}
