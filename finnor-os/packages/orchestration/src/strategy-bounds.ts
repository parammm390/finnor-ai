import { verify } from "node:crypto";
import { economicHeadroom, headroomModel } from "../../epistemic-runtime/src/field-programme";
import { parseEconomicMandate } from "../../epistemic-runtime/src/control-contracts";
import { assessRevenueProfitTarget } from "../../epistemic-runtime/src/operating-profit";
import { canonicalJson, epistemicHash } from "../../epistemic-runtime/src/source-precedence";
import { strategyScope, type StrategyContext, type StrategyGoal } from "./strategy-records";
import type { Candidate } from "./strategy-search";

export function ceilingPayload(goal: StrategyGoal, ctx: StrategyContext, options: Candidate[]) {
  const { model, validUntil } = ctx.ceiling!;
  return canonicalJson({ domain: "finnor.strategy-ceiling.v1", ...strategyScope(ctx), goal, validUntil,
    allocationDigest: ctx.allocation.snapshotDigest, opportunities: [...options].sort((a, b) => a.id < b.id ? -1 : 1), model });
}

/** A dual is only an arithmetic upper bound. The independent owner signs
 * the exact opportunity universe, accounting semantics and current cut.
 * No workbook key, search incumbent, or timeout can substitute for this. */
export function evaluateCeiling(goal: StrategyGoal, ctx: StrategyContext, options: Candidate[],
  complete: boolean, best: string | undefined) {
  if (!ctx.ceiling) return null;
  try {
    const { signature, validUntil, verifier } = ctx.ceiling;
    const model = headroomModel.parse(ctx.ceiling.model);
    const arithmetic = economicHeadroom(model);
    const eligible = new Set(options.map(o => o.id));
    const current = ctx.now < Date.parse(validUntil) && model.opportunities.length === eligible.size
      && model.ownershipAndFeasibleSetDigest === ctx.allocation.snapshotDigest
      && model.completeEligibleUniverseDigest === epistemicHash(options)
      && model.opportunities.every(o => eligible.has(o.id))
      && verifier.type === "public" && verifier.asymmetricKeyType === "ed25519"
      && verify(null, Buffer.from(ceilingPayload(goal, ctx, options)), verifier, Buffer.from(signature, "base64"));
    const accepted = current && complete && best !== undefined && BigInt(best) <= BigInt(arithmetic.upperMinor);
    const gap = BigInt(goal.targetMinor) - BigInt(arithmetic.upperMinor);
    return { ...arithmetic, current, accepted, validUntil, outsideBoundMinor: accepted ? String(gap > 0n ? gap : 0n) : null,
      universe: model.completeEligibleUniverseDigest,
      pricedResources: model.resources.filter(r => BigInt(r.dualPriceNumerator) > 0n).map(r => r.id) };
  } catch { return null }
}

/** Keep the separately preregistered S4 revenue hurdle distinct from the
 * owner's absolute goal. Never synthesize revenue by dividing that goal. */
export function revenueScreen(goal: StrategyGoal, ctx: StrategyContext, best: string | undefined, complete: boolean) {
  if (!ctx.revenueMandate) return null;
  try {
    const m = parseEconomicMandate(ctx.revenueMandate, { operatingProfit: true });
    const p = m.utility.operatingProfit;
    if (!p?.profitTarget || p.objective !== goal.metric || m.tenantId !== ctx.tenantId || m.principalId !== ctx.principalId
      || p.currency !== goal.currency || epistemicHash(p.root) !== epistemicHash(goal.root)
      || epistemicHash(m.horizon) !== epistemicHash(goal.horizon)
      || ctx.now < Date.parse(m.knowledgeAt) || ctx.now >= Date.parse(m.validUntil)) return null;
    const scale = BigInt(p.moneyScale) * 100n;
    const amount = best === undefined ? null : Number(best) / Number(scale);
    const result = assessRevenueProfitTarget(m, amount, complete);
    const retained = result?.bestWorstCaseProfit;
    if (best !== undefined && (!retained || BigInt(retained.numerator) * scale !== BigInt(best) * BigInt(retained.denominator)))
      return null;
    return result ?? null;
  } catch { return null }
}
