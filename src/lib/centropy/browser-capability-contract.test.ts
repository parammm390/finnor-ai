import { describe, expect, it } from "vitest"
import { PRODUCT_CAPABILITIES, resolveProductRoute, type ProductMethod } from "./capability-manifest"
import { isHumanOnlyPlannerAction, resolveBrowserProductRoute } from "./browser-capability-contract"
import { mutationProjectionTags } from "@/components/centropy/lib/business-invalidation"

const uuid = "12345678-1234-4234-8234-123456789abc"
const methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "TRACE"] as ProductMethod[]
const routes = PRODUCT_CAPABILITIES.filter(capability => capability.transport === "http" && capability.routePattern)
const examples = (pattern: string) => pattern.split("/").map(part => part.startsWith(":")
  ? [":ref", ":key", ":actionType"].includes(part) ? "fixture_key-1" : uuid : part)

function compare(method: ProductMethod, segments: string[]) {
  const full = resolveProductRoute(method, segments)
  const expected = full ? { classification: full.classification, invalidationTags: full.invalidationTags } : null
  expect(resolveBrowserProductRoute(method, segments), `${method} ${JSON.stringify(segments)}`).toEqual(expected)
  expect(mutationProjectionTags(segments.join("/"), method)).toEqual(!full || full.classification === "READ" ? [] : full.invalidationTags)
}

describe("browser projection of the canonical capability catalogue", () => {
  it("keeps every registered HTTP operation, method and excluded route identical to the full resolver", () => {
    for (const capability of routes) for (const method of methods) compare(method, examples(capability.routePattern!))
  })

  it("preserves UUID, free-key, route-depth and safe-segment rejection at every parameter position", () => {
    const values = [
      "", ".", "..", "a/b", "%2f", "key with spaces", "é", "\u0000", "a".repeat(160), "a".repeat(161),
      uuid.toUpperCase(), "12345678-1234-9234-8234-123456789abc", "12345678-1234-4234-1234-123456789abc", "not-a-uuid",
    ]
    for (const capability of routes) {
      const parts = capability.routePattern!.split("/")
      for (let index = 0; index < parts.length; index++) {
        if (!parts[index].startsWith(":")) continue
        for (const value of values) {
          const segments = examples(capability.routePattern!)
          segments[index] = value
          compare(capability.method!, segments)
        }
      }
    }
    for (const method of methods) for (const segments of [[], ["missing-operation"], Array(9).fill("a"), ["company-brain", "__proto__"], ["me?admin=true"]]) compare(method, segments)
  })

  it("never turns an unknown or excluded operation into a reusable READ or an invalidation signal", () => {
    for (const method of methods) for (const path of ["unknown", "company-brain/unknown", "admin/private-read", "works/not-a-uuid", "company-brain/projection/extra"]) {
      expect(resolveBrowserProductRoute(method, path.split("/"))).toBeNull()
      expect(mutationProjectionTags(path, method)).toEqual([])
    }
  })

  it("keeps all planner human-decision labels and unknown-action behavior identical", () => {
    for (const capability of PRODUCT_CAPABILITIES.filter(item => item.transport === "planner")) {
      expect(isHumanOnlyPlannerAction(capability.capabilityId.slice("planner.".length)), capability.capabilityId).toBe(capability.humanOnly)
    }
    for (const action of ["", "unknown-action", "__proto__", "constructor", "planner.approve_ic"]) expect(isHumanOnlyPlannerAction(action)).toBe(false)
  })
})
