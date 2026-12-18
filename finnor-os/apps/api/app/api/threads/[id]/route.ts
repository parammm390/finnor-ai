import { canReadEmployeeWork, employeeConversationMessages, loadEmployeeConversationThread, withTenantTransaction } from "@finnor/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { resolveCanonicalHumanPrincipal } from "../../../../../../packages/orchestration/src/conversation-kernel";
import { hydrateEmployeeConversationAnswers } from "../../../../../../packages/orchestration/src/conversation-answer-read";
import { errorResponse, requireContext } from "../../../../lib/auth";
import { isPrivateWatch, privateWatchText, readPrivateWatches } from "../../../../lib/private-watch";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const ctx = await requireContext(req);
    const employeeId = await resolveCanonicalHumanPrincipal(ctx);
    const { id } = await params;
    const url = new URL(req.url);
    const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") ?? 100) || 100, 200));
    const before = Number(url.searchParams.get("beforeSequence") ?? 0) || undefined;
    const loaded = await loadEmployeeConversationThread({
      tenantId: ctx.tenantId,
      ownerEmployeeId: employeeId,
      threadId: id,
      messageLimit: limit,
      beforeSequence: before,
    });
    if (!loaded) return Response.json({ error: "conversation_thread_not_found" }, { status: 404 });
    const requested = z.uuid().safeParse(url.searchParams.get("selectedWorkId"));
    let selectedWorkId: string | null = null;
    if (requested.success) {
      const messages = employeeConversationMessages;
      const linked = loaded.thread.activeWorkId === requested.data || await withTenantTransaction(
        ctx.tenantId, { userId: employeeId, readOnly: true }, async (db) => {
          const rows = await db.select({ id: messages.id }).from(messages).where(and(
            eq(messages.tenantId, ctx.tenantId), eq(messages.ownerEmployeeId, employeeId),
            eq(messages.threadId, id), eq(messages.workId, requested.data),
          )).limit(1);
          return rows.length > 0;
        });
      if (linked && await canReadEmployeeWork(ctx.tenantId, requested.data, employeeId)) selectedWorkId = requested.data;
    }
    const watchTurns = loaded.messages.filter(isPrivateWatch);
    const watches = await readPrivateWatches(ctx.tenantId, employeeId, watchTurns.map(message => message.instructionId!));
    const result = await hydrateEmployeeConversationAnswers(ctx, loaded, req.signal);
    const messages = result.messages.map(message => {
      if (!isPrivateWatch(message)) return message;
      const status = watches.get(message.instructionId!)?.status ?? "not_started";
      return { ...message, originalText: privateWatchText(status), watch: { status } };
    });
    return Response.json({ ...result, messages, ...(requested.success ? { selectedWorkId } : {}) },
      { headers: { "cache-control": "private, no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("canonical_human_principal")) return Response.json({ error: error.message }, { status: 403 });
    return errorResponse(error);
  }
}
