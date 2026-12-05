import { sql } from "drizzle-orm";
import { withTenant, type Db } from "@finnor/db";
import { reserveProviderBudgetsTx, settleProviderBudgetTx, providerBudgetEvidenceDigest,
  type ProviderBudgetDispatch, type ProviderBudgetRequirement } from "@finnor/tools/provider-budget";
import { CapabilityEngineError } from "@finnor/tools/capabilities/python-runner";
import { CAPABILITY_PROVIDERS, type CapabilityActor, type CapabilityRun } from "./contracts";
import type { CapabilityJobClaim } from "./job-claim";

const metered = new Set(["parallel_task", "parallel_find", "parallel_monitor", "pageindex_index", "pageindex_retrieve", "modal_execute", "gepa_optimize", "shinka_evolve"]);
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
export function capabilityBudgetDay(run: CapabilityRun): string {
  return new Date(Date.parse(run.deadlineAt) - run.request.timeoutMs).toISOString().slice(0, 10);
}
function cap(provider: string): number {
  const variable = provider === "pageindex" ? "FINNOR_PAGEINDEX_MAX_RUNS_PER_TENANT_DAY" : provider === "modal" ? "FINNOR_MODAL_MAX_RUNS_PER_TENANT_DAY"
    : provider === "gepa" ? "FINNOR_GEPA_MAX_RUNS_PER_TENANT_DAY" : provider === "shinka" ? "FINNOR_SHINKA_MAX_RUNS_PER_TENANT_DAY" : "FINNOR_PARALLEL_MAX_RUNS_PER_TENANT_DAY";
  const result = Number(process.env[variable] ?? 1);
  if (!Number.isSafeInteger(result) || result < 1 || result > 1000) throw new CapabilityEngineError("PROVIDER_DAILY_LIMIT_INVALID");
  return result;
}
function requirement(provider: string, key: string): ProviderBudgetRequirement {
  return { provider, metric: "capability_submissions", unit: "submissions", reservationKey: key, quantity: 1, cap: cap(provider) };
}
interface Operation { provider: string; name: string; budgetKey?: string; acknowledged: boolean }
function modalOperation(state: Record<string, unknown>, physicalId: string): Operation {
  const supply = state.stage === "input_may_have_left" || state.stage === "executing";
  return { provider: "modal", name: `modal:${physicalId}:${supply ? "stdin" : "create"}`,
    budgetKey: physicalId, acknowledged: typeof state.sandboxId === "string" && state.stage !== "input_may_have_left" };
}
function operation(run: CapabilityRun, state: Record<string, unknown>): Operation {
  if (run.kind === "shinka_evolve" && Array.isArray(state.sandboxes) && state.sandboxes.length && !state.candidateSha256) {
    const last = object(state.sandboxes.at(-1)), physicalId = last.physicalId;
    if (typeof physicalId !== "string") throw new CapabilityEngineError("CAPABILITY_BUDGET_PHYSICAL_ID_REQUIRED");
    const result = modalOperation(object(last.state), physicalId);
    return { ...result, budgetKey: `${run.id}:${physicalId}` };
  }
  if (run.kind === "modal_execute") return modalOperation(state, run.id);
  if (run.kind === "pageindex_retrieve") {
    const last = Array.isArray(state.entries) ? object(state.entries.at(-1)) : {};
    const indexId = state.pendingIndexRunId ?? last.indexRunId;
    if (typeof indexId !== "string") throw new CapabilityEngineError("CAPABILITY_BUDGET_DOCUMENT_ID_REQUIRED");
    const ordinal = Array.isArray(state.entries) ? state.entries.length - (state.pendingIndexRunId ? 0 : 1) : 0;
    return { provider: "pageindex", name: `pageindex:chat:${indexId}:${ordinal}`, acknowledged: typeof last.chatId === "string" };
  }
  return { provider: CAPABILITY_PROVIDERS[run.kind].provider, name: `${run.kind}:${run.id}`, acknowledged: state.phase === "accepted" };
}

/** One exact operation journal entry; Shinka's logical debit and the new Modal
 * sandbox debit are reserved together in the final fenced checkpoint. */
