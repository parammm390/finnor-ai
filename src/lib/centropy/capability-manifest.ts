import { matchesProductRoutePattern } from "./route-pattern"
import generated from "./capability-manifest.generated.json"
import type { RegisteredProjectionTag } from "./capability-projection-tags.generated"
import type { PlanningSnapshotCapability } from "../../../finnor-os/packages/planning/src/contracts"

export type { RegisteredProjectionTag }

export type ProductMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
export type ProductClassification = "READ" | "MUTATION" | "CONTROL" | "ADMIN" | "STREAM"

interface ProductCapabilityBase {
  capabilityId: string
  family: string
  owner: string
  method: ProductMethod | null
  routePattern: string | null
  routeDepth: number
  classification: ProductClassification
  kind: "read" | "mutation" | "control" | "wait" | "check"
  userProduct: boolean
  agentProduct: boolean
  modelCallable: boolean
  humanOnly: boolean
  adminOnly: boolean
  systemOnly: boolean
  requiredContext: string[]
  authorityClass: string
  effectClass: string | null
  verificationClass: string
  presentationTargets: string[]
  invalidationTags: RegisteredProjectionTag[]
  timeoutClass: "READ" | "WRITE" | "STREAM" | "RUNTIME"
  tests: string[]
  source: string
}

export type ProductCapability = ProductCapabilityBase & (
  { transport: "http"; planning?: never } |
  { transport: "planner"; planning: PlanningSnapshotCapability }
)

export const PRODUCT_CAPABILITIES: readonly ProductCapability[] = generated.capabilities as ProductCapability[]

/** Explicit generated route catalogue. Unknown paths and methods are denied. */
export function resolveProductRoute(method: ProductMethod, segments: string[]): ProductCapability | null {
  if (segments.length === 0 || segments.length > 8) return null
  return PRODUCT_CAPABILITIES.find((capability) => capability.transport === "http" &&
    capability.userProduct && capability.method === method && capability.routePattern &&
    matchesProductRoutePattern(capability.routePattern, segments)) ?? null
}

export function capabilityForId(capabilityId: string): ProductCapability | null {
  return PRODUCT_CAPABILITIES.find((capability) => capability.capabilityId === capabilityId) ?? null
}
