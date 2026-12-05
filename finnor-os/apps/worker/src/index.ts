import { createSharedWorkJobHandler, createSharedWorkProjectionJobHandler } from '../../../packages/orchestration/src/project-z/z1-shared-work/worker';
import {runDecisionAtlasJob} from '../../../packages/private-equity/src/r7/worker';
import {discoverUniformAlgorithmJob} from '../../../packages/private-equity/src/uniform-algorithms/worker';
import {runWorkforceExecutionJob} from '../../../packages/orchestration/src/workforce-execution/worker';
import {buildEnterpriseApplicationJob} from '../../../packages/private-equity/src/enterprise-applications/worker';
import {compileLearnedPolicyJob} from '../../../packages/private-equity/src/policy-learning/worker';
import {runConfidentialEconomicJob} from '../../../packages/private-equity/src/confidential-computation/worker';
import {identifyDigitalSystemJob} from '../../../packages/private-equity/src/system-identification/worker';
import {constructEconomicActionTheoryJob} from '../../../packages/private-equity/src/economic-action-theory/worker';
import {strategicResponseJob} from '../../../packages/private-equity/src/strategic-response/worker';
import {runEconomicProgrammeJob} from '../../../packages/private-equity/src/economic-action-theory/programme-worker';
import {dispatchInteractionProtocolJob,configureZ2ReplayWorker,z2ReplayWorkerMode} from '../../../packages/private-equity/src/project-z/z2-coalitions/worker';
import {handleBranch} from '@finnor/private-equity/src/branch-fabric/worker';
import {runComputeSearchUnitJob} from '@finnor/private-equity/src/compute-search/worker';
import {runHarnessProgramJob,runX1InstitutionContinuationJob} from '@finnor/private-equity/src/program-synthesis/worker';
import {runInstitutionCompilerJob} from '@finnor/private-equity/src/institution-program/worker';
import {runInstitutionUpdateJob} from '@finnor/private-equity/src/live-recompilation/institution-worker';
import {compileRealWorldServiceJob,advanceRealWorldServiceJob} from '@finnor/private-equity/src/real-world-service/worker';
import {compileOrganizationTransformationJob,advanceOrganizationTransformationJob} from '@finnor/private-equity/src/organization-transformation/worker';
import {compileMarketOperatingProgramJob,advanceMarketOperatingProgramJob} from '@finnor/private-equity/src/demand-to-business/worker';
import {runInterfaceAcquisitionJob} from '@finnor/private-equity/src/interface-synthesis/worker';
import {runApplicationSemanticsJob} from '@finnor/private-equity/src/application-semantics/worker';
import {runProgrammeContinuationJob} from '@finnor/private-equity/src/live-recompilation/worker';
import {runZ3ViabilityRecoveryJob,runZ3ViabilitySynthesisJob} from '@finnor/private-equity/src/project-z/z3-viability/worker';
import {runProcedureInductionJob} from '@finnor/private-equity/src/procedure-induction/worker';
import {runCapitalProgramJob,runRobustCapitalProgramJob,runCoalitionProgrammeJob} from '@finnor/private-equity/src/capital-program/worker';
import {runCounterexampleSearchJob} from '@finnor/private-equity/src/counterexample-search/worker';
import {runIdentificationPlan} from '@finnor/private-equity/src/r4/worker';
import {runCapitalFormationJob} from '@finnor/private-equity/src/capital-formation/worker';
import {runClosingProgrammeJob} from '@finnor/private-equity/src/closing/worker';
import {runLiveControlEvaluationJob} from '@finnor/private-equity/src/live-controls/worker';
// Worker service (§16): one process, multiple job-type handlers registered by string key.

import "dotenv/config";

