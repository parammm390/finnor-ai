import { z } from "zod";
import { WorkControlAuthorizationError, WorkTransitionConflictError } from "@finnor/db";
import { ReviseReportingPerimeter } from "@finnor/shared-types/src/mission-ports";
import { mandateScope } from "../../../../../../../packages/orchestration/src/mandate-progress";
import { artifactErrorResponse, boundedJson } from "../../../../../lib/artifacts";
import { requireContext } from "../../../../../lib/auth";
import { requireVisibleWork } from "../../../../../lib/work-access";

const headers = { "cache-control": "private, no-store" };
type Params = { params: Promise<{ id: string }> };

function failure(error: unknown) {
  if (error instanceof WorkControlAuthorizationError) return Response.json({ error: "Mandate not found" }, { status: 404, headers });
  if (error instanceof WorkTransitionConflictError) return Response.json({ error: error.message }, { status: 409, headers });
  return artifactErrorResponse(error);
}

export async function GET(req: Request, { params }: Params) {
  try {
    const ctx = await requireContext(req);
    const { id } = await params;
    if (!z.uuid().safeParse(id).success) return Response.json({ error: "Mandate not found" }, { status: 404, headers });
    await requireVisibleWork(ctx, id);
    return Response.json(await mandateScope(ctx, id), { headers });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(req: Request, { params }: Params) {
  try {
    const ctx = await requireContext(req);
    const { id } = await params;
    if (!z.uuid().safeParse(id).success) return Response.json({ error: "Mandate not found" }, { status: 404, headers });
    await requireVisibleWork(ctx, id);
    const parsed = ReviseReportingPerimeter.safeParse(await boundedJson(req, 8_192));
    if (!parsed.success) return Response.json({ error: parsed.error.issues.map(issue => issue.message).join("; ") }, { status: 400, headers });
    const { expectedRevision, ...scope } = parsed.data;
    return Response.json(await mandateScope(ctx, id, { scope, expectedRevision }), { headers });
  } catch (error) {
    return failure(error);
  }
}
