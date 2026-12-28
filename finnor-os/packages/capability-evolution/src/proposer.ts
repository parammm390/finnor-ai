import { Catalog, type Incident, type Tool } from './planner-skills';
/** Native S8 producer; S7 owns the history and S5 owns current allocation. */
import type { PeMutationContext } from '../../private-equity/src/types';
import { readEnterpriseAllocation, validateEnterpriseAllocation } from '../../private-equity/src/enterprise-allocation';
import { readCapabilityEconomicExperience, generateAllocationSearchVariants } from './experience';
import { RevisionBodySchema, parseRevision, makeRef, digest, fault, type CapabilityRevisionBody, type CapabilityRef } from './contracts';
type Limitation = {
    kind: 'SEARCH_EXHAUSTED' | 'HIGH_COST' | 'FORGETTING' | 'UNKNOWN_OUTCOME';
    evidenceRef: CapabilityRef;
};
export async function prepareNativeCapabilityRevisions(ctx: PeMutationContext, input: {
    template: CapabilityRevisionBody;
    assessmentRef: CapabilityRef;
    limitations: Limitation[];
    maximumCandidates: number;
}) {
    const t = RevisionBodySchema.parse(input.template), principal = ctx.auth.employeeId ?? ctx.auth.userId;
    if (t.tenantId !== ctx.auth.tenantId || t.principalId !== principal || Date.parse(t.proposedAt) > Date.now())
        fault('S8_NATIVE_PROPOSER_IDENTITY');
    const history = await readCapabilityEconomicExperience(ctx, { recordRef: input.assessmentRef, knowledgeCut: t.experience.knowledgeCut, requireProtected: true });
    if (history.refs.length > 256 || !history.refs.length || history.records.some(record => record.event.rightsRef !== t.domain.rightsRef))
        fault('S8_NATIVE_HISTORY_RIGHTS_OR_RETENTION_BOUND');
    for (const limitation of input.limitations)
        if (!history.refs.some(ref => digest(ref) === digest(limitation.evidenceRef)))
            fault('S8_LIMITATION_OUTSIDE_OWNER_HISTORY');
    const ownerGroups = history.records.flatMap(record => ((record.payload.estimand as {
        clusters?: Array<{
            id: string;
        }>;
    } | undefined)?.clusters ?? []).map((cluster: any) => String(cluster.id)));
    const dependenceGroups = [...new Set([...t.experience.dependenceGroups, ...ownerGroups])];
    if (dependenceGroups.length > 4096)
        fault('S8_NATIVE_HISTORY_DEPENDENCE_BOUND');
    const proposals = generateAllocationSearchVariants({ cutDigest: history.cutDigest, observedLimitations: input.limitations, maximumPolicies: t.domain.maxPolicies, maximumNodes: t.envelope.maxNodes, maximumCandidates: input.maximumCandidates });
    const revisions = proposals.candidates.map(candidate => {
        const body = { ...t, payload: candidate.payload, experience: { ...t.experience, refs: history.refs, dependenceGroups, ownerAssessmentRef: input.assessmentRef, historyCutDigest: history.cutDigest }, intendedImprovement: candidate.intendedImprovement };
        return parseRevision({ ...body, ref: makeRef('capability-revision', body) });
    });
    return { revisions, history, limitations: proposals.failedAndUnknownExperienceRetained, qualification: 'COMPLETE_NATIVE_OWNER_KNOWLEDGE_CUT_NO_CAUSAL_ACTION_REWARDS', companyPopulationQualification: 'OWNER_CLUSTER_IDS_RETAINED_COMPANY_MAPPING_REQUIRES_INDEPENDENT_SOURCE_AUTHORITY', admissionGranted: false, executionAuthorityGranted: false };
}
export async function readNativeCapabilitySearchAllocation(ctx: PeMutationContext, allocationRef: CapabilityRef) {
    const validation = await validateEnterpriseAllocation(ctx, allocationRef);
    if (validation.status !== 'CURRENT' || !validation.conditionalClearance)
        fault('S8_NATIVE_ALLOCATION_NOT_CURRENT');
    const issued = await readEnterpriseAllocation(ctx, allocationRef);
    return { allocationRef: issued.certificate.ref, problemRef: issued.problem.ref, validation, reservationRef: issued.reservation?.ref ?? null, qualification: 'CURRENT_NATIVE_S5_ORDINARY_CLEARANCE_NO_PROTECTED_SEARCH_OR_EFFECT_AUTHORITY' };
}


