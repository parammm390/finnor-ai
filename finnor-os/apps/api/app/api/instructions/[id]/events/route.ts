// GET /api/instructions/:id/events?after={seq} — jarvis-v3 P3.T5 (plan v3 §7.1):
// the trace poll's own endpoint. `after` defaults to 0 (every event so far); the
// frontend's 400ms poll passes its own last-seen seq so this never re-sends events
// it already has. Tenant-scoped: a foreign or nonexistent instructionId 404s rather
// than silently returning an empty list, so the poller can tell "nothing new yet"
// apart from "this id isn't yours."

import { MAX_INSTRUCTION_EVENT_PAGE } from "@finnor/db";
import { requireContext, errorResponse, AuthError } from "../../../../../lib/auth";
import { instructionEventCursor, readInstructionTracePage } from "../../../../../lib/instruction-lifecycle";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const { id } = await params;
    const ctx = await requireContext(req);
    const url = new URL(req.url);
    const after = instructionEventCursor(url.searchParams.get("after"));
    if (after === null) {
      throw new AuthError("after must be a non-negative integer", 400);
    }
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam === null ? MAX_INSTRUCTION_EVENT_PAGE : instructionEventCursor(limitParam);
    if (limit === null || limit < 1 || limit > MAX_INSTRUCTION_EVENT_PAGE) {
      throw new AuthError(`limit must be an integer from 1 to ${MAX_INSTRUCTION_EVENT_PAGE}`, 400);
    }

    const trace = await readInstructionTracePage(ctx, id, after, limit);
    return Response.json(trace, { headers: { "cache-control": "private, no-store" } });
  } catch (err) {
    return errorResponse(err);
  }
}
