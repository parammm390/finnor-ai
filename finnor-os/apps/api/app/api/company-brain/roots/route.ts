import { z } from "zod";
import { readCompanyBrainRoots } from "@finnor/private-equity/src/company-brain-roots";
import { requireContext } from "../../../../lib/auth";
import { SearchBounds, companyBrainError, companyBrainResponse, readCompanyBrainJson } from "../../../../lib/company-brain-request";
import { withRequestOwnedRead } from "../../../../lib/request-owned-read";

const RootSearchSchema = SearchBounds.extend({ entityType: z.literal("pe_deal").optional() });

export async function POST(req: Request): Promise<Response> {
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
