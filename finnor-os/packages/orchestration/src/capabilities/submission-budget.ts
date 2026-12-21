import type { Db } from "@finnor/db";
import { sql } from "drizzle-orm";
import { CapabilityEngineError } from "@finnor/tools/capabilities/python-runner";
import { recordProviderBudget, reserveSubmissionForCheckpoint } from "@finnor/tools/provider-budget";
import { CAPABILITY_PROVIDERS, type CapabilityKind } from "./contracts";

const counters: Record<string, string> = {
  steel: "FINNOR_STEEL_MAX_RUNS_PER_TENANT_DAY",
  parallel: "FINNOR_PARALLEL_MAX_RUNS_PER_TENANT_DAY",
  document_chats: "FINNOR_PAGEINDEX_MAX_DOCUMENT_CHATS_PER_TENANT_DAY",
  pageindex: "FINNOR_PAGEINDEX_MAX_RUNS_PER_TENANT_DAY",
  modal: "FINNOR_MODAL_MAX_RUNS_PER_TENANT_DAY",
  shinka: "FINNOR_SHINKA_MAX_RUNS_PER_TENANT_DAY",
  gepa: "FINNOR_GEPA_MAX_RUNS_PER_TENANT_DAY",
};

async function dailyCap(db: Db, tenantId: string, provider: string) {
  const key = counters[provider];
  if (!key) throw new CapabilityEngineError("PROVIDER_DAILY_LIMIT_INVALID");
  const configured = process.env[key];
  // An explicit operator ceiling always wins. Only stored workspace policy
  // can lift the fallback, never a request or a checkpoint from the provider.
  if (provider === "steel" && configured === undefined) {
    const policy = await db.execute(sql`SELECT computer_config->>'publicBrowserDailyReads' AS daily_reads
      FROM finnor_os.tenant_settings WHERE tenant_id=${tenantId}::uuid
        AND computer_config @> '{"enabled":true,"provider":"steel"}'::jsonb FOR SHARE`);
    if (policy.rows[0]?.daily_reads === "unlimited") return "unlimited" as const;
  }
  const limit = Number(configured ?? 1);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
    throw new CapabilityEngineError("PROVIDER_DAILY_LIMIT_INVALID");
  return limit;
}

type Submission = { tenantId: string; id: string; kind: CapabilityKind; documentChats?: number; acceptedDay: Date };
type Fact = Parameters<typeof recordProviderBudget>[0];

// Acquire capacity before locking the job. The caller owns the transaction
// and must revalidate the claim, principal, revision and business deadline
// after any contention. A failed checkpoint rolls back every provisional
// reservation. Only refusal facts survive a rollback.
export async function reserveDispatchTx(db: Db, input: Submission, state: Record<string, unknown>) {
  const { tenantId, id, kind, acceptedDay } = input;
  const facts: Fact[] = [];
  if (!["public_browser", "parallel_task", "parallel_find", "parallel_monitor", "pageindex_index", "pageindex_retrieve",
    "modal_execute", "gepa_optimize", "shinka_evolve"].includes(kind)) return facts;

  const reserve = async (provider: string, marker: string, refused: string) => {
    // Reserve the whole fan-out once, before the first outbound chat. Replays of
    // later checkpoints share this marker. Unmigrated deployments retain their single cap.
    const split = kind === "pageindex_retrieve" && process.env.FINNOR_PAGEINDEX_MAX_DOCUMENT_CHATS_PER_TENANT_DAY !== undefined;
    const chats = split ? input.documentChats : undefined;
    if (split && (!chats || !Number.isSafeInteger(chats) || chats < 1 || chats > 8))
      throw new CapabilityEngineError("PAGEINDEX_BATCH_SIZE_INVALID");
    const decision = await reserveSubmissionForCheckpoint(db, tenantId, provider,
      await dailyCap(db, tenantId, split ? "document_chats" : provider), acceptedDay, marker, chats);
    if (!decision.result.allowed) {
      recordProviderBudget(decision.fact);
      throw new CapabilityEngineError(refused);
    }
    facts.push(decision.fact);
  };
  // Lock order is always the logical provider followed by its physical
  // sandbox. Replayed dispatch stages share the original run marker.
  await reserve(CAPABILITY_PROVIDERS[kind].provider, id, "PROVIDER_DAILY_SUBMISSION_LIMIT");
  if (kind !== "shinka_evolve" || !Array.isArray(state.sandboxes) || !state.sandboxes.length) return facts;
  const last: unknown = state.sandboxes.at(-1);
  if (!last || typeof last !== "object" || !("physicalId" in last) || typeof last.physicalId !== "string"
    || !last.physicalId || !("state" in last) || !last.state || typeof last.state !== "object")
    throw new CapabilityEngineError("SHINKA_SANDBOX_STATE_INVALID");
  if ("phase" in last.state && last.state.phase === "dispatching" && !("sandboxId" in last.state))
    await reserve("modal", id + ":" + last.physicalId, "MODAL_DAILY_SANDBOX_LIMIT");
  return facts;
}
