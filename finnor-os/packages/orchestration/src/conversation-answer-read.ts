import { hydrateMandateAnswers } from "./mandate-conversation";
import { parseDealTurn } from "@finnor/shared-types/src/deal-turn";
import { ClosingEvidenceSchema } from "@finnor/shared-types/src/closing-evidence";
import { readableDealResults } from "./deal-result-access";
import { previousClosingComparison } from "./closing-comparison";
import { operationalQueryPresentation } from "@finnor/shared-types/src/operational-query-presentation";
import { workspaceHelp } from "../../shared-types/src/workspace-questions";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { z } from "zod";
import { withTenantTransaction, type LoadedEmployeeConversationThread } from "@finnor/db";
import { FinancialExplanationSchema, type TenantContext } from "@finnor/shared-types";
import { loadEnterpriseBeliefView, validateBeliefViewPin } from "../../private-equity/src/enterprise-beliefs";
import { PeDomainError, type PeWorldRootRef } from "@finnor/private-equity/src/types";
import { sequenceReply } from "./conversation-intent";
import { legacyGreetingReply } from "./standalone-greeting";

const Pin = z.object({
  tenantId: z.uuid(), principalId: z.uuid(),
  root: z.object({ entityType: z.string().regex(/^[a-z][a-z0-9_]{1,62}$/), entityId: z.uuid() }).strict(),
  validAt: z.iso.datetime({ offset: true }), knowledgeAt: z.iso.datetime({ offset: true }),
  dependencyDigest: z.string().regex(/^[a-f0-9]{64}$/), rightsRevision: z.number().int().positive(),
  interpretationVersion: z.string().min(1).max(200),
}).strict();
const Witness = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("supplied_financial"), instructionDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ kind: z.literal("canonical_analysis"), pin: Pin }).strict(),
]);
const Answer = z.object({
  kind: z.literal("answer"), readOnly: z.literal(true), intent: z.string(),
  spokenSummary: z.string().min(1).max(60_000), readback: Witness.optional(),
  analysis: FinancialExplanationSchema.optional(),
  evidence: z.unknown().optional(),
  query: z.unknown().optional(),
  documentReviewReceipt: z.unknown().optional(),
});
// The conversational responder emits this single source for answers based on
// employee conversation context. It never comes from the provider's text.
const ConversationAnswerFields = {
  kind: z.literal("answer"), readOnly: z.literal(true), intent: z.literal("conversation"),
  analysis: z.undefined().optional(), readback: z.undefined().optional(),
  query: z.undefined().optional(), documentReviewReceipt: z.undefined().optional(),
};
const ModelConversation = z.object({
  ...ConversationAnswerFields,
  evidence: z.tuple([z.object({ source: z.literal("conversation_model"), kind: z.literal("SESSION"), ref: z.string().min(1) })]),
});
const CapabilityConversation = z.object({
  ...ConversationAnswerFields,
  evidence: z.tuple([z.object({ source: z.literal("planning_capability_manifest"), kind: z.literal("CANONICAL"), ref: z.literal("planningCapabilitiesForVertical") })]),
});
const DeterministicConversation = z.object({
  ...ConversationAnswerFields,
  evidence: z.array(z.never()).length(0),
});
const Outcome = z.object({ kind: z.literal("answer"), spokenSummary: z.string(), answer: Answer });

const CanonicalReferences = z.array(z.object({ source: z.string().min(1), kind: z.literal("CANONICAL"),
  ref: z.string().min(1), timestamp: z.iso.datetime({ offset: true }) }).strict());
type PinEvidence = Map<string, ReadonlySet<string> | null>;

