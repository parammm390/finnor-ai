import { z } from "zod";
import { EMBEDDING_DIMENSIONS, VoyageEmbedder, embedManyCached, embeddingsProviderStatus } from "@finnor/memory";
import { observeAiOperation } from "@finnor/tools/langfuse";
import { toolConfigured } from "../configured-tools";

const sources = z.array(z.object({ title: z.string().trim().min(1), citationId: z.string().min(1) })).min(2).max(5);

export function closestSource(vectors: number[][]) {
  const unit = vectors.map(vector => {
    const length = Math.hypot(...vector);
    if (vector.length !== EMBEDDING_DIMENSIONS || !Number.isFinite(length) || !length)
      throw new Error("Invalid source embedding");
    return vector.map(n => n / length);
  });
  const [question, ...titles] = unit;
  if (!question || !titles.length) throw new Error("Missing sources");
  const scores = titles.map(title => title.reduce((sum, n, i) => sum + n * question[i]!, 0));
  return scores.indexOf(Math.max(...scores));
}

/** Only the explicit question and already public titles are sent for comparison.
 * Never change the order of citations referenced by number in the answer. */
export async function sourceRelevance(tenantId: string, runId: string, query: string, citations: unknown, deadlineAt: number) {
  const parsed = sources.safeParse(citations);
  if (!parsed.success) return { status: "insufficient_sources" };
  if (!toolConfigured("embeddings") || !embeddingsProviderStatus().configured || deadlineAt - Date.now() < 8500)
    return { status: "unavailable" };
  try {
    const model = new VoyageEmbedder();
    const texts = [query, ...parsed.data.map(source => source.title.slice(0, 500))];
    const vectors = await observeAiOperation({ name: "public_source_relevance", kind: "tool", tenantId, correlationId: runId,
      purpose: "public_search", model: model.name }, () => embedManyCached(tenantId, texts, {
        name: model.name, embed: text => model.embed(text), embedBatch: batch => model.embedInteractiveBatch(batch),
      }));
    if (vectors.length !== texts.length) throw new Error("Incomplete ranking");
    return { status: "ranked", model: model.name, citationId: parsed.data[closestSource(vectors)]!.citationId };
  } catch { return { status: "unavailable" }; }
}
