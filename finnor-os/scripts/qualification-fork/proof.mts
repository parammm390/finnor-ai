import assert from "node:assert/strict";
import type pg from "pg";
import { digest } from "./checkpoint.mjs";
import type { ProviderState } from "./recorded-io.mjs";
import type { Fixture } from "./sourcing-fixture.mjs";

const tenants = [
  "works", "work_inputs", "work_input_responses", "work_objective_loops", "work_objective_steps",
  "work_plan_revisions", "work_event_waits", "work_wake_claims", "work_events",
  "documents", "document_versions", "document_version_contents", "document_version_heads", "tenant_integrations",
  "domain_actions", "action_log", "business_effects", "business_operations", "authority_decisions",
  "employee_role_assignments", "role_authority_grants", "commands", "workflow_steps", "workflow_runs",
  "workflow_step_claims", "provider_operation_attempts", "provider_invocations", "external_operations",
  "decision_receipts", "integration_operations", "reconciliation_cases", "compensation_cases",
] as const;
const global = ["jobs", "job_delivery_attempts", "compute_resource_leases", "service_release_heartbeats"] as const;
type Row = Record<string, any>;
type Facts = Record<typeof tenants[number] | typeof global[number], Row[]>;

export async function persisted(admin: pg.Client, tenant: string): Promise<Facts> {
  // One statement and one MVCC snapshot for all owners. Table names are static.
  const select = (table: string, scoped: boolean) => `'${table}',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)),'[]'::jsonb)
    FROM finnor_os.${table} t ${scoped ? "WHERE t.tenant_id=$1" : ""})`;
  const values = [...tenants.map(table => select(table, true)), ...global.map(table => select(table, false))];
  const { rows: [{ facts }] } = await admin.query(`SELECT jsonb_build_object(${values.join(",")}) AS facts`, [tenant]);
  return facts;
}

export const observationJob = (facts: Facts) => {
  const jobs = facts.jobs.filter(job => job.type === "observe_external_effect" && job.payload.integrationOperationId);
  assert.equal(jobs.length, 1, "Exactly one step-owned observation delivery is required");
  const owner = facts.integration_operations.find(row => row.id === jobs[0]!.payload.integrationOperationId);
  assert(owner?.workflow_step_id && owner.provider === "finnor_plugin_runtime", "Observation job lost its workflow owner");
  return jobs[0]!;
};
export const observationJobs = (facts: Facts) => facts.jobs.filter(job => job.type === "observe_external_effect");

export async function observationsComplete(admin: pg.Client) {
  const { rows: [counts] } = await admin.query(`SELECT count(*)::int AS total,
    count(*) FILTER (WHERE status='completed')::int AS completed
    FROM finnor_os.jobs WHERE type='observe_external_effect'`);
  return counts.total === 2 && counts.completed === counts.total;
}

