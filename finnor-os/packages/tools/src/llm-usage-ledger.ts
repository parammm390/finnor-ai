import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { withTenantClientTransaction } from "@finnor/db";

/** These units are deliberately separate. Tokens are provider observations;
 * money is an actual charge receipt, never the configured-rate cost estimate. */
export interface LLMAccountingOwner {
  workId?: string;
  runId?: string;
  ownerAttemptId?: string;
  /** Only a digest is persisted. No conversation contents or identifiers leave
   * the owner boundary or enter a provider request. */
  source?: { kind: "CONVERSATION_RECALL" | "CONVERSATION_COMPACTION"; id: string };
}

export interface LLMAdmission {
  acceptedAt: Date;
  acceptedDay: string;
  cap: number | null;
  used: number;
  unknown: number;
}

export interface LLMUsageAttemptInput {
  id: string;
  tenantId: string;
  callId: string;
  ordinal: number;
  owner?: LLMAccountingOwner;
  actionId?: string;
  traceId?: string;
  admission: LLMAdmission;
  urgent: boolean;
  purpose: string;
  provider: string;
  model: string;
  boundary: "NATIVE_TRANSPORT" | "CUSTOM_ADAPTER_DELIVERY_UNKNOWN";
}

export interface LLMUsageEvidence {
  key: string;
  disposition: "COMPLETED" | "UNKNOWN" | "NOT_SENT";
  inputTokens: number | null;
  outputTokens: number | null;
  moneyUsd?: string | null;
  providerRequestId?: string | null;
  evidence: Record<string, unknown>;
}

export interface LLMSelectedCompletion {
  model: string;
  estimatedCostUsd: number | null;
  detail?: Record<string, unknown>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const requireUuid = (value: string) => { if (!UUID.test(value)) throw new Error("LLM_ACCOUNTING_UUID_REQUIRED"); };
// Both admission transactions contain only exact tenant/day reads or fixed-
// shape single-row inserts. Reuse their plans, never their policy/usage values.
const admissionContext = { contextMode: "batched-prepared" as const, planCacheMode: "force_generic_plan" as const };

function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (typeof value === "object" && value && Object.getPrototypeOf(value) === Object.prototype) {
    return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical((value as Record<string, unknown>)[key])).join(",") + "}";
  }
  throw new Error("LLM_EVIDENCE_JSON_REQUIRED");
}

function validateEvidence(input: LLMUsageEvidence) {
  if (!input.key || input.key.length > 200) throw new Error("LLM_EVIDENCE_KEY_REQUIRED");
  for (const count of [input.inputTokens, input.outputTokens]) {
    if (count !== null && (!Number.isSafeInteger(count) || count < 0)) throw new Error("LLM_TOKEN_USAGE_INVALID");
  }
  const money = input.moneyUsd ?? null;
  if (money !== null && !/^(?:0|[1-9][0-9]{0,25})(?:\.[0-9]{1,12})?$/.test(money)) throw new Error("LLM_CHARGE_INVALID");
  if (input.disposition === "NOT_SENT" && (input.inputTokens !== 0 || input.outputTokens !== 0 || money !== "0"
    || input.evidence.transportEntered !== false || input.providerRequestId != null)) throw new Error("LLM_NOT_SENT_PROOF_REQUIRED");
  const body = { disposition: input.disposition, inputTokens: input.inputTokens, outputTokens: input.outputTokens,
    moneyUsd: money, providerRequestId: input.providerRequestId ?? null, evidence: input.evidence };
  const json = canonical(body);
  return { hash: createHash("sha256").update(json).digest("hex"), money, evidence: canonical(input.evidence) };
}

function moneyMicros(value: string): bigint {
  const [whole, fractional = ""] = value.split(".");
  return BigInt(whole!) * 1_000_000_000_000n + BigInt(fractional.padEnd(12, "0"));
}

/** Indexed projection of exactly the existing completed logical-call policy.
 * Its day follows the logical receipt's completion timestamp. The physical
 * attempt retains its separate immutable accepted day and admission cap.
 * This is not a prospective reservation of an estimated token amount. */
export async function readLlmAdmission(tenantId: string, acceptedAt = new Date()): Promise<LLMAdmission> {
  requireUuid(tenantId);
  const acceptedDay = acceptedAt.toISOString().slice(0, 10);
  return withTenantClientTransaction(tenantId, admissionContext, async client => {
    const result = await client.query<{ cap: number; used: string; unknown: string }>({
      name: "llm-admission-v1",
      text: `SELECT b.daily_token_budget AS cap, coalesce(u.completed_tokens, 0)::text AS used,
        coalesce(u.completed_unknown, 0)::text AS unknown
        FROM finnor_os.tenant_llm_budgets b
        LEFT JOIN finnor_os.llm_usage_daily u ON u.tenant_id=b.tenant_id AND u.accepted_day=$2::date
        WHERE b.tenant_id=$1::uuid`, values: [tenantId, acceptedDay],
    });
    const row = result.rows[0];
    return { acceptedAt, acceptedDay, cap: row ? Number(row.cap) : null,
      used: Number(row?.used ?? 0), unknown: Number(row?.unknown ?? 0) };
  });
}