// Current-use validation covers the root, interpretation, time and rights.
// Additionally bind every emitted citation to provenance visible at that cut.
// A still-current root cannot bless an appended reference from a different book.
async function currentReferences(ctx: TenantContext, pin: z.infer<typeof Pin>, client: PoolClient) {
  if ((await validateBeliefViewPin({ auth: ctx }, pin, client, {recordExperience:false})).status !== "CURRENT") return null;
  const view = await loadEnterpriseBeliefView({auth:ctx}, {root:pin.root as PeWorldRootRef,validAt:pin.validAt},
    {client,recordExperience:false});
  if (view.dependencyDigest !== pin.dependencyDigest || view.rights.revision !== pin.rightsRevision ||
      view.tenantId !== ctx.tenantId || view.principalId !== pin.principalId) return null;
  return new Set(view.claims.flatMap(claim => claim.provenance.map(ref =>
    JSON.stringify([ref.id, `${ref.owner}:${ref.entityType}:${ref.revisionId}:${ref.contentDigest}`,
      claim.knowledgeAt === view.knowledgeAt ? pin.knowledgeAt : claim.knowledgeAt]))));
}

async function currentAnswer(ctx: TenantContext, candidate: { instruction_text: string; final_outcome: unknown },
  client: PoolClient, pins: PinEvidence): Promise<string | null> {
  const parsed = Outcome.safeParse(candidate.final_outcome);
  if (!parsed.success) return null;
  const { answer, spokenSummary } = parsed.data;
  if (answer.spokenSummary !== spokenSummary || Buffer.byteLength(spokenSummary) > 60_000) return null;
  const witness = answer.readback;
  if (!witness) {
    if (ModelConversation.safeParse(answer).success || CapabilityConversation.safeParse(answer).success) return spokenSummary;
    return DeterministicConversation.safeParse(answer).success
      && (legacyGreetingReply(candidate.instruction_text) === spokenSummary || workspaceHelp(candidate.instruction_text) === spokenSummary
        || sequenceReply(candidate.instruction_text) === spokenSummary)
      ? spokenSummary : null;
  }
  // A supplied-input witness cannot authorize a document, query or a
  // canonical source. Check the exact ordered inputs the producer recorded.
  if (answer.query !== undefined || answer.documentReviewReceipt !== undefined) return null;
  if (witness.kind === "supplied_financial") {
    const evidence = z.array(z.object({ source: z.literal("user_supplied_conditional_input"),
      kind: z.literal("SESSION"), ref: z.string(), timestamp: z.iso.datetime({ offset: true }) }).strict()).safeParse(answer.evidence);
    if (answer.intent !== "conversation" || !answer.analysis || !evidence.success
      || evidence.data.length !== answer.analysis.sources.length
      || answer.analysis.sources.some((source, i) => evidence.data[i]?.ref !== source.id
        || !candidate.instruction_text.includes(source.quote) || !source.quote.includes(source.literal))
      || witness.instructionDigest !== createHash("sha256").update(candidate.instruction_text).digest("hex")) return null;
  } else {
    const refs = CanonicalReferences.safeParse(answer.evidence);
    if (answer.intent !== "pe_world_state" || answer.analysis !== undefined || !refs.success) return null;
    const key = JSON.stringify(witness.pin);
    if (!pins.has(key)) pins.set(key, await currentReferences(ctx,witness.pin,client));
    const permitted = pins.get(key);
    if (!permitted || refs.data.some(item => !permitted.has(JSON.stringify([item.ref,item.source,item.timestamp])))) return null;
  }
  return spokenSummary;
}

export function isPrivateAnswer(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const answer = value as Record<string, unknown>;
  return answer.analysis !== undefined || answer.readback !== undefined || answer.intent === "pe_world_state"
    || (Array.isArray(answer.evidence) && answer.evidence.some(item =>
      item?.source === "conversation_model" || item?.source === "user_supplied_conditional_input"))
    || ModelConversation.safeParse(answer).success;
}

/** All retained private-answer surfaces validate the exact same accepted Work
 * answer. A missing witness cannot turn a financial reply into generic replay. */
