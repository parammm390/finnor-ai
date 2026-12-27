import { compileOperatingProgram } from "../../private-equity/src/demand-to-business/compiler";
import { checkOperatingProgram } from "../../private-equity/src/demand-to-business/checker";
import { projectOperatingProgram, serviceEvidence } from "../../private-equity/src/demand-to-business/projection";
import { growthInputSchema, type BuildIdentity, type EffectObservation, type EventOriginal, type GrowthInput,
  type MarketValidatedOperatingProgram } from "../../private-equity/src/demand-to-business/contracts";
import { strategyMethod, type StrategyContext, type StrategyMethod, type StrategyNeed } from "./strategy-records";

export type GrowthSource = {
  workInputId: string; input: GrowthInput; identity: BuildIdentity; program?: MarketValidatedOperatingProgram;
  originals: EventOriginal[]; effects: EffectObservation[]; current: boolean;
  // The incremental costs and scarce inputs for packaging the internal
  // process as a service come from an authorized pilot estimate.
  pilot: StrategyMethod;
  willingness: { buyerId: string; termsDigest: string; maximumMinor: string; currency: string;
    validUntil: string; quantity: number; source: string }[];
};

/** A paid service is a separate hypothesis. An observed internal loss
 * cannot be counted again as the prospective customer's payment. */
export function exploreService(ctx: StrategyContext, needs: StrategyNeed[]) {
  const source = ctx.market;
  if (!source) return null;
  const { identity, originals, effects } = source;
  const pilot = strategyMethod.parse(source.pilot);
  const input = growthInputSchema.parse(source.input);
  if (source.workInputId !== ctx.workInputId || input.scope.workId !== ctx.workId || input.scope.tenantId !== ctx.tenantId
    || input.scope.principalId !== ctx.principalId || input.currency !== "USD"
    || pilot.business !== input.scope.companyId || !ctx.canRead(pilot.business, pilot.source) || !source.current) return null;
  const originalsInScope = [input.mandateSource, input.test.protocolSource, input.test.populationSource,
    input.terms.accountingPolicySource, ...input.population.map(p => p.consentSource), ...input.demands.map(d => d.source),
    ...input.capabilities.map(c => c.source), ...originals.map(o => o.ref)];
  if (!originalsInScope.every(ref => ctx.canRead(input.scope.companyId, ref.sourceId))) return null;
  // Replanning never replaces the signed terms of an outstanding order.
  if (!source.program && (originals.length || effects.length)) throw Error("Existing W4 artifact required");
  const program = source.program ?? compileOperatingProgram(input, identity, ctx.now);
  const check = checkOperatingProgram(input, program, identity, Date.parse(program.compiledAt));
  if (check.disposition !== "CHECKED_DEVELOPMENT" || Date.parse(program.compiledAt) > ctx.now)
    throw Error("Unverified W4 service basis");
  const observed = projectOperatingProgram(input, program, originals, effects, ctx.now, source.current);
  const service = serviceEvidence(program, observed);
  const reasons: string[] = [];
  if (service.stopped || !service.searchComplete || ["HOLD_UNKNOWN", "ITERATE"].includes(observed.decision)
    || observed.currentness !== "CURRENT" || ctx.now >= Date.parse(input.test.closesAt)
    || input.reservedDecisions.length || effects.some(e => e.state === "UNKNOWN")) reasons.push("no-new-exposure");
  const packages = program.offers.flatMap(offer => {
    const demand = input.demands.find(d => d.id === offer.demandId)!;
    const users = program.assignedExposure.filter(a => a.offerId === offer.id);
    const paying = users.filter(a => {
      const buyer = input.population.find(p => p.buyerId === a.buyerId)!;
      const quotes = source.willingness.filter(q => q.buyerId === a.buyerId && q.termsDigest === a.termsDigest
        && ctx.canRead(input.scope.companyId, q.source));
      const q = quotes[0];
      return quotes.length === 1 && q && q.currency === offer.unitPrice.currency
        && Number.isSafeInteger(q.quantity) && q.quantity >= input.terms.maximumUnitsPerBuyer
        && /^[0-9]{1,15}$/.test(q.maximumMinor) && BigInt(q.maximumMinor) >= BigInt(offer.unitPrice.minor)
        && Date.parse(q.validUntil) > Date.parse(input.test.closesAt)
        && buyer.affiliation === "UNAFFILIATED_ASSERTED" && buyer.buyerId !== ctx.principalId
        && !effects.some(e => e.buyerId === buyer.buyerId && e.state !== "NOT_ATTEMPTED")
        && !observed.commitments.some(c => c.buyerId === buyer.buyerId);
    });
    // An offering is constructed from a repeated internal failure plus an
    // independently observed demand for the same output, even with no SKU.
    return needs.filter(n => n.incidents > 1 && n.business === input.scope.companyId
      && demand.outcomeIds.includes(n.missingInput)).map(n => {
      const quantity = paying.length * input.terms.maximumUnitsPerBuyer;
      const method: StrategyMethod = { ...pilot, kind: "new-venture", output: n.missingInput,
        workflow: "Sell " + demand.description + " via " + offer.capabilityIds.join(" + "),
        mechanism: "Package the internal remedy with acceptance and " + offer.supportHours + " hours of support",
        failure: "Stop on insufficient signed demand, rejected delivery, or incremental loss",
        liability: offer.warranty + " / " + offer.refunds,
        unitCostMinor: String(BigInt(pilot.unitCostMinor) + BigInt(offer.unitLifecycleCost.minor)),
        units: Math.min(pilot.units, quantity) };
      const blockers = [...reasons];
      if (!quantity || method.units < quantity || paying.length < Math.max(input.test.minimumCommitments, input.test.minimumRepetitions))
        blockers.push("willingness:" + offer.termsDigest);
      return { need: { ...n, payer: "Registered customers of " + demand.id,
          unitBenefitMinor: offer.unitPrice.minor, incidents: quantity },
        method, demandId: demand.id, offer, blockers, paying: paying.length, quantity,
        invalidateIf: { exactTermsDigest: offer.termsDigest, buyerLimitBelowMinor: offer.unitPrice.minor,
          minimumIndependentBuyers: Math.max(input.test.minimumCommitments, input.test.minimumRepetitions),
          consentThrough: input.test.closesAt },
        assignBefore: Date.parse(input.test.closesAt), availableUntil: Date.parse(input.originalDeadlineAt), minimumHours: offer.deliveryLeadHours + offer.supportHours };
    });
  });
  return { program, check, observed, service, packages };
}
