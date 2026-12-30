import type { PoolClient } from "pg";
import { randomUUID } from "node:crypto";

/** An advisory read is useful for routing, never a permit. All mutating calls
 * below require the existing tenant-scoped READ COMMITTED transaction owner.
 * Hold identity is created here, never accepted from a message or a model. */
export type ModelBudgetIntent = {
  tenantId: string; actionId?: string; traceId?: string; purpose: string;
  provider: string; model: string; upperTokens: number | null; urgent: boolean;
  deadlineAt: number; parent: string;
  moneyUnknown?: boolean;
  request?: { requestId: string; work: { workId: string; workInputId: string; instructionId: string } | null };
};
export type ModelBudgetHold = Pick<ModelBudgetIntent, "tenantId" | "provider" | "model" | "parent"> & {
  id: string; upperTokens: number | null;
};
export type ModelDebit = {
  inputTokens: number; outputTokens: number; costUsd: number | null;
  status: "completed" | "failed"; returnedModel?: string | null;
  inputTokenClasses?: { uncached: number; cacheRead: number; cacheWrite: number };
};

const lock = (c: PoolClient, tenant: string) => c.query(
  "SELECT pg_advisory_xact_lock(hashtextextended('llm-budget:' || $1::uuid::text,0))", [tenant]);

// An unresolved call stays charged even if the calendar or deployment changes.
// Known usage belongs to the original UTC admission day. Use one DB timestamp
// for day selection and insertion, including after waiting on another writer.
export async function modelBudgetEnvelopeTx(c: PoolClient, tenantId: string) {
  const { rows: [row] } = await c.query<{
    cap: number | null; used: string; held: string; unknown: string; now_ms: string;
  }>(`WITH ledger AS (
      -- Disjoint time ranges allow an indexed daily scan and a sparse scan
      -- of outstanding liabilities. A completed HELD row still counts once.
      SELECT input_tokens,output_tokens,detail FROM finnor_os.llm_calls
      WHERE tenant_id=$1 AND created_at >= date_trunc('day',statement_timestamp(),'UTC')
        AND (status='completed' OR detail->>'spendState' IN ('HELD','SETTLED')
             OR detail->>'incompleteResponse'='true')
      UNION ALL
      SELECT input_tokens,output_tokens,detail FROM finnor_os.llm_calls
      WHERE tenant_id=$1 AND created_at < date_trunc('day',statement_timestamp(),'UTC')
        AND (detail->>'spendState'='HELD' OR
             (status='completed' AND (input_tokens IS NULL OR output_tokens IS NULL)))
    ), relevant AS (
      SELECT *, (detail->>'spendState'='HELD') IS TRUE AS pending FROM ledger
    )
    SELECT (SELECT daily_token_budget FROM finnor_os.tenant_llm_budgets WHERE tenant_id=$1) AS cap,
      floor(extract(epoch FROM statement_timestamp())*1000)::bigint AS now_ms,
      coalesce(sum(input_tokens::bigint + output_tokens) FILTER
        (WHERE NOT pending AND input_tokens>=0 AND output_tokens>=0),0) AS used,
      coalesce(sum((detail->>'upperTokens')::bigint) FILTER (WHERE pending),0) AS held,
      count(*) FILTER (WHERE CASE WHEN pending THEN detail->>'upperTokens' IS NULL
        ELSE input_tokens IS NULL OR output_tokens IS NULL OR input_tokens<0 OR output_tokens<0 END) AS unknown
    FROM relevant`, [tenantId]);
  if (!row) throw Error("LLM_BUDGET_READ_FAILED");
  const used = Number(row.used), held = Number(row.held), unknown = Number(row.unknown);
  if (![used, held, used + held, unknown].every(n => Number.isSafeInteger(n) && n >= 0))
    throw Error("LLM_BUDGET_LEDGER_INVALID");
  const available = row.cap === null || unknown ? null : Math.max(0, row.cap - used - held);
  return { cap: row.cap, available, used, held, unknown, nowMs: Number(row.now_ms) };
}

