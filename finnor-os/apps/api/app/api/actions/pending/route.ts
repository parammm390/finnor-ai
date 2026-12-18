// GET /api/actions/pending — the Confirmation Queue feed (§8). Includes the "blocked"
// and needs_human_review items so nothing is ever silently dropped (§30). Phase 7
// MAESTRO PACK §7.1: each row also carries its most recent DecisionReceipt (objective,
// evidence, policy id+version, risk tier) so the Approval Inbox can render it without a
// second round trip per card.
//
// The `critic` field surfaces the async
// second-pass verdict from packages/orchestration/src/critic.ts's `critic_review`
// action_log rows when one has actually run (needs AWS_BEDROCK_API_KEY — unconfigured
// today per the credentials ledger, so this is real machinery that will typically
// report null until that key exists, not a fake "pending" placeholder).

import { withTenant, domainActions, businessEffects, decisionReceipts, actionLog, authorityApprovalRequests, authorityStates, decodeKeysetCursor, employeeRoleAssignments, employeeVisibleWork, encodeKeysetCursor, exactInstant, InvalidKeysetCursorError, olderThan, works, type KeysetPosition } from "@finnor/db";
import { inArray, desc, asc, eq, and, exists, notExists, notInArray, or, sql } from "drizzle-orm";
import { requireContext, errorResponse } from "../../../../lib/auth";
import { assertCurrentWorkPage, requestEmployee, visibleResponseWorkIds, workScopedApprovalActions } from "../../../../lib/work-access";
import { extractPredicted } from "../../../../lib/predicted-outcome";
import { canExerciseAuthorityBatch, eligibleApproversForActions } from "@finnor/authority";
import type { AuthorityResource, BusinessEffectSet } from "@finnor/shared-types";
import { delegatedEffectViolationTx, isDelegatedTestAction } from "../../../../../../packages/orchestration/src/delegated-test-effects";
import { z } from "zod";

type ReceiptSummary = {
  id: string;
  domainActionId: string | null;
  objective: string;
  evidence: unknown;
  policyApplied: unknown;
  riskTier: string;
  createdAt: Date;
};

type CriticSummary = { flagged: boolean; reason: string };

type PendingFilter = "pending" | "blocked";

function parseLimit(value: string | null): number | null {
  if (value === null) return 100;
  const limit = Number(value);
  return Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : null;
}

function decodeCursor(value: string | null, filter: PendingFilter): KeysetPosition | null | undefined {
  if (value === null) return null;
  try {
    const cursor = decodeKeysetCursor(value);
    return cursor.filter === filter ? cursor : undefined;
  } catch (error) {
    if (error instanceof InvalidKeysetCursorError) return undefined;
    throw error;
  }
}

