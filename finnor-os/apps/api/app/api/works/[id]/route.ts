import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { withRequestOwnedRead } from "../../../../lib/request-owned-read";
import { readWorkFinancialEvidence } from "@finnor/private-equity/src/document-financial-review";
import { coverageForWork } from "@finnor/private-equity/src/capital-formation/commercial-records";
import { artifactErrorResponse, boundedJson } from "../../../../lib/artifacts";
import { FinancialSemanticsSchema } from "@finnor/shared-types";
import { readStandingSettlement } from "../../../../../../packages/db/standing-settlement";
import { latestWorkInput, reconcileWorkStatus, withTenant, workAggregate } from "@finnor/db";
import { authorizeWorkAnswer, readWorkDocumentReview, readWorkOutcomePack } from "../../../../lib/work-presentation";
import { PeDomainError } from "@finnor/private-equity/src/types";
import { AuthError, errorResponse, requireContext } from "../../../../lib/auth";
import { deskExhibitSelection, readEmployeeDesk } from "../../../../lib/employee-desk";
import { assertCurrentWorkResponse, isSignedWorkOwner, readWorkResponseVersion, requestEmployee, requireVisibleWork } from "../../../../lib/work-access";

/** Canonical Work read: one tenant-scoped aggregate with every durable causal edge. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return withRequestOwnedRead(req, signal => readWork(req, params, signal));
}

/** Share only current disposition with the signed owner's Desk and Work.
 * Neither the journal nor a reviewer's private text belongs in these views. */
async function financeDisposition(ctx: Awaited<ReturnType<typeof requireContext>>,
    gate: Awaited<ReturnType<typeof readWorkResponseVersion>>, signal: AbortSignal) {
  if (!gate.hasFinanceMandate || !isSignedWorkOwner(ctx)) return {};
  const {readMandateFinance,isFinanceCurrent} = await import("../../../../../../packages/private-equity/src/mandate-finance");
  const {LedgerFault} = await import("../../../../../../packages/governed-execution/src/protocol");
  const purpose = "mandate-finance";
  const access = await readWorkResponseVersion(ctx,gate.workId,purpose);
  try {
    const projection = await readMandateFinance({auth:ctx},gate.workId,signal);
    if (!projection) return {};
    await assertCurrentWorkResponse(ctx,access,purpose);
    if (!await isFinanceCurrent({auth:ctx},projection,signal)) return {};
    const {revision,phase,comparison,learningEligibility,nextStep,expiresAt} = projection;
    return {financeStatus:{revision,phase,comparison,learningEligibility,nextStep,expiresAt,
      executionAuthorityGranted:false,releaseAuthorityGranted:false}};
  } catch (error) {
    if (error instanceof LedgerFault && [403,404].includes(error.status)) return {};
    throw error;
  }
}

