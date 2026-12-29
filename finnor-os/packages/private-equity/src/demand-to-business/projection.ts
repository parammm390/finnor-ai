import type { Recipe } from "../../../shared-types/src/repair-rule";
import { checkInspection } from "./transfer";
import { COST_CATEGORIES, eventSchema, hash, same, sameScope, type BusinessProjection, type CommercialEvent,
  type EffectObservation, type EventOriginal, type GrowthInput, type MarketValidatedOperatingProgram,
  type NativeRef } from "./contracts";

type Commitment = BusinessProjection["commitments"][number];
const eventKey = (e: CommercialEvent) => "buyerId" in e ? e.buyerId + ":" + e.offerId : null;
// A canonical account can have many logins and source revisions. Refuse
// ambiguous representation, even when every contact claims independence.
// Neither this check nor self-attestation proves beneficial ownership.
export function uniqueOutsideCustomer(input: GrowthInput, buyerId: string) {
  const buyer = input.population.find(b => b.buyerId === buyerId);
  if (!buyer || buyer.affiliation !== "UNAFFILIATED_ASSERTED" || buyerId === input.scope.principalId
    || buyerId === input.test.independentObservationOwnerId || input.capabilities.some(c => c.operatorId === buyerId)
    || buyer.customerRef.id === input.scope.companyId) return false;
  return !input.population.some(b => b.buyerId !== buyerId && b.customerRef.owner === buyer.customerRef.owner
    && b.customerRef.id === buyer.customerRef.id);
}