export async function assertPrivateAnswerReadAccess(ctx: TenantContext, value: unknown,
  input: { workId: string; workInputId?: string; instructionId?: string }, snapshot?: PoolClient): Promise<void> {
  if (!isPrivateAnswer(value)) return;
  const principal = ctx.employeeId ?? ctx.userId;
  const read = async (client: PoolClient) => {
      const rows = await client.query<{ instruction_text: string; final_outcome: unknown }>(`
        SELECT i.instruction_text,w.final_outcome
        FROM finnor_os.works w
        JOIN finnor_os.users u ON u.tenant_id=w.tenant_id AND u.id=$2 AND u.status='active' AND u.role=$6
        JOIN finnor_os.work_inputs i ON i.id=finnor_os.current_work_input_id(w.tenant_id,w.id) AND i.created_by=u.id
        JOIN finnor_os.instruction_sessions s ON s.tenant_id=i.tenant_id AND s.id=i.instruction_id
          AND s.work_id=w.id AND s.user_id=u.id
        WHERE w.tenant_id=$1 AND w.id=$3 AND w.status='completed'
          AND ($7::uuid IS NULL OR ($8::timestamptz>statement_timestamp()
            AND NOT EXISTS (SELECT FROM finnor_os.auth_delivery_sessions d
              WHERE d.tenant_id=w.tenant_id AND d.principal_id=u.id AND d.session_id=$7
                AND (d.revoked_at IS NOT NULL OR d.subject IS DISTINCT FROM $9 OR d.expires_at<=statement_timestamp()))))
          AND ($4::uuid IS NULL OR i.id=$4) AND ($5::uuid IS NULL OR i.instruction_id=$5)
          AND (w.created_by=u.id OR w.current_owner_id=u.id OR w.assigned_to=u.id)
          AND octet_length(w.final_outcome::text)<=1048576
          AND NOT EXISTS (SELECT 1 FROM finnor_os.instruction_events e
            WHERE e.tenant_id=s.tenant_id AND e.instruction_id=s.id AND e.phase='cancelled'
              AND (jsonb_typeof(e.payload->'actionId') IS DISTINCT FROM 'string'
                OR e.payload @> '{"fence":true}'::jsonb OR e.payload @> '{"canonical":true}'::jsonb))`,
      [ctx.tenantId, principal, input.workId, input.workInputId ?? null, input.instructionId ?? null,ctx.role,
        ctx.deliverySession?.sessionId ?? null,ctx.deliverySession?.expiresAt ?? null,ctx.deliverySession?.subject ?? null]);
      const row = rows.rows[0];
      if (!row || !row.final_outcome || typeof row.final_outcome !== "object"
        || !isDeepStrictEqual((row.final_outcome as Record<string, unknown>).answer, value)) return false;
      return (await currentAnswer(ctx, row, client, new Map())) !== null;
  };
  const permitted = snapshot ? await read(snapshot) : await withTenantTransaction(ctx.tenantId,
    { userId: principal, isolation: "repeatable read", readOnly: true }, (_db, client) => read(client));
  if (!permitted) throw new PeDomainError("PE_ENTITY_NOT_FOUND", "The original answer is unavailable under current source and permissions");
}

/** Presentation only: no private prose is written back to conversation/memory.
 * One PostgreSQL snapshot binds current access, exact active input and source
 * validation. Identical pins share work only inside this read transaction. */