/** No evaluator, holdout, credential, prompt, file name or authority is an
 * input. A verified incident can only produce review material. */
export function proposeSkill(incident: Incident, proposedAt: number): Catalog {
    const { failure, columns, ...scope } = incident;
    if ((failure === 'UNKNOWN_SCHEDULE_OPERATION' || failure === 'NO_MODEL_SCHEDULE_OPERATION') !== (columns !== null))
        fault('PLANNER_INCIDENT_INCOMPLETE');
    const expiresAt = new Date(proposedAt + 30 * 86400_000).toISOString();
    let tool: Tool | null = null;
    if (columns) {
        const low = columns.findIndex(c => c === 'from' || c === 'after');
        const high = columns.findIndex(c => c === 'through' || c === 'before');
        const rate = columns.findIndex(c => ['percent', 'bps', 'per_mille'].includes(c));
        const program: Tool['program'] = {
            from: [low, columns[low] === 'after' ? 1 : 0],
            before: [high, columns[high] === 'through' ? 1 : 0],
            bps: [rate, columns[rate] === 'percent' ? 100 : columns[rate] === 'per_mille' ? 10 : 1],
        };
        tool = {
            name: 'canonical_volume_schedule', version: digest({ columns, program }), columns, program,
            input: 'finnor.volume-terms.v1', output: 'half-open-integer-volume-bps.v1',
            requires: ['current_document', 'isolated_integer_projection'], maxRows: 16, maxWallMs: 1000,
            failure: 'reject_gap_overlap_overflow_or_unit_mismatch', retire: 'disable_planner_activation',
            tests: ['reconstruct_source', 'reject_discontinuity'],
        };
    }
    const methods: Catalog['methods'] = [];
    for (const id of ['bind_subject', 'reconcile_terms'] as const) {
        if (id === 'reconcile_terms' && !tool) continue;
        const binding = id === 'bind_subject';
        methods.push({
            id, version: digest({ id, scope, tool, expiresAt }),
            purpose: binding ? 'Bind the requested review task to the one selected company. Preserve the requested title.'
                : 'Reconcile the selected volume terms into contiguous half-open quantity intervals in basis points.',
            inputs: binding ? ['selected_company:uuid', 'title:string'] : ['terms:finnor.volume-terms.v1'],
            prerequisites: binding ? ['current_scope', 'unique_selection'] : ['current_scope', 'current_document'],
            allowedActions: ['create_task'], prohibitedEffects: ['dispatch', 'grant', 'recognize_profit'],
            expectedEvidence: binding ? 'same_company_and_title' : 'lossless_contiguous_schedule',
            expiresAt, cost: { maxWorkerCalls: 1, maxWallMs: 1000 }, stop: 'first_proposal_or_unverified_prerequisite',
        });
    }
    const artifacts = methods.map(method => ({
        name: 'SKILL.md', method: method.id,
        markdown: ['---', JSON.stringify(method), '---', '# ' + method.id, method.purpose,
            'Observed failure — ' + failure + ' (' + scope.incidentDigest + ')',
            method.id === 'bind_subject' ? 'Take subjectRef only from the verified selection. Stop on ambiguity.'
                : 'Invert each converted row against the original columns. Reject gaps, overlaps and changes of unit.',
            'Stop after one proposal. The planner compiler and ordinary review still apply.'].join('\n'),
    }));
    return Catalog.parse({ schema: 'finnor.planner-skills.v1', status: 'QUARANTINED',
        origin: 'CONTROLLED_INCIDENT_PROPOSER_NO_MODEL', ...scope, methods, tool, artifacts });
}

import { AnalysisCatalog, family, analysisCapability, type Shape, type Table } from "./analysis";
import { evolveExpression, induceExpression, inducePartition, synthesizeDecision } from "./search-process";
import { digest as hashContent } from "../../governed-execution/src/canonical";

export type AnalysisIncident = Pick<AnalysisCatalog, "tenantId" | "principalId" | "authorityRevision" |
    "attemptId" | "incidentDigest" | "contractDigest" | "vertical"> & {
    study?: AnalysisCatalog["study"];
    demonstrationDigest: string | null;
    classes?: NonNullable<Table["classification"]>["train"];
    shape: Shape; train: NonNullable<Table["examples"]>["train"] | null;
};

/** The producer has no access to evaluation records, checks, or labels from
 * the live table. All candidate search happens inside the isolated worker. */