export function projectOperatingProgram(input: GrowthInput, program: MarketValidatedOperatingProgram,
  originals: readonly EventOriginal[], effects: readonly EffectObservation[], now: number, inputCurrent: boolean): BusinessProjection {
  const gaps = [...program.gaps], failures: string[] = [], seenSources = new Set<string>();
  const events: EventOriginal[] = [];
  let current = inputCurrent;
  let costConflict = false, observerClosed = false;
  for (const original of originals) {
    if (seenSources.has(original.ref.sourceId)) continue;
    seenSources.add(original.ref.sourceId);
    const parsed = eventSchema.safeParse(original.body);
    if (!parsed.success || !sameScope(original.body.scope, program.scope)) { gaps.push("EVENT_ORIGINAL_SCOPE_OR_SCHEMA_MISMATCH"); continue }
    const e = parsed.data;
    if (Date.parse(e.at) > now || Date.parse(original.receivedAt) > now
      || Date.parse(e.at) > Date.parse(original.receivedAt) || Date.parse(e.at) < Date.parse(input.validFrom)
      || !(original.consentValidAtReceipt ?? original.consentCurrent)) {
      gaps.push("EVENT_FUTURE_OR_CONSENT_NOT_ESTABLISHED:" + original.ref.sourceId); continue;
    }
    if (!original.consentCurrent) current = false;
    let actorValid = false;
    if ("buyerId" in e) {
      const offer = program.offers.find(o => o.id === e.offerId);
      const buyer = program.population.find(b => b.buyerId === e.buyerId);
      if (!offer || !buyer || e.termsDigest !== offer.termsDigest
        || !program.assignedExposure.some(a => a.buyerId === e.buyerId && a.offerId === e.offerId
          && a.termsDigest === e.termsDigest)) {
        gaps.push("EVENT_EXACT_ORIGINAL_BUYER_OFFER_TERMS_MISMATCH:" + original.ref.sourceId); continue;
      }
      if (["RESPONSE", "DELIVERY_ACCEPTANCE", "SUPPORT"].includes(e.kind)
        || e.kind === "REFUND" && e.status === "REQUESTED")
        actorValid = original.role === "BUYER" && original.authorId === e.buyerId;
      else if (e.kind === "DELIVERY") actorValid = original.role === "OPERATOR"
        && offer.capabilityIds.some(id => input.capabilities.find(c => c.id === id)?.operatorId === original.authorId);
      else actorValid = original.role === "ACCOUNTANT" && original.authorId !== e.buyerId
        && original.authorId !== program.scope.principalId;
    } else if (e.kind === "COST") actorValid = original.role === "ACCOUNTANT"
      && original.authorId !== program.scope.principalId;
    else actorValid = original.role === "INDEPENDENT_OBSERVER"
      && original.authorId === input.test.independentObservationOwnerId
      && original.authorId !== program.scope.principalId;
    if (!actorValid) { gaps.push("EVENT_ACTOR_ROLE_MISMATCH:" + original.ref.sourceId); continue }
    if (e.kind === "MARKET_CHANGE" && e.previousRevision === program.marketRevision
      && e.currentRevision !== program.marketRevision) current = false;
    events.push({ ...original, body: e });
  }
  events.sort((a, b) => Date.parse(a.body.at) - Date.parse(b.body.at)
    || Date.parse(a.receivedAt) - Date.parse(b.receivedAt) || a.ref.sourceId.localeCompare(b.ref.sourceId));
  const responses = new Map<string, string>(), commitments = new Map<string, Commitment>();
  const deliverySources = new Map<string, { key: string; quantity: number; recipe?: Recipe }>();
  const acceptanceSources = new Map<string, { key: string; quantity: number }>();
  const usedDelivery = new Map<string, number>(), usedAcceptance = new Map<string, bigint>();
  const usedEffects = new Set<string>(), usedAccounting = new Set<string>(), accountingRefs: NativeRef[] = [];
  const support = new Map<string, { key: string; state: string; liability: bigint | null }>();
  const refundRequests = new Map<string, { key: string; amount: bigint; settled: bigint }>();
  const costItems = new Map<string, { category: string; expense: bigint | null; cash: bigint | null; terminal: bigint | null }>();
  let collected = 0n, recognized = 0n, refunded = 0n, booked = 0n;
  const recognizedByCommitment = new Map<string, bigint>(), collectedByCommitment = new Map<string, bigint>();
  const refundedByCommitment = new Map<string, bigint>();
  const validMoney = (v: { currency: string; minor: string }) => v.currency === input.currency;
  const effect = (e: CommercialEvent, kind: EffectObservation["kind"], ref?: NativeRef) =>
    "buyerId" in e ? effects.find(f => f.kind === kind && f.buyerId === e.buyerId && f.offerId === e.offerId
      && f.termsDigest === e.termsDigest && f.state === "VERIFIED" && f.originalIdentityReadback
      && (!f.notBeforeAt || Date.parse(e.at) >= Date.parse(f.notBeforeAt))
      && (!ref || same(f.ref, ref))) : undefined;
  const accounting = (ref: NativeRef) => {
    if (ref.owner !== "S7" && ref.owner !== "S1") return false;
    const key = JSON.stringify([ref.owner, ref.id]);
    if (usedAccounting.has(key)) return false;
    usedAccounting.add(key); accountingRefs.push(ref); return true;
  };
  const remainingCapacity = (offerId: string, units: number) => {
    const offer = program.offers.find(o => o.id === offerId)!;
    const all = [...commitments.values()];
    if (all.filter(c => c.offerId === offerId).reduce((n, c) => n + c.quantity, 0) + units > offer.maximumUnits) return false;
    return offer.capabilityIds.every(id => {
      const cap = input.capabilities.find(c => c.id === id)!;
      const used = all.filter(c => program.offers.find(o => o.id === c.offerId)!.capabilityIds.includes(id))
        .reduce((n, c) => n + c.quantity, 0);
      return used + units <= Math.min(cap.capacityUnits - cap.committedUnits, cap.supportCapacityUnits - cap.committedSupportUnits);
    });
  };
  for (const original of events) {
    const e = original.body, key = eventKey(e);
    const offer = "offerId" in e ? program.offers.find(o => o.id === e.offerId)! : null;
    let commitment = key ? commitments.get(key) : undefined;
    switch (e.kind) {
      case "RESPONSE": {
        responses.set(key!, e.response);
        if (e.response !== "ACCEPTED") break;
        if (commitment) {
          if (commitment.quantity !== e.quantity) gaps.push("ACCEPTED_TERMS_QUANTITY_CONFLICT:" + original.ref.sourceId);
          break;
        }
        const offerEffect = effect(e, "OFFER");
        if (!offerEffect || (offerEffect.quantity ?? 0) < e.quantity || e.quantity > input.terms.maximumUnitsPerBuyer
          || !remainingCapacity(e.offerId, e.quantity) || Date.parse(e.at) >= Date.parse(input.test.closesAt)
          || Date.parse(e.at) + (offer!.deliveryLeadHours + offer!.supportHours) * 3600000 > Date.parse(input.originalDeadlineAt)
          || input.reservedDecisions.length) {
          gaps.push("COMMITMENT_ORIGINAL_EFFECT_CAPACITY_OR_WINDOW_UNAVAILABLE:" + original.ref.sourceId); break;
        }
        commitment = { buyerId: e.buyerId, offerId: e.offerId, termsDigest: e.termsDigest, quantity: e.quantity,
          deliveredQuantity: 0, acceptedDeliveryQuantity: 0, state: "ACCEPTED_AWAITING_DELIVERY",
          supportUntil: input.originalDeadlineAt, continuingObligations: ["DELIVERY", "SUPPORT_WARRANTY", "REFUND_TERMS"],
          sourceIds: [original.ref.sourceId] };
        commitments.set(key!, commitment);
        booked += BigInt(offer!.unitPrice.minor) * BigInt(e.quantity); break;
      }
      case "DELIVERY": {
        if (offer!.inspection ? !e.recipe || hash(e.recipe) !== offer!.inspection.recipeDigest : !!e.recipe) {
          gaps.push("DELIVERY_RECIPE_MISMATCH:" + original.ref.sourceId); break;
        }
        const observed = effect(e, "DELIVER", e.effectRef), effectId = hash(e.effectRef);
        if (!commitment || !observed || observed.quantity !== e.quantity || usedEffects.has(effectId)
          || commitment.deliveredQuantity + e.quantity > commitment.quantity) {
          gaps.push("DELIVERY_ORIGINAL_EFFECT_OR_QUANTITY_UNVERIFIED:" + original.ref.sourceId); break;
        }
        usedEffects.add(effectId); commitment.deliveredQuantity += e.quantity; commitment.sourceIds.push(original.ref.sourceId);
        deliverySources.set(original.ref.sourceId, { key: key!, quantity: e.quantity, recipe: e.recipe }); break;
      }
      case "DELIVERY_ACCEPTANCE": {
        const cited = e.deliveredSourceIds.map(id => deliverySources.get(id));
        if (!commitment || !e.accepted) {
          if (!e.accepted) failures.push("DELIVERY_REJECTED:" + original.ref.sourceId);
          break;
        }
        const delivered = cited[0]?.recipe;
        if (offer!.inspection ? !delivered || !checkInspection(input, offer!, delivered, e) : !!e.inspection) {
          gaps.push("INDEPENDENT_INSPECTION_INCOMPLETE:" + original.ref.sourceId); break;
        }
        if (new Set(e.deliveredSourceIds).size !== e.deliveredSourceIds.length
          || cited.some(d => !d || d.key !== key) || cited.reduce((n, d, i) =>
            n + (d?.quantity ?? 0) - (usedDelivery.get(e.deliveredSourceIds[i]!) ?? 0), 0) < e.quantity
          || commitment.acceptedDeliveryQuantity + e.quantity > commitment.deliveredQuantity) {
          gaps.push("INDEPENDENT_ORIGINAL_DELIVERY_ACCEPTANCE_INCOMPLETE:" + original.ref.sourceId); break;
        }
        let remaining = e.quantity;
        for (const id of e.deliveredSourceIds) {
          const before = usedDelivery.get(id) ?? 0, used = Math.min(remaining, deliverySources.get(id)!.quantity - before);
          usedDelivery.set(id, before + used); remaining -= used;
        }
        commitment.acceptedDeliveryQuantity += e.quantity; commitment.sourceIds.push(original.ref.sourceId);
        commitment.supportUntil = new Date(Date.parse(e.at) + offer!.supportHours * 3600000).toISOString();
        acceptanceSources.set(original.ref.sourceId, { key: key!, quantity: e.quantity }); break;
      }
      case "COLLECTION": {
        const observed = effect(e, "COLLECT", e.effectRef), effectId = hash(e.effectRef);
        const previous = collectedByCommitment.get(key!) ?? 0n;
        if (!commitment || !validMoney(e.amount) || !observed || !same(observed.amount, e.amount)
          || usedEffects.has(effectId) || e.invoiceRef.owner !== "S1" && e.invoiceRef.owner !== "S7"
          || previous + BigInt(e.amount.minor) > BigInt(offer!.unitPrice.minor) * BigInt(commitment.quantity)
          || !accounting(e.accountingRef)) {
          gaps.push("COLLECTION_NOT_ORIGINAL_VERIFIED_ACCOUNTING:" + original.ref.sourceId); break;
        }
        if (offer!.inspection && commitment.acceptedDeliveryQuantity < commitment.quantity)
          gaps.push("COLLECTION_PRECEDED_INSPECTION:" + original.ref.sourceId);
        usedEffects.add(effectId); collected += BigInt(e.amount.minor);
        collectedByCommitment.set(key!, previous + BigInt(e.amount.minor)); commitment.sourceIds.push(original.ref.sourceId); break;
      }
      case "RECOGNITION": {
        const prior = recognizedByCommitment.get(key!) ?? 0n;
        const accepted = e.acceptedSourceIds.map(id => acceptanceSources.get(id));
        if (!commitment || !validMoney(e.amount) || !same(e.accountingPolicySource, input.terms.accountingPolicySource)
          || new Set(e.acceptedSourceIds).size !== e.acceptedSourceIds.length || accepted.some(a => !a || a.key !== key)
          || prior + BigInt(e.amount.minor) > BigInt(offer!.unitPrice.minor) * BigInt(commitment.acceptedDeliveryQuantity)
          || accepted.reduce((n, a, i) => n + BigInt(a?.quantity ?? 0) * BigInt(offer!.unitPrice.minor)
            - (usedAcceptance.get(e.acceptedSourceIds[i]!) ?? 0n), 0n) < BigInt(e.amount.minor)
          || !accounting(e.accountingRef)) {
          gaps.push("REVENUE_RECOGNITION_CONDITIONS_NOT_ESTABLISHED:" + original.ref.sourceId); break;
        }
        let remaining = BigInt(e.amount.minor);
        for (const id of e.acceptedSourceIds) {
          const before = usedAcceptance.get(id) ?? 0n;
          const available = BigInt(acceptanceSources.get(id)!.quantity) * BigInt(offer!.unitPrice.minor) - before;
          const used = remaining < available ? remaining : available;
          usedAcceptance.set(id, before + used); remaining -= used;
        }
        recognized += BigInt(e.amount.minor); recognizedByCommitment.set(key!, prior + BigInt(e.amount.minor));
        commitment.sourceIds.push(original.ref.sourceId); break;
      }
      case "REFUND": {
        if (!commitment || !validMoney(e.amount)) { gaps.push("REFUND_ORIGINAL_CONTRACT_UNAVAILABLE"); break }
        if (e.status === "REQUESTED") {
          refundRequests.set(original.ref.sourceId, { key: key!, amount: BigInt(e.amount.minor), settled: 0n });
          commitment.sourceIds.push(original.ref.sourceId); break;
        }
        const request = e.requestSourceId ? refundRequests.get(e.requestSourceId) : null;
        const observed = e.effectRef ? effect(e, "REFUND", e.effectRef) : null;
        const effectId = e.effectRef ? hash(e.effectRef) : "";
        if (!request || request.key !== key || !observed || !same(observed.amount, e.amount)
          || request.settled + BigInt(e.amount.minor) > request.amount || usedEffects.has(effectId)
          || (refundedByCommitment.get(key!) ?? 0n) + BigInt(e.amount.minor) > (collectedByCommitment.get(key!) ?? 0n)
          || !e.accountingRef || !accounting(e.accountingRef)) {
          gaps.push("REFUND_ORIGINAL_EFFECT_OR_ACCOUNTING_UNVERIFIED:" + original.ref.sourceId); break;
        }
        usedEffects.add(effectId); request.settled += BigInt(e.amount.minor); refunded += BigInt(e.amount.minor);
        refundedByCommitment.set(key!, (refundedByCommitment.get(key!) ?? 0n) + BigInt(e.amount.minor));
        commitment.sourceIds.push(original.ref.sourceId); break;
      }
      case "SUPPORT": {
        if (!commitment || e.residualLiability && !validMoney(e.residualLiability)) { gaps.push("SUPPORT_ORIGINAL_CONTRACT_UNAVAILABLE"); break }
        support.set(key + ":" + e.issueId, { key: key!, state: e.state,
          liability: e.residualLiability === null ? null : BigInt(e.residualLiability.minor) });
        commitment.sourceIds.push(original.ref.sourceId); break;
      }
      case "COST": {
        if (costItems.has(e.itemId)) {
          const prior = costItems.get(e.itemId)!;
          if (prior.category !== e.category || prior.expense?.toString() !== e.expense?.minor
            || prior.cash?.toString() !== e.cash?.minor || prior.terminal?.toString() !== e.additionalTerminalLiability?.minor) {
            costConflict = true;
            gaps.push("CANONICAL_COST_ITEM_CONFLICT:" + e.itemId);
          }
          break;
        }
        if ([e.expense, e.cash, e.additionalTerminalLiability].some(v => v && !validMoney(v)) || !accounting(e.accountingRef)) {
          costConflict = true;
          gaps.push("COST_CANONICAL_ACCOUNTING_OR_CURRENCY_MISMATCH:" + original.ref.sourceId); break;
        }
        costItems.set(e.itemId, { category: e.category, expense: e.expense === null ? null : BigInt(e.expense.minor),
          cash: e.cash === null ? null : BigInt(e.cash.minor), terminal: e.additionalTerminalLiability === null
            ? null : BigInt(e.additionalTerminalLiability.minor) }); break;
      }
      case "TEST_CLOSED":
        if (!same(e.originalPopulationSource, input.test.populationSource) || Date.parse(e.at) < Date.parse(input.test.closesAt))
          gaps.push("TEST_CLOSURE_ORIGINAL_PROTOCOL_MISMATCH");
        else observerClosed = true;
        break;
      case "MARKET_CHANGE": break;
    }
  }
  const missing = COST_CATEGORIES.filter(category => ![...costItems.values()].some(c => c.category === category)
    || [...costItems.values()].some(c => c.category === category && (c.expense === null || c.cash === null || c.terminal === null)));
  const allCostsKnown = !costConflict && missing.length === 0;
  const costs = [...costItems.values()], expense = costs.reduce((n, c) => n + (c.expense ?? 0n), 0n);
  const cash = costs.reduce((n, c) => n + (c.cash ?? 0n), 0n), terminal = costs.reduce((n, c) => n + (c.terminal ?? 0n), 0n);
  const refundRequested = [...refundRequests.values()].reduce((n, r) => n + r.amount - r.settled, 0n);
  const netRevenue = recognized > refunded ? recognized - refunded : 0n, netCollection = collected - refunded;
  const unresolvedSupport = [...support.values()].filter(s => s.state === "OPEN");
  const supportKnown = unresolvedSupport.every(s => s.liability !== null);
  const supportLiability = unresolvedSupport.reduce((n, s) => n + (s.liability ?? 0n), 0n);
  const net = allCostsKnown && supportKnown ? netRevenue - expense - terminal - supportLiability - refundRequested : null;
  const values = [...commitments.values()];
  for (const c of values) {
    const k = c.buyerId + ":" + c.offerId, obligations: string[] = [];
    if (c.acceptedDeliveryQuantity < c.quantity) obligations.push("ORIGINAL_DELIVERY_ACCEPTANCE");
    if (now < Date.parse(c.supportUntil) || unresolvedSupport.some(s => s.key === k)) obligations.push("SUPPORT_WARRANTY");
    if ([...refundRequests.values()].some(r => r.key === k && r.amount > r.settled)) obligations.push("REFUND_REQUEST");
    const acceptedValue = BigInt(program.offers.find(o => o.id === c.offerId)!.unitPrice.minor) * BigInt(c.acceptedDeliveryQuantity);
    if ((collectedByCommitment.get(k) ?? 0n) < acceptedValue) obligations.push("COLLECTION_RECONCILIATION");
    if ((recognizedByCommitment.get(k) ?? 0n) < acceptedValue)
      obligations.push("REVENUE_ACCOUNTING_RECONCILIATION");
    c.continuingObligations = obligations;
    c.state = c.acceptedDeliveryQuantity < c.quantity ? "COMMITTED_DELIVERY_OPEN"
      : obligations.length ? "DELIVERED_CONTINUING_OBLIGATIONS" : "CONTROLLED_OPERATION_RECONCILED";
  }
  const accepted = values.length, delivered = values.filter(c => c.acceptedDeliveryQuantity === c.quantity).length;
  const eligible = values.filter(c => uniqueOutsideCustomer(input, c.buyerId)).length;
  const open = values.some(c => c.continuingObligations.length);
  const displaced = costs.filter(c => c.category === "CANNIBALIZATION")
    .reduce((n, c) => n + (c.expense ?? 0n) + (c.terminal ?? 0n), 0n);
  // The programme accounting already charges displacement. Do not deduct
  // it twice, or promote a pre-displacement surplus to group profit.
  const uncertain = effects.some(e => e.state === "UNKNOWN") || gaps.length > program.gaps.length || failures.length > 0;
  const cashAfterCosts = allCostsKnown ? netCollection - cash : null;
  // A filled-in cost sheet can still assume free parent capacity. Stress
  // each cohort at the original capability quote, charging only the excess
  // over recorded delivery inputs. Do not alter the accountant's statement.
  const deliveryQuote = values.reduce((n, c) => n + BigInt(c.quantity)
    * BigInt(program.offers.find(o => o.id === c.offerId)!.unitLifecycleCost.minor), 0n);
  const direct = costs.filter(c => ["FULFILLMENT", "SUPPORT", "HUMAN_TIME", "COMPUTE", "STORAGE"].includes(c.category))
    .reduce((n, c) => n + (c.expense ?? 0n), 0n);
  const shortfall = deliveryQuote > direct ? deliveryQuote - direct : 0n;
  const priced = (category: string) => costs.some(c => c.category === category && (c.expense ?? 0n) > 0n);
  const responded = responses.size, closed = now >= Date.parse(input.test.closesAt);
  const decision: BusinessProjection["decision"] = !current ? "STOP_NEW_EXPOSURE_RETAIN_OBLIGATIONS"
    : net !== null && net < 0n ? "STOP" : closed && eligible < input.test.minimumCommitments ? "STOP"
      : !program.search.complete || uncertain ? "HOLD_UNKNOWN" : !program.offers.length ? "ITERATE"
      : accepted && (open || eligible !== accepted || net === null || net <= shortfall || cashAfterCosts === null
        || cashAfterCosts <= 0n || terminal > 0n || refunded > 0n) ? "HOLD_UNKNOWN"
        : eligible >= input.test.minimumCommitments && delivered >= input.test.minimumRepetitions
          ? "CONTINUE_WITHIN_ORIGINAL_LIMITS" : "TEST_WITHIN_ORIGINAL_LIMITS";
  if (!current) gaps.push("MARKET_SOURCE_RIGHTS_OR_MODEL_STALE_ORIGINAL_OBLIGATIONS_RETAINED");
  if (missing.length) gaps.push("COMPLETE_LIFECYCLE_COSTS_UNMETERED");
  if (eligible < accepted) gaps.push("AFFILIATED_SYNTHETIC_OR_UNVERIFIED_DEMAND_EXCLUDED_FROM_INDEPENDENT_CREDIT");
  if (net !== null && net < 0n) failures.push("INCREMENTAL_ACCOUNTING_LOSS_NO_PROFITABLE_GROWTH_CLAIM");
  return {
    schema: "finnor.w4.operating-projection.v1", scope: program.scope, artifactDigest: hash(program),
    currentness: current ? "CURRENT" : "STALE",
    validationState: accepted && delivered === accepted ? "TESTED_CONTROLLED" : accepted || !program.offers.length ? "INCOMPLETE" : "CANDIDATE",
    counts: { assigned: program.assignedExposure.length, responded,
      interested: [...responses.values()].filter(r => r === "INTEREST").length,
      declined: [...responses.values()].filter(r => r === "DECLINED").length,
      nonresponse: [...responses.values()].filter(r => r === "NONRESPONSE").length + (closed ? program.assignedExposure.length - responded : 0),
      accepted, independentEligibleAccepted: eligible, delivered, repetitions: delivered },
    commitments: values, accounting: { currency: input.currency, bookingsMinor: booked.toString(),
      collectedMinor: netCollection.toString(), recognizedMinor: netRevenue.toString(),
      deferredMinor: (netCollection > netRevenue ? netCollection - netRevenue : 0n).toString(),
      receivableMinor: (netRevenue > netCollection ? netRevenue - netCollection : 0n).toString(),
      refundedMinor: refunded.toString(), refundRequestedMinor: refundRequested.toString(),
      expenseMinor: allCostsKnown ? expense.toString() : null, cashCostMinor: allCostsKnown ? cash.toString() : null,
      additionalTerminalLiabilityMinor: allCostsKnown && supportKnown ? (terminal + supportLiability + refundRequested).toString() : null,
      incrementalNetAfterTaxMinor: net?.toString() ?? null, missingCostCategories: missing, canonicalAccountingRefs: accountingRefs },
    economics: {
      beforeDisplacementMinor: net === null ? null : String(net + displaced),
      displacedMinor: allCostsKnown ? String(displaced) : null, cashAfterCostsMinor: cashAfterCosts?.toString() ?? null,
      deliveryShortfallMinor: allCostsKnown ? String(shortfall) : null,
      laborAndAcquisitionPriced: allCostsKnown && priced("HUMAN_TIME") && priced("ACQUISITION"),
      observerClosed, reconciled: current && closed && observerClosed && !open && !uncertain && net !== null
        && terminal === 0n && program.search.complete && now < Date.parse(input.originalDeadlineAt),
    },
    decision, gaps: [...new Set(gaps)], originalFailures: [...new Set(failures)], causalStatus: input.test.causalStatus,
    qualification: "CONTROLLED_DEVELOPMENT_ONLY", fieldValidated: false, s7ProfitQualified: false,
    admissionGranted: false, executionAuthorityGranted: false,
  };
}

