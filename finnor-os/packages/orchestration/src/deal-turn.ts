import type { OperatingInteractionContext, TenantContext } from "@finnor/shared-types";
import type { DealTurn } from "@finnor/shared-types/src/deal-turn";
import { dealQuestion } from "@finnor/shared-types/src/workspace-questions";
import { resolvePrivateEquityDealReference } from "@finnor/private-equity/src/operational-queries";
import { OperatingInteractionContextError, interactionBusinessRoot, resolveOperatingInteractionContext, validateInteractionBusinessScope } from "./interaction-context";
import type { OperationalQueryDecision } from "./fast-read-lane";

/** Bind the text and selection before model admission. Never guess from the
 * only active deal, a substring match or a previous unrelated conversation. */
export async function bindDealTurn(
  ctx: TenantContext, turn: DealTurn, text: string, context: OperatingInteractionContext | undefined,
  channel: "text" | "voice" | "console", workId?: string,
) {
  const root = interactionBusinessRoot(context);
  const selection = root?.entityType === "pe_deal" ? root.entityId : undefined;
  const conflict = () => new OperatingInteractionContextError(
    "The question and the selection point to different records. Choose one deal and try again.", 400, "deal_scope_conflict");
  if (root && !selection) {
    // An unrelated focus is a scope denial, even when the requested deal
    // would otherwise need disambiguation.
    await validateInteractionBusinessScope(ctx, context);
    throw conflict();
  }
  let dealId = selection;
  if (turn.reference) {
    const match = await resolvePrivateEquityDealReference(ctx.tenantId, text, {
      userId: ctx.userId, exactReference: turn.reference, explicitOnly: true,
    });
    if (match.status !== "resolved") throw new OperatingInteractionContextError(
      "I couldn’t match that name to one available deal. Select the deal or use its exact name or ID.", 400, "deal_selection_required");
    if (selection && match.dealId !== selection) throw conflict();
    dealId = match.dealId;
  }
  // Unscoped workspace examples have a deterministic conversation reply.
  // Retain the turn so conversation history cannot silently supply a deal.
  if (!dealId && dealQuestion(text) && !context?.focusedEntity && !context?.selectedEntities.length
      && !context?.excludedEntities.length) return context;
  if (!dealId) throw new OperatingInteractionContextError("Choose a deal to check its records.", 400, "deal_selection_required");
  if (context?.excludedEntities.some(ref => ref.entityType === "pe_deal" && ref.entityId === dealId)
    || [...(context?.selectedEntities ?? []), context?.focusedEntity].some(ref =>
      ref?.entityType === "pe_deal" && ref.entityId !== dealId)) throw conflict();
  if (context?.businessRoot) return context;
  const businessRoot = { entityType: "pe_deal" as const, entityId: dealId };
  return resolveOperatingInteractionContext({ tenantId: ctx.tenantId, channel, workId, context: {
    version: 1, capturedAt: new Date().toISOString(), source: channel,
    selectedEntities: [], excludedEntities: [], filters: [], surface: { id: "deals", spatialState: "canvas" },
    ...context, businessRoot,
  } });
}

export function boundDealQuery(turn: DealTurn | null, context: OperatingInteractionContext | undefined): OperationalQueryDecision | null {
  if (!turn || context?.businessRoot?.entityType !== "pe_deal") return null;
  return { route: "fast_read", confidence: "high", request: { intent: turn.intent, dealId: context.businessRoot.entityId } };
}
