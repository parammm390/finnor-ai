import { describe, expect, it } from "vitest"
import { resolveBrowserRouteDecision } from "@/lib/centropy/browser-route-decisions"
import { capabilityForId, resolveProductRoute } from "@/lib/centropy/capability-manifest"
import areas from "@/lib/centropy/owner-forms.generated.json"
import { inputProblem } from "./owner-input"
import { readOriginal } from "./original-record"
import type { FieldSchema } from "./StructuredFields"
import type { HumanForm } from "./CanonicalRecordForm"

type Task = HumanForm & { sealed: boolean }
const forms = (areas as unknown as { forms: Task[] }[]).flatMap(area => area.forms)
const id = "3c183349-96ac-4a8f-8b56-33f89533bd23"

describe("Owner records", () => {
  it("uses the same read/change classification as the product proxy for every task", () => {
    expect(new Set(forms.map(task => task.id)).size).toBe(forms.length)
    for (const task of forms) {
      const route = resolveBrowserRouteDecision("POST", task.routePattern.replace(":id", id).split("/"))
      expect(route, task.title).not.toBeNull()
      expect(route?.classification === "READ", task.title).toBe(task.readOnly)
      if (task.sealed) expect(task.readOnly).toBe(false)
    }
  })

  it("keeps charge booking, broker assessments and disposable-only reads off the product proxy", () => {
    for (const path of ["obligations/check-budget", "obligations/check-dispatch",
      "company-brain/institution-link-read", "company-brain/coalition-read"]) {
      expect(resolveProductRoute("POST", path.split("/")), path).toBeNull()
      expect(resolveBrowserRouteDecision("POST", path.split("/")), path).toBeNull()
    }
    expect(capabilityForId("http.post.obligations.check-budget")).toMatchObject({ classification: "MUTATION", systemOnly: true })
    expect(resolveBrowserRouteDecision("POST", ["obligations", "budget-status"])?.classification).toBe("READ")
  })

  it("requires the actual operation in the interface catalogue and permits explicit null values", () => {
    const task = forms.find(task => task.routePattern === "company-brain/interface-catalogue")!
    const context = { root: { entityType: "pe_deal", entityId: id }, workId: id }
    const schema = task.schema as FieldSchema
    expect(inputProblem(schema, context)).toMatch(/operation/)
    expect(inputProblem(schema, { ...context, operation: {
      meaning: "set-record-field", account: "ledger", entity: "invoice", field: "balance", currency: "USD", unit: "currency",
      priorRevision: '"v1"', value: null, tolerance: "0", operationId: id,
    } })).toBeNull()
  })

  it("blocks empty, incomplete and out-of-range evidence before review", () => {
    const task = forms.find(task => task.routePattern === "allocations/assessment")!
    const schema = task.schema as FieldSchema
    const ref = { owner: "S5", id, version: "v1", contentDigest: "a".repeat(64) }
    const entry = { allocationRef: ref, reason: "Review", humanSeconds: 0, evidenceRefs: [ref] }
    expect(inputProblem(schema, entry)).toBeNull()
    expect(inputProblem(schema, { ...entry, evidenceRefs: [{}] })).toMatch(/evidenceRefs/)
    expect(inputProblem(schema, { ...entry, humanSeconds: 901 })).toMatch(/humanSeconds/)
    expect(inputProblem(schema, { ...entry, reason: "" })).toMatch(/reason/)
  })

  it("does not admit a delivery with empty authorization or let a statement move between Works", async () => {
    const task = forms.find(task => task.routePattern === "obligations/execute-request")!
    expect(inputProblem(task.schema as FieldSchema, { request: {}, authorization: {} })).toBeTruthy()
    const file = (text: string) => new File([text], "record.json")
    const schema = { required: ["workId"], properties: { workId: {} } }
    await expect(readOriginal(file(JSON.stringify({ workId: id })), schema, { workId: "different" })).rejects.toThrow(/scope/)
    await expect(readOriginal(file('{"workId":9007199254740993}'), schema, {})).rejects.toThrow(/exact numbers/)
    await expect(readOriginal(file('{"workId":"a","__proto__":{}}'), schema, {})).rejects.toThrow()
    await expect(readOriginal(file(JSON.stringify({ workId: id })), schema, { workId: id })).resolves.toEqual({ workId: id })
  })
})
