import { assessTransfers } from "./transfer";
import { growthInputSchema, programSchema, hash, same, W4_BOUNDS, type BuildIdentity,
  type GrowthInput, type ProgramCheck, type MarketValidatedOperatingProgram } from "./contracts";

export function checkOperatingProgram(original: GrowthInput, candidate: unknown, identity: BuildIdentity, now: number): ProgramCheck {
  const reasons: string[] = [];
  const result = programSchema.safeParse(candidate), source = growthInputSchema.parse(original);
  const { input, get } = assessTransfers(source, true);
  const originalDigest = hash(source), candidateDigest = hash(candidate);
  if (!result.success) return { disposition: "REJECTED", reasons: ["CANDIDATE_SCHEMA_INVALID"],
    originalDigest, candidateDigest, fieldValidated: false, admissionGranted: false };
  const p = result.data;
  if (Buffer.byteLength(JSON.stringify(p)) > W4_BOUNDS.artifactBytes) reasons.push("ARTIFACT_BYTE_BOUND");
  if (p.originalDigest !== originalDigest || !same(p.scope, input.scope) || !same(p.identity, identity)
    || !same(p.parentPolicy, input.parentPolicy) || !same(p.parentAllocation, input.parentAllocation)
    || !same(p.budgetObligation, input.budgetObligation) || p.originalDeadlineAt !== input.originalDeadlineAt
    || p.marketRevision !== input.marketRevision || Date.parse(p.compiledAt) > now
    || Date.parse(p.compiledAt) < Date.parse(input.validFrom) || now >= Date.parse(input.originalDeadlineAt))
    reasons.push("ORIGINAL_IDENTITY_RESOURCE_TIME_OR_SOURCE_MISMATCH");
  if (!same(p.protocol, input.test) || !same(p.population, input.population)) reasons.push("ORIGINAL_TEST_POPULATION_EXPOSURE_CHANGED");
  if (!same(p.hypotheses, input.demands.map(d => ({ demandId: d.id, problem: d.description,
    alternatives: d.existingAlternatives, selectionBias: d.selectionBias, source: d.source,
    explanations: ["NO_VIABLE_DEMAND", "INTEREST_WITHOUT_VIABLE_COMMITMENT", "VIABLE_COMMITMENT_REQUIRES_DELIVERY_AND_ECONOMICS"] }))))
    reasons.push("COMPETING_HYPOTHESES_ORIGINAL_EVIDENCE_CHANGED");
  const duties = ["CONTACT", "OFFER", "ACCEPT", "FULFILL", "DELIVERY_ACCEPTANCE", "COLLECT", "RECOGNIZE", "SUPPORT_REFUND", "STOP_RECONCILE"];
  if (!same(p.operatingShape.map(s => s.duty), duties)
    || !same(p.operatingShape.map(s => s.owner), ["S2_S6", "S4_S6", "AUTHENTICATED_BUYER_S5", "S5_S6", "ORIGINAL_BUYER",
      "S6_S7", "S7", "ORIGINAL_COMMITMENT_S6_S7", "S4_S6_S7"])) reasons.push("INCOMPLETE_CANONICAL_OPERATING_SHAPE");
  if (new Set(p.offers.map(o => o.id)).size !== p.offers.length
    || new Set(p.offers.map(o => o.demandId)).size !== p.offers.length) reasons.push("DUPLICATE_OFFER_OR_DEMAND");
  for (const offer of p.offers) {
    const demand = input.demands.find(d => d.id === offer.demandId);
    const caps = offer.capabilityIds.map(id => input.capabilities.find(c => c.id === id));
    const { termsDigest, ...terms } = offer;
    if (!demand || caps.some(c => !c) || new Set(offer.capabilityIds).size !== offer.capabilityIds.length) {
      reasons.push("OFFER_UNKNOWN_CAPABILITY_OR_DEMAND"); continue;
    }
    const recipe = get(offer.capabilityIds[0]!, demand.id);
    if (demand.exercise ? !recipe || offer.capabilityIds.length !== 1 || !offer.inspection
      || offer.inspection.recipeDigest !== hash(recipe) || offer.inspection.inspectionDigest !== demand.exercise.inspectionDigest
      : !!offer.inspection) reasons.push("UNVERIFIED_PORTABLE_OPERATION");
    const selected = caps.filter((c): c is NonNullable<typeof c> => !!c);
    if (Date.parse(demand.validUntil) <= Date.parse(input.test.closesAt)
      || selected.some(c => !input.permittedCapabilityIds.includes(c.id) || !c.unitCost || !c.unitSupportCost
        || c.capacityUnits - c.committedUnits < offer.maximumUnits
        || c.supportCapacityUnits - c.committedSupportUnits < offer.maximumUnits
        || c.prerequisites.some(id => !offer.capabilityIds.includes(id)))
      || !same(offer.outcomeIds, demand.outcomeIds)
      || demand.outcomeIds.some(outcome => !selected.some(c => c.outcomeIds.includes(outcome))))
      reasons.push("OFFER_FEASIBILITY_OR_ORIGINAL_OUTCOME_NOT_PRESERVED");
    const visiting = new Set<string>(), finished = new Set<string>();
    const acyclic = (id: string): boolean => {
      if (visiting.has(id)) return false;
      if (finished.has(id)) return true;
      visiting.add(id);
      if (!selected.find(c => c.id === id)?.prerequisites.every(acyclic)) return false;
      visiting.delete(id); finished.add(id); return true;
    };
    if (!offer.capabilityIds.every(acyclic)) reasons.push("CYCLIC_REQUIRED_CAPABILITIES");
    let cost = 0n;
    for (const cap of selected) if (cap.unitCost && cap.unitSupportCost)
      cost += BigInt(cap.unitCost.minor) + BigInt(cap.unitSupportCost.minor);
    const deliveryHours = selected.reduce((n, c) => n + c.deliveryLeadHours, 0);
    const supportHours = Math.max(...selected.map(c => c.supportHours));
    const operationEnd = Date.parse(input.test.closesAt) + (deliveryHours + supportHours) * 3600000;
    if (offer.unitLifecycleCost.minor !== cost.toString()
      || offer.unitPrice.minor !== (cost + BigInt(input.terms.minimumContributionMinor)).toString()
      || BigInt(offer.unitPrice.minor) > BigInt(input.terms.maximumUnitPrice.minor)
      || offer.unitPrice.currency !== input.currency || offer.unitLifecycleCost.currency !== input.currency
      || offer.deliveryLeadHours !== deliveryHours || offer.supportHours !== supportHours
      || operationEnd > Date.parse(input.originalDeadlineAt)
      || selected.some(c => operationEnd >= Date.parse(c.validUntil))) reasons.push("EXACT_OFFER_COST_PRICE_OR_WINDOW_MISMATCH");
    if (offer.id !== "offer-" + hash({ demandId: demand.id, capabilityIds: [...offer.capabilityIds].sort(),
        revision: input.terms.revision }).slice(0, 32)
      || hash(terms) !== termsDigest || offer.revision !== input.terms.revision
      || !same(offer.accountingPolicySource, input.terms.accountingPolicySource)
      || !same(offer.exclusions, input.terms.exclusions) || offer.refunds !== input.terms.refunds
      || offer.warranty !== input.terms.warranty || offer.disclosure !== input.terms.disclosure
      || !same(offer.claims, [...new Set(selected.flatMap(c => c.permittedClaims))].sort()))
      reasons.push("EXACT_TERMS_OR_TRUTHFUL_CLAIMS_CHANGED");
  }
  const capabilityUse = new Map<string, number>(), offerUse = new Map<string, number>();
  let quoteExposure = 0n;
  if (new Set(p.assignedExposure.map(a => a.buyerId)).size !== p.assignedExposure.length
    || p.assignedExposure.length > input.test.maxContacts) reasons.push("DUPLICATED_OR_EXCESS_CONTACT_EXPOSURE");
  for (const assignment of p.assignedExposure) {
    const buyer = input.population.find(b => b.buyerId === assignment.buyerId);
    const offer = p.offers.find(o => o.id === assignment.offerId);
    const demand = input.demands.find(d => d.id === offer?.demandId);
    if (!buyer || !offer || assignment.termsDigest !== offer.termsDigest || !demand?.buyerIds.includes(assignment.buyerId)
      || buyer.permittedPurpose !== input.permittedPurpose || Date.parse(buyer.consentValidUntil) <= Date.parse(input.test.closesAt)) {
      reasons.push("CONTACT_ORIGINAL_BUYER_TERMS_CONSENT_MISMATCH"); continue;
    }
    const units = input.terms.maximumUnitsPerBuyer;
    offerUse.set(offer.id, (offerUse.get(offer.id) ?? 0) + units);
    for (const id of offer.capabilityIds) capabilityUse.set(id, (capabilityUse.get(id) ?? 0) + units);
    quoteExposure += BigInt(offer.unitLifecycleCost.minor) * BigInt(units);
  }
  if (quoteExposure > BigInt(input.test.maxMoney.minor)
    || p.offers.some(o => (offerUse.get(o.id) ?? 0) > o.maximumUnits)
    || input.capabilities.some(c => (capabilityUse.get(c.id) ?? 0) > Math.min(
      c.capacityUnits - c.committedUnits, c.supportCapacityUnits - c.committedSupportUnits)))
    reasons.push("ORIGINAL_JOINT_CAPACITY_OR_COST_EXCEEDED");
  if (p.search.complete === p.gaps.includes("BOUNDED_SEARCH_NO_GLOBAL_OPTIMALITY_OR_INFEASIBILITY_CLAIM")) reasons.push("SEARCH_UNCERTAINTY_HIDDEN");
  if (!reasons.length) reasons.push(...auditOpportunitySet(input, p, quoteExposure));
  return { disposition: reasons.length ? "REJECTED" : "CHECKED_DEVELOPMENT", reasons: [...new Set(reasons)],
    originalDigest, candidateDigest, fieldValidated: false, admissionGranted: false };
}

