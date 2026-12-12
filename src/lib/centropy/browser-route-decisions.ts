import generated from "./browser-route-decisions.generated.json"
import type { ProductClassification, ProductMethod, RegisteredProjectionTag } from "./capability-manifest"
import { matchesProductRoutePattern } from "./route-pattern"

interface BrowserRouteDecision {
  readonly classification: ProductClassification
  readonly invalidationTags: readonly RegisteredProjectionTag[]
}

// Presentation and cache hints only. The proxy resolves the complete catalogue
// and the backend still checks current authorization on every actual request.
const decisions = generated.decisions as readonly BrowserRouteDecision[]
const buckets: Readonly<Record<string, readonly (readonly (string | number)[])[]>> = generated.buckets
const humanOnlyPlannerActions = new Set(generated.humanOnlyPlannerActions)

export function resolveBrowserRouteDecision(method: ProductMethod, segments: string[]): BrowserRouteDecision | null {
  if (segments.length === 0 || segments.length > 8) return null
  const bucket = buckets[`${method} ${segments.length}`]
  if (!bucket) return null
  for (const [pattern, index] of bucket) {
    if (typeof pattern === "string" && typeof index === "number" && matchesProductRoutePattern(pattern, segments)) {
      return decisions[index] ?? null
    }
  }
  return null
}

export function isHumanOnlyPlannerAction(actionType: string): boolean {
  return humanOnlyPlannerActions.has(actionType)
}
