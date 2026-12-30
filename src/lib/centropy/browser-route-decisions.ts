import generated from "./browser-route-decisions.generated.json"
import type { ProductClassification, ProductMethod, RegisteredProjectionTag } from "./capability-manifest"
import { ProductRouteIndex } from "./route-pattern"

interface BrowserRouteDecision {
  readonly classification: ProductClassification
  readonly invalidationTags: readonly RegisteredProjectionTag[]
}

// Presentation and cache hints only. The proxy resolves the complete catalogue
// and the backend still checks current authorization on every actual request.
const decisions = generated.decisions as readonly BrowserRouteDecision[]
const buckets: Readonly<Record<string, readonly (readonly (string | number)[])[]>> = generated.buckets
const humanOnlyPlannerActions = new Set(generated.humanOnlyPlannerActions)

const browserRoutes = new ProductRouteIndex<BrowserRouteDecision>()
for (const [bucket, entries] of Object.entries(buckets)) {
  const [method, depth] = bucket.split(" ")
  for (const [pattern, index] of entries) {
    if (typeof pattern === "string" && typeof index === "number" && decisions[index] && pattern.split("/").length === Number(depth))
      browserRoutes.add(method, pattern, decisions[index])
  }
}

export function resolveBrowserRouteDecision(method: ProductMethod, segments: string[]): BrowserRouteDecision | null {
  return browserRoutes.resolve(method, segments)
}

export function isHumanOnlyPlannerAction(actionType: string): boolean {
  return humanOnlyPlannerActions.has(actionType)
}