import { describeLLMReadiness, initObservability, getLogger, applyEmulatorFaultsFromEnv, flushLangfuse } from "@finnor/tools";
import { ensureSecretsLoaded } from "@finnor/security";
import { JobQueue } from "./queue";
import { reconciliation } from "./handlers/reconciliation";
import { processInstruction } from "./handlers/process-instruction";
import { runWorkflowStep } from "./handlers/run-workflow-step";
import { criticReview } from "./handlers/critic-review";
import { learningDigest } from "./handlers/learning-digest";
import { scanApprovalExpiry } from "./handlers/scan-approval-expiry";
import { scanReliabilityAlerts } from "./handlers/scan-reliability-alerts";
import { scanIntegrationHealth } from "./handlers/scan-integration-health";
import { scanWatchdog } from "./handlers/scan-watchdog";
import { scanDlqTriage } from "./handlers/scan-dlq-triage";
import { dailyScorecard } from "./handlers/daily-scorecard";
import { projectReadModels } from "./handlers/project-read-models";
import { repairPlanAfterTerminalFailure } from "./handlers/repair-plan-after-terminal-failure";
import { purgeRetention } from "./handlers/purge-retention";
import { startScheduler, type ScheduledScan } from "./scheduler";
import { initializeWorkerTaskIdentity, startHeartbeat } from "./heartbeat";
import { startSseServer } from "./sse-server";
import { recoverObjectives, runObjectiveIteration } from "./handlers/run-objective-iteration";
import { runWorkforceAssignment } from "./handlers/run-workforce-assignment";
import { recoverComputerTasks, runComputerTask } from "./handlers/run-computer-task";
import { processWorkEventWaitDeadlineHandler } from "./handlers/process-work-event-wait-deadline";
import { scanConnectionHealth } from "./handlers/scan-connection-health";
import { releaseProbe } from "./handlers/release-probe";
import { syncSource, syncSources } from "./handlers/sync-source";
import { observeExternalEffectHandler } from "./handlers/observe-external-effect";
import { maintainIntegrationSubscriptions } from "./handlers/maintain-integration-subscriptions";
import { runCapabilityProvider } from "./handlers/run-capability-provider";
import { materializeArtifactVersion } from "./handlers/materialize-artifact-version";
import { processEpistemicChange, recoverEpistemicChanges, refreshEpistemicGraph, scanEpistemicFreshness } from "./handlers/epistemic-impact";
import { PRODUCTION_JOB_CONTRACTS } from "./job-contracts";
import {runEvidenceDerivationJob} from '@finnor/private-equity/src/evidence-execution/worker';
import {runExecutionProofJob} from '@finnor/private-equity/src/project-z/z4-execution-proof/worker';
import {runCertifiedStateReductionJob} from '@finnor/private-equity/src/r1/worker';
import {runIncentiveRuleSynthesisJob} from '@finnor/private-equity/src/r3/worker';
import {advancePrimaryDiligenceJob} from '@finnor/private-equity/src/primary-diligence/worker';
import {advanceBilateralProgrammeJob} from '@finnor/private-equity/src/bilateral-opportunities/worker';
import {
  acquireComputeControlLease, getPool, parseWorkloadClass, readProductRuntimeAuthority,
  releaseComputeControlLease, startComputeControlLeadership, type WorkloadClass,
} from "@finnor/db";
import { startClassHealthServer } from "./class-health";
import { startComputeTelemetry } from "./telemetry";
import { installWorkerDrainSignals, readWorkerDrainObligations } from "./drain-signals";