export async function hydrateEmployeeConversationAnswers(
  ctx: TenantContext, loaded: LoadedEmployeeConversationThread, signal?: AbortSignal,
): Promise<LoadedEmployeeConversationThread> {
  const principal = ctx.employeeId ?? ctx.userId;
  // A previously rendered turn can be handed back after an owner change,
  // including one with stripped references. Never use its presentation as
  // the fallback text when the new read cannot prove the same source.
  if (loaded.messages.some(m => m.hydratedText != null || m.closingSnapshot)) {
    loaded = { ...loaded, messages: loaded.messages.map(m => m.hydratedText == null && !m.closingSnapshot ? m :
      { ...m, originalText: "Reopen this answer to check current access.", hydratedText: null, closingSnapshot: null }) };
  }
  loaded = await hydrateMandateAnswers(ctx, loaded);
  const ids = loaded.messages.filter(message => message.role === "assistant" && message.workId
    && message.workInputId && message.instructionId && message.outcomeRefs.length > 0).map(message => message.id);
  if (!ids.length) return loaded;
  if (loaded.messages.length > 200 || !z.uuid().safeParse(principal).success) throw new Error("Invalid private Thread read scope");
  const summaries = await withTenantTransaction(ctx.tenantId,
    { userId: principal, isolation: "repeatable read", readOnly: true }, async (_db, client) => {
      const candidates = await client.query<{ id: string; instruction_text: string; final_outcome: unknown;
        work_id: string; work_input_id: string; deal_query: unknown }>(`
        SELECT m.id,i.instruction_text,w.id AS work_id,i.id AS work_input_id,
          CASE WHEN w.final_outcome->>'kind'='operational_query' AND w.final_outcome #> '{query,request}' ? 'dealId'
            AND octet_length(w.final_outcome::text)<=1048576 AND m.id=ANY($9::uuid[])
            THEN w.final_outcome->'query' END AS deal_query, jsonb_build_object(
          'kind',w.final_outcome->'kind','spokenSummary',w.final_outcome->'spokenSummary',
          'answer',jsonb_strip_nulls(jsonb_build_object(
            'kind',w.final_outcome #> '{answer,kind}','readOnly',w.final_outcome #> '{answer,readOnly}',
            'intent',w.final_outcome #> '{answer,intent}','spokenSummary',w.final_outcome #> '{answer,spokenSummary}',
            'readback',w.final_outcome #> '{answer,readback}','analysis',w.final_outcome #> '{answer,analysis}',
            'evidence',w.final_outcome #> '{answer,evidence}','query',w.final_outcome #> '{answer,query}',
            'documentReviewReceipt',w.final_outcome #> '{answer,documentReviewReceipt}'
          ))) AS final_outcome
        FROM finnor_os.employee_conversation_messages m
        JOIN finnor_os.employee_conversation_threads t
          ON t.tenant_id=m.tenant_id AND t.id=m.thread_id AND t.owner_employee_id=m.owner_employee_id
        JOIN finnor_os.users u ON u.tenant_id=m.tenant_id AND u.id=m.owner_employee_id AND u.status='active'
        JOIN finnor_os.works w ON w.tenant_id=m.tenant_id AND w.id=m.work_id AND w.status='completed'
        JOIN finnor_os.work_inputs i ON i.tenant_id=w.tenant_id AND i.work_id=w.id AND i.id=m.work_input_id
          AND i.instruction_id=m.instruction_id AND i.created_by=u.id
          AND i.id=finnor_os.current_work_input_id(w.tenant_id,w.id)
        JOIN finnor_os.instruction_sessions s ON s.tenant_id=i.tenant_id AND s.id=i.instruction_id
          AND s.work_id=w.id AND s.user_id=u.id
        WHERE m.tenant_id=$1 AND m.thread_id=$2 AND m.owner_employee_id=$3 AND m.id=ANY($4::uuid[]) AND u.role=$5
          AND ($6::uuid IS NULL OR ($7::timestamptz>statement_timestamp()
            AND NOT EXISTS (SELECT FROM finnor_os.auth_delivery_sessions d
              WHERE d.tenant_id=w.tenant_id AND d.principal_id=u.id AND d.session_id=$6
                AND (d.revoked_at IS NOT NULL OR d.subject IS DISTINCT FROM $8 OR d.expires_at<=statement_timestamp()))))
          AND m.role='assistant' AND (w.created_by=u.id OR w.current_owner_id=u.id OR w.assigned_to=u.id)
          AND (octet_length(w.final_outcome #>> '{answer,spokenSummary}') BETWEEN 1 AND 60000
            OR w.final_outcome->>'kind'='operational_query' AND m.id=ANY($9::uuid[])
            OR w.final_outcome->>'kind'='objective' AND m.id=ANY($9::uuid[])
              AND octet_length(w.final_outcome->>'spokenSummary') BETWEEN 1 AND 60000
              AND m.outcome_refs @> jsonb_build_array(jsonb_build_object(
                'kind','objective_loop','id',w.final_outcome->>'objectiveLoopId'))
              AND EXISTS (SELECT FROM finnor_os.work_query_executions q WHERE q.tenant_id=w.tenant_id
                AND q.work_id=w.id AND q.work_input_id=i.id AND q.intent='reviewed_analysis_v1'))
          AND NOT EXISTS (SELECT 1 FROM finnor_os.instruction_events e
            WHERE e.tenant_id=s.tenant_id AND e.instruction_id=s.id AND e.phase='cancelled'
              AND (jsonb_typeof(e.payload->'actionId') IS DISTINCT FROM 'string'
                OR e.payload @> '{"fence":true}'::jsonb OR e.payload @> '{"canonical":true}'::jsonb))`,
      [ctx.tenantId, loaded.thread.id, principal, ids,ctx.role,ctx.deliverySession?.sessionId ?? null,
        ctx.deliverySession?.expiresAt ?? null,ctx.deliverySession?.subject ?? null, ids.slice(-12)]);
      const deals = await readableDealResults(ctx, candidates.rows.filter(c => c.deal_query).map(c => ({
        workId: c.work_id, workInputId: c.work_input_id, query: c.deal_query,
      })), client);
      const result = new Map<string, { text: string; closingSnapshot?: LoadedEmployeeConversationThread["messages"][number]["closingSnapshot"] }>(), pins: PinEvidence = new Map();
      for (const candidate of candidates.rows) {
        signal?.throwIfAborted();
        if ((candidate.final_outcome as { kind?: string })?.kind === "objective") {
          const { reviewedSummaryTx } = await import("./capabilities/analysis-readback");
          const text = await reviewedSummaryTx(ctx, client, candidate.work_id, candidate.work_input_id);
          if (text) result.set(candidate.id, { text });
          continue;
        }
        const deal = deals.get(candidate.work_input_id);
        if (deal) {
          try {
            const text = operationalQueryPresentation(deal).summary;
            const closingSnapshot = deal.intent === "closing_readiness" && deal.status === "ok"
              ? { dealId: deal.dealId, name: deal.dealName || "Deal " + deal.dealId.slice(0, 8),
                asOf: deal.asOf, executionId: deal.execution?.id, formats: parseDealTurn(candidate.instruction_text, "closing")?.formats ?? [] } : undefined;
            // Only the current answer gets an inline panel. Older pages and
            // oversized or legacy snapshots keep their normal Work read.
            if (closingSnapshot && candidate.id === loaded.messages.at(-1)?.id &&
                candidate.work_id === loaded.thread.activeWorkId) {
              const parsed = ClosingEvidenceSchema.safeParse(deal);
              if (parsed.success && Buffer.byteLength(JSON.stringify(parsed.data)) <= 64 * 1024) {
                const comparison = previousClosingComparison(loaded, deals, parsed.data);
                result.set(candidate.id, { text: comparison ? text + "\n\n" + comparison : text,
                  closingSnapshot: { ...closingSnapshot, evidence: parsed.data } });
                continue;
              }
            }
            result.set(candidate.id, { text, closingSnapshot });
          }
          catch { /* An incomplete historical result stays reference-only. */ }
          continue;
        }
        const summary = await currentAnswer(ctx, candidate, client, pins);
        if (summary !== null) result.set(candidate.id, { text: summary });
      }
      return result;
    });
  signal?.throwIfAborted();
  return { ...loaded, messages: loaded.messages.map(message => {
    const summary = summaries.get(message.id);
    const hydrated = summary === undefined ? message : { ...message, originalText: summary.text, hydratedText: summary.text,
      ...(summary.closingSnapshot ? { closingSnapshot: summary.closingSnapshot } : {}) };
    return message.outcomeRefs.some(ref => ref.kind === "conversation_answer")
      ? { ...hydrated, workId: null, workInputId: null, outcomeRefs: [] }
      : hydrated;
  }) };
}
