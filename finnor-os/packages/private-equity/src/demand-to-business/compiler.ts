import { assessTransfers } from "./transfer";
import { growthInputSchema, W4_BOUNDS, W4_REQUIREMENTS, W4_VERSION, hash, offerTermsDigest,
  type BuildIdentity, type Capability, type ConstructedOffer, type GrowthInput,
  type MarketValidatedOperatingProgram } from "./contracts";

export function compileOperatingProgram(raw: GrowthInput, identity: BuildIdentity, now: number): MarketValidatedOperatingProgram {
  const original = growthInputSchema.parse(raw);
  const { input, get } = assessTransfers(original);
  const gaps: string[] = [], requests: MarketValidatedOperatingProgram["capabilityRequests"] = [];
  const offers: ConstructedOffer[] = [];
  const capabilities = new Map(input.capabilities.map(c => [c.id, c]));
  const allowed = new Set(input.permittedCapabilityIds);
  let visited = 0, complete = true;
  const eligible = (c: Capability) => allowed.has(c.id) && Date.parse(c.validUntil) > now
    && c.capacityUnits > c.committedUnits && c.supportCapacityUnits > c.committedSupportUnits
    && c.unitCost !== null && c.unitSupportCost !== null
    && now + (c.deliveryLeadHours + c.supportHours) * 3600000 <= Date.parse(input.originalDeadlineAt)
    && now + (c.deliveryLeadHours + c.supportHours) * 3600000 < Date.parse(c.validUntil);
  const close = (selected: Set<string>, id: string, path: Set<string>): Set<string> | null => {
    const cap = capabilities.get(id);
    if (!cap || !eligible(cap) || path.has(id)) return null;
    if (selected.has(id)) return selected;
    const next = new Set(selected); next.add(id);
    const visiting = new Set(path); visiting.add(id);
    let result = next;
    for (const prerequisite of cap.prerequisites) {
      const closed = close(result, prerequisite, visiting);
      if (!closed) return null;
      result = closed;
    }
    return result;
  };
  const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const ordered = [...input.capabilities].sort((a, b) => compareId(a.id, b.id));
  const demands = [...input.demands].sort((a, b) => compareId(a.id, b.id));
  const units = input.terms.maximumUnitsPerBuyer;
  const remaining = (c: Capability) => Math.min(c.capacityUnits - c.committedUnits,
    c.supportCapacityUnits - c.committedSupportUnits);
  const closeAt = Date.parse(input.test.closesAt);
  type Package = { demand: string; ids: string[]; cost: bigint; delivery: number; support: number };
  const choices = new Map<string, Package[]>();
  // Reserve half the node budget for joint assignment. A broad first demand
  // cannot exhaust all later demands' opportunities to construct a package.
  for (const [index, demand] of demands.entries()) {
    const limit = visited + Math.floor((Math.floor(W4_BOUNDS.searchNodes / 2) - visited) / (demands.length - index));
    const missing = demand.outcomeIds.filter(outcome => !ordered.some(c => allowed.has(c.id)
      && c.outcomeIds.includes(outcome)));
    if (Date.parse(demand.validUntil) <= closeAt) {
      gaps.push("DEMAND_EVIDENCE_STALE:" + demand.id); continue;
    }
    const packages: Package[] = [], seen = new Set<string>();
    let interrupted = false, late = false, expensive = false;
    const search = (selected: Set<string>) => {
      const ids = [...selected].sort(), signature = JSON.stringify(ids);
      if (seen.has(signature)) return;
      if (visited >= limit) { interrupted = true; complete = false; return }
      seen.add(signature); visited++;
      const bundle = ids.map(id => capabilities.get(id)!);
      const uncovered = demand.outcomeIds.find(outcome => !bundle.some(c => c.outcomeIds.includes(outcome)));
      if (uncovered) {
        for (const cap of ordered) {
          if (!cap.outcomeIds.includes(uncovered)) continue;
          const expanded = close(selected, cap.id, new Set());
          if (expanded) search(expanded);
          if (interrupted) return;
        }
        return;
      }
      // A response can arrive up to close. Sum serial prerequisites exactly
      // once, then cover the longest concurrent aftercare obligation.
      const delivery = bundle.reduce((n, c) => n + c.deliveryLeadHours, 0);
      const support = Math.max(...bundle.map(c => c.supportHours));
      const end = closeAt + (delivery + support) * 3600000;
      if (end > Date.parse(input.originalDeadlineAt) || bundle.some(c => end >= Date.parse(c.validUntil))) {
        late = true; return;
      }
      if (bundle.some(c => remaining(c) < units)) return;
      const cost = bundle.reduce((n, c) => n + BigInt(c.unitCost!.minor) + BigInt(c.unitSupportCost!.minor), 0n);
      if (cost + BigInt(input.terms.minimumContributionMinor) > BigInt(input.terms.maximumUnitPrice.minor)) {
        expensive = true; return;
      }
      packages.push({ demand: demand.id, ids, cost, delivery, support });
    };
    if (!missing.length) search(new Set());
    if (!packages.length) {
      const reason = interrupted ? "CAPABILITY_SEARCH_INCOMPLETE" : missing.length ? "MISSING_PERMITTED_CAPABILITY"
        : expensive ? "AUTHORIZED_PRICE_CANNOT_COVER_REGISTERED_QUOTE" : late ? "COMPLETE_PACKAGE_ORIGINAL_DEADLINE_UNAVAILABLE"
        : "CURRENT_DELIVERY_SUPPORT_CAPACITY_UNAVAILABLE";
      gaps.push(reason + ":" + demand.id);
      requests.push({ demandId: demand.id, missingOutcomeIds: missing,
        reason: !interrupted && expensive ? "REVISE_OFFER_WITHIN_MANDATE" : reason });
    } else {
      packages.sort((a, b) => a.cost < b.cost ? -1 : a.cost > b.cost ? 1 : compareId(JSON.stringify(a.ids), JSON.stringify(b.ids)));
      choices.set(demand.id, packages);
    }
  }

  // One published package per demand. A cheaper cover can consume another
  // buyer's only input, so defer the package decision until allocation.
  const buyers = input.population.flatMap(({ buyerId, consentValidUntil }) => {
    if (Date.parse(consentValidUntil) <= closeAt) {
      gaps.push("ORIGINAL_CONTACT_CONSENT_UNAVAILABLE:" + buyerId); return [];
    }
    const options = demands.filter(d => d.buyerIds.includes(buyerId) && choices.has(d.id)).map(d => choices.get(d.id)!);
    return [{ buyerId, options, count: options.reduce((n, a) => n + a.length, 0) }];
  }).sort((a, b) => a.count - b.count || compareId(a.buyerId, b.buyerId));
  const occupied = new Map<string, number>(), fixed = new Map<string, Package>();
  const path: { buyerId: string; option: Package }[] = [];
  let best: typeof path = [], bestCost = 0n;
  const budget = BigInt(input.test.maxMoney.minor);
  const room = () => {
    if (visited >= W4_BOUNDS.searchNodes) { complete = false; return false }
    visited++; return true;
  };
  // Maximize eligible coverage, then minimize total lifecycle exposure.
  // Equal plans keep the first in canonical traversal, independent of input order.
  function assign(i: number, total: bigint) {
    if (path.length > best.length || path.length === best.length && total < bestCost) {
      best = path.slice(); bestCost = total;
    }
    const possible = Math.min(input.test.maxContacts, path.length + buyers.length - i);
    if (i === buyers.length || path.length === input.test.maxContacts || possible < best.length
      || possible === best.length && total >= bestCost) return;
    const { buyerId, options } = buyers[i]!;
    for (const packages of options) {
      const prior = fixed.get(packages[0]!.demand);
      for (const option of prior ? [prior] : packages) {
        if (!room()) return;
        const cost = total + option.cost * BigInt(units);
        if (cost > budget) break;
        if (option.ids.some(id => (occupied.get(id) ?? 0) + units > remaining(capabilities.get(id)!))) continue;
        for (const id of option.ids) occupied.set(id, (occupied.get(id) ?? 0) + units);
        fixed.set(option.demand, option);
        path.push({ buyerId, option });
        assign(i + 1, cost);
        path.pop();
        if (!prior) fixed.delete(option.demand);
        for (const id of option.ids) occupied.set(id, occupied.get(id)! - units);
      }
    }
    if (room()) assign(i + 1, total);
  }
  assign(0, 0n);
  if (visited >= W4_BOUNDS.searchNodes) complete = false;
  const winners = new Map(best.map(b => [b.option.demand, b.option]));
  const assignments = new Map(best.map(b => [b.buyerId, b.option]));
  for (const demand of demands) {
    const option = winners.get(demand.id) ?? choices.get(demand.id)?.[0];
    if (!option) continue;
    const { ids: capabilityIds, cost, delivery, support } = option;
    const price = cost + BigInt(input.terms.minimumContributionMinor);
    const selected = capabilityIds.map(id => capabilities.get(id)!);
    const recipe = get(capabilityIds[0]!, demand.id);
    const body: Omit<ConstructedOffer, "termsDigest"> = {
      ...(recipe && demand.exercise ? { inspection: { recipeDigest: hash(recipe),
        inspectionDigest: demand.exercise.inspectionDigest } } : {}),
      id: "offer-" + hash({ demandId: demand.id, capabilityIds, revision: input.terms.revision }).slice(0, 32),
      demandId: demand.id, capabilityIds, outcomeIds: [...demand.outcomeIds], unitPrice: { currency: input.currency, minor: price.toString() },
      unitLifecycleCost: { currency: input.currency, minor: cost.toString() },
      maximumUnits: Math.min(units * input.test.maxContacts, ...selected.map(remaining)),
      deliveryLeadHours: delivery, supportHours: support,
      claims: [...new Set(selected.flatMap(c => c.permittedClaims))].sort(),
      exclusions: [...input.terms.exclusions], refunds: input.terms.refunds, warranty: input.terms.warranty,
      disclosure: input.terms.disclosure, revision: input.terms.revision, accountingPolicySource: input.terms.accountingPolicySource,
    };
    offers.push({ ...body, termsDigest: offerTermsDigest(body) });
  }
  const assignedExposure: MarketValidatedOperatingProgram["assignedExposure"] = [];
  for (const { buyerId } of buyers) {
    const chosen = assignments.get(buyerId);
    if (!chosen) {
      if (best.length < input.test.maxContacts) gaps.push((complete ? "NO_FEASIBLE_ORIGINAL_EXPOSURE_SLOT:"
        : "UNRESOLVED_EXPOSURE_SLOT:") + buyerId);
      continue;
    }
    const offer = offers.find(o => o.demandId === chosen.demand)!;
    assignedExposure.push({ buyerId, offerId: offer.id, termsDigest: offer.termsDigest });
  }
  if (!complete) gaps.push("BOUNDED_SEARCH_NO_GLOBAL_OPTIMALITY_OR_INFEASIBILITY_CLAIM");
  if (input.reservedDecisions.length) gaps.push("ORIGINAL_RESERVED_DECISION_REMAINS");
  if (now < Date.parse(input.validFrom) || now >= Date.parse(input.test.closesAt)) gaps.push("ORIGINAL_TEST_WINDOW_UNAVAILABLE");
  return {
    schema: W4_VERSION, requirements: W4_REQUIREMENTS, scope: input.scope, originalDigest: hash(original), identity,
    originalDeadlineAt: input.originalDeadlineAt, parentPolicy: input.parentPolicy, parentAllocation: input.parentAllocation,
    budgetObligation: input.budgetObligation, marketRevision: input.marketRevision, compiledAt: new Date(now).toISOString(),
    hypotheses: input.demands.map(d => ({ demandId: d.id, problem: d.description, alternatives: d.existingAlternatives,
      selectionBias: d.selectionBias, source: d.source, explanations: ["NO_VIABLE_DEMAND", "INTEREST_WITHOUT_VIABLE_COMMITMENT",
        "VIABLE_COMMITMENT_REQUIRES_DELIVERY_AND_ECONOMICS"] })),
    protocol: input.test, population: input.population, offers, assignedExposure,
    operatingShape: [
      { duty: "CONTACT", owner: "S2_S6", required: true }, { duty: "OFFER", owner: "S4_S6", required: true },
      { duty: "ACCEPT", owner: "AUTHENTICATED_BUYER_S5", required: true }, { duty: "FULFILL", owner: "S5_S6", required: true },
      { duty: "DELIVERY_ACCEPTANCE", owner: "ORIGINAL_BUYER", required: true }, { duty: "COLLECT", owner: "S6_S7", required: true },
      { duty: "RECOGNIZE", owner: "S7", required: true }, { duty: "SUPPORT_REFUND", owner: "ORIGINAL_COMMITMENT_S6_S7", required: true },
      { duty: "STOP_RECONCILE", owner: "S4_S6_S7", required: true },
    ],
    search: { visited, complete, optimalityClaimed: false }, capabilityRequests: requests, gaps,
    validationState: "CANDIDATE", admitted: false, productionActive: false, fieldValidated: false,
  };
}
