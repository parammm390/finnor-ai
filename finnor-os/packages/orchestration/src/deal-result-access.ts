import type { PoolClient } from "pg";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { canExerciseAuthorityBatchTx } from "@finnor/authority";
import { withTenantTransaction } from "@finnor/db";
import { PRIVATE_EQUITY_OPERATIONAL_QUERY_INTENTS, type OperationalQueryResult, type TenantContext } from "@finnor/shared-types";
import { PeDomainError } from "@finnor/private-equity/src/types";
import { authorize } from "@finnor/private-equity/src/owner-context";
import { queryAuthorityRequest } from "./authority-runtime";
import type { OperationalQueryRequest } from "./fast-read-lane";

const Intent = z.enum(PRIVATE_EQUITY_OPERATIONAL_QUERY_INTENTS).exclude(["pe_world_state"]);
const Execution = z.object({
  request: z.object({ intent: Intent, dealId: z.uuid() }).passthrough(),
  metadata: z.object({ queryId: z.uuid(), source: z.literal("postgresql") }),
  result: z.object({
    kind: z.literal("operational_query_result"), intent: Intent,
    execution: z.object({ id: z.uuid(), workId: z.uuid(), workInputId: z.uuid(), status: z.literal("succeeded") }),
    source: z.object({ kind: z.literal("canonical_postgres") }), asOf: z.iso.datetime({ offset: true }),
  }).passthrough(),
});
export type DealReceipt = { workId: string; workInputId: string; query: unknown };
const denied = () => new PeDomainError("PE_ENTITY_NOT_FOUND", "This saved deal result is unavailable.", "deal_read");

/** Read-only reauthorization, shared by thread history, Work, Canvas, replay
 * and export. Only a successful receipt for this exact input counts. */
export async function readableDealResults(ctx: TenantContext, items: DealReceipt[], client: PoolClient) {
  const readable = new Map<string, OperationalQueryResult>();
  const candidates = items.flatMap(item => {
    const parsed = Execution.safeParse(item.query);
    if (!parsed.success) return [];
    const { request, result, metadata } = parsed.data;
    const { execution } = result;
    if (execution.workId !== item.workId || execution.workInputId !== item.workInputId ||
      metadata.queryId !== execution.id || request.intent !== result.intent ||
      (request.intent === "closing_readiness" && request.dealId !== result.dealId)) return [];
    return [{ request, execution, result: result as unknown as OperationalQueryResult }];
  });
  if (!candidates.length) return readable;
  const { rows } = await client.query<{ id: string; work_id: string; work_input_id: string; request: unknown }>(
    `SELECT id,work_id,work_input_id,request FROM finnor_os.work_query_executions
     WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND status='succeeded'
       AND intent=request->>'intent' AND objective_step_id IS NULL`,
    [ctx.tenantId, candidates.map(c => c.execution.id)]);
  const allowed = await canExerciseAuthorityBatchTx(ctx, candidates.map(c =>
    queryAuthorityRequest(c.request as OperationalQueryRequest, c.execution.workId)), client);
  for (const [index, { request, execution, result }] of candidates.entries()) {
    if (!allowed[index] || !rows.some(row => row.id === execution.id && row.work_id === execution.workId &&
      row.work_input_id === execution.workInputId && isDeepStrictEqual(row.request, request))) continue;
    if (result.intent === "closing_readiness" && result.verifiedClosing?.programme) {
      const programme = result.verifiedClosing.programme;
      if (programme.transactionId !== request.dealId) continue;
      try {
        await authorize({ auth: ctx }, { entityType: "pe_deal", entityId: request.dealId },
          [{ type: "work", id: programme.workId }], [], client);
      } catch (err) {
        if (err instanceof PeDomainError && err.code === "PE_ENTITY_NOT_FOUND") continue;
        throw err;
      }
    }
    readable.set(execution.workInputId, result);
  }
  return readable;
}

export async function requireDealResultAccess(ctx: TenantContext, item: DealReceipt, snapshot?: PoolClient) {
  const candidate = item.query as { request?: { intent?: string }; result?: { intent?: string } } | undefined;
  if (!Intent.safeParse(candidate?.request?.intent).success && !Intent.safeParse(candidate?.result?.intent).success) return;
  const read = async (client: PoolClient) => (await readableDealResults(ctx, [item], client)).get(item.workInputId);
  const result = snapshot ? await read(snapshot) : await withTenantTransaction(ctx.tenantId,
    { userId: ctx.employeeId ?? ctx.userId, readOnly: true, isolation: "repeatable read" }, (_db, client) => read(client));
  if (!result) throw denied();
  return result;
}
