import { z } from "zod";
import { readSupplierQueue } from "../../../../lib/desk-supplier-exceptions";
import { errorResponse, requireContext } from "../../../../lib/auth";
import { readEmployeeDesk } from "../../../../lib/employee-desk";
import { assertCurrentWorkPage, requestEmployee } from "../../../../lib/work-access";

const EMPLOYEE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const headers = { "cache-control": "private, no-store" };

export async function GET(req: Request): Promise<Response> {
  try {
    const ctx = await requireContext(req, "recipient");
    if (!EMPLOYEE_UUID.test(requestEmployee(ctx))) {
      return Response.json({ error: "Canonical employee required" }, { status: 403, headers });
    }
    const query = new URL(req.url).searchParams;
    if (query.has("queue")) {
      if (ctx.role !== "owner") return Response.json({ error: "Owner required" }, { status: 403, headers });
      const cursor = z.object({ id: z.uuid(), deadline: z.iso.datetime({ precision: 6 }) }).strict();
      const size = query.has("afterId") || query.has("afterDeadline") ? 3 : 1;
      const after = size === 3 ? cursor.safeParse({ id: query.get("afterId"), deadline: query.get("afterDeadline") }) : undefined;
      if (query.get("queue") !== "supplier" || query.size !== size || (after && !after.success))
        return Response.json({ error: "Invalid supplier queue page" }, { status: 400, headers });
      const page = await readSupplierQueue(ctx.tenantId, requestEmployee(ctx), after?.data);
      await assertCurrentWorkPage(ctx, page.items.map(row => row.id), true);
      return Response.json(page, { headers });
    }
    const works = await readEmployeeDesk(ctx);
    await assertCurrentWorkPage(ctx, works.map(row => row.id), true);
    return Response.json({ works }, { headers });
  } catch (err) {
    const response = errorResponse(err);
    response.headers.set("cache-control", headers["cache-control"]);
    return response;
  }
}
