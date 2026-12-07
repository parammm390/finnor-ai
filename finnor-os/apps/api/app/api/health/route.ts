import { getReleaseMetadata } from "../../../lib/release";
import { productionAiCapacityDisabled } from "../../../lib/ai-capacity";

export async function GET(): Promise<Response> {
  const release = getReleaseMetadata("finnor-api");
  return Response.json({
    ok: true,
    ...(productionAiCapacityDisabled() ? { aiCapacity: "disabled" } : {}),
    service: "finnor-api",
    environment: process.env.FINNOR_ENVIRONMENT ?? process.env.NODE_ENV ?? "unknown",
    release: release.commitSha,
    provenance: release,
  });
}
