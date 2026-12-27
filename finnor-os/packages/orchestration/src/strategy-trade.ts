import { proposeCommercialChoices, commercialTerms } from "./commercial-choices";
import { strategyMethod, type StrategyMethod, type StrategyNeed, type StrategyContext, type StrategyGoal } from "./strategy-records";

export type NegotiationSource = {
  terms: unknown;
  scope: Parameters<typeof proposeCommercialChoices>[1];
  // Incremental implementation inputs outside the supplier's own price.
  implementation: StrategyMethod;
};
export type Payment = {
  offer: string; trigger: string; dueNow: string; deferred: string; reserved: string;
  fixedDue: string; collectionId: string; early: string; late: string; absentOutstanding: string;
  missingRights: string[];
};

/** Translate the same original quote into competing payment structures.
 * No separate negotiation state or inferred consent. Only complete
 * deliveries with one named receipt can enter this portfolio adapter. */
export function negotiate(ctx: StrategyContext, goal: StrategyGoal, needs: StrategyNeed[]) {
  const source = ctx.negotiation;
  if (!source) return null;
  const { scope } = source, actor = scope.scope;
  const parsed = commercialTerms.safeParse(source.terms);
  const implementation = strategyMethod.parse(source.implementation);
  if (!parsed.success || !parsed.data.fullDelivery || actor.tenantId !== ctx.tenantId
    || actor.principalId !== ctx.principalId || actor.workId !== ctx.workId || scope.rightsRevision !== ctx.rightsRevision
    || !ctx.canRead(implementation.business, implementation.source) || scope.now !== ctx.now) return null;
  const t = parsed.data, start = Date.parse(goal.horizon.startAt);
  const matches = needs.filter(n => n.business === implementation.business && n.economicUnit === t.unit
    && n.missingInput === implementation.output && n.unitBenefitMinor === t.collection.amount && n.incidents === 1);
  const need = matches[0];
  if (!need || matches.length !== 1 || t.currency !== goal.currency || t.start !== goal.openingMinor
    || t.held !== goal.heldMinor || t.floor !== goal.liquidityFloorMinor
    || BigInt(t.dueNow) !== goal.commitments.reduce((n,c) => Date.parse(c.at) <= start ? n + BigInt(c.amountMinor) : n, 0n)
    || start >= Date.parse(t.commitBy) || Date.parse(t.late) >= Date.parse(goal.untilExclusive)) return null;
  const native = proposeCommercialChoices(t, scope);
  if (native.status !== "proposal") return null;
  const alternatives = native.alternatives.map(a => {
    const payment: Payment = { offer: a.offer, trigger: a.trigger, dueNow: a.dueNow, deferred: a.deferred,
      reserved: a.reserved, fixedDue: t.fixedDue, collectionId: t.collection.id, early: t.early, late: t.late,
      absentOutstanding: a.histories.find(h => h.collection === "absent")!.outstanding, missingRights: a.missingRights };
    const method: StrategyMethod = { ...implementation,
      kind: a.trigger !== "at-entry" ? "contract" : a.kind === "acquisition" || a.kind === "partnership" ? a.kind : "technology",
      latest: 0, setupMinor: String(BigInt(implementation.setupMinor) + BigInt(a.dueNow) + BigInt(a.deferred)),
      opportunityCostMinor: String(BigInt(implementation.opportunityCostMinor) + BigInt(a.displaced)),
      workflow: implementation.workflow + " under " + a.offer + " with " + a.trigger + " payment",
      mechanism: a.trigger === "on-collection" ? "Match the deferred payment to the same irrevocable receipt" : implementation.mechanism,
      liability: implementation.liability + ". Uncollected balance retained in the no-receipt history" };
    return { method, need, payment, key: a.key, blockers: a.reasons.map(r => "commercial:" + r) };
  });
  return { alternatives, comparison: native.comparison, basis: native.basis };
}
