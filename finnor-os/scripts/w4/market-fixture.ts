import { randomUUID } from "node:crypto";
import type { GrowthInput } from "../../packages/private-equity/src/demand-to-business/contracts";

export function marketFixture(now: number) {
  const iso = (hours: number) => new Date(now + hours * 3600000).toISOString();
  const source = () => ({ sourceId: randomUUID(), versionId: randomUUID(), contentDigest: "a".repeat(64) });
  const ref = (owner = "S5") => ({ owner, id: randomUUID(), version: "v1", contentDigest: "b".repeat(64) });
  const scope = { tenantId: randomUUID(), principalId: randomUUID(), companyId: randomUUID(), workId: randomUUID(), businessAssignmentId: "unseen-adjacent-workflow" };
  const buyers = [randomUUID(), randomUUID()], operator = randomUUID(), accountant = randomUUID(), observer = randomUUID();
  const money = (minor: string) => ({ currency: "USD", minor });
  const input: GrowthInput = {
    schema: "finnor.growth-outcome.v1", scope, originalMeaning: "Investigate an adjacent workflow and stop if it is not viable",
    mandateSource: source(), validFrom: iso(-1), originalDeadlineAt: iso(240), marketRevision: "market-a",
    currency: "USD", parentPolicy: ref("S4"), parentAllocation: ref(), budgetObligation: ref("S6"),
    question: "Will consenting customers commit to a complete supported workflow at viable terms?", permittedPurpose: "adjacent-workflow",
    permittedCapabilityIds: ["ingest", "reconcile"],
    capabilities: ["ingest", "reconcile"].map((id, i) => ({
      id, name: id, outcomeIds: [i === 0 ? "accepted-input" : "checked-reconciliation"],
      prerequisites: i === 0 ? [] : ["ingest"], source: source(), validUntil: iso(241),
      capacityUnits: 6, committedUnits: 1, supportCapacityUnits: 6, committedSupportUnits: 1,
      unitCost: money(i === 0 ? "200" : "300"), unitSupportCost: money("50"),
      deliveryLeadHours: 12, supportHours: 24, permittedClaims: [id + " within the registered domain"],
      operatorId: operator, operationRef: ref("S6"),
    })),
    demands: [{ id: "month-end", description: "A source-backed unseen reconciliation problem", source: source(),
      outcomeIds: ["accepted-input", "checked-reconciliation"], buyerIds: buyers, existingAlternatives: ["manual reconciliation"],
      selectionBias: ["Existing consenting customers are not a random market sample"], validUntil: iso(241) }],
    population: buyers.map(buyerId => ({ buyerId, customerRef: ref("external_contact"), consentSource: source(),
      affiliation: "UNAFFILIATED_ASSERTED", consentValidUntil: iso(241), permittedPurpose: "adjacent-workflow" })),
    test: { populationSource: source(), protocolSource: source(), independentObservationOwnerId: observer,
      design: "OBSERVATIONAL", causalStatus: "UNIDENTIFIED", s2ProtocolRef: ref("S2"), s3ModelRef: null,
      maxContacts: 2, maxMoney: money("10000"), maxHumanSeconds: 300, closesAt: iso(36),
      minimumCommitments: 2, minimumRepetitions: 2, stopOnIncrementalLoss: true,
      nonresponse: "RETAIN_IN_ORIGINAL_DENOMINATOR", offeredExposure: "ASSIGNED_ONCE_BEFORE_CONTACT", allowedChanges: ["NO_NEW_EXPOSURE"] },
    terms: { revision: "original", minimumContributionMinor: "400", maximumUnitPrice: money("2000"),
      maximumUnitsPerBuyer: 1, refunds: "Refund undelivered value", warranty: "Correct defects during the support window",
      exclusions: ["No regulated or unadmitted operations"], disclosure: "Controlled test, no actual field validation",
      accountingPolicySource: source(), accountingCalendar: "UTC-daily", taxTreatment: "Actual accrual tax expense retained",
      recognition: "DELIVERED_AND_INDEPENDENTLY_ACCEPTED_ACCRUAL" },
    reservedDecisions: [],
  };
  const identity = { methodDigest: "c".repeat(64), checkerDigest: "d".repeat(64), runtimeDigest: "e".repeat(64) };
  return { source, ref, scope, buyers, operator, accountant, money, input, identity, iso };
}

/** Only originals. The contract and worker checks derive their own answers. */
export function deadlineMarket(now: number) {
  const f = marketFixture(now);
  const {input, money, iso} = f;
  input.test.closesAt = iso(1);
  for(const c of input.capabilities) Object.assign(c,{
    deliveryLeadHours:4, supportHours:1, unitCost:money("100"), unitSupportCost:money("50"),
  });
  input.capabilities.push({ ...input.capabilities[0]!, source:f.source(), id:"fast", deliveryLeadHours:5,
    operationRef:f.ref("S6"), outcomeIds:input.demands[0]!.outcomeIds,unitCost:money("350") });
  input.permittedCapabilityIds.push("fast");
  return f;
}
