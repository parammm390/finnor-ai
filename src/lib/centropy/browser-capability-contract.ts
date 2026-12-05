import generated from "./browser-capability-contract.generated.json"
import type { ProductClassification, ProductMethod } from "./capability-manifest"
import type { RegisteredProjectionTag } from "./capability-projection-tags.generated"

export type { ProductMethod, RegisteredProjectionTag }

interface BrowserRoute {
  classification: ProductClassification
  invalidationTags: RegisteredProjectionTag[]
}

type RouteRow = [parts: string[], classification: ProductClassification, tagSet: number]
// JSON imports widen positional arrays; the generator and differential checks
// establish this compact tuple shape without adding a runtime schema library.
const routeGroups = generated.routes as unknown as Record<string, RouteRow[] | undefined>
const tagSets = generated.tagSets as RegisteredProjectionTag[][]
const humanOnlyPlannerActions = new Set(generated.humanOnlyPlannerActions)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SAFE_SEGMENT = /^[a-zA-Z0-9_-]{1,160}$/

/**
 * Generated browser metadata only: no authority, grants or backend admission.
 * Match the complete server catalogue's exact method, bounds, UUID parameters,
 * free-key parameters and first-match order. Unknown operations stay unknown.
 */
export function resolveBrowserProductRoute(method: ProductMethod, segments: string[]): BrowserRoute | null {
  if (segments.length === 0 || segments.length > 8) return null
  const routes = routeGroups[`${method}:${segments.length}`]
  if (!routes || segments.some(segment => !segment || !SAFE_SEGMENT.test(segment))) return null
  for (const [parts, classification, tagSet] of routes) {
    if (parts.every((part, index) => !part.startsWith(":") ? part === segments[index]
      : part === ":ref" || part === ":actionType" || part === ":key" || UUID.test(segments[index]))) {
      return { classification, invalidationTags: tagSets[tagSet] }
    }
  }
  return null
}

/** A presentation choice only; canonical human controls still authorize the action. */
export function isHumanOnlyPlannerAction(actionType: string): boolean {
  return humanOnlyPlannerActions.has(actionType)
}