export async function GET(req: Request): Promise<Response> {
  try {
    const ctx = await requireContext(req, "recipient");
    const url = new URL(req.url);
    const filter = url.searchParams.get("filter") === "blocked" ? "blocked" : "pending";
    const limit = parseLimit(url.searchParams.get("limit"));
    const cursor = decodeCursor(url.searchParams.get("cursor"), filter);
    if (limit === null) return Response.json({ error: "limit must be an integer from 1 to 100" }, { status: 400 });
    if (cursor === undefined) return Response.json({ error: "cursor is invalid for this approval filter" }, { status: 400 });
    const statuses =
      filter === "blocked"
        ? (["blocked_integration_unavailable", "needs_human_review"] as const)
        : (["pending"] as const);
    const employee = z.uuid().safeParse(requestEmployee(ctx));
    const rows = await withTenant(ctx.tenantId, (db) =>
      db
        .select({ action: domainActions, at: exactInstant(domainActions.createdAt), authorityAsOf: exactInstant(sql`statement_timestamp()`) })
        .from(domainActions)
        .where(and(
          eq(domainActions.tenantId, ctx.tenantId),
          inArray(domainActions.status, [...statuses]),
          or(
            notInArray(domainActions.actionType, [...workScopedApprovalActions]),
            employee.success ? exists(db.select({ id: works.id }).from(works).where(and(
              eq(works.tenantId, domainActions.tenantId),
              eq(works.id, domainActions.workId),
              employeeVisibleWork(employee.data),
            ))) : undefined,
          ),
          cursor ? olderThan(domainActions.createdAt, domainActions.id, cursor) : undefined,
        ))
        .orderBy(desc(domainActions.createdAt), desc(domainActions.id))
        .limit(limit + 1),
    employee.success ? employee.data : undefined);
    const hasMore = rows.length > limit;
    const last = rows[limit - 1];
    const pageRows = rows.slice(0, limit).map((row) => row.action);

    const actionIds = pageRows.map((r) => r.id);
    const effectRows = actionIds.length > 0 ? await withTenant(ctx.tenantId, (db) => db.select().from(businessEffects).where(and(eq(businessEffects.tenantId, ctx.tenantId), inArray(businessEffects.domainActionId, actionIds)))) : [];
    const effectByActionId = new Map(effectRows.flatMap((row) => row.domainActionId ? [[row.domainActionId, row] as const] : []));
    // A domain action can have more than one receipt (each reflection-retry step opens
    // its own, per Task 2.5). DISTINCT ON makes PostgreSQL discard older receipts
    // before they cross the network; keeping the latest row in JavaScript after an
    // unbounded fetch was a direct egress regression.
    const receiptByActionId = new Map<string, ReceiptSummary>();
    if (actionIds.length > 0) {
      const receiptRows: ReceiptSummary[] = await withTenant(ctx.tenantId, (db) =>
        db
          .selectDistinctOn([decisionReceipts.domainActionId], {
            id: decisionReceipts.id,
            domainActionId: decisionReceipts.domainActionId,
            objective: decisionReceipts.objective,
            evidence: decisionReceipts.evidence,
            policyApplied: decisionReceipts.policyApplied,
            riskTier: decisionReceipts.riskTier,
            createdAt: decisionReceipts.createdAt,
          })
          .from(decisionReceipts)
          .where(and(eq(decisionReceipts.tenantId, ctx.tenantId), inArray(decisionReceipts.domainActionId, actionIds)))
          .orderBy(asc(decisionReceipts.domainActionId), desc(decisionReceipts.createdAt), desc(decisionReceipts.id))
          .limit(actionIds.length),
      );
      for (const r of receiptRows) {
        if (r.domainActionId && !receiptByActionId.has(r.domainActionId)) receiptByActionId.set(r.domainActionId, r);
      }
    }

    const criticByActionId = new Map<string, CriticSummary>();
    if (actionIds.length > 0) {
      // Latest critic_review episode per action. DISTINCT ON keeps the query's
      // result cardinality bounded by the page's action ids in PostgreSQL.
      const criticRows = await withTenant(ctx.tenantId, (db) =>
        db
          .selectDistinctOn([actionLog.domainActionId], { domainActionId: actionLog.domainActionId, output: actionLog.output, timestamp: actionLog.timestamp })
          .from(actionLog)
          .where(and(eq(actionLog.tenantId, ctx.tenantId), inArray(actionLog.domainActionId, actionIds), eq(actionLog.step, "critic_review")))
          .orderBy(asc(actionLog.domainActionId), desc(actionLog.timestamp), desc(actionLog.id))
          .limit(actionIds.length),
      );
      for (const cr of criticRows) {
        if (criticByActionId.has(cr.domainActionId)) continue;
        const out = cr.output as Record<string, unknown> | null;
        if (out && typeof out.flagged === "boolean" && typeof out.reason === "string") {
          criticByActionId.set(cr.domainActionId, { flagged: out.flagged, reason: out.reason });
        }
      }
    }

    const approversByAction = new Map(Object.entries(await eligibleApproversForActions(ctx.tenantId, actionIds)));
    const reviewMarkers = actionIds.length ? await withTenant(ctx.tenantId, (db) => db.select({ domainActionId: actionLog.domainActionId })
      .from(actionLog).where(and(eq(actionLog.tenantId, ctx.tenantId), eq(actionLog.step, "review_required"), inArray(actionLog.domainActionId, actionIds),
        notExists(db.select({ id: authorityApprovalRequests.id }).from(authorityApprovalRequests).where(and(
          eq(authorityApprovalRequests.tenantId, actionLog.tenantId), eq(authorityApprovalRequests.domainActionId, actionLog.domainActionId),
        )))))) : [];
    const reviewRequired = new Set(reviewMarkers.map((row) => row.domainActionId));
    const directReviews = pageRows.filter(row => reviewRequired.has(row.id));
    const direct = await canExerciseAuthorityBatch(ctx, directReviews.map(row => {
      const context = row.authorityContext && typeof row.authorityContext === "object" ? row.authorityContext as Record<string, unknown> : {};
      return {
        operation: "approval",
        capability: `approve:${row.actionType}`,
        resources: Array.isArray(context.resources) ? context.resources as AuthorityResource[] : [],
        risk: context.risk === "low" || context.risk === "high" ? context.risk : "medium",
        amountUsd: typeof context.amountUsd === "number" ? context.amountUsd : undefined,
        workId: row.workId ?? undefined,
        domainActionId: row.id,
        businessEffectId: row.businessEffectId ?? undefined,
        businessEffectHash: effectByActionId.get(row.id)?.semanticHash,
      };
    }));
    const directEligible = new Set(directReviews.filter((_row, index) => direct[index]).map(row => row.id));
    const actions = await Promise.all(pageRows.map(async (r) => {
      const chainEligible = approversByAction.get(r.id) ?? [];
      const effect = effectByActionId.get(r.id);
      const approvalEligible = chainEligible.includes(requestEmployee(ctx)) || directEligible.has(r.id);
      const canCurrentEmployeeApprove = approvalEligible && (!isDelegatedTestAction(r.actionType) || Boolean(
        effect && r.initiatedBy === requestEmployee(ctx) && await withTenant(ctx.tenantId, async db =>
          !(await delegatedEffectViolationTx(db, r, effect.effect as BusinessEffectSet, requestEmployee(ctx))), requestEmployee(ctx)),
      ));
      return {
      ...r,
      receipt: receiptByActionId.get(r.id) ?? null,
      businessEffect: effect?.effect ?? null,
      businessEffectStatus: effect?.status ?? null,
      critic: criticByActionId.get(r.id) ?? null,
      eligibleApproverIds: chainEligible,
      canCurrentEmployeeApprove,
      // jarvis-v3 P4.T1: the plugin's own simulate() prediction, normalized out of
      // the raw predictedReceipt column (already present on `r` via the `...r`
      // spread above) so the Approval Cockpit reads one clean field instead of
      // reaching into simulation.predicted itself. null when no real simulate()
      // ran for this action type — never a fabricated prediction.
      predicted: extractPredicted(r.predictedReceipt),
      };
    }));
    // Several owners contribute to this response. Refuse a mixed authority cut
    // or a scoped action whose Work was reassigned before the final owner read.
    const scopedWorkIds = [...new Set(pageRows.filter(r => r.workId && workScopedApprovalActions.some(type => type === r.actionType)).map(r => r.workId!))];
    const authorityAsOf = rows[0]?.authorityAsOf;
    if (ctx.authorityRevision !== undefined || scopedWorkIds.length) {
      const current = await withTenant(ctx.tenantId, async db => {
        const boundary = (column: typeof employeeRoleAssignments.effectiveFrom | typeof employeeRoleAssignments.expiresAt) =>
          sql`${column}>${authorityAsOf}::timestamptz AND ${column}<=statement_timestamp()`;
        const [state] = await db.select({
          revision: authorityStates.revision,
          authorityWindowCurrent: authorityAsOf ? notExists(db.select({ id: employeeRoleAssignments.id }).from(employeeRoleAssignments).where(and(
            eq(employeeRoleAssignments.tenantId, ctx.tenantId), eq(employeeRoleAssignments.active, true),
            or(boundary(employeeRoleAssignments.effectiveFrom), boundary(employeeRoleAssignments.expiresAt)),
          ))) : sql<boolean>`true`,
          visible: scopedWorkIds.length && employee.success ? sql<number>`(
            SELECT count(*)::int FROM ${works} WHERE ${works.tenantId}=${ctx.tenantId}
              AND ${inArray(works.id, scopedWorkIds)} AND ${employeeVisibleWork(employee.data)}
          )` : sql<number>`0`,
        }).from(authorityStates).where(eq(authorityStates.tenantId, ctx.tenantId)).limit(1);
        return (ctx.authorityRevision === undefined || (state?.revision ?? 1) === ctx.authorityRevision)
          && (state?.authorityWindowCurrent ?? true) && (state?.visible ?? 0) === scopedWorkIds.length;
      }, requestEmployee(ctx));
      if (!current) return Response.json({ error: "Approval authority changed. Refresh the approval queue.", code: "APPROVAL_AUTHORITY_CHANGED" },
        { status: 409, headers: { "cache-control": "private, no-store" } });
    }
    if (ctx.deliverySession || ctx.authorityRevision !== undefined) await assertCurrentWorkPage(ctx, scopedWorkIds);
    const visible = ctx.role === "participant"
      ? await visibleResponseWorkIds(ctx, actions.flatMap(action => action.workId && !action.canCurrentEmployeeApprove ? [action.workId] : []))
      : undefined;
    return Response.json({
      actions: visible ? actions.filter(action => action.workId && (action.canCurrentEmployeeApprove || visible.has(action.workId))) : actions,
      page: {
        limit,
        hasMore,
        complete: !hasMore,
        nextCursor: hasMore && last ? encodeKeysetCursor({ at: last.at, id: last.action.id }, { filter }) : null,
      },
    }, { headers: { "cache-control": "private, no-store" } });
  } catch (err) {
    return errorResponse(err);
  }
}