export async function reserveModelBudgetTx(c: PoolClient, intent: ModelBudgetIntent) {
  const { tenantId, upperTokens, provider, model, parent } = intent;
  if (upperTokens !== null && (!Number.isSafeInteger(upperTokens) || upperTokens < 1))
    throw Error("LLM_BUDGET_INVALID_BOUND");
  await lock(c, tenantId);
  await c.query("SELECT tenant_id FROM finnor_os.tenant_llm_budgets WHERE tenant_id=$1 FOR UPDATE", [tenantId]);
  const envelope = await modelBudgetEnvelopeTx(c, tenantId);
  if (!Number.isFinite(intent.deadlineAt) || intent.deadlineAt <= envelope.nowMs)
    throw Error("LLM_BUDGET_DEADLINE");
  if (envelope.cap !== null && !intent.urgent) {
    if (envelope.unknown) return { state: "unknown", envelope } as const;
    if (upperTokens === null || upperTokens > envelope.available!)
      return { state: "deferred", envelope } as const;
  }
  const id = randomUUID();
  // The B5 table has a closed status enum. Until proved otherwise an
  // interrupted call is unsuccessful with an outstanding spend liability.
  const detail = { spendState: "HELD", upperTokens, parent, deadlineAt: intent.deadlineAt, request: intent.request,
    ...(intent.moneyUnknown ? { accountingQualification: "OWN_NATIVE_USAGE_MONEY_UNKNOWN" } : {}),
    mode: intent.urgent ? "URGENT" : envelope.cap === null ? "UNCAPPED" : "CAPPED" };
  await c.query(`INSERT INTO finnor_os.llm_calls
    (id,tenant_id,domain_action_id,trace_id,purpose,provider,model,status,detail,created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'failed',$8::jsonb,to_timestamp($9::double precision / 1000))`,
  [id, tenantId, intent.actionId ?? null, intent.traceId ?? null, intent.purpose, provider, model,
    JSON.stringify(detail), envelope.nowMs]);
  return { state: "held", hold: { id, tenantId, provider, model, parent, upperTokens }, envelope } as const;
}

/** Internal observer only. Hold lookup and permission to observe are server
 * responsibilities. Settling an old attempt never re-authorizes dispatch. */
export async function settleModelBudgetTx(c: PoolClient, hold: ModelBudgetHold, debit: ModelDebit) {
  const { inputTokens, outputTokens, costUsd, status } = debit;
  if (![inputTokens, outputTokens].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 2147483647)
    || costUsd !== null && (!Number.isFinite(costUsd) || costUsd < 0)
    || !["completed","failed"].includes(status)) throw Error("LLM_BUDGET_INVALID_USAGE");
  await lock(c, hold.tenantId);
  const value = JSON.stringify({ inputTokens, outputTokens, costUsd, status,
    returnedModel: debit.returnedModel ?? null, inputTokenClasses: debit.inputTokenClasses ?? null });
  const { rows: [row] } = await c.query<{ state: string; same: boolean; bound: number | null }>(
    `SELECT detail->>'spendState' AS state, detail->'debit'=$6::jsonb AS same,
      (detail->>'upperTokens')::bigint AS bound
      FROM finnor_os.llm_calls WHERE tenant_id=$1 AND id=$2 AND provider=$3 AND model=$4
        AND detail->>'parent'=$5 FOR UPDATE`,
    [hold.tenantId,hold.id,hold.provider,hold.model,hold.parent,value]);
  if (!row) throw Error("LLM_BUDGET_HOLD_MISMATCH");
  if (row.state === "SETTLED" && row.same) return "replay";
  if (row.state !== "HELD") throw Error("LLM_BUDGET_CONFLICT");
  const exceeded = row.bound !== null && inputTokens + outputTokens > Number(row.bound);
  const detail = { spendState: "SETTLED", debit: JSON.parse(value), exceeded,
    ...(debit.inputTokenClasses ? { inputTokenClasses: debit.inputTokenClasses } : {}) };
  const changed = await c.query(`UPDATE finnor_os.llm_calls SET input_tokens=$3,output_tokens=$4,
    cost_usd=$5,status=$6,detail=detail || $7::jsonb
    WHERE tenant_id=$1 AND id=$2 AND detail->>'spendState'='HELD'`,
  [hold.tenantId,hold.id,inputTokens,outputTokens,costUsd,status,JSON.stringify(detail)]);
  if (changed.rowCount !== 1) throw Error("LLM_BUDGET_SETTLEMENT_FENCED");
  return exceeded ? "overrun" : "settled";
}

/** A returned response without trustworthy counters still has a real outcome.
 * No token credit. An observer can subsequently supply a verified receipt. */
export async function markModelUsageUnknownTx(c: PoolClient, hold: ModelBudgetHold, completed: boolean) {
  await c.query(`UPDATE finnor_os.llm_calls SET status=$6,detail=detail || '{"usageUnknown":true}'::jsonb
    WHERE tenant_id=$1 AND id=$2 AND provider=$3 AND model=$4 AND detail->>'parent'=$5
      AND detail->>'spendState'='HELD'`,
  [hold.tenantId,hold.id,hold.provider,hold.model,hold.parent,completed ? "completed" : "failed"]);
}