import {linkInstitutionComponentsJob} from '../../../packages/private-equity/src/project-z/z5-institution-linker/worker';
export function createWorker(): JobQueue {
  const queue = new JobQueue();
  if (configureZ2ReplayWorker(queue,PRODUCTION_JOB_CONTRACTS.construct_interaction_protocol_v1)) return queue;
  queue.register('run_shared_work_program_v1',createSharedWorkJobHandler(),PRODUCTION_JOB_CONTRACTS.run_shared_work_program_v1);
  queue.register('consume_shared_work_projection_v1',createSharedWorkProjectionJobHandler(),PRODUCTION_JOB_CONTRACTS.consume_shared_work_projection_v1);
  queue.register('link_institution_components_v1',linkInstitutionComponentsJob,PRODUCTION_JOB_CONTRACTS.link_institution_components_v1);
  queue.register('compile_organization_transformation_v1',compileOrganizationTransformationJob,PRODUCTION_JOB_CONTRACTS.compile_organization_transformation_v1);
  queue.register('advance_organization_transformation_v1',advanceOrganizationTransformationJob,PRODUCTION_JOB_CONTRACTS.advance_organization_transformation_v1);
  queue.register('run_workforce_execution_v1',runWorkforceExecutionJob,PRODUCTION_JOB_CONTRACTS.run_workforce_execution_v1);
  queue.register('compile_real_world_service_v1',compileRealWorldServiceJob,PRODUCTION_JOB_CONTRACTS.compile_real_world_service_v1);
  queue.register('advance_real_world_service_v1',advanceRealWorldServiceJob,PRODUCTION_JOB_CONTRACTS.advance_real_world_service_v1);
  queue.register('compile_market_operating_program_v1',compileMarketOperatingProgramJob,PRODUCTION_JOB_CONTRACTS.compile_market_operating_program_v1);
  queue.register('advance_market_operating_program_v1',advanceMarketOperatingProgramJob,PRODUCTION_JOB_CONTRACTS.advance_market_operating_program_v1);
  queue.register('learn_strategic_response_model_v1',strategicResponseJob,PRODUCTION_JOB_CONTRACTS.learn_strategic_response_model_v1);
  queue.register('evaluate_strategic_response_v1',strategicResponseJob,PRODUCTION_JOB_CONTRACTS.evaluate_strategic_response_v1);
  queue.register('construct_interaction_protocol_v1',dispatchInteractionProtocolJob,PRODUCTION_JOB_CONTRACTS.construct_interaction_protocol_v1);
  queue.register('construct_economic_action_theory_v1',constructEconomicActionTheoryJob,PRODUCTION_JOB_CONTRACTS.construct_economic_action_theory_v1);
  queue.register('run_economic_programme_v1',runEconomicProgrammeJob,PRODUCTION_JOB_CONTRACTS.run_economic_programme_v1);
  queue.register('run_confidential_economic_computation_v1',runConfidentialEconomicJob,PRODUCTION_JOB_CONTRACTS.run_confidential_economic_computation_v1);
  queue.register('discover_uniform_algorithm_v1',discoverUniformAlgorithmJob,PRODUCTION_JOB_CONTRACTS.discover_uniform_algorithm_v1);
  queue.register('identify_digital_system_v1',identifyDigitalSystemJob,PRODUCTION_JOB_CONTRACTS.identify_digital_system_v1);
  queue.register('compile_learned_policy_v1',compileLearnedPolicyJob,PRODUCTION_JOB_CONTRACTS.compile_learned_policy_v1);
  queue.register('build_enterprise_application_v1',buildEnterpriseApplicationJob,PRODUCTION_JOB_CONTRACTS.build_enterprise_application_v1);
  queue.register('run_decision_atlas_v1',runDecisionAtlasJob,PRODUCTION_JOB_CONTRACTS.run_decision_atlas_v1);
  queue.register('run_certified_state_reduction_v1',runCertifiedStateReductionJob,PRODUCTION_JOB_CONTRACTS.run_certified_state_reduction_v1);
  queue.register('run_identification_plan_v1',runIdentificationPlan,PRODUCTION_JOB_CONTRACTS.run_identification_plan_v1);
  queue.register('run_application_semantics_v1',runApplicationSemanticsJob,PRODUCTION_JOB_CONTRACTS.run_application_semantics_v1);
  queue.register('run_capital_program_v2',runCapitalProgramJob,PRODUCTION_JOB_CONTRACTS.run_capital_program_v2);
  queue.register('run_capital_program_r2_v1',runRobustCapitalProgramJob,PRODUCTION_JOB_CONTRACTS.run_capital_program_r2_v1);
  queue.register('run_coalition_programme_v1',runCoalitionProgrammeJob,PRODUCTION_JOB_CONTRACTS.run_coalition_programme_v1);
  queue.register('run_incentive_rule_synthesis_v1',runIncentiveRuleSynthesisJob,PRODUCTION_JOB_CONTRACTS.run_incentive_rule_synthesis_v1);
  queue.register("advance_closing_programme_v1", runClosingProgrammeJob, PRODUCTION_JOB_CONTRACTS.advance_closing_programme_v1);
  queue.register('evaluate_live_control_v1',runLiveControlEvaluationJob,PRODUCTION_JOB_CONTRACTS.evaluate_live_control_v1);
  queue.register('run_capital_formation_v1',runCapitalFormationJob,PRODUCTION_JOB_CONTRACTS.run_capital_formation_v1);
  queue.register('run_counterexample_search_v1',runCounterexampleSearchJob,PRODUCTION_JOB_CONTRACTS.run_counterexample_search_v1);
  queue.register('run_procedure_induction_v1',runProcedureInductionJob,PRODUCTION_JOB_CONTRACTS.run_procedure_induction_v1);
  queue.register('run_programme_continuation_v1',runProgrammeContinuationJob,PRODUCTION_JOB_CONTRACTS.run_programme_continuation_v1);
  queue.register('run_z3_viability_synthesis_v1',runZ3ViabilitySynthesisJob,PRODUCTION_JOB_CONTRACTS.run_z3_viability_synthesis_v1);
  queue.register('run_z3_viability_recovery_v1',runZ3ViabilityRecoveryJob,PRODUCTION_JOB_CONTRACTS.run_z3_viability_recovery_v1);
  queue.register('run_r1_dependency_continuation_v1',runProgrammeContinuationJob,PRODUCTION_JOB_CONTRACTS.run_r1_dependency_continuation_v1);
  queue.register('run_interface_acquisition_v1',runInterfaceAcquisitionJob,PRODUCTION_JOB_CONTRACTS.run_interface_acquisition_v1);
  queue.register('run_branch_fabric_v1',(payload,execution)=>handleBranch(payload,execution!),PRODUCTION_JOB_CONTRACTS.run_branch_fabric_v1);
  queue.register("reconciliation", reconciliation, PRODUCTION_JOB_CONTRACTS.reconciliation);
  queue.register('run_evidence_derivation_v1',runEvidenceDerivationJob,PRODUCTION_JOB_CONTRACTS.run_evidence_derivation_v1);
  queue.register('advance_primary_diligence_v1',advancePrimaryDiligenceJob,PRODUCTION_JOB_CONTRACTS.advance_primary_diligence_v1);
  queue.register('advance_bilateral_programme_v1',advanceBilateralProgrammeJob,PRODUCTION_JOB_CONTRACTS.advance_bilateral_programme_v1);
  queue.register('run_compute_search_unit_v1',runComputeSearchUnitJob,PRODUCTION_JOB_CONTRACTS.run_compute_search_unit_v1);
  queue.register('run_harness_program_v1',runHarnessProgramJob,PRODUCTION_JOB_CONTRACTS.run_harness_program_v1);
  queue.register('run_x1_institution_continuation_v1',runX1InstitutionContinuationJob,PRODUCTION_JOB_CONTRACTS.run_x1_institution_continuation_v1);
  queue.register('run_x1_institution_compiler_v1',runInstitutionCompilerJob,PRODUCTION_JOB_CONTRACTS.run_x1_institution_compiler_v1);
  queue.register('run_x1_institution_update_v1',runInstitutionUpdateJob,PRODUCTION_JOB_CONTRACTS.run_x1_institution_update_v1);
  queue.register("process_instruction", processInstruction, PRODUCTION_JOB_CONTRACTS.process_instruction);
  queue.register("run_workflow_step", runWorkflowStep, PRODUCTION_JOB_CONTRACTS.run_workflow_step);
  // Protocol 2 uses a new physical type so a mixed-deploy protocol-1 worker cannot
  // claim an incompatible payload merely because its old SQL ignores version fields.
  queue.register("run_workflow_step_v2", runWorkflowStep, PRODUCTION_JOB_CONTRACTS.run_workflow_step_v2);
  queue.register("run_workflow_step_v3", runWorkflowStep, PRODUCTION_JOB_CONTRACTS.run_workflow_step_v3);
  queue.register("critic_review", criticReview, PRODUCTION_JOB_CONTRACTS.critic_review);
  queue.register("learning_digest", learningDigest, PRODUCTION_JOB_CONTRACTS.learning_digest);
  queue.register("scan_approval_expiry", scanApprovalExpiry, PRODUCTION_JOB_CONTRACTS.scan_approval_expiry);
  queue.register("scan_reliability_alerts", scanReliabilityAlerts, PRODUCTION_JOB_CONTRACTS.scan_reliability_alerts);
  queue.register("scan_integration_health", scanIntegrationHealth, PRODUCTION_JOB_CONTRACTS.scan_integration_health);
  queue.register("scan_watchdog", scanWatchdog, PRODUCTION_JOB_CONTRACTS.scan_watchdog);
  queue.register("scan_dlq_triage", scanDlqTriage, PRODUCTION_JOB_CONTRACTS.scan_dlq_triage);
  queue.register("daily_scorecard", dailyScorecard, PRODUCTION_JOB_CONTRACTS.daily_scorecard);
  queue.register("project_read_models", projectReadModels, PRODUCTION_JOB_CONTRACTS.project_read_models);
  queue.register("repair_plan_after_terminal_failure", repairPlanAfterTerminalFailure, PRODUCTION_JOB_CONTRACTS.repair_plan_after_terminal_failure);
  queue.register("purge_retention", purgeRetention, PRODUCTION_JOB_CONTRACTS.purge_retention);
  queue.register("run_objective_iteration", runObjectiveIteration, PRODUCTION_JOB_CONTRACTS.run_objective_iteration);
  queue.register("compact_employee_conversation_v1", compactEmployeeConversationJob, PRODUCTION_JOB_CONTRACTS.compact_employee_conversation_v1);
  queue.register("run_workforce_assignment", runWorkforceAssignment, PRODUCTION_JOB_CONTRACTS.run_workforce_assignment);
  queue.register("recover_objectives", recoverObjectives, PRODUCTION_JOB_CONTRACTS.recover_objectives);
  queue.register("run_computer_task", runComputerTask, PRODUCTION_JOB_CONTRACTS.run_computer_task);
  queue.register("recover_computer_tasks", recoverComputerTasks, PRODUCTION_JOB_CONTRACTS.recover_computer_tasks);
  queue.register("process_work_event_wait_deadline", processWorkEventWaitDeadlineHandler, PRODUCTION_JOB_CONTRACTS.process_work_event_wait_deadline);
  queue.register("scan_connection_health", scanConnectionHealth, PRODUCTION_JOB_CONTRACTS.scan_connection_health);
  queue.register("release_probe", releaseProbe, PRODUCTION_JOB_CONTRACTS.release_probe);
  queue.register("sync_sources", syncSources, PRODUCTION_JOB_CONTRACTS.sync_sources);
  queue.register("sync_source", syncSource, PRODUCTION_JOB_CONTRACTS.sync_source);
  queue.register("observe_external_effect", observeExternalEffectHandler, PRODUCTION_JOB_CONTRACTS.observe_external_effect);
  queue.register("maintain_integration_subscriptions", maintainIntegrationSubscriptions, PRODUCTION_JOB_CONTRACTS.maintain_integration_subscriptions);
  queue.register("run_capability_provider_v1", runCapabilityProvider, PRODUCTION_JOB_CONTRACTS.run_capability_provider_v1);
  queue.register("materialize_artifact_version", materializeArtifactVersion, PRODUCTION_JOB_CONTRACTS.materialize_artifact_version);
  queue.register("process_epistemic_change_v2", processEpistemicChange, PRODUCTION_JOB_CONTRACTS.process_epistemic_change_v2);
  queue.register("scan_epistemic_freshness_v2", scanEpistemicFreshness, PRODUCTION_JOB_CONTRACTS.scan_epistemic_freshness_v2);
  queue.register("recover_epistemic_changes_v2", recoverEpistemicChanges, PRODUCTION_JOB_CONTRACTS.recover_epistemic_changes_v2);
  queue.register("refresh_epistemic_graph_v2", refreshEpistemicGraph, PRODUCTION_JOB_CONTRACTS.refresh_epistemic_graph_v2);
  queue.register("prove_exact_execution_v1", runExecutionProofJob, PRODUCTION_JOB_CONTRACTS.prove_exact_execution_v1);
  return queue;
}

