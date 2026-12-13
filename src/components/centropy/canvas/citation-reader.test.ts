import { createHash } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { centropyGet } from "../lib/api"
import { readCitation, readComparison } from "./CitationReader"
import type { Citation } from "./decision-review"

vi.mock("../lib/api", () => ({ centropyGet: vi.fn() }))
const get = vi.mocked(centropyGet)
const id = (n: number) => "20000000-0000-4000-8000-" + String(n).padStart(12, "0")
// Sorted keys are literal here so the expected digest is independent of the reader.
function sample(later: boolean, sheet = "Terms") {
  const data = { address: "A1", cached: "0.00", calculation: "cached_stale", formula: later ? "B1+3" : "B1",
    formulaAttributes: { ref: "A1", t: "array" }, sheet, sheetId: "1", value: null }
  const hash = createHash("sha256").update(JSON.stringify(data)).digest("hex")
  return { documentId: id(1), title: "Terms.xlsx", versionId: id(later ? 3 : 2), kind: "xlsx",
    byteSha256: (later ? "b" : "a").repeat(64), semanticHash: "f".repeat(64),
    node: { kind: "cell", part: "xl/worksheets/sheet1.xml", id: "cell:1!A1", hash,
      data: { ...data, formulaAttributes: { t: "array", ref: "A1" } } } }
}
const earlier = sample(false)
const later = sample(true)
const pin: Citation = { documentId: earlier.documentId, documentVersionId: earlier.versionId,
  byteSha256: earlier.byteSha256, historical: true, anchorId: earlier.node.id, anchorHash: earlier.node.hash,
  context: "Recommendation", comparison: { versionId: later.versionId, byteSha256: later.byteSha256 } }

describe("Evidence in the signed review", () => {
  beforeEach(() => { get.mockReset() })
  it("opens only the pinned version, preserving formula text, stale status and exact cached value", async () => {
    const { signal } = new AbortController()
    get.mockResolvedValueOnce(earlier).mockResolvedValueOnce(later)
    const source = await readCitation(pin, signal)
    expect(source.node.data).toEqual(earlier.node.data)
    expect(get).toHaveBeenCalledExactlyOnceWith("documents/" + pin.documentId + "/artifact",
      { versionId: earlier.versionId, view: "citation", anchorId: earlier.node.id }, signal)
    expect((await readComparison(pin, source, signal)).node.data).toEqual(later.node.data)
    expect(get).toHaveBeenLastCalledWith("documents/" + pin.documentId + "/artifact",
      { versionId: later.versionId, view: "citation", anchorId: earlier.node.id }, signal)
  })

  it.each([
    ["other document", { ...later, documentId: id(8) }],
    ["other version", { ...later, versionId: id(8) }],
    ["other bytes", { ...later, byteSha256: "d".repeat(64) }],
    ["renamed sheet", sample(true, "Different sheet")],
    ["other part", { ...later, node: { ...later.node, part: "xl/worksheets/sheet2.xml" } }],
    ["other anchor", { ...later, node: { ...later.node, id: "cell:1!A2" } }],
    ["other formula", { ...later, node: { ...later.node, data: { ...later.node.data, formula: "B1+4" } } }],
  ] as const)("refuses a replacement with %s", async (_, response) => {
    get.mockResolvedValueOnce(response)
    await expect(readComparison(pin, earlier, new AbortController().signal)).rejects.toThrow()
    expect(get).toHaveBeenCalledTimes(1)
  })

  it("does not request a replacement without the exact comparison pin", async () => {
    const { signal } = new AbortController()
    await expect(readComparison({ ...pin, comparison: undefined }, earlier, signal)).rejects.toThrow()
    await expect(readComparison({ ...pin, historical: false }, earlier, signal)).rejects.toThrow()
    expect(get).not.toHaveBeenCalled()
  })

  it("discards a valid response delivered after withdrawal", async () => {
    const request = new AbortController()
    get.mockImplementationOnce(async () => {
      request.abort()
      return earlier
    })
    await expect(readCitation(pin, request.signal)).rejects.toThrow()
  })
})
