import { and, asc, desc, eq, gt } from "drizzle-orm";
import { z } from "zod";
import { resolveCanonicalHumanPrincipal } from "@finnor/authority";
import { employeeBotRevisions as bots, withTenant } from "@finnor/db";
import { isBotDefinition, type BotDefinition } from "@finnor/shared-types/src/employee-bots";
import { errorResponse, requireContext } from "../../../lib/auth";

const headers = { "cache-control": "private, no-store" };
const limit = 100;
const write = z.object({
  id: z.string().uuid(),
  expectedRevision: z.number().int().min(0).max(2147483646),
  definition: z.custom<BotDefinition>(isBotDefinition),
}).strict();

function own(tenantId: string, employeeId: string) {
  return and(eq(bots.tenantId, tenantId), eq(bots.ownerEmployeeId, employeeId));
}

function present(row: typeof bots.$inferSelect) {
  return { ...row.definition, id: row.botId, revision: row.revision };
}

export async function GET(req: Request): Promise<Response> {
  try {
    const ctx = await requireContext(req);
    const employee = await resolveCanonicalHumanPrincipal(ctx);
    const cursor = z.string().uuid().optional().safeParse(new URL(req.url).searchParams.get("cursor") ?? undefined);
    if (!cursor.success) return Response.json({ error: "Invalid bot cursor" }, { status: 400, headers });
    const rows = await withTenant(ctx.tenantId, db => db.selectDistinctOn([bots.botId]).from(bots)
      .where(and(own(ctx.tenantId, employee), cursor.data ? gt(bots.botId, cursor.data) : undefined))
      .orderBy(asc(bots.botId), desc(bots.revision)).limit(limit + 1), employee);
    return Response.json({
      bots: rows.slice(0, limit).map(present),
      nextCursor: rows.length > limit ? rows[limit - 1]!.botId : null,
    }, { headers });
  } catch (error) { return errorResponse(error); }
}

// Saving a responsibility never grants permissions, creates Work or starts a schedule.
// Two editors of the same revision compete for the same immutable primary key.
export async function POST(req: Request): Promise<Response> {
  try {
    const ctx = await requireContext(req);
    const employee = await resolveCanonicalHumanPrincipal(ctx);
    const payload = write.safeParse(await req.json().catch(() => null));
    if (!payload.success) return Response.json({ error: "Invalid bot definition" }, { status: 400, headers });
    const { id, expectedRevision, definition } = payload.data;
    const result = await withTenant(ctx.tenantId, async db => {
      const [previous] = await db.select().from(bots)
        .where(and(own(ctx.tenantId, employee), eq(bots.botId, id)))
        .orderBy(desc(bots.revision)).limit(1);
      if ((previous?.revision ?? 0) !== expectedRevision ||
          (previous && previous.definition.packId !== definition.packId)) return null;
      const [saved] = await db.insert(bots).values({
        botId: id, ownerEmployeeId: employee, tenantId: ctx.tenantId,
        revision: expectedRevision + 1, definition,
      }).onConflictDoNothing().returning();
      return saved;
    }, employee);
    if (!result) return Response.json({ error: "The bot changed. Refresh before editing again." }, { status: 409, headers });
    return Response.json({ bot: present(result) }, { status: expectedRevision ? 200 : 201, headers });
  } catch (error) { return errorResponse(error); }
}