// The proactive pillar: every entry here is a real, gated-or-findings-recorded scan,
// never an unattended mutation. Intervals are the MINIMUM gap between runs, not a
// promise of exact timing — the scheduler ticks every 15 min and only actually
// enqueues once a scan's window has rolled over (see scheduler.ts's dateBucket()).
export const ACTIVE_SCHEDULED_SCANS: ScheduledScan[] = [
  { type: "recover_objectives", intervalHours: 1 / 6, payload: (tenantId) => ({ tenantId }) },
  { type: "recover_computer_tasks", intervalHours: 1 / 6, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_approval_expiry", intervalHours: 1, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_reliability_alerts", intervalHours: 1, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_integration_health", intervalHours: 1 / 6, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_connection_health", intervalHours: 1 / 4, payload: (tenantId) => ({ tenantId }) },
  // The 15-minute tick only discovers scopes whose explicit per-scope recovery
  // cadence is due; actual Graph work remains bounded, leased queue work.
  { type: "sync_sources", intervalHours: 1 / 4, payload: (tenantId) => ({ tenantId }) },
  { type: "maintain_integration_subscriptions", intervalHours: 1 / 4, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_watchdog", intervalHours: 1 / 6, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_dlq_triage", intervalHours: 1, payload: (tenantId) => ({ tenantId }) },
  { type: "learning_digest", intervalHours: 24, payload: (tenantId) => ({ tenantId }) },
  { type: "purge_retention", intervalHours: 24, payload: (tenantId) => ({ tenantId }) },
  { type: "daily_scorecard", intervalHours: 24, payload: (tenantId) => ({ tenantId }) },
  { type: "project_read_models", intervalHours: 1, payload: (tenantId) => ({ tenantId }) },
  { type: "scan_epistemic_freshness_v2", intervalHours: 1 / 4, payload: (tenantId) => ({ tenantId }) },
  { type: "recover_epistemic_changes_v2", intervalHours: 1 / 6, payload: (tenantId) => ({ tenantId }) },
  { type: "refresh_epistemic_graph_v2", intervalHours: 1 / 4, payload: (tenantId) => ({ tenantId }) },
]