export async function proposeAnalysis(incident: AnalysisIncident, deadlineAt: number) {
    const { train, classes, demonstrationDigest, shape: requested, ...identity } = incident;
    const tournament = train && identity.study ? await evolveExpression(train, deadlineAt) : null;
    const expression = tournament ?? (train ? await induceExpression(train, deadlineAt) : null);
    const grouping = classes ? await inducePartition(classes, deadlineAt) : null;
    const composition = requested.decision ? await synthesizeDecision(requested.decision, deadlineAt) : null;
    const search = composition ?? grouping ?? expression;
    if (requested.learned && expression?.solutions !== 1 || requested.partition && !grouping?.rule)
        fault("METHOD_UNDERDETERMINED");
    const shape = { ...requested, program: expression?.program ?? requested.program,
        ...(requested.decision && composition && {decision: {...requested.decision, steps: composition.steps}}),
        ...(requested.partition && grouping && {partition: {...requested.partition,rule: grouping.rule}}) };
    const exampleDigest = demonstrationDigest;
    const method = {
        purpose: shape.decision ? shape.decision.goal === "policy"
          ? "Price sequential information against acting now. Keep correlated outcomes together. Enforce the cash cap, loss floor and expiry on every path."
          : shape.decision.goal === "allocation"
          ? "Maximize net contribution within every resource and cash limit. Compare the runner-up and price relaxing just one bottleneck."
          : shape.decision.goal === "choice"
          ? "Choose the highest net feasible option after intersecting every prerequisite with the execution horizon and checking full duration."
          : "Price information against the best feasible allocation in each outcome. Retain fallback rights and charge backup only when used."
          : (shape.scalar ? "Compute the overall " : "Compute a grouped ") + shape.reduce + " from the selected records" +
          (shape.join ? " after an exact many-to-one join" : "") + (shape.predicate ? " with the requested predicate" : "") +
          (shape.order ? " and rank it using exact ratios" : "") + ".",
        inputs: ["table", "bindings"], prerequisites: ["current_document", "approved_query", "verified_schema"],
        allowedActions: [analysisCapability], prohibitedEffects: ["write", "grant", "recognize_profit"],
        evidence: "matched_rows_exact_fraction_source_version", stop: "ambiguous_or_first_result",
        failure: "reject_on_missing_ambiguous_or_disproved", maxContextBytes:1536, maxWallMs: 1000, maxRows: 4096, retire: "disable_planner_activation",
    };
    const version = hashContent({ shape, method, exampleDigest, identity });
    const artifact = { name: "SKILL.md", markdown: [
        "---", "name: analysis-" + shape.reduce + "-" + version.slice(0, 10), "description: " + method.purpose,
        "---", "# Calculation awaiting review", "Version " + version, "Incident " + identity.incidentDigest,
        ...(shape.decision ? [
          "Use finnor.decision-facts.v1 from the selected current record. Return the alternatives, costs and the decisive comparison.",
          "Bounded operations in dependency order: " + shape.decision.steps.join(", ") + ".",
          "Treat contact eligibility as a current policy check only. These forecasts do not establish profit, cash or execution rights.",
          shape.decision.goal === "policy" ? "Stop when no remaining observation improves the branch. Compare up to four observations per path. Report the fallbacks and stress the forecast against a different first move." :
          "Reject missing facts. Prefer less cash tied up at equal net. Retain the fallback on a test tie.",
        ] : [
        grouping ? "Infer the grouping from the smallest consistent field set. Stop on an unseen key. Report classifications as inferred."
          : identity.study ? "Estimate the missing field from earlier outcomes. Revoke on contradictory later results."
          : expression ? "Infer the calculation from worked examples. Treat new predictions as estimates."
            : "Use only the operations and fields explicitly requested by the owner.",
        "Resolve field roles from the current schema. Reject missing keys and ambiguous joins.",
        "Aggregate exact integers. Preserve denominators, match counts and the source revision.",
        ]),
        "Budget of one 1000 ms projection and 1536 context bytes. Retire by disabling planner activation.",
        "Stop after one verified result or an unresolved prerequisite. This method cannot write or authorize any action.",
    ].join("\n") };
    return { candidate: AnalysisCatalog.parse({ schema: "finnor.planner-analysis.v1", status: "QUARANTINED",
        ...identity, shape, family: family(shape), method, version, exampleDigest, artifact,
        expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString() }),
        tournament, search: search && { visited: search.visited, solutions: search.solutions } };
}
