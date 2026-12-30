import { z } from "zod";
import { createEmployeeConversationThread, InvalidKeysetCursorError, pageEmployeeConversationThreads } from "@finnor/db";
import { resolveCanonicalHumanPrincipal } from "@finnor/authority";
import { errorResponse, requireContext } from "../../../lib/auth";
import { ConversationBotPackSchema, CreateThreadSchema } from "../../../lib/conversation-thread-schemas";

export async function GET(req: Request): Promise<Response> {
  try {
    const ctx = await requireContext(req);
    const employeeId = await resolveCanonicalHumanPrincipal(ctx);
    const url = new URL(req.url);
    const rawLimit = url.searchParams.get("limit");
    const requestedLimit = rawLimit === null ? 30 : Number(rawLimit);
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
      return Response.json({ error: "Invalid Investigations page limit" }, { status: 400 });
    }
    const requestedBot = ConversationBotPackSchema.optional().safeParse(url.searchParams.get("botPackId") ?? undefined);
    if (!requestedBot.success) return Response.json({ error: "Unknown bot responsibility" }, { status: 400 });
    const botId = z.string().uuid().optional().safeParse(url.searchParams.get("botId") ?? undefined);
    if (!botId.success) return Response.json({ error: "Invalid bot" }, { status: 400 });
    const page = await pageEmployeeConversationThreads({
      botId: botId.data, botsOnly: url.searchParams.get("botsOnly") === "true",
      tenantId: ctx.tenantId, ownerEmployeeId: employeeId,
      limit: Math.min(requestedLimit, 100),
      botPackId: requestedBot.data,
      ...(url.searchParams.has("cursor") ? { cursor: url.searchParams.get("cursor") ?? "" } : {}),
    });
    const workIds = page.threads.flatMap(thread => thread.activeWorkId ? [thread.activeWorkId] : []);
    if (workIds.length) {
      const { threadDeals } = await import("../../../lib/thread-deals");
      const deals = await threadDeals(ctx, employeeId, workIds);
      for (const thread of page.threads) {
        const deal = thread.activeWorkId && deals.get(thread.activeWorkId);
        if (deal) thread.activeDeal = deal;
      }
    }
    return Response.json(page, { headers: { "cache-control": "private, no-store" } });
  } catch (error) {
    if (error instanceof InvalidKeysetCursorError) return Response.json({ error: "Invalid Investigations page cursor" }, { status: 400 });
    if (error instanceof Error && error.message.startsWith("canonical_human_principal")) return Response.json({ error: error.message }, { status: 403 });
    return errorResponse(error);
  }
}

export async function POST(req: Request): Promise<Response> {
  try {
    const ctx = await requireContext(req);
    const employeeId = await resolveCanonicalHumanPrincipal(ctx);
    const parsed = CreateThreadSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return Response.json({ error: parsed.error.issues.map((issue) => issue.message).join("; ") }, { status: 400 });
    const thread = await createEmployeeConversationThread({ tenantId: ctx.tenantId, ownerEmployeeId: employeeId, ...parsed.data });
    return Response.json({ thread }, { status: 201, headers: { "cache-control": "private, no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "conversation_bot_changed")
      return Response.json({ error: "Refresh the bot before starting a new conversation." }, { status: 409 });
    if (error instanceof Error && error.message === "conversation_work_not_found") return Response.json({ error: "Work not found" }, { status: 404 });
    if (error instanceof Error && error.message.startsWith("canonical_human_principal")) return Response.json({ error: error.message }, { status: 403 });
    return errorResponse(error);
  }
}
