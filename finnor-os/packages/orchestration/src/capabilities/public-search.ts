import { sourceRelevance } from "./source-relevance";
import { registerBuiltinTools, ToolRegistry } from "@finnor/tools";
import { CapabilityEngineError } from "@finnor/tools/capabilities/python-runner";
import webResearch from "../../../domain-plugins/web-research/index";
import type { CapabilityActor, CapabilityRun } from "./contracts";
import type { ProviderCheckpoint, ProviderStep } from "./provider-step";

// The owner explicitly supplies one public query. No Work, context, attachments,
// remembered prompts or model-proposed payloads cross this boundary.
export async function executePublicSearch(actor: CapabilityActor, run: CapabilityRun, checkpoint: ProviderCheckpoint): Promise<ProviderStep> {
  if (run.request.kind !== "public_search" || run.kind !== "public_search" || run.principalId !== actor.userId ||
    run.tenantId !== actor.tenantId || run.sources.length || Object.keys(run.remoteState).length)
    throw new CapabilityEngineError("PUBLIC_SEARCH_BINDING_INVALID");
  const query = run.request.query;
  let calls = 0;
  class PublicReadTools extends ToolRegistry {
    override async call(name: string, input: Record<string, unknown>) {
      const first = calls === 0;
      if (this.executionContractFor(name)?.effect !== "read_only" ||
        (first ? name !== "web_search" || input.query !== query || this.integrationFor(name) !== "parallel"
          : name !== "firecrawl_scrape" || calls > 3))
        throw new CapabilityEngineError("PUBLIC_SEARCH_TOOL_DENIED");
      await checkpoint({ provider: "parallel_search", phase: "dispatching", tool: name, ordinal: ++calls },
        first ? "PROVIDER_DISPATCH" : "PROVIDER_OBSERVED");
      return this.callWithRuntimeContext(name, input, { tenantId: actor.tenantId, actorId: actor.userId,
        purpose: "public_search", correlationId: run.id });
    }
  }
  const tools = new PublicReadTools();
  registerBuiltinTools(tools);
  const result = await webResearch.execute({ actionType: "search_web", summary: "Public search",
    payload: { tenantId: actor.tenantId, query, numResults: 5, responseChannel: "text" }, requiresConfirmation: false }, tools);
  if (result.status !== "success") throw new CapabilityEngineError("PUBLIC_SEARCH_RESULT_UNAVAILABLE");
  const { spokenSummary, citations, verification } = result.output;
  let relevance;
  if (run.request.rankSources && Array.isArray(citations) && citations.length >= 2) {
    await checkpoint({ provider: "parallel_search", phase: "ranking", calls }, "PROVIDER_OBSERVED");
    relevance = await sourceRelevance(actor.tenantId, run.id, query, citations, Date.parse(run.deadlineAt));
  }
  await checkpoint({ provider: "parallel_search", phase: "accepted", calls }, "PROVIDER_ACCEPTED");
  return { status: "complete", result: { schema: "finnor.public-search.v1", spokenSummary, citations, verification, ...(relevance ? { relevance } : {}) } };
}
