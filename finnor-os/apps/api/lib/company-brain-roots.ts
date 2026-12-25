import { z } from "zod";
import { readCompanyBrainRoots } from "@finnor/private-equity/src/company-brain-roots";
import { requireContext } from "./auth";
import { companyBrainError, companyBrainResponse, readCompanyBrainJson } from "./company-brain-request";
import { withRequestOwnedRead } from "./request-owned-read";

export const RootSearchSchema = z.object({
  query: z.string().trim().max(240).default(""),
  limit: z.number().int().min(1).max(100).optional(),
}).strict();

export async function postCompanyBrainRoots(req: Request): Promise<Response> {
  try {
    return await withRequestOwnedRead(req, async () => {
      const [auth, body] = await Promise.allSettled([requireContext(req), readCompanyBrainJson(req)]);
      if (auth.status === "rejected") throw auth.reason;
      if (body.status === "rejected") throw body.reason;
      const input = RootSearchSchema.parse(body.value);
      const results = await readCompanyBrainRoots({ auth: auth.value }, input);
      return companyBrainResponse({ results });
    });
  } catch (error) {
    return companyBrainError(error);
  }
}
