import { randomUUID } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import type { browserHttpFixture } from "../v2/browser-http-fixture.mts"

type Fixture = Awaited<ReturnType<typeof browserHttpFixture>>
type Shape = { required?: string[]; properties?: Record<string, { const?: string }> }
type Form = { routePattern: string; readOnly: boolean; schema: Shape; sealed: boolean; title: string; id: string }
export async function ownerAreas() {
  const path = resolve(process.cwd(), "../src/lib/centropy/owner-forms.generated.json")
  return JSON.parse(await readFile(path, "utf8")) as { group: string; forms: Form[] }[]
}

// Disposable records only. Never send a valid approval, financial instruction,
// authorization or recipient address when exercising the rejection path.
export async function verifyOperationBoundaries(http: Fixture, output: string, workId: string, dealId: string) {
  const missing = randomUUID()
  const root = { entityType: "pe_deal", entityId: dealId }
  const subject = { type: "pe_deal", owner: "@finnor/private-equity", namespace: "private_equity", id: dealId }
  const ref = { owner: "fixture", id: missing, version: "1", contentDigest: "0".repeat(64) }
  const values: Record<string, unknown> = {
    workId, root, ref, allocationRef: ref, sliceRef: ref, obligationRef: ref, reservationRef: ref, requestRef: ref,
    programIds: [missing], knowledgeCut: new Date().toISOString(), mode: "ordinary_disposable",

    outputKey: "result", operation: { meaning: "set-record-field", account: "fixture", entity: "fixture",
      field: "balance", unit: "currency", currency: "USD", value: "0", tolerance: "0", priorRevision: '"1"', operationId: missing },
  }
  // A direct negative probe for the two broker contracts uses a nonexistent
  // obligation. No approval, grant or resource charge can be constructed.
  const broker = { obligationRef: ref, nonce: missing, memberId: "request-member:" + "0".repeat(64),
    requestRef: { owner: "S6", version: "s6-conditional-json-v1", id: "request-ir:" + ref.contentDigest, contentDigest: ref.contentDigest } }
  const operations: Array<{ route: string; body?: unknown; read: boolean }> = [
    { route: "obligations/check-budget", read: false, body: { ...broker, phase: "EXECUTION", ordinal: 1, units: 1 } },
    { route: "obligations/check-dispatch", read: true, body: broker },
    { route: "company-brain/coalition-read", read: true, body: { protocolId: missing } },
    { route: "company-brain/institution-link-read", read: true, body: { workId, root, requestId: missing } },
    { route: "investment-cases/:id/underwriting", read: true },
    { route: "organization/transformation-programs/continuation", read: true },
    { route: "works/:id/objective", read: true },
    { route: "company-brain/context", read: true, body: { root, selectedObject: subject, workId } },
    { route: "company-brain/object", read: true, body: { root, ref: subject } },
    { route: "company-brain/projection", read: true, body: { root } },
    { route: "semantic-activity", read: true, body: { root, limit: 12 } },
    { route: "company-brain/belief-view", read: true, body: { root } },
    { route: "company-brain/belief-pin", read: true, body: {} },
    { route: "documents/:id/artifact/upload", read: false, body: Buffer.alloc(0) },
    { route: "outcome-packs/underwriting-responsibility", read: false, body: {} },
    { route: "works/:id", read: false, body: {} },
  ]
  for (const task of (await ownerAreas()).flatMap(area => area.forms)) {
    const body = task.readOnly ? Object.fromEntries((task.schema.required ?? []).map(key =>
      [key, task.schema.properties?.[key]?.const ?? values[key] ?? missing])) : {}
    if (task.routePattern === "company-brain/procedure-component") body.ref = { ...ref, owner: "P6" }
    operations.push({ route: task.routePattern, body, read: task.readOnly })
  }
  const report = []
  let pin: unknown
  for (const op of operations) {
    const query = op.route === "organization/transformation-programs/continuation"
      ? { requestId: missing, processId: missing, workId, useKey: missing, obligationId: missing } : undefined
    const path = op.route.replace(":id", op.route.startsWith("works/") ? workId : missing)
    const method = op.body === undefined ? "GET" : "POST"
    const payload = op.route.endsWith("belief-pin") ? pin : op.body
    const unsigned = await http.request(path, payload, "anonymous", http.origin, method)
    const response = query ? await http.readResponse(path, query) : null
    const result = response ? { status: response.status, body: await response.json() }
      : await http.request(path, payload, "actor", http.origin, method)
    if (op.route.endsWith("belief-view")) pin = result.body.pin
    report.push({ method, route: op.route, read: op.read, anonymous: unsigned.status, signed: result.status,
      code: typeof result.body?.code === "string" ? result.body.code : undefined })
  }
  await writeFile(resolve(output, "operation-boundaries.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 })
  if (new Set(report.map(row => row.method + " " + row.route)).size !== 114) throw Error("Owner operation inventory changed")
  const readable = new Set(["works/:id/objective", "company-brain/context", "company-brain/object",
    "company-brain/projection", "semantic-activity", "company-brain/belief-view", "company-brain/belief-pin",
    "allocations/resources", "closing/ports", "company-brain/bilateral-context", "company-brain/capital-formation-list",
    "company-brain/capital-formation-profiles", "company-brain/capital-program-list", "company-brain/institution-sources",
    "company-brain/interface-ports", "company-brain/interface-catalogue", "company-brain/program-ports", "company-brain/primary-context"])
  const faults = report.filter(row => row.anonymous !== 401 || ![200, 400, 403, 404, 409, 422].includes(row.signed) ||
    readable.has(row.route) && row.signed !== 200 ||
    row.route === "company-brain/coalition-read" && row.code !== "Y3_DISPOSABLE_DEVELOPMENT_ONLY" ||
    row.route === "company-brain/institution-link-read" && row.code !== "Z5_ORDINARY_DEVELOPMENT_PROFILE_REQUIRED" ||
    row.route === "organization/transformation-programs/compose-obligation" && row.signed !== 404 ||
    !row.read && row.signed < 400)
  if (faults.length) throw Error("Unexpected authority or route response " + JSON.stringify(faults))
}