async function drainHeavyQueue(queue: JobQueue, stopping: AbortSignal) {
  await readProductRuntimeAuthority();
  let recovered = 0;
  const recoveryLease = stopping.aborted ? null
    : await acquireComputeControlLease("queue-recovery:HEAVY", queue.instanceId);
  if (recoveryLease) {
    try {
      if (!stopping.aborted) recovered = await queue.recoverExpiredRunningJobs();
    } finally {
      await releaseComputeControlLease(recoveryLease);
    }
  }

  const claimLimit = 16;
  const admission = AbortSignal.any([stopping, AbortSignal.timeout(60_000)]);
  let processed = 0;
  // Admission closes without interrupting a handler that already owns its job.
  while (processed < claimLimit && !admission.aborted && await queue.tick(admission)) {
    processed += 1;
  }
  const reason = stopping.aborted ? "shutdown"
    : admission.aborted ? "admission-window-ended"
    : processed === claimLimit ? "claim-limit-reached"
    : "no-claim-available";
  return { processed, recovered, reason };
}

const isMain = process.argv[1]?.endsWith("index.ts") || process.argv[1]?.endsWith("index.js");
if (isMain) {
  // Phase 16(e): the worker never initialized Sentry before this — a crash here was
  // console.error or nothing (ground-truth §5). initObservability() no-ops harmlessly
  // without SENTRY_DSN, so this is safe to call unconditionally at boot.
  ensureSecretsLoaded().then(async () => {
  await initializeWorkerTaskIdentity();
  initObservability();
  const log = getLogger();
  const workloadClass: WorkloadClass | null = process.env.FINNOR_WORKLOAD_CLASS
    ? parseWorkloadClass(process.env.FINNOR_WORKLOAD_CLASS) : null;
  const drainHeavy = process.argv.includes("--drain-heavy", 2);
  if (drainHeavy && (workloadClass !== "HEAVY" || process.env.FINNOR_ENVIRONMENT !== "staging")) {
    throw new Error("--drain-heavy requires a HEAVY worker in staging");
  }
  if (process.env.FINNOR_ENVIRONMENT === "production" && !workloadClass) {
    throw new Error("Production compute service requires FINNOR_WORKLOAD_CLASS");
  }
  if (process.env.FINNOR_ENVIRONMENT === "production" && workloadClass !== "REALTIME") {
    const readiness = describeLLMReadiness();
    if (!readiness.configured) throw new Error(`Worker model routes unavailable: ${readiness.unavailableRoutes.join(", ")}`);
  }
  if (workloadClass) {
    const cutover = await getPool().query<{ state: string }>("SELECT state FROM compute_plane_cutover WHERE singleton=true");
    if (cutover.rowCount !== 1) throw new Error("Scope-3 compute migration has not been applied");
    if (drainHeavy && cutover.rows[0]?.state !== "authoritative") {
      throw new Error("--drain-heavy requires authoritative compute");
    }
  }
  const controller = new AbortController();
  installWorkerDrainSignals(controller);
  // A3.T4: EMULATOR_FAULTS=<capability>:<mode>,... — never set in production;
  // local/CI chaos runs opt in explicitly.
  const faultedCapabilities = applyEmulatorFaultsFromEnv();
  if (faultedCapabilities.length > 0) {
    log.warn({ event: "emulator_faults_applied", capabilities: faultedCapabilities }, "[worker] EMULATOR_FAULTS applied — emulators are adversarial");
  }
  if (drainHeavy) {
    try {
      const outcome = await drainHeavyQueue(createWorker(), controller.signal);
      log.info({ event: "worker_drain_finished", workloadClass, ...outcome }, "[worker] bounded queue invocation finished");
      await flushLangfuse(Date.now() + 2000);
      process.exit(0);
    } catch (error) {
      log.error({ err: error, workloadClass }, "[worker] bounded queue invocation failed");
      await flushLangfuse(Date.now() + 2000);
      process.exit(1);
    }
  }
  log.info({ event: "worker_started", workloadClass }, "[worker] started, polling canonical jobs table");
  const certificationMode = z2ReplayWorkerMode() || (process.env.FINNOR_ENVIRONMENT?.trim() === "staging" && process.env.P3_DISABLE_PROACTIVE_SCHEDULER?.trim() === "1");
  const schedulerEligible = workloadClass === "BACKGROUND" || workloadClass === null;
  const scheduler = schedulerEligible && !certificationMode
    ? startScheduler(ACTIVE_SCHEDULED_SCANS, 15 * 60_000, controller.signal)
    : null;
  const heartbeat = startHeartbeat(30_000, controller.signal, { workloadClass, ownsScheduler: () => scheduler?.isLeader() === true });
  if (workloadClass) startComputeTelemetry(workloadClass, controller.signal);
  if (certificationMode) {
    log.warn({ event: "proactive_scheduler_disabled", reason: z2ReplayWorkerMode() ? "Z2 exclusive disposable replay" : "P3 staging certification mode" }, "[scheduler] proactive scans disabled for isolated staging certification");
  }
  // The SSE gateway shares the persistent worker process and binds only when the
  // deployment supplies PORT. Local job-loop development does not require a port.
  if (process.env.PORT && (workloadClass === "REALTIME" || workloadClass === null)) {
    const ssePort = Number(process.env.PORT);
    startSseServer(ssePort, controller.signal)
      .then(() => log.info({ port: ssePort }, "[sse] gateway listening (same process as job loop)"))
      .catch((err) => {
        log.error({ err: err instanceof Error ? err.message : String(err) }, "[sse] gateway failed to start — job loop continues regardless");
      });
  }
  if (process.env.PORT && workloadClass && workloadClass !== "REALTIME") {
    void startClassHealthServer(workloadClass, Number(process.env.PORT), controller.signal)
      .catch((err) => {
        log.fatal({ err: err instanceof Error ? err.message : String(err) }, "[worker] class health endpoint failed");
        controller.abort();
      });
  }
  const queue = createWorker();
  const recoveryLeadership = startComputeControlLeadership(
    `queue-recovery:${workloadClass ?? "legacy"}`, queue.instanceId, controller.signal,
  );
  let recoveryRunning = false;
  const recoverExpired = async () => {
    if (controller.signal.aborted || !recoveryLeadership.isLeader() || recoveryRunning) return;
    recoveryRunning = true;
    try {
      const recovered = await queue.recoverExpiredRunningJobs();
      if (recovered >= 100) log.warn({ recovered, workloadClass }, "[worker] recovery batch saturated; more expired jobs remain for next bounded sweep");
    } catch (error) {
      log.error({ err: error instanceof Error ? error.message : String(error) }, "[worker] bounded recovery sweep failed");
    } finally {
      recoveryRunning = false;
    }
  };
  const recoveryTimer = setInterval(() => { void recoverExpired(); }, 30_000);
  controller.signal.addEventListener("abort", () => clearInterval(recoveryTimer), { once: true });
  void recoverExpired();
  const drainDeadlineMs = 110_000; // ECS StopTimeout is 120 seconds.
  queue
    .runLoop(2000, controller.signal)
    .then(async () => {
      await heartbeat.markDraining();
      await flushLangfuse(Date.now() + 2000);
      process.exit(0);
    })
    .catch(async (err) => {
      await flushLangfuse(Date.now() + 2000);
      log.fatal({ err: err instanceof Error ? err.message : String(err) }, "[worker] run loop crashed");
      process.exit(1);
    });
  controller.signal.addEventListener("abort", () => {
    log.info({ event: "worker_drain_started", workerId: queue.instanceId, drainDeadlineMs }, "[worker] admission closed; completing original claims");
    setTimeout(async () => {
      // Diagnostic database work cannot extend shutdown beyond the container's
      // 120-second stop timeout. The original durable claims remain untouched.
      const exitDeadline = setTimeout(() => process.exit(1), 2_000);
      log.error({ event: "worker_drain_deadline", workerId: queue.instanceId, drainDeadlineMs }, "[worker] drain deadline reached; unfinished jobs remain leased for fenced recovery");
      try {
        const obligations = await readWorkerDrainObligations(queue.instanceId);
        log.error({ event: "worker_drain_obligations", workerId: queue.instanceId, ...obligations }, "[worker] original delivery obligations retained for recovery");
        await heartbeat.markDraining();
      } catch (error) {
        log.error({ event: "worker_drain_observation_unavailable", workerId: queue.instanceId,
          err: error instanceof Error ? error.message : String(error) }, "[worker] durable obligations must be read from the original worker identity");
      } finally {
        clearTimeout(exitDeadline);
        process.exit(1);
      }
    }, drainDeadlineMs).unref();
  }, { once: true });
  }).catch((err) => {
    console.error("[worker] refused to boot: runtime configuration or managed secrets validation failed", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
import { compactEmployeeConversationJob } from "./handlers/compact-employee-conversation";