/** The same evidence drives the owner read and strategy comparison. A
 * customer accepting the exact offer supplies a price observation only.
 * Even a reconciled sale cannot establish portfolio-level attribution. */
export function serviceEvidence(program: MarketValidatedOperatingProgram, observed: BusinessProjection) {
  const stopped = observed.decision === "STOP" || observed.decision === "STOP_NEW_EXPOSURE_RETAIN_OBLIGATIONS";
  const unmet = Math.max(0, program.protocol.minimumCommitments - observed.counts.independentEligibleAccepted);
  const next = stopped ? "retain-obligations" : !program.search.complete ? "resume-search"
    : observed.commitments.some(c => c.acceptedDeliveryQuantity < c.quantity) ? "verify-delivery"
    : observed.accounting.refundRequestedMinor !== "0" ? "reconcile-refund"
    : observed.accounting.receivableMinor !== "0" ? "reconcile-collection"
    : observed.counts.accepted && observed.accounting.incrementalNetAfterTaxMinor === null ? "resolve-costs"
    : observed.commitments.some(c => c.continuingObligations.includes("SUPPORT_WARRANTY")) ? "service-warranty"
    : observed.commitments.some(c => c.continuingObligations.length) || observed.decision === "HOLD_UNKNOWN" ? "reconcile-exposure"
    : unmet ? "verify-independent-demand" : !observed.economics?.reconciled ? "verify-cohort-close" : "verify-repeat-demand";
  return { next, unmet, searchComplete: program.search.complete, stopped,
    alternatives: program.offers.map(offer => {
      const accepted = observed.commitments.filter(c => c.offerId === offer.id && c.termsDigest === offer.termsDigest);
      return { demandId: offer.demandId, termsDigest: offer.termsDigest,
        assigned: program.assignedExposure.filter(a => a.offerId === offer.id).length,
        acceptedAtPrice: accepted.length, acceptedUnits: accepted.reduce((n, c) => n + c.quantity, 0),
        currency: offer.unitPrice.currency, unitPriceMinor: offer.unitPrice.minor,
        unitContributionBeforeOtherCostsMinor: String(BigInt(offer.unitPrice.minor) - BigInt(offer.unitLifecycleCost.minor)),
        serviceHours: offer.deliveryLeadHours + offer.supportHours };
    }),
    continuing: observed.commitments.filter(c => c.continuingObligations.length).length,
    contactAuthorized: false, recognizedPortfolioProfitMinor: null };
}