async function readWork(req: Request, params: Promise<{ id: string }>, signal: AbortSignal): Promise<Response> {
  const started = Date.now();
  const searchParams = new URL(req.url).searchParams;
  const deskView = searchParams.get("view") === "desk";
  const privateHeaders = { "cache-control": "private, no-store" };
  try {
    const { id } = await params;
    const ctx = await requireContext(req, deskView && searchParams.size === 1 ? "recipient" : undefined);
    const view = searchParams.get("view");
    if (view === "mission" || view === "mission-review") {
      const missing = () => Response.json({ error: "Work not found" }, { status: 404, headers: privateHeaders });
      const decision = searchParams.get("decision") ?? undefined;
      const asKnownAt = searchParams.get("asKnownAt") ?? undefined;
      if (searchParams.size !== 1 + Number(!!decision) + Number(!!asKnownAt)
        || view === "mission-review" && searchParams.size !== 1 || (decision?.length ?? 0) > 1024
        || asKnownAt && !z.iso.datetime({ offset: true }).safeParse(asKnownAt).success) return missing();
      const gate = await readWorkResponseVersion(ctx, id, "work");
      const input = await latestWorkInput(ctx.tenantId, id);
      if (!input) return missing();
      const scope = { ctx, workId: id, workInputId: input.id };
      const { recallMission, reviewableMissionLessons } = await import("../../../../../../packages/orchestration/src/mission-memory");
      const read = () => view === "mission" ? recallMission(scope, { decision, asKnownAt, includeDecisions: true }) : reviewableMissionLessons(scope);
      const mission = await read();
      if (!mission) return missing();
      await assertCurrentWorkResponse(ctx, gate, "work");
      if (!isDeepStrictEqual(mission, await read())) return missing();
      signal.throwIfAborted();
      return Response.json({ workInputId: input.id, mission }, { headers: privateHeaders });
    }
    if (searchParams.getAll("view").includes("mandate")) {
      const missing = () => Response.json({ error: "Work not found" }, { status: 404, headers: privateHeaders });
      if (searchParams.size !== 1 || !ctx.deliverySession) return missing();
      const gate = await readWorkResponseVersion(ctx, id, "mandate-finance");
      const { readMandateFinance, isFinanceCurrent } = await import("../../../../../../packages/private-equity/src/mandate-finance");
      const { LedgerFault } = await import("../../../../../../packages/governed-execution/src/protocol");
      try {
        const finance = await readMandateFinance({ auth: ctx }, id, signal);
        if (!finance) return missing();
        await assertCurrentWorkResponse(ctx, gate, "mandate-finance");
        if (!await isFinanceCurrent({ auth: ctx }, finance, signal)) return missing();
        await assertCurrentWorkResponse(ctx, gate, "mandate-finance");
        signal.throwIfAborted();
        if (Date.parse(finance.expiresAt) <= Date.now()) return missing();
        return Response.json({ finance }, { headers: privateHeaders });
      } catch (error) {
        if (signal.aborted) return new Response(null, { status: 499, headers: privateHeaders });
        if (error instanceof LedgerFault && [403, 404].includes(error.status)) return missing();
        throw error;
      }
    }
    if (searchParams.get("view") === "supplier-economic-history") {
      const gate = await readWorkResponseVersion(ctx, id, "supplier-economic-history");
      const effectId = searchParams.get("effectId"), receiptDigest = searchParams.get("receiptDigest");
      const review = searchParams.get("review");
      const missing = () => Response.json({ error: review === "exit" ? "Work not found" : "History unavailable" }, { status: 404, headers: privateHeaders });
      if ((review !== null && review !== "exit") || searchParams.size !== (review ? 4 : 3) || !effectId || !receiptDigest) return missing();
      const { readSupplierEconomicHistoryForReceipt } = await import(
        "../../../../../../packages/private-equity/src/enterprise-supplier-credit-posting");
      const { LedgerFault } = await import("../../../../../../packages/governed-execution/src/protocol");
      try {
        const history = await readSupplierEconomicHistoryForReceipt({ auth: ctx }, { workId: id, effectId, receiptDigest });
        if (review === "exit") {
          const { readSupplierFinanceReview } = await import(
            "../../../../../../packages/private-equity/src/enterprise-field-programme");
          const financeReview = await readSupplierFinanceReview({ auth: ctx }, history);
          await assertCurrentWorkResponse(ctx, gate, "supplier-economic-history");
          signal.throwIfAborted();
          return Response.json({ history, receiptDigest: history.receiptDigest, financeReview }, { headers: privateHeaders });
        }
        await assertCurrentWorkResponse(ctx, gate, "supplier-economic-history");
        signal.throwIfAborted();
        return Response.json({ history, receiptDigest: history.receiptDigest }, { headers: privateHeaders });
      } catch (error) {
        if (error instanceof LedgerFault && [403, 404].includes(error.status)) return missing();
        throw error;
      }
    }
    if (searchParams.get("view") === "commercial-review") {
      const gate = await readWorkResponseVersion(ctx, id, "commercial-review");
      const missing = () => Response.json({ error: "Review unavailable" }, { status: 404, headers: privateHeaders });
      if (searchParams.size !== 1) return missing();
      const { readSignedCommercialReview } = await import("../../../../../../packages/orchestration/src/commercial-financing-review");
      const review = await readSignedCommercialReview(ctx, id, signal);
      if (!review) return missing();
      await assertCurrentWorkResponse(ctx, gate, "commercial-review");
      signal.throwIfAborted();
      if (Date.now() >= Date.parse(review.latestExclusive)) return missing();
      return Response.json(review, { headers: privateHeaders });
    }
    if (searchParams.get("view") === "financial-evidence") {
      const gate = await readWorkResponseVersion(ctx, id, "financial-evidence");
      // No caller-selected root, owner, clock, grant or proof of completeness.
      const metric = searchParams.get("metric")?.trim();
      const raw = searchParams.get("basis") ?? "";
      const invalid = () => Response.json({ error: "Invalid financial question" }, { status: 400, headers: privateHeaders });
      if (!metric || metric.length > 120 || raw.length > 2048 || searchParams.size !== 3) return invalid();
      let value: unknown;
      try { value = JSON.parse(raw); } catch { return invalid(); }
      const basis = FinancialSemanticsSchema.safeParse(value);
      if (!basis.success || Date.parse(basis.data.periodStart) > Date.parse(basis.data.periodEnd)) return invalid();
      const deadline = started + 20_000;
      const evidence = await readWorkFinancialEvidence({ auth: ctx }, id,
        { metric, basis: basis.data, deadline }, coverageForWork(ctx), signal);
      await assertCurrentWorkResponse(ctx, gate, "financial-evidence");
      signal.throwIfAborted();
      if (Date.now() >= evidence.expires) return Response.json({ error: "Review expired" }, { status: 408, headers: privateHeaders });
      return Response.json({ evidence }, { headers: privateHeaders });
    }
    if (deskView) {
      // Extra financial detail uses the same owner-only boundary as the
      // signed commercial review. The ordinary Desk still admits participants.
      const history = searchParams.size === 2 && searchParams.get("history") === "decision";
      const selected = deskExhibitSelection.safeParse({
        sourceId: searchParams.get("sourceId"), versionId: searchParams.get("versionId"),
        compare: searchParams.get("compare") ?? undefined,
      });
      const exhibit = selected.success && ctx.role === "owner" && searchParams.size === (selected.data.compare ? 4 : 3);
      if (searchParams.size !== 1 && !history && !exhibit) {
        return Response.json({ error: "Work not found" }, { status: 404, headers: privateHeaders });
      }
      const gate = await readWorkResponseVersion(ctx, id, "desk");
      const [work] = await readEmployeeDesk(ctx, id, exhibit ? selected.data : undefined);
      if (!work) return Response.json({ error: "Work not found" }, { status: 404, headers: privateHeaders });
      const standingSettlement = await readStandingSettlement(ctx.tenantId, id, requestEmployee(ctx));
      if (history) {
        const { readDeskDecision } = await import("../../../../lib/desk-decision");
        const review = await readDeskDecision(ctx, id, standingSettlement, {
          commercial: async () => {
            const { readSignedCommercialReview } = await import("../../../../../../packages/orchestration/src/commercial-financing-review");
            return readSignedCommercialReview(ctx, id, signal);
          },
          finance: async selection => {
            const { readSupplierEconomicHistory } = await import("../../../../../../packages/private-equity/src/enterprise-supplier-credit-posting");
            return readSupplierEconomicHistory({ auth: ctx }, selection);
          },
        }, signal);
        const disposition = await financeDisposition(ctx,gate,signal);
        await assertCurrentWorkResponse(ctx, gate, "desk");
        signal.throwIfAborted();
        return Response.json({ work: { ...work, standingSettlement, review, ...disposition } }, { headers: privateHeaders });
      }
      const disposition = await financeDisposition(ctx,gate,signal);
      // Authenticated delivery has a principal revision or session. Preserve
      // the local snapshot reader's visibility check when neither is supplied.
      if (ctx.deliverySession || ctx.authorityRevision !== undefined) await assertCurrentWorkResponse(ctx, gate, "desk");
      else await requireVisibleWork(ctx, id);
      signal.throwIfAborted();
      return Response.json({ work: { ...work, ...(standingSettlement.length ? {standingSettlement} : {}), ...disposition } }, { headers: privateHeaders });
    }
    await requireVisibleWork(ctx, id);
    await reconcileWorkStatus(ctx.tenantId, id);
    const exportBrief = searchParams.get("export") === "valuation-brief";
    const purpose = exportBrief ? "valuation-brief" : "work";
    const gate = await readWorkResponseVersion(ctx, id, purpose);
    const work = await workAggregate(ctx.tenantId, id);
    if (!work) return Response.json({ error: "Work not found" }, { status: 404 });
    const deal = await authorizeWorkAnswer(ctx, id, work);
    const output = searchParams.get("export");
    if (output === "deal-memo" || output === "deal-deck" || output === "deal-access") {
      const input = work.inputs.at(-1);
      if (searchParams.size !== 2 || !work.read.complete || work.work.status !== "completed"
        || !input || input.id !== searchParams.get("input") || input.createdBy !== requestEmployee(ctx)
        || deal?.intent !== "closing_readiness" || deal.status !== "ok" || !deal.execution) {
        return Response.json({ error: "This closing snapshot is unavailable. Run the readiness check again." },
          { status: 404, headers: privateHeaders });
      }
      if (output === "deal-access") {
        await assertCurrentWorkResponse(ctx, gate, purpose);
        return Response.json({ input: input.id, execution: deal.execution.id }, { headers: privateHeaders });
      }
      const { renderDealBrief } = await import("@finnor/artifacts/src/deal-brief");
      const memo = output === "deal-memo";
      signal.throwIfAborted();
      const bytes = await renderDealBrief(deal, memo ? "memo" : "deck");
      signal.throwIfAborted();
      await authorizeWorkAnswer(ctx, id, work);
      await assertCurrentWorkResponse(ctx, gate, purpose);
      return new Response(new Uint8Array(bytes), { headers: {
        ...privateHeaders,
        "content-type": "application/vnd.openxmlformats-officedocument." + (memo ? "wordprocessingml.document" : "presentationml.presentation"),
        "content-disposition": 'attachment; filename="finnor-closing-' + deal.execution.id + (memo ? '.docx"' : '.pptx"'),
        "x-finnor-document-sha256": createHash("sha256").update(bytes).digest("hex"),
        "x-finnor-closing-query": deal.execution.id,
        "x-content-type-options": "nosniff",
      } });
    }
    const { documentReview, brief } = await readWorkDocumentReview(ctx, work, signal, exportBrief);
    if (exportBrief) {
      await authorizeWorkAnswer(ctx, id, work);
      await assertCurrentWorkResponse(ctx, gate, purpose);
    }
    if (brief !== undefined) return new Response(brief, { headers: {
      ...privateHeaders,
      "content-type": "text/markdown; charset=utf-8",
      "content-disposition": 'attachment; filename="finnor-valuation-diligence-brief.md"',
      "x-content-type-options": "nosniff",
    } });
    if (exportBrief) {
      return documentReview?.status === "stale"
        ? Response.json({ error: "The source versions or coverage changed. Run the valuation again before exporting." }, { status: 409, headers: privateHeaders })
        : Response.json({ error: "No current valuation brief is available for this Work." }, { status: 404, headers: privateHeaders });
    }
    const mandateProgress = work.objectiveLoop && (work.objectiveLoop.successCondition as { economic?: unknown } | undefined)?.economic
      ? await (await import("../../../../../../packages/orchestration/src/mandate-progress")).readMandateProgress(ctx, id)
      : null;
    const outcomePack = await withTenant(ctx.tenantId, db => readWorkOutcomePack(db, ctx.tenantId, id));
    const standingSettlement = await readStandingSettlement(ctx.tenantId, id, requestEmployee(ctx));
    const disposition = await financeDisposition(ctx,gate,signal);
    // A statement can arrive after intake. Recompute against the authenticated
    // current input on reopen. Disclose neither the raw frontier nor a grant.
    const advice = mandateProgress && isSignedWorkOwner(ctx) && process.env.FINNOR_MISSION_OBSERVER_PUBLIC_KEY
      ? await (await import("../../../../lib/mission-production")).recheckMissionCompute(ctx, {
        workId: id, workInputId: mandateProgress.mandate.workInputId, objectiveLoopId: mandateProgress.mandate.loopId,
      }) : null;
    await authorizeWorkAnswer(ctx, id, work);
    await assertCurrentWorkResponse(ctx, gate, purpose);
    signal.throwIfAborted();
    // A correction can arrive between the worker's verification and this
    // read. Never serve an obsolete final outcome next to a withdrawal.
    const economic = (work.objectiveLoop?.successCondition as { economic?: unknown } | undefined)?.economic;
    if (economic && !mandateProgress) return Response.json({ error: "Work not found" }, { status: 404, headers: privateHeaders });
    const pendingReview = mandateProgress && mandateProgress.event !== "verified" && work.work.status === "completed"
      ? { work: { ...work.work, status: "waiting", finalOutcome: null },
          objectiveLoop: { ...work.objectiveLoop, state: "waiting", successVerification: null, successVerifiedAt: null,
            completedAt: null, reason: mandateProgress.next.reason, nextStep: "review" } } : {};
    const validUntil = advice && Math.min(advice.parent.deadlineAt, advice.latestSafeStart ?? Infinity);
    const computeAdvice = advice && mandateProgress && validUntil && validUntil > Date.now() &&
        advice.parent.evidenceVersions.revision === String(mandateProgress.revision) ? {
      revision: mandateProgress.revision, decision: advice.decision, selected: advice.selected,
      permissionFor: advice.permissionFor, validUntil, executionAuthorityGranted: false, reservation: null,
    } : null;
    return Response.json({ work: { ...work, ...pendingReview, outcomePack, standingSettlement, ...disposition,
      ...(computeAdvice ? { computeAdvice } : {}), ...(mandateProgress ? { mandateProgress } : {}), ...(documentReview ? { documentReview } : {}) } },
      { headers: privateHeaders });
  } catch (err) {
    if (err instanceof PeDomainError && err.code === "PE_ENTITY_NOT_FOUND" || err instanceof AuthError && err.status === 404)
      return Response.json({ error: "Work not found" }, { status: 404, headers: { "cache-control": "private, no-store" } });
    const response = errorResponse(err);
    response.headers.set("cache-control", privateHeaders["cache-control"]);
    return response;
  }
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const headers = { "cache-control": "private, no-store" };
  const unavailable = () => Response.json({ error: "Financing record unavailable" }, { status: 404, headers });
  try {
    const { id } = await params;
    const ctx = await requireContext(req);
    if (new URL(req.url).search === "?view=mission") {
      const missing = () => Response.json({ error: "Work not found" }, { status: 404, headers });
      const gate = await readWorkResponseVersion(ctx, id, "work");
      const fields = { workInputId: z.uuid(), recordId: z.uuid() };
      const { MissionNoteSchema } = await import("@finnor/memory");
      const request = z.discriminatedUnion("operation", [
        z.strictObject({ ...fields, operation: z.literal("remember"), note: MissionNoteSchema }),
        z.strictObject({ ...fields, operation: z.literal("promote") }),
      ]).safeParse(await boundedJson(req, 65536));
      if (!request.success) return Response.json({ error: "Invalid mission record" }, { status: 400, headers });
      const command = request.data;
      const scope = { ctx, workId: id, workInputId: command.workInputId };
      const { rememberMission, promoteMissionLesson } = await import("../../../../../../packages/orchestration/src/mission-memory");
      req.signal.throwIfAborted();
      try {
        const receipt = command.operation === "remember"
          ? await rememberMission(scope, command.recordId, command.note)
          : await promoteMissionLesson(scope, command.recordId);
        await assertCurrentWorkResponse(ctx, gate, "work");
        req.signal.throwIfAborted();
        return Response.json(receipt, { headers });
      } catch (error) {
        if (error instanceof Error && error.message === "mission_unavailable") return missing();
        throw error;
      }
    }
    if (!ctx.deliverySession || new URL(req.url).search) return unavailable();
    const gate = await readWorkResponseVersion(ctx, id, "commercial-review");
    const body = await boundedJson(req, 65536);
    const { recordCommercialFinancing } = await import("../../../../../../packages/orchestration/src/commercial-financing-review");
    const receipt = await recordCommercialFinancing(ctx, id, body, req.signal);
    if (!receipt) return unavailable();
    await assertCurrentWorkResponse(ctx, gate, "commercial-review");
    req.signal.throwIfAborted();
    return Response.json(receipt, { status: "evidenceGap" in receipt ? 422 : 200, headers });
  } catch (error) {
    if (error instanceof PeDomainError && error.code === "PE_ENTITY_NOT_FOUND") return unavailable();
    const response = artifactErrorResponse(error);
    response.headers.set("cache-control", headers["cache-control"]);
    return response;
  }
}
