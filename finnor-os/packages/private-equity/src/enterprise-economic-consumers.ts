/** S7's reconciled aggregates and attenuated S8 learning readbacks. */
import { EconomicContractError, economicHash, parseOutcomeEstimand, sumEconomicIntervals } from '../../epistemic-runtime/src/economic-attribution';
import type { FieldTestReconciliationResult } from '../../shared-types/src/field-test-attribution';
import type { EconomicAssessment, EconomicRef } from '../../shared-types/src/economic-attribution';
import { resolveEconomicOwnerReference } from '../../governed-execution/src/owner-transport';
import { economicActor, persistEconomicRecord, readEconomicReplay, readStoredEconomicRecord, listStoredEconomicHistory, economicHistoryManifest, economicHistoryHasNewNotices } from './economic-store';
import type { PeMutationContext } from './types';
const fail = (code: string): never => { throw new EconomicContractError(code); };
const same = (a: unknown, b: unknown) => economicHash(a) === economicHash(b);
export async function reconcileEnterpriseEconomicAggregate(ctx: PeMutationContext, input: {
    level: 'PROGRAMME' | 'COMPANY' | 'PORTFOLIO';
    ownerBoundaryRef: EconomicRef;
    assessmentIds: string[];
    jointAssessmentId?: string;
    idempotencyKey: string;
}) {
    if (!input.assessmentIds.length || input.assessmentIds.length > 128 || new Set(input.assessmentIds).size !== input.assessmentIds.length)
        fail('AGGREGATE_COMPONENT_SET_INVALID');
    const semanticRequestDigest = economicHash(input), replay = await readEconomicReplay(ctx, 'AGGREGATION', input.idempotencyKey, semanticRequestDigest);
    if (replay) {
        // Never issue the original positive as current after a later notice.
        // The immutable record remains available through its historical read.
        const current = await readEnterpriseEconomicLearningAssessment(ctx, { assessmentId: replay.record.ref.id });
        if (current.qualification !== 'OWNER_VERSIONED_QUALIFICATION_ONLY') fail('AGGREGATE_REASSESSMENT_REQUIRED');
        return replay;
    }
    if (input.jointAssessmentId && input.assessmentIds.includes(input.jointAssessmentId))
        fail('JOINT_ASSESSMENT_MUST_BE_DISTINCT_FROM_COMPONENTS');
    const asOf = new Date().toISOString();
    const ids = [...new Set([...input.assessmentIds, ...(input.jointAssessmentId ? [input.jointAssessmentId] : [])])], components = [];
    for (const id of ids) {
        const record = await readStoredEconomicRecord(ctx, id);
        if (record.kind !== 'ASSESSMENT' || !record.estimandId || !record.payload.assessment || !record.payload.inputs)
            fail('DURABLE_ECONOMIC_ASSESSMENT_REQUIRED');
        const original = await readStoredEconomicRecord(ctx, record.estimandId!), e = parseOutcomeEstimand(original.payload.estimand), a = record.payload.assessment as EconomicAssessment;
        if (!same(e.ownerBoundaryRef, input.ownerBoundaryRef))
            fail('AGGREGATE_OWNER_BOUNDARY_UNREGISTERED');
        const history = economicHistoryManifest(await listStoredEconomicHistory(ctx, original.ref.id, asOf));
        components.push({ record, original, e, a, history });
    }
    const first = components[0]!;
    if (components.some(c => c.e.currency !== first.e.currency || c.a.lookAt !== first.a.lookAt || !same(c.e.ownershipWaterfallRef, first.e.ownershipWaterfallRef)))
        fail('AGGREGATE_CURRENCY_DATE_OR_WATERFALL_MISMATCH');
    const selected = components.filter(c => input.assessmentIds.includes(c.record.ref.id)), joint = input.jointAssessmentId ? components.find(c => c.record.ref.id === input.jointAssessmentId) : undefined;
    if (joint && selected.some(c => c.record.estimandId === joint.record.estimandId))
        fail('JOINT_ASSESSMENT_MUST_BE_DISTINCT_FROM_COMPONENTS');
    const seen = new Set<string>(), overlaps: string[] = [];
    for (const c of selected)
        for (const s of (c.record.payload.inputs as any).accounting as any[])
            for (const i of s.items) {
                if (seen.has(i.canonicalId))
                    overlaps.push(i.canonicalId);
                seen.add(i.canonicalId);
            }
    if (joint) {
        const jointItems = new Set(((joint.record.payload.inputs as any).accounting as any[]).flatMap(s => s.items.map((i: any) => i.canonicalId)));
        if ([...seen].some(id => !jointItems.has(id)))
            fail('JOINT_ESTIMAND_DOES_NOT_COVER_COMPONENT_ITEMS');
    }
    // A joint result may include unallocated programme costs. Preserve
    // those as observed amounts, separately from any claim of causal credit.
    const current = components.every(c => c.history.complete &&
        c.history.records.some(v => same(v.ref, c.record.ref)) && !c.history.records.some(v => v.kind === 'INVALIDATION') && !economicHistoryHasNewNotices(c.history, c.record));
    const values = joint ? joint.a.accounting : overlaps.length ? [] : selected.flatMap(c => c.a.accounting);
    const observedOwnerWealth = current && values.length ? sumEconomicIntervals(values.map(a => a.wealth)) : null;
    const jointEvidence = joint?.a;
    const aggregateCausalCreditIdentified = current && observedOwnerWealth !== null && !!jointEvidence &&
        selected.every(c => c.a.completeCosts && c.a.protectedHistoryComplete) &&
        jointEvidence.protectedHistoryComplete && jointEvidence.completeCosts && jointEvidence.contrasts.length > 0 &&
        jointEvidence.contrasts.every(c => c.identification === 'DESIGN_BASED_CONDITIONAL' && c.interval !== null);
    const payload = {
        schema: 'finnor.s7.reconciled-aggregate.v1', level: input.level, ownerBoundaryRef: input.ownerBoundaryRef,
        currency: first.e.currency, asOf: first.a.lookAt, componentRefs: selected.map(c => c.record.ref),
        jointAssessmentRef: joint?.record.ref ?? null, observedOwnerWealth, overlappingItemIds: [...new Set(overlaps)],
        componentAssessments: selected.map(c => ({ ref: c.record.ref, population: c.a.population, contrasts: current ? c.a.contrasts : [],
            completeCosts: c.a.completeCosts, supportedHorizon: c.a.supportedHorizon, uncertainty: c.a.uncertainty })),
        jointProgrammeContrasts: current ? jointEvidence?.contrasts ?? null : null, aggregateCausalCreditIdentified,
        allocation: 'JOINT_AND_UNALLOCATED_VALUE_RETAINED; COMPONENT_CONTRASTS_ARE_NOT_ADDED',
        historyCuts: components.map(c => ({ estimandRef: c.original.ref, ...c.history })),
        actionRewards: [], actionCreditsIdentified: false, executionAuthorityGranted: false, capabilityAdmissionGranted: false,
        qualification: observedOwnerWealth ? 'RECONCILED_OBSERVED_OWNER_WEALTH_WITH_COMPONENT_QUALIFICATION'
            : 'OVERLAP_UNKNOWN_INPUT_OR_HISTORY_GAP_REQUIRES_JOINT_ESTIMAND',
    };
    return persistEconomicRecord(ctx, { kind: 'AGGREGATION', semanticRequestDigest, payload, rightsRef: String(first.original.event.rightsRef), idempotencyKey: input.idempotencyKey, validAt: first.a.lookAt, horizon: current && joint?.a.supportedHorizon === 'H2' ? 'H2' : 'H1', uncertainty: 'JOINT_AND_UNALLOCATED_VALUE_PRESERVED', dependencies: [input.ownerBoundaryRef, ...components.map(c => c.record.ref)] });
}
export async function readEnterpriseEconomicLearningAssessment(ctx: PeMutationContext, input: {
    assessmentId: string;
    protectedReadback?: boolean;
}) {
    const record = await readStoredEconomicRecord(ctx, input.assessmentId);
    if (!['ASSESSMENT', 'AGGREGATION', 'BENCHMARK_ASSESSMENT'].includes(record.kind))
        fail('PERMITTED_VERSIONED_ECONOMIC_ASSESSMENT_REQUIRED');
    let current = await qualifyAssessment(ctx,record);
    let protectedReadback = null;
    if (input.protectedReadback) {
        // S8 proposal and refresh consume protected results as an admission
        // input. Recheck after the remote read in case the basis changed.
        if (current.learningEligibility === 'WITHDRAWN') fail('ECONOMIC_REASSESSMENT_REQUIRED');
        const field = record.payload.reconciliation as FieldTestReconciliationResult | undefined;
        if (field && (!field.fieldGate.independentFieldEvidenceEstablished ||
            !field.fieldAttributionLedger.completeCosts ||
            field.fieldAttributionLedger.causalIdentification !== 'DESIGN_BASED_CONDITIONAL' ||
            field.fieldAttributionLedger.overlappingExposureUnitIds.length))
            fail('INDEPENDENT_FIELD_EVIDENCE_REQUIRED');
        protectedReadback = await resolveEconomicOwnerReference({
            semanticOwner:'S8', tenantId:ctx.auth.tenantId, principalId:economicActor(ctx),
        }, record.ref, {purpose:'CONSUMER'});
        current = await qualifyAssessment(ctx,record);
        if (current.learningEligibility === 'WITHDRAWN') fail('ECONOMIC_REASSESSMENT_REQUIRED');
    }
    return {...current,protectedReadback};
}