function original(facts: Facts, fixture: Fixture) {
  const { workId, workInputId, objectiveLoopId, effectId, actionId } = fixture;
  const work = facts.works.find(row => row.id === workId);
  const input = facts.work_inputs.filter(row => row.work_id === workId);
  assert.equal(input.length, 1, "A save retry created another Work input");
  assert.equal(input[0]!.id, workInputId);
  assert.equal(input[0]!.created_by, fixture.owner);
  const loop = facts.work_objective_loops.find(row => row.id === objectiveLoopId);
  assert(loop && work);
  assert.equal(loop.created_by, fixture.owner);
  assert.equal(loop.work_id, workId);
  assert.equal(new Date(loop.deadline_at).toISOString(), fixture.expected.originalDeadline);
  assert.equal(loop.max_actions, fixture.expected.actionBudget);
  assert.equal(loop.action_count, 1);
  const reservations = facts.work_objective_steps.filter(row => row.objective_loop_id === objectiveLoopId && row.budget_reservation_kind === "action");
  assert.equal(reservations.length, 1);
  assert.equal(reservations[0]!.domain_action_id, actionId);

  const effect = facts.business_effects.find(row => row.id === effectId);
  assert(effect && effect.domain_action_id === actionId);
  assert.equal(effect.semantic_hash, fixture.effectHash);
  assert.equal(effect.effect.delta.values.decisionDigest, fixture.source.decision);
  assert.equal(effect.effect.delta.values.versionId, fixture.source.revision);
  assert.equal(effect.effect.uncertainty.unknownOutcome, "reconcile_before_retry");
  assert.equal(effect.effect.reversibility.compensationCapability, null);
  assert.equal(facts.compensation_cases.length, 0);
  const sourceProof = [
    [fixture.source.incumbent, fixture.source.incumbentSha256],
    [fixture.source.revision, fixture.source.revisedSha256],
  ];
  for (const [id, sha] of sourceProof) {
    const version = facts.document_versions.find(row => row.id === id);
    assert.equal(version?.document_id, fixture.source.document);
    assert.equal(version.byte_sha256, sha);
    const contents = facts.document_version_contents.find(row => row.version_id === id);
    assert(contents?.bytes.startsWith("\\x") && contents.storage_backend === "postgres");
    assert.equal(digest(Buffer.from(contents!.bytes.slice(2), "hex")), sha);
  }
  const head = facts.document_version_heads.find(row =>
    row.document_id === fixture.source.document && row.kind === "current" && row.head_key === "default");
  assert.equal(head?.version_id, fixture.source.revision);
  const plan = facts.work_plan_revisions.find(row => row.id === fixture.source.plan);
  assert(plan);
  assert.equal(plan.planning_snapshot.sourcingDecision.digest, fixture.source.decision);
  assert.equal(plan.planning_snapshot.sourcingDecision.exclusivity.status, "evidence_hold");
  assert.equal(plan.planning_snapshot.sourcingDecision.screen.revised.citations.signed_loi.anchorId, "cell:1!B6");
  assert.equal(plan.planning_snapshot.sourcingDecision.screen.revised.citations.signed_loi.anchorHash, fixture.source.signedLoiAnchorHash);
  assert(facts.work_event_waits.some(row => row.matched_event_id === fixture.source.wakeEvent && row.status === "satisfied"));
  assert(facts.work_wake_claims.some(row => row.objective_loop_id === objectiveLoopId && row.consumed_at));
  assert(!facts.work_plan_revisions.some(row => row.completion_proof?.verified),
    "Provider readback must not certify the still-unproved business objective");

  const command = facts.commands.find(row => row.id === fixture.originalAuthority.id);
  assert(command && command.business_effect_id === effectId);
  for (const field of ["authority_decision_id", "authority_revision", "requested_by", "authorized_effect_hash", "policy_id", "policy_version"]) {
    assert.equal(command[field], fixture.originalAuthority[field], `Original command changed ${field}`);
  }
  assert.equal(new Date(command.authorized_at).toISOString(), new Date(fixture.originalAuthority.authorized_at).toISOString());
  assert(facts.authority_decisions.some(row => row.id === command.authority_decision_id && row.outcome === "allowed"));
  return { work, loop, effect, command };
}

export function verifyCut(facts: Facts, provider: ProviderState, fixture: Fixture) {
  original(facts, fixture);
  assert.deepEqual(Object.keys(provider.records), [fixture.effectId]);
  assert.deepEqual(provider.records[fixture.effectId]?.receipt, fixture.expected.receipt);
  assert.deepEqual(provider.journal.map(row => row.state), ["committed"]);
  assert.equal(observationJob(facts).status, "queued");
  assert.equal(observationJobs(facts).length, 2);
  assert(observationJobs(facts).every(job => job.status === "queued"));
  assert.equal(facts.jobs.filter(row => row.status === "running").length, 0);
  assert.equal(facts.job_delivery_attempts.filter(row => !row.finished_at).length, 0);
  assert.equal(facts.workflow_steps.filter(row => row.status === "leased").length, 0);
  assert(facts.workflow_step_claims.some(row => row.workflow_step_id === fixture.stepId), "Original workflow claim is missing");
  const dispatch = facts.provider_invocations.filter(row => row.provider === "sourcing_indication_test" && row.request_may_have_left_at);
  assert.equal(dispatch.length, 1);
  assert.equal(dispatch[0]!.outcome, "provider_acknowledged");
  const receipt = facts.decision_receipts.find(row => row.workflow_step_id === fixture.stepId);
  assert(receipt && receipt.verification?.state !== "verified");
  const [external] = facts.external_operations.filter(row => row.business_effect_id === fixture.effectId);
  assert(external && external.verification_status !== "verified" && !external.external_observed_at);
}