/** A committed possible-consumption record must precede native I/O. An exit
 * after this point leaves a reserved, explicitly unresolved physical attempt. */
export async function reserveLlmAttempt(input: LLMUsageAttemptInput): Promise<void> {
  [input.id, input.tenantId, input.callId, input.owner?.workId, input.owner?.runId, input.owner?.ownerAttemptId, input.actionId]
    .filter((value): value is string => value !== undefined).forEach(requireUuid);
  if (!Number.isSafeInteger(input.ordinal) || input.ordinal < 1) throw new Error("LLM_ATTEMPT_ORDINAL_REQUIRED");
  const invocationRun = !input.owner?.workId && !input.owner?.runId ? input.callId : null;
  const source = input.owner?.source;
  await withTenantClientTransaction(input.tenantId, admissionContext, async client => {
    if (invocationRun) {
      await client.query({ name: "llm-invocation-run-v1", text: `INSERT INTO finnor_os.llm_invocation_runs
        (id,tenant_id,accepted_at,applicable_token_cap,urgent,purpose,domain_action_id,trace_id,source_kind,source_digest)
        VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7::uuid,$8,$9,$10) ON CONFLICT (id) DO NOTHING`,
      values: [input.callId, input.tenantId, input.admission.acceptedAt, input.admission.cap, input.urgent,
        input.purpose, input.actionId ?? null, input.traceId ?? null, source?.kind ?? "UNSCOPED_MODEL_CALL",
        source ? createHash("sha256").update(source.kind + "\0" + source.id).digest("hex") : null] });
    }
    await client.query({ name: "llm-attempt-reserve-v1", text: `INSERT INTO finnor_os.llm_usage_attempts
      (id,tenant_id,call_id,attempt_ordinal,work_id,run_id,owner_attempt_id,domain_action_id,
       trace_id,accepted_at,applicable_token_cap,urgent,purpose,provider,model,boundary,invocation_run_id)
      VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5::uuid,$6::uuid,$7::uuid,$8::uuid,$9,$10,$11,$12,$13,$14,$15,$16,$17::uuid)`,
    values: [input.id, input.tenantId, input.callId, input.ordinal, input.owner?.workId ?? null,
      input.owner?.runId ?? invocationRun, input.owner?.ownerAttemptId ?? null, input.actionId ?? null,
      input.traceId ?? null, input.admission.acceptedAt, input.admission.cap, input.urgent, input.purpose,
      input.provider, input.model, input.boundary, invocationRun] });
  });
}

type AttemptRow = { call_id: string; disposition: string; input_tokens: string | null; output_tokens: string | null;
  money_usd: string | null; provider_request_id: string | null };