export type ServiceRun = {
  input: GrowthInput; program: MarketValidatedOperatingProgram; projection: BusinessProjection;
  originals: readonly EventOriginal[]; effects: readonly EffectObservation[]; gaps: readonly string[];
};

/** Read-only follow-through on the whole Work, including failed searches. Each
 * W4 assignment allows one exposure per buyer. Two deliveries on that cut do
 * not show repurchase. Require a later, separately observed choice after the
 * previous order, collection and aftercare. Never infer ownership or renewal
 * consent from this diagnostic, and never release money or authorize contact. */
export function reviewServiceHistory(runs: ServiceRun[]) {
  const first = runs[0]?.input;
  if (!first || runs.length > 32) return null;
  const seen = new Set<string>();
  const orders = new Map<string, { ready: number; operators: string[] }>();
  const returning = new Set<string>(), accounts = new Set<string>();
  const earlierInputs = new Set<string>();
  const problems = new Set<string>();
  let assigned = 0, accepted = 0, declined = 0, noReply = 0, open = 0, replacements = 0;
  let net = 0n, displaced = 0n, cash = 0n, excluded = 0n, shortfall = 0n;
  let latestStopped = false, repriced = true;
  const once = (family: string, id: string) => {
    const key = JSON.stringify([family, id]);
    if (seen.has(key)) problems.add("overlapping-originals");
    seen.add(key);
  };
  const byStart = (a: ServiceRun, b: ServiceRun) => Date.parse(a.program.compiledAt) - Date.parse(b.program.compiledAt);
  for (const { input, program, projection: p, originals, effects, gaps } of [...runs].sort(byStart)) {
    if (input.scope.tenantId !== first.scope.tenantId || input.scope.principalId !== first.scope.principalId
      || input.scope.workId !== first.scope.workId || input.scope.companyId !== first.scope.companyId
      || input.currency !== first.currency || input.permittedPurpose !== first.permittedPurpose
      || program.originalDigest !== hash(input) || p.artifactDigest !== hash(program)) return null;
    once("assignment", input.scope.businessAssignmentId);
    once("protocol", input.test.protocolSource.sourceId);
    for (const ref of p.accounting.canonicalAccountingRefs) once(ref.owner, ref.id);
    for (const o of originals) if (o.body.kind === "COLLECTION") once("invoice", o.body.invoiceRef.id);
    for (const e of effects) if (e.state === "VERIFIED") once("effect", e.ref.id);
    for (const o of originals) once("event", o.ref.sourceId);
    assigned += p.counts.assigned;
    accepted += p.counts.accepted;
    declined += p.counts.declined;
    noReply += p.counts.nonresponse;
    open += p.commitments.filter(c => c.continuingObligations.length > 0).length;
    if (gaps.length || program.gaps.length || p.currentness !== "CURRENT"
      || !p.economics?.reconciled || !p.economics.cashAfterCostsMinor || !p.economics.displacedMinor || !p.economics.deliveryShortfallMinor
      || p.accounting.incrementalNetAfterTaxMinor === null || effects.some(e => e.state === "UNKNOWN")) {
      problems.add("unreconciled-cohort");
      continue;
    }
    latestStopped = p.decision === "STOP";
    if (p.counts.accepted && !p.economics.laborAndAcquisitionPriced) repriced = false;
    if (p.accounting.refundedMinor !== "0") repriced = false;
    shortfall += BigInt(p.economics.deliveryShortfallMinor);
    net += BigInt(p.accounting.incrementalNetAfterTaxMinor);
    cash += BigInt(p.economics.cashAfterCostsMinor);
    displaced += BigInt(p.economics.displacedMinor);
    const lastReceipt = originals.reduce((t, e) => Math.max(t, Date.parse(e.receivedAt)), Date.parse(input.test.closesAt));
    // Changing scope, terms, participants or the commitment digest cannot
    // make an earlier demonstration into evidence of a new problem. Even
    // separate customers using the same test in one round are inconclusive.
    const opened = new Map<string, string>(), frequency = new Map<string, number>();
    const refunds = new Map<string, bigint>();
    for (const { body } of originals) {
      if (body.kind === "DELIVERY_ACCEPTANCE" && body.accepted && body.inspection) {
        const inputHash = hash(body.inspection.input);
        opened.set(eventKey(body)!, inputHash);
        frequency.set(inputHash, (frequency.get(inputHash) ?? 0) + 1);
      }
      if (body.kind === "REFUND" && body.status === "SETTLED") {
        const id = eventKey(body)!;
        refunds.set(id, (refunds.get(id) ?? 0n) + BigInt(body.amount.minor));
      }
    }
    for (const cap of input.capabilities) for (const job of cap.archive?.jobs ?? []) earlierInputs.add(hash(job.before));
    for (const demand of input.demands) for (const x of demand.exercise?.inputs ?? []) earlierInputs.add(hash(x));
    for (const c of p.commitments) {
      const offer = program.offers.find(o => o.id === c.offerId)!;
      const buyer = input.population.find(b => b.buyerId === c.buyerId)!;
      // Require organization-level continuity. A contact moving to another
      // company or two logins at one company cannot establish a second payer.
      const orderId = c.buyerId + ":" + c.offerId;
      const refunded = refunds.get(orderId) ?? 0n;
      if (!uniqueOutsideCustomer(input, c.buyerId) || buyer.customerRef.owner !== "external_organization") {
        // Both accountant totals have already deducted settled refunds.
        excluded += BigInt(offer.unitPrice.minor) * BigInt(c.quantity) - refunded;
        continue;
      }
      if (refunded || BigInt(offer.unitPrice.minor) === 0n) continue;
      const witness = opened.get(orderId);
      if (offer.inspection && (!witness || earlierInputs.has(witness) || frequency.get(witness) !== 1)) continue;
      accounts.add(buyer.customerRef.id);
      const key = JSON.stringify([buyer.customerRef.id, c.buyerId, offer.inspection?.recipeDigest ?? [...offer.outcomeIds].sort()]);
      const prior = orders.get(key);
      const operators = input.capabilities.filter(cap => offer.capabilityIds.includes(cap.id)).map(cap => cap.operatorId);
      if (prior && Date.parse(program.compiledAt) > prior.ready && Date.parse(input.validFrom) > prior.ready) {
        returning.add(buyer.customerRef.id);
        if (operators.every(operator => !prior.operators.includes(operator))) replacements++;
      }
      orders.set(key, { ready: Math.max(prior?.ready ?? 0, lastReceipt, Date.parse(c.supportUntil)), operators });
    }
    for (const x of frequency.keys()) earlierInputs.add(x);
  }
  // Remove related-party revenue while retaining the full cost of serving it.
  // This is a stress case, not an estimate of savings on separation.
  const complete = problems.size === 0;
  const group = net - excluded - shortfall;
  const decision = !complete ? "reconcile" : latestStopped || group <= 0n || cash - excluded <= 0n ? "stop"
    : !repriced || accounts.size < 2 || !returning.size || !replacements ? "test-independence" : "review-expansion";
  return { decision, problems: [...problems], currency: first.currency, assignments: runs.length,
    assigned, accepted, declined, noReply, open,
    outsideAccounts: complete ? accounts.size : null, returningAccounts: complete ? returning.size : null,
    repeatOrdersWithNewOperators: complete ? replacements : null,
    netBeforeDisplacementMinor: complete ? String(group + displaced) : null,
    groupScenarioMinor: complete ? String(group) : null, cashScenarioMinor: complete ? String(cash - excluded) : null,
    deliveryShortfallMinor: complete ? String(shortfall) : null,
    excludedSalesMinor: complete ? String(excluded) : null, controlledOnly: true,
    verifiedOwnership: false, informedRenewalVerified: false, recognizedPortfolioProfitMinor: null, executionAuthorityGranted: false };
}