export function verifyFinal(facts: Facts, provider: ProviderState, fixture: Fixture, interrupted: boolean) {
  const { effect, command } = original(facts, fixture);
  assert.deepEqual(Object.keys(provider.records), [fixture.effectId]);
  assert.deepEqual(provider.records[fixture.effectId]?.receipt, fixture.expected.receipt);
  assert.equal(provider.journal.filter(row => row.state === "committed").length, 1);
  assert.equal(facts.provider_invocations.filter(row => row.provider === "sourcing_indication_test" && row.request_may_have_left_at).length, 1);
  const [external, ...additional] = facts.external_operations.filter(row => row.business_effect_id === fixture.effectId);
  assert.equal(additional.length, 0);
  assert(external?.external_observed_at);
  assert.equal(external.verification_status, "verified");
  assert.equal(external.observation.classification, "present");
  assert.deepEqual(external.observation.observed, fixture.expected.receipt);
  assert.equal(effect.status, "verified");
  assert.equal(command.status, "completed");
  const action = facts.domain_actions.find(row => row.id === fixture.actionId);
  const step = facts.workflow_steps.find(row => row.id === fixture.stepId);
  const run = facts.workflow_runs.find(row => row.id === step?.workflow_run_id);
  assert.equal(action?.status, "completed");
  assert.equal(step?.status, "completed");
  assert.equal(run?.status, "completed");
  const receipts = facts.decision_receipts.filter(row => row.workflow_step_id === fixture.stepId);
  assert.equal(receipts.length, 1);
  const receipt = receipts[0]!;
  assert.equal(receipt.business_effect_id, fixture.effectId);
  assert.equal(receipt.authorized_effect_hash, fixture.effectHash);
  assert.equal(receipt.executed_effect_hash, fixture.effectHash);
  assert.equal(receipt.verification.state, "verified");
  assert(!facts.reconciliation_cases.some(row => row.business_effect_id === fixture.effectId && row.status === "open"));
  const observe = observationJob(facts);
  assert.equal(observe.status, "completed");
  assert(observationJobs(facts).every(job => job.status === "completed"));
  const history = facts.job_delivery_attempts.filter(row => row.job_id === observe.id)
    .sort((a, b) => a.claim_fence - b.claim_fence);
  assert.deepEqual(history.map(row => row.outcome), interrupted ? ["lease_lost", "completed"] : ["completed"]);
  if (interrupted) {
    assert(history[1]!.claim_fence > history[0]!.claim_fence);
    assert.notEqual(history[1]!.claim_token, history[0]!.claim_token);
    assert.notEqual(history[1]!.worker_id, history[0]!.worker_id);
  }
}

export interface Transition { owner: string; key: string; value: unknown }
export interface Frame { boundary: string; transitions: Transition[] }
/** Compare canonical identities and causal sequence. New opaque row/fence tokens are
 * compared through their exact local links and ordered outcomes by the verifier. */
export function frame(boundary: string, facts: Facts, provider: ProviderState): Frame {
  const transitions: Transition[] = [];
  const add = (owner: string, key: string, value: unknown) => transitions.push({ owner, key, value });
  for (const row of [...facts.work_events].sort((a, b) => a.work_id.localeCompare(b.work_id) || a.seq - b.seq)) {
    add("work_events", `${row.work_id}:${row.seq}`, [row.event_type, row.from_status, row.to_status]);
  }
  for (const row of facts.commands) add("commands", row.id, [row.status, row.authority_decision_id, row.authority_revision, row.authorized_effect_hash]);
  for (const row of facts.business_effects) add("business_effects", row.id, [row.status, row.semantic_hash, row.verification?.state]);
  for (const row of facts.domain_actions) add("domain_actions", row.id, [row.status, row.approved_by, row.authority_decision_id]);
  for (const row of facts.workflow_steps) add("workflow_steps", row.id, [row.status, row.execution_state, row.dispatch_generation, row.claim_fence]);
  for (const row of facts.workflow_step_claims) add("workflow_step_claims", `${row.workflow_step_id}:${row.claim_fence}`,
    [row.dispatch_generation, row.protocol_version, row.worker_id, row.outcome]);
  for (const row of facts.external_operations) add("external_operations", row.operation_key,
    [row.request_hash, row.status, row.execution_state, row.verification_status, row.observation?.classification, row.observation?.observed]);
  for (const row of facts.decision_receipts) add("decision_receipts", row.workflow_step_id ?? row.domain_action_id,
    [row.authorized_effect_hash, row.executed_effect_hash, row.verification?.state]);
  const label = (row: Row) => row.type === "observe_external_effect"
    ? row.payload.integrationOperationId ? "observe_workflow_effect" : "observe_provider_member"
    : row.type;
  const jobs = facts.jobs.filter(row => row.type === "observe_external_effect" || row.type.startsWith("run_workflow_step"));
  for (const row of jobs.sort((a, b) => label(a).localeCompare(label(b)))) {
    const key = label(row);
    add("jobs", key, [row.status, row.attempts, row.claim_fence, row.lease_owner, row.run_at]);
    const ordered = facts.job_delivery_attempts.filter(delivery => delivery.job_id === row.id)
      .sort((a, b) => a.claim_fence - b.claim_fence);
    for (const delivery of ordered) add("job_delivery_attempts", `${key}:${delivery.claim_fence}`,
      [delivery.worker_id, delivery.outcome, delivery.failure_kind]);
  }
  for (const [sequence, row] of provider.journal.entries()) add("fixture_provider", String(sequence + 1), row);
  return { boundary, transitions };
}
