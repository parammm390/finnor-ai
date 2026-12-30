import type { PoolClient } from "pg";
import { isDeepStrictEqual as same } from "node:util";
import type { TenantContext } from "../../shared-types/src/index";
import type { FieldTestReconciliationResult } from "../../shared-types/src/field-test-attribution";
import { MoneyRange, type AcceptedMandate, type MissionRecords } from "../../shared-types/src/mandate-v1";
import { MissionSource, type FinanceAssessment, type FinanceRead } from "../../shared-types/src/mission-ports";
import { fixed } from "./mandate-intake";

export const sameInstant = (a: string, b: string) => Date.parse(a) === Date.parse(b);

/** Read a single aggregate, never sum overlapping intervention, cash or
 * accounting views. A superseded assessment cannot become current on replay. */
export async function resolveMissionFinance(client: PoolClient, ctx: TenantContext, m: AcceptedMandate, reader?: FinanceRead, profile?: MissionRecords | null): Promise<FinanceAssessment | null> {
  const basis = m.basis, registration = basis?.ledger, baseline = basis?.baseline;
  if (!basis || !registration || !baseline || !m.period || !m.intent.target ||
      m.intent.metric !== "incremental_net_profit" || baseline.matchedMetric !== m.intent.metric ||
      m.reportingCurrency !== basis.currency || ctx.tenantId !== m.tenantId || ctx.employeeId !== ctx.userId ||
      !sameInstant(baseline.period.startAt, m.period.startAt) || !sameInstant(baseline.period.endAt, m.period.endAt)) return null;
  // S7, protected owner transport and programme readers are only needed
  // for a registered finance read. Keep them off normal worker startup.
  const { economicHash } = await import("../../epistemic-runtime/src/economic-attribution");
  const { parseFieldTestMandate } = await import("../../epistemic-runtime/src/field-test-attribution");
  const { readEnterpriseFieldTestLedgerHistory, readEnterpriseFieldTestValue } = await import("../../private-equity/src/enterprise-field-test-ledger");
  const { listStoredEconomicHistory } = await import("../../private-equity/src/economic-store");
  const { programmeMeasures, readMissionStatement } = await import("./mandate-measures");
  const native = { auth: ctx };
  const history = await readEnterpriseFieldTestLedgerHistory(native, { mandateRecordId: registration.id });
  if (!history.complete) return null;
  const original = history.records.find(r => r.kind === "PREREGISTRATION" && same(r.ref, registration));
  if (!original || original.payload.mode !== "PROSPECTIVE" || original.principalId !== ctx.userId ||
      original.tenantId !== m.tenantId || Date.parse(original.knowledgeAt) >= Date.parse(m.period.startAt)) return null;
  const contract = parseFieldTestMandate(original.payload.mandate);
  if (!original.event.rightsRef || Date.parse(contract.registeredAt) > Date.parse(original.knowledgeAt) ||
      history.records.some(r => r.event.rightsRef !== original.event.rightsRef)) return null;
  if (!same(contract.reportingEntityRef, basis.reportingEntityRef) || !same(contract.eligiblePopulationRef, basis.eligiblePopulationRef) ||
      contract.reportingEntityId !== basis.reportingEntityId || contract.accountingBasis !== basis.accountingBasis ||
      contract.currency !== basis.currency || !sameInstant(contract.periodStartAt, m.period.startAt) ||
      !sameInstant(contract.periodEndAt, m.period.endAt) || fixed(contract.targetAdditionalNetProfit) !== fixed(m.intent.target) ||
      fixed(contract.annualRevenueBaseline) !== fixed(baseline.annualRevenue) ||
      !same(contract.comparatorProtocolRef, baseline.comparatorProtocolRef) ||
      contract.counterfactualMethod === "OBSERVATIONAL_UNIDENTIFIED" ||
      (contract.independentCausalReviewerRef.id === contract.independentFinanceReviewerRef.id &&
       contract.independentCausalReviewerRef.owner === contract.independentFinanceReviewerRef.owner)) return null;

  // A native episode belongs to its original input. For older standalone
  // registrations the first durable credit binds the entire assessment chain,
  // including corrections. The controller already holds the tenant cut lock.
  if (/^[a-f0-9-]{36}$/i.test(contract.episodeId) && contract.episodeId !== m.workInputId) return null;
  const other = await client.query(`SELECT 1 FROM finnor_os.work_mandate_revisions
    WHERE tenant_id=$1 AND work_id<>$2 AND body#>>'{source,registration,id}'=$3 LIMIT 1`,
    [ctx.tenantId, m.workId, registration.id]);
  if (other.rowCount) return null;

  const assessments = history.records.filter(r => r.kind === "ASSESSMENT");
  if (assessments.some((record, i) => record.revisionOf !== (assessments[i-1]?.ref.id ?? null) ||
      (i > 0 && Date.parse(assessments[i-1]!.knowledgeAt) >= Date.parse(record.knowledgeAt)))) return null;
  const latest = assessments.at(-1), prior = assessments.at(-2);
  if (!latest || latest.estimandId !== registration.id || latest.principalId !== ctx.userId ||
      latest.tenantId !== m.tenantId || latest.revisionOf !== (prior?.ref.id ?? null) ||
      (prior && Date.parse(prior.knowledgeAt) >= Date.parse(latest.knowledgeAt))) return null;
  const source = MissionSource.parse({ tenantId: m.tenantId, principalId: ctx.userId, workId: m.workId,
    workInputId: m.workInputId, loopId: m.loopId, registration, assessment: latest.ref });
  if (reader) {
    const selected = MissionSource.safeParse(await reader({ ...ctx }, structuredClone(m)));
    if (!selected.success || !same(source, selected.data)) return null;
  }

  const cut = latest.payload.historyKnowledgeAt;
  if (typeof cut !== "string" || latest.payload.historyComplete !== true || !(Date.parse(cut) <= Date.parse(latest.knowledgeAt))) return null;
  const refreshed = await listStoredEconomicHistory(native, registration.id, undefined, cut);
  if (!refreshed.complete || refreshed.hasFieldTestEntriesCommittedAfterCut ||
      !same(history.records.map(r => r.ref), refreshed.records.map(r => r.ref)) ||
      history.records.some(r => r.kind === "INVALIDATION" ||
        (r.kind !== "ASSESSMENT" && r.kind !== "PREREGISTRATION" && Date.parse(r.knowledgeAt) >= Date.parse(cut)))) return null;

  const result = latest.payload.reconciliation as FieldTestReconciliationResult | undefined;
  if (result?.schema !== "finnor.field-test-reconciliation.v1" || result.version !== contract.version ||
      result.semanticOwner !== "S7" || result.tenantId !== m.tenantId || result.principalId !== ctx.userId ||
      !same(result.mandateRef, registration) || !same(result.priorReconciliationRef, prior?.ref ?? null) ||
      result.reportingEntityId !== basis.reportingEntityId || result.currency !== basis.currency ||
      !sameInstant(result.asOf, latest.validAt) || Date.parse(result.asOf) > Date.now() ||
      Date.parse(result.asOf) < Date.parse(m.period.startAt) || Date.parse(result.asOf) > Date.parse(m.period.endAt) ||
      fixed(result.programmeOpportunityLedger.targetAdditionalNetProfit) !== fixed(m.intent.target) ||
      result.executionAuthorityGranted !== false || result.capabilityAdmissionGranted !== false) return null;
  const { ref, ...preimage } = result;
  const digest = economicHash(preimage);
  if (!same(ref, { owner: "S7", version: contract.version, id: "field-test-reconciliation:" + digest, contentDigest: digest }) ||
      Date.parse(result.asOf) > Date.parse(latest.knowledgeAt) ||
      !(Date.parse(result.reconciledAt) >= Date.parse(result.asOf) && Date.parse(result.reconciledAt) <= Date.parse(latest.knowledgeAt)) ||
      !same(result.programmeOpportunityLedger.independentlyAttributable, result.fieldAttributionLedger.attributableNetProfitAfterCosts) ||
      latest.payload.fieldGateStatus !== result.fieldGate.status ||
      (result.fieldGate.status === "CLOSED" && (result.evidenceClass !== "EMPIRICALLY_VERIFIED" || result.fieldGate.blockingReasons.length))) return null;
  if (contract.priceLeakagePilot) {
    const { frozenFieldRoster } = await import("../../private-equity/src/enterprise-field-programme");
    const enrolled = await frozenFieldRoster(native, registration, contract, original.event.rightsRef);
    const audit = result.fieldAttributionLedger.interventions;
    if (!enrolled || audit.length !== enrolled.size || new Set(audit.map(a => a.interventionId)).size !== enrolled.size ||
        audit.some(a => enrolled.get(a.interventionId) !== a.unitId)) return null;
    const projection = await readEnterpriseFieldTestValue(native, latest.ref.id);
    if (projection.status !== "AS_RECONCILED" || !same(projection.assessmentRef, latest.ref) ||
        !result.priceLeakage?.financeRecognized || !result.priceLeakage.completeEligibleCohort) return null;
  }
  const ledger = result.fieldAttributionLedger;
  const interval = MoneyRange.safeParse(ledger.attributableNetProfitAfterCosts);
  if (!ledger.interventions.some(a => a.intendedActionRegisteredBeforeChange && a.actionChanged && a.authorizationValid &&
      a.executionVerified && a.causalIdentification === "DESIGN_BASED_CONDITIONAL") ||
      !interval.success || fixed(interval.data.lower) > fixed(interval.data.upper) ||
      ![ledger.incrementalCosts, ledger.recognizedGrossBenefit, result.programmeOpportunityLedger.pending].every(value =>
        MoneyRange.safeParse(value).success && fixed(value.lower) <= fixed(value.upper)) ||
      ledger.claimCurrent !== true || ledger.completeCosts !== true || ledger.activeRestatementNoticeIds.length ||
      ledger.overlappingExposureUnitIds.length || ledger.causalIdentification !== "DESIGN_BASED_CONDITIONAL" ||
      result.fieldGate.independentFieldEvidenceEstablished !== true || result.predicates.eligibleOptionChanged !== true ||
      result.predicates.changedOptionExecuted !== true || result.predicates.effectReachedReportingPeriodAndEntity !== true ||
      result.predicates.observedIncrementDependsOnPolicy !== true || result.predicates.claimRemainsCurrent !== true) return null;
  const supplementary: NonNullable<FinanceAssessment["supplementary"]> = {};
  if (profile?.workInputId === m.workInputId && same(profile.root, m.root) && same(profile.basis, basis)) {
    const { programme, operatingStatement, distributionStatement, obligationStatement } = profile;
    if (programme && contract.priceLeakagePilot && basis.currency === "USD" && same(programme.assessment, source.assessment) &&
        history.records.some(r => r.kind === "BENCHMARK_REGISTRATION" && r.estimandId === registration.id &&
          r.tenantId === m.tenantId && r.principalId === ctx.userId && same(r.ref, programme.registration))) {
      const { fieldProgrammeRead, readFieldProgramme } = await import("../../private-equity/src/enterprise-field-programme");
      const query = fieldProgrammeRead.parse({ registrationId: programme.registration.id,
        assessmentId: source.assessment.id, sources: programme.sources });
      const gate = await readFieldProgramme(native, query);
      const values = programmeMeasures(gate, programme, registration, m.period);
      if (values) Object.assign(supplementary, values);
    }
    const rights = original.event.rightsRef;
    if (operatingStatement && typeof rights === "string") {
      const verifiedOperatingProfit = await readMissionStatement(ctx, m, source, "operating_profit_before_financing_and_tax",
        operatingStatement, contract, rights, latest.knowledgeAt);
      if (verifiedOperatingProfit) Object.assign(supplementary, { verifiedOperatingProfit, operatingStatement });
    }
    if (obligationStatement && typeof rights === "string" && await readMissionStatement(ctx, m, source,
        "unresolved_obligations", obligationStatement, contract, rights, latest.knowledgeAt)) {
      supplementary.obligationStatement = obligationStatement;
    }
    if (distributionStatement && typeof rights === "string") {
      const ownerDistributions = await readMissionStatement(ctx, m, source, "owner_distributions_net_of_reversals",
        distributionStatement, contract, rights, latest.knowledgeAt);
      if (ownerDistributions) Object.assign(supplementary, { ownerDistributions, distributionStatement });
    }
  }
  // Owner statements can outlive the initial snapshot. A reversal committed
  // while resolving them must withdraw the whole stale decision.
  const final = await listStoredEconomicHistory(native, registration.id, undefined, cut);
  if (!final.complete || final.hasFieldTestEntriesCommittedAfterCut !== false ||
      !same(final.records.map(r => r.ref), history.records.map(r => r.ref))) return null;
  return { source, registration, reconciliation: result, supplementary };
}