export async function reserveCapabilityBudgetCheckpointTx(db: Db, actor: CapabilityActor, run: CapabilityRun, claim: CapabilityJobClaim, state: Record<string, unknown>): Promise<void> {
  const current = operation(run, state), primary = CAPABILITY_PROVIDERS[run.kind].provider;
  const budgets = metered.has(run.kind) ? [requirement(primary, run.id)] : [];
  if (run.kind === "shinka_evolve" && current.provider === "modal") budgets.push(requirement("modal", current.budgetKey!));
  const input: ProviderBudgetDispatch = { tenantId: actor.tenantId, attemptId: `${run.id}:${claim.claimToken}:${current.name}`, ownerKind: "capability_run", ownerId: run.id,
    acceptedDay: capabilityBudgetDay(run), provider: current.provider, operation: current.name, requestDigest: run.requestDigest,
    evidence: { runId: run.id, jobId: claim.jobId, claimToken: claim.claimToken, claimFence: claim.claimFence, workerId: claim.workerId,
      requestDigest: run.requestDigest, stateDigest: providerBudgetEvidenceDigest(state) }, budgets };
  const result = await reserveProviderBudgetsTx(db, input);
  if (!result.allowed) throw new CapabilityEngineError(result.refusedProvider === "modal" && run.kind === "shinka_evolve" ? "MODAL_DAILY_SANDBOX_LIMIT" : "PROVIDER_DAILY_SUBMISSION_LIMIT");
  if (result.duplicate) throw new CapabilityEngineError("PRIOR_PROVIDER_ATTEMPT_REQUIRES_RECONCILIATION");
}

/** Acceptance belongs to the original provider attempt, even when this is a late
 * receipt or a later worker readback. It grants no further dispatch authority. */
export async function settleCapabilityBudgetCheckpointTx(db: Db, actor: CapabilityActor, run: CapabilityRun, state: Record<string, unknown>): Promise<void> {
  const current = operation(run, state);
  if (!current.acknowledged) return; // Lost stdin acknowledgement is still unknown.
  const attempts = await db.execute(sql`SELECT attempt_id FROM finnor_os.provider_budget_dispatches
    WHERE tenant_id=${actor.tenantId}::uuid AND owner_kind='capability_run' AND owner_id=${run.id}
      AND provider=${current.provider} AND operation=${current.name} AND request_digest=${run.requestDigest}
    ORDER BY created_at DESC LIMIT 1`);
  const attemptId = attempts.rows[0]?.attempt_id;
  // Existing accepted runs may predate this migration. Their opening quota is
  // retained; a provider readback cannot invent a historical dispatch identity.
  if (typeof attemptId !== "string") return;
  const nested = run.kind === "shinka_evolve" && current.provider === "modal" && Array.isArray(state.sandboxes)
    ? object(object(state.sandboxes.at(-1)).state) : state;
  const last = Array.isArray(nested.entries) ? object(nested.entries.at(-1)) : {};
  const providerRequestId = nested.sandboxId ?? nested.remoteId ?? last.chatId ?? last.documentId ?? null;
  const evidence = { provider: current.provider, operation: current.name, requestDigest: run.requestDigest, providerState: state,
    providerRequestId,
    actualMoney: null, actualMoneyReason: "PROVIDER_CHARGE_NOT_REPORTED" };
  await settleProviderBudgetTx(db, { tenantId: actor.tenantId, attemptId, evidenceKey: `${attemptId}:${providerBudgetEvidenceDigest(evidence)}`,
    disposition: "accepted", providers: [current.provider], evidence });
}

/** Only the trusted Modal adapter's pre-send disposition can release capacity.
 * Termination, worker exit and run failure provide no refund authority. */
export async function recordCapabilityNotDispatched(actor: CapabilityActor, run: CapabilityRun, physicalId: string, code: string): Promise<void> {
  await withTenant(actor.tenantId, async db => {
    const attempts = await db.execute(sql`SELECT attempt_id FROM finnor_os.provider_budget_dispatches
      WHERE tenant_id=${actor.tenantId}::uuid AND owner_kind='capability_run' AND owner_id=${run.id}
        AND provider='modal' AND operation=${`modal:${physicalId}:create`} AND request_digest=${run.requestDigest}
      ORDER BY created_at DESC LIMIT 1`);
    const attemptId = attempts.rows[0]?.attempt_id;
    if (typeof attemptId !== "string") return;
    await settleProviderBudgetTx(db, { tenantId: actor.tenantId, attemptId, evidenceKey: `${attemptId}:not-dispatched`, disposition: "not_dispatched",
      providers: ["modal"], evidence: { dispatchDisposition: "NOT_DISPATCHED", adapter: "modal", physicalId, code, actualMoney: "0", actualMoneyCurrency: null } });
  }, actor.userId);
}
