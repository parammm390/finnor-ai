import { describe, expect, it } from "vitest"
import { PRODUCT_CAPABILITIES, resolveProductRoute, type ProductMethod } from "./capability-manifest"
import { isHumanOnlyPlannerAction, resolveBrowserRouteDecision } from "./browser-route-decisions"
import { mutationProjectionTags } from "@/components/centropy/lib/business-invalidation"

import { ProductRouteIndex } from "./route-pattern"

// Independent linear oracle for both compiled catalogues.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SAFE_SEGMENT = /^[a-zA-Z0-9_-]{1,160}$/

function matchesProductRoutePattern(pattern: string, segments: string[]): boolean {
  const parts = pattern.split("/")
  if (parts.length !== segments.length) return false
  return parts.every((part, index) => {
    const segment = segments[index]
    if (!segment || !SAFE_SEGMENT.test(segment)) return false
    if (!part.startsWith(":")) return part === segment
    return part === ":ref" || part === ":actionType" || part === ":key" ? true : UUID.test(segment)
  })
}

const methods: ProductMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"]
const uuid = "aaaa0000-bbbb-4ccc-8ddd-000000000001"

describe("browser catalogue decision projection", () => {
  const witnesses = new Set<string>()
  for (const row of PRODUCT_CAPABILITIES) {
    if (row.transport !== "http" || !row.routePattern) continue
    for (const value of [uuid, "ordinary_ref", "k".repeat(160), "k".repeat(161), "invalid.ref", ""]) {
      witnesses.add(row.routePattern.split("/").map(p => p.startsWith(":") ? value : p).join("/"))
    }
  }

  it.each(methods)("preserves the first full-catalogue decision for %s across all registered paths, including non-product and wrong-method witnesses", method => {
    for (const path of witnesses) {
      const parts = path.split("/")
      const owner = PRODUCT_CAPABILITIES.find(row => row.transport === "http" && row.userProduct &&
        row.method === method && row.routePattern && matchesProductRoutePattern(row.routePattern, parts)) ?? null
      expect(resolveProductRoute(method, parts), `${method} ${path}`).toBe(owner)
      const expected = owner && { classification: owner.classification, invalidationTags: owner.invalidationTags }
      expect(resolveBrowserRouteDecision(method, parts), `${method} ${path}`).toEqual(expected)
    }
  })
  it("preserves registration order for overlapping literal, UUID and reference branches", () => {
    const routes = new ProductRouteIndex<string>()
    routes.add("GET", "test/:id/details", "uuid")
    routes.add("GET", "test/:ref/details", "reference")
    routes.add("GET", "test/ordinary/details", "literal")
    routes.add("GET", "test/:key/details", "duplicate")
    routes.add("GET", "test/ordinary/other", "different suffix")
    expect(routes.resolve("GET", ["test", uuid, "details"])).toBe("uuid")
    expect(routes.resolve("GET", ["test", "ordinary", "details"])).toBe("reference")
    expect(routes.resolve("GET", ["test", "ordinary", "other"])).toBe("different suffix")
    expect(routes.resolve("GET", ["test", "__proto__", "details"])).toBe("reference")
    expect(routes.resolve("POST", ["test", uuid, "details"])).toBeNull()
  })

  it("does not broaden the permitted UUID and reference shapes or turn unknown operations into reads", () => {
    for (const segments of [[], Array(9).fill("x"), ["works", "bad"], ["works", "_"], ["works", uuid + "/more"],
      ["works", "%2F"], ["works", "aaaaaaaa-bbbb-0ccc-8ddd-000000000001"],
      ["works", "aaaaaaaa-bbbb-4ccc-0ddd-000000000001"], ["works", ""], ["works", ".."]]) {
      expect(resolveBrowserRouteDecision("GET", segments)).toBeNull()
    }
    expect(resolveBrowserRouteDecision("GET", ["works", uuid.toUpperCase()])?.classification).toBe("READ")
    expect(resolveBrowserRouteDecision("POST", ["company-brain", "institution-read"])?.classification).toBe("READ")
    expect(resolveBrowserRouteDecision("POST", ["company-brain", "program-submit"])?.classification).toBe("MUTATION")
    expect(resolveBrowserRouteDecision("POST", ["company-brain", "nonexistent-operation"])).toBeNull()
  })
  it("preserves which World action asks the human to open the record instead of preparing an action", () => {
    for (const entry of PRODUCT_CAPABILITIES.filter(c => c.transport === "planner")) {
      expect(isHumanOnlyPlannerAction(entry.capabilityId.slice("planner.".length))).toBe(entry.humanOnly)
    }
    expect(isHumanOnlyPlannerAction("cast_ic_vote")).toBe(true)
    for (const unknown of ["", "CAST_IC_VOTE", "planner.cast_ic_vote", "__proto__", "toString"]) {
      expect(isHumanOnlyPlannerAction(unknown)).toBe(false)
    }
  })
  it("does not share mutable invalidation tag arrays between callers or routes", () => {
    const path = "company-brain/program-submit"
    const canonical = resolveProductRoute("POST", path.split("/"))!.invalidationTags
    expect(canonical.length).toBeGreaterThan(0)
    const received = mutationProjectionTags(path)
    received.length = 0
    expect(mutationProjectionTags(path)).toEqual(canonical)
  })
})