async function qualifyAssessment(ctx: PeMutationContext, record: Awaited<ReturnType<typeof readStoredEconomicRecord>>) {
    // An aggregate never inherits a fresh knowledge cut from its creation.
    const aggregateCuts = (record.payload.historyCuts as Array<{ estimandRef: EconomicRef }> | undefined) ?? [];
    const ids = new Set(aggregateCuts.map(v => v.estimandRef.id));
    if (record.estimandId) ids.add(record.estimandId);
    const now = new Date().toISOString();
    const fieldCut = typeof record.payload.historyKnowledgeAt === 'string' ? record.payload.historyKnowledgeAt : undefined;
    const histories = await Promise.all([...ids].map(id => listStoredEconomicHistory(ctx, id, now)));
    const history = histories.length === 1 ? histories[0]! : histories.length ? {
        complete: histories.every(v => v.complete), records: histories.flatMap(v => v.records),
    } : null;
    let stale = false;
    let missing = !history;
    if (record.kind === 'AGGREGATION') {
        const members = [...(record.payload.componentRefs as EconomicRef[])];
        if (record.payload.jointAssessmentRef) members.push(record.payload.jointAssessmentRef as EconomicRef);
        const assessments = new Map(histories.flatMap(h => h.records.filter(r => r.kind === 'ASSESSMENT')
            .map(r => [r.ref.id, { record: r, history: h }] as const)));
        missing = members.length === 0;
        for (const member of members) {
            const component = assessments.get(member.id);
            if (!component || !same(component.record.ref, member)) { missing = true; break; }
            if (economicHistoryHasNewNotices(component.history, component.record)) stale = true;
        }
    } else if (history) {
        missing = !history.records.some(row => same(row.ref, record.ref));
        if (record.payload.reconciliation) {
            const original = history.records.find(row => row.ref.id === record.estimandId);
            const episode = (original?.payload.mandate as {episodeId?: string} | undefined)?.episodeId;
            const { financeHolds } = await import('./enterprise-field-programme');
            const field = record.payload.reconciliation as {priceLeakage?: unknown; fieldAttributionLedger?: {claimCurrent?: boolean}};
            missing ||= !episode || (!!field.priceLeakage && !fieldCut);
            if (field.priceLeakage && !missing) {
                // Includes the supplier owner's protected posting readback.
                const { readEnterpriseFieldTestValue } = await import('./enterprise-field-test-ledger');
                const value = await readEnterpriseFieldTestValue(ctx,record.ref.id);
                stale = value.status === 'RECONCILIATION_REQUIRED';
            }
            const [objection] = episode && record.estimandId ? await financeHolds(ctx, episode, record.estimandId) : [];
            stale ||= field.fieldAttributionLedger?.claimCurrent !== true ||
                economicHistoryHasNewNotices(history,record) ||
                !!histories[0]?.hasFieldTestEntriesCommittedAfterCut ||
                history.records.some(row => row.kind === 'ASSESSMENT' && row.ref.id !== record.ref.id &&
                    Date.parse(row.knowledgeAt) >= Date.parse(record.knowledgeAt)) ||
                !!(objection && (!objection.response || objection.successor !== record.ref.id));
        } else stale = economicHistoryHasNewNotices(history, record);
    }
    const qualification = missing || (history && !history.complete) ? 'INCOMPLETE_HISTORY'
        : history?.records.some(v => v.kind === 'INVALIDATION') ? 'INVALIDATED_REQUIRES_NEW_QUALIFICATION'
        : stale ? 'NEW_ECONOMIC_NOTICES_REQUIRE_REASSESSMENT' : 'OWNER_VERSIONED_QUALIFICATION_ONLY';
    return {
        schema: 'finnor.s8.economic-learning-input.v1', semanticOwner: 'S8', assessmentRef: record.ref,
        assessment: qualification === 'OWNER_VERSIONED_QUALIFICATION_ONLY' ? record.payload : null,
        history, qualification,
        learningEligibility: qualification === 'OWNER_VERSIONED_QUALIFICATION_ONLY' ? 'UNVERIFIED' : 'WITHDRAWN',
        actionRewards: [], causalActionCreditsGranted: false, estimatorPromotionGranted: false,
        executionAuthorityGranted: false,
    };
}
