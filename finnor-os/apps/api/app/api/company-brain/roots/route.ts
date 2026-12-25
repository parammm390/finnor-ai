import { postCompanyBrainRoots } from "../../../../lib/company-brain-roots";

export async function POST(req: Request): Promise<Response> {
  return postCompanyBrainRoots(req);
}