async function settleTx(client: PoolClient, tenantId: string, attemptId: string, input: LLMUsageEvidence,
  selected?: LLMSelectedCompletion): Promise<void> {
  const validated = validateEvidence(input);
  const { rows: [row] } = await client.query<AttemptRow>({ name: "llm-attempt-settlement-lock-v1",
    text: `SELECT call_id,disposition,input_tokens::text,output_tokens::text,money_usd::text,provider_request_id
      FROM finnor_os.llm_usage_attempts WHERE tenant_id=$1::uuid AND id=$2::uuid FOR UPDATE`, values: [tenantId, attemptId] });
  if (!row) throw new Error("LLM_ATTEMPT_NOT_FOUND");
  const { rows: [existing] } = await client.query<{ evidence_hash: string }>({ name: "llm-evidence-lookup-v1",
    text: `SELECT evidence_hash FROM finnor_os.llm_usage_settlements
      WHERE tenant_id=$1::uuid AND attempt_id=$2::uuid AND evidence_key=$3`, values: [tenantId, attemptId, input.key] });
  if (existing && existing.evidence_hash !== validated.hash) throw new Error("LLM_SETTLEMENT_IDEMPOTENCY_CONFLICT");
  if (!existing) {
    if ((row.input_tokens !== null && input.inputTokens !== null && BigInt(row.input_tokens) !== BigInt(input.inputTokens))
      || (row.output_tokens !== null && input.outputTokens !== null && BigInt(row.output_tokens) !== BigInt(input.outputTokens))
      || (row.money_usd !== null && validated.money !== null && moneyMicros(row.money_usd) !== moneyMicros(validated.money))
      || (row.provider_request_id !== null && input.providerRequestId != null && row.provider_request_id !== input.providerRequestId)
      || (row.disposition === "NOT_SENT" && input.disposition !== "NOT_SENT")
      // UNKNOWN records an entered transport in the current runtime. A later
      // local no-send claim cannot erase that fact or a provider request ID.
      || (input.disposition === "NOT_SENT" && (row.disposition === "COMPLETED"
        || row.disposition === "UNKNOWN" || row.provider_request_id !== null))) throw new Error("LLM_SETTLEMENT_EVIDENCE_CONFLICT");
    await client.query({ name: "llm-evidence-insert-v1", text: `INSERT INTO finnor_os.llm_usage_settlements
      (tenant_id,attempt_id,evidence_key,evidence_hash,disposition,input_tokens,output_tokens,money_usd,provider_request_id,evidence)
      VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8::numeric,$9,$10::jsonb)`,
    values: [tenantId, attemptId, input.key, validated.hash, input.disposition, input.inputTokens, input.outputTokens,
      validated.money, input.providerRequestId ?? null, validated.evidence] });
    await client.query({ name: "llm-attempt-settle-v1", text: `UPDATE finnor_os.llm_usage_attempts SET
      disposition=CASE WHEN disposition IN ('COMPLETED','NOT_SENT') THEN disposition ELSE $3 END,
      input_tokens=coalesce(input_tokens,$4),output_tokens=coalesce(output_tokens,$5),
      money_usd=coalesce(money_usd,$6::numeric),provider_request_id=coalesce(provider_request_id,$7),settled_at=now()
      WHERE tenant_id=$1::uuid AND id=$2::uuid`,
    values: [tenantId, attemptId, input.disposition, input.inputTokens, input.outputTokens, validated.money, input.providerRequestId ?? null] });
    // Late provider evidence may fill only an already selected application
    // receipt. It cannot invent which fallback returned the logical result.
    await client.query({ name: "llm-logical-late-usage-v1", text: `UPDATE finnor_os.llm_calls SET
      input_tokens=coalesce(input_tokens,$3),output_tokens=coalesce(output_tokens,$4)
      WHERE tenant_id=$1::uuid AND id=$2::uuid AND detail->>'accountingAttemptId'=$5`,
    values: [tenantId, row.call_id, input.inputTokens, input.outputTokens, attemptId] });
  }
  if (selected) {
    if (input.disposition !== "COMPLETED") throw new Error("LLM_SELECTED_COMPLETION_REQUIRED");
    const detail = { ...selected.detail, accountingAttemptId: attemptId, accountingQualification: "PHYSICAL_ATTEMPT_PROVIDER_EVIDENCE_MONEY_SEPARATE" };
    // Preserve the original completion-time created_at default. A response
    // crossing midnight must affect that completion day's threshold/unknown gate.
    await client.query({ name: "llm-selected-completion-v2", text: `INSERT INTO finnor_os.llm_calls
      (id,tenant_id,domain_action_id,trace_id,purpose,provider,model,input_tokens,output_tokens,cost_usd,status,detail)
      SELECT call_id,tenant_id,domain_action_id,trace_id,purpose,provider,$3,input_tokens,output_tokens,$4,'completed',$5::jsonb
      FROM finnor_os.llm_usage_attempts WHERE tenant_id=$1::uuid AND id=$2::uuid
      ON CONFLICT (id) DO NOTHING`, values: [tenantId, attemptId, selected.model, selected.estimatedCostUsd, canonical(detail)] });
    const { rows: [logical] } = await client.query<{ attempt_id: string }>({ name: "llm-selected-identity-v1",
      text: `SELECT detail->>'accountingAttemptId' AS attempt_id FROM finnor_os.llm_calls WHERE tenant_id=$1::uuid AND id=$2::uuid`,
      values: [tenantId, row.call_id] });
    if (logical?.attempt_id !== attemptId) throw new Error("LLM_LOGICAL_SELECTION_CONFLICT");
  }
}

/** Caller supplies trusted provider evidence. Duplicate keys are exact-idempotent;
 * different known quantities are rejected instead of silently overwriting a debit. */
export async function settleLlmAttempt(tenantId: string, attemptId: string, evidence: LLMUsageEvidence,
  selected?: LLMSelectedCompletion): Promise<void> {
  requireUuid(tenantId); requireUuid(attemptId);
  await withTenantClientTransaction(tenantId, {}, client => settleTx(client, tenantId, attemptId, evidence, selected));
}

/** The selected logical receipt and every observed physical debit settle in one
 * transaction. A database failure leaves possible consumption reserved; it must
 * never cause a provider retry after a successful response. */
export async function settleLlmCall(tenantId: string,
  attempts: ReadonlyArray<{ id: string; evidence: LLMUsageEvidence }>,
  selected?: { id: string; completion: LLMSelectedCompletion }): Promise<void> {
  requireUuid(tenantId);
  await withTenantClientTransaction(tenantId, {}, async client => {
    for (const attempt of [...attempts].sort((a, b) => a.id.localeCompare(b.id))) {
      await settleTx(client, tenantId, attempt.id, attempt.evidence, attempt.id === selected?.id ? selected.completion : undefined);
    }
  });
}