/** Verify coverage without reading the generator's alternatives or its ordering.
 * Rebuild permissible bundles from the original obligations, then assign from
 * the original population. Never certify a complete result on an unfinished proof.
 * A partial incumbent is only a record of feasible work, never an admission. */
function auditOpportunitySet(input: GrowthInput, p: MarketValidatedOperatingProgram, proposedCost: bigint) {
  const reasons = new Set<string>();
  const closing = Date.parse(input.test.closesAt), deadline = Date.parse(input.originalDeadlineAt);
  const units = input.terms.maximumUnitsPerBuyer;
  const caps = input.capabilities;
  const index = new Map(caps.map((c, i) => [c.id, i]));
  const free = caps.map(c => Math.min(c.supportCapacityUnits - c.committedSupportUnits, c.capacityUnits - c.committedUnits));
  const active = caps.map((c,i) => input.permittedCapabilityIds.includes(c.id)
    && c.unitCost && c.unitSupportCost && free[i]! >= units && Date.parse(c.validUntil) > closing);
  const providers = new Map<string,number[]>();
  caps.forEach((c,i) => { if(active[i]) for(const out of c.outcomeIds) {
    const entries = providers.get(out) ?? []; entries.push(i); providers.set(out, entries);
  } });
  type Bundle = { demand:string; members:number[]; cost:bigint };
  const packages = new Map<string,Bundle[]>();
  let nodes = 0, exhausted = false;
  function visit() {
    if (nodes >= W4_BOUNDS.searchNodes) { exhausted = true; return false; }
    nodes++; return true;
  }
  for (const d of input.demands) {
    if (Date.parse(d.validUntil) <= closing) continue;
    const choices:Bundle[] = [];
    const seen = new Set<string>();
    function cover(taken:number[]) {
      const signature = taken.join(",");
      if (seen.has(signature) || !visit()) return;
      seen.add(signature);
      const available = new Set<string>();
      let cost = 0n, delivery = 0, support = 0;
      for (const i of taken) {
        const c=caps[i]!;
        for(const outcome of c.outcomeIds) available.add(outcome);
        cost += BigInt(c.unitCost!.minor) + BigInt(c.unitSupportCost!.minor);
        delivery += c.deliveryLeadHours;
        support = Math.max(support,c.supportHours);
      }
      const end = closing + (delivery + support)*3600000;
      if (end > deadline || taken.some(i=>end >= Date.parse(caps[i]!.validUntil))
        || cost + BigInt(input.terms.minimumContributionMinor) > BigInt(input.terms.maximumUnitPrice.minor)) return;
      const missing = d.outcomeIds.filter(x=>!available.has(x))
        .map(x=>providers.get(x)??[]).sort((a,b)=>a.length-b.length);
      if (!missing.length) {
        choices.push({demand:d.id,members:taken,cost:cost*BigInt(units)});
        return;
      }
      for(const i of missing[0]!) {
        if (exhausted) return;
        // Discharge prerequisites in topological order. A cycle never becomes ready.
        const pending = new Set([i]), closed = new Set(taken);
        for(const j of pending) for(const dep of caps[j]!.prerequisites) pending.add(index.get(dep)!);
        while(pending.size) {
          let progress = false;
          for(const j of pending) if(active[j] && caps[j]!.prerequisites.every(x=>closed.has(index.get(x)!))) {
            pending.delete(j); closed.add(j); progress = true;
          }
          if (!progress) break;
        }
        if(!pending.size) cover([...closed].sort((a,b)=>a-b));
      }
    }
    cover([]);
    if (choices.length) {
      packages.set(d.id, choices);
      if (!p.offers.some(o=>o.demandId===d.id)) reasons.add("FEASIBLE_OFFER_OMITTED");
    }
    if (exhausted) break;
  }
  const people = input.population.filter(b=>Date.parse(b.consentValidUntil)>closing)
    .map(b=>input.demands.filter(d=>d.buyerIds.includes(b.buyerId)).flatMap(d=>packages.get(d.id)??[]))
    .filter(options=>options.length).sort((a,b)=>a.length-b.length);
  const link = new Map<string,Bundle>();
  const budget = BigInt(input.test.maxMoney.minor);
  let best = 0, least = 0n;
  function allocate(i:number, serviced:number, cost:bigint) {
    if (serviced > best || serviced === best && cost < least) { best = serviced; least = cost; }
    const bound = Math.min(input.test.maxContacts,serviced+people.length-i);
    if (i===people.length || serviced===input.test.maxContacts || bound<best || bound===best && cost>=least) return;
    for(const b of people[i]!) {
      if(!visit()) return;
      const boundPackage = link.get(b.demand);
      if (boundPackage && boundPackage!==b || cost+b.cost>budget || b.members.some(j=>free[j]!<units)) continue;
      link.set(b.demand,b);
      for (const j of b.members) free[j]=free[j]!-units;
      allocate(i+1,serviced+1,cost+b.cost);
      for (const j of b.members) free[j]=free[j]!+units;
      if(!boundPackage) link.delete(b.demand);
    }
    if (visit()) allocate(i+1,serviced,cost);
  }
  if(!exhausted) allocate(0,0,0n);
  if (p.search.complete && (exhausted || p.search.visited===W4_BOUNDS.searchNodes))
    reasons.add("UNCERTIFIED_SEARCH_EXHAUSTION");
  if (p.search.complete || !p.assignedExposure.length) {
    if (best>p.assignedExposure.length) reasons.add("FEASIBLE_BUYER_OMITTED");
    if (best===p.assignedExposure.length && least<proposedCost) reasons.add("INFERIOR_LIFECYCLE_EXPOSURE");
  }
  if (!p.search.complete && p.offers.length && p.assignedExposure.length)
    reasons.delete("FEASIBLE_OFFER_OMITTED"); // Explicit unclosed tail, retained partial incumbent.
  return [...reasons];
}
