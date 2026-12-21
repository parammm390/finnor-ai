import { publicAnswer } from "./PublicSearch"
import { publicSearchPreview } from "./public-search-intent"
import { expect, it, vi } from "vitest"
import { computeOutput, lastProgram } from "./ComputeDesk"
import { pdfAnswer } from "./ResearchTools"
import { centropyGet } from "../lib/api"
import { readResearch } from "./WebResearchResults"
import { researchSetup } from "./PublicResearchSetup"
import { missingSearchPermission } from "../canvas/investigation-progress"

vi.mock("../lib/api", () => ({ centropyGet: vi.fn() }))

it("restores a saved Modal run without dispatching code and rejects a different receipt", async () => {
  const signal = new AbortController().signal
  const id = "1a0455a2-ea73-47c2-9907-26be50a047d2", kind = "modal_execute"
  const run = { id, kind, request: { kind, code: "print(7)" }, status: "SUCCEEDED", failureCode: null, result: {} }
  const get = vi.mocked(centropyGet)
  get.mockResolvedValueOnce({ runs: [{ id, kind }] }).mockResolvedValueOnce({ run })
  await expect(lastProgram(signal)).resolves.toEqual(run)
  expect(get).toHaveBeenCalledWith("capabilities/runs", { kind, limit: "1" }, signal)
  expect(get).toHaveBeenCalledWith("capabilities/runs/" + id, undefined, signal)
  get.mockResolvedValueOnce({ runs: [{ id, kind }] }).mockResolvedValueOnce({ run: { ...run, id: crypto.randomUUID() } })
  await expect(lastProgram(signal)).rejects.toThrow("Unexpected saved program")
  get.mockResolvedValueOnce({ runs: [] })
  await expect(lastProgram(signal)).resolves.toBeNull()
})

it("renders only exact document-bound PageIndex tags as verified page references", () => {
  const source = { documentId: crypto.randomUUID(), versionId: crypto.randomUUID(), sha256: "b".repeat(64) }
  const schema = "finnor.pageindex-evidence.v1", remoteDocumentId = "doc-1", question = "What revenue?"
  const index = { kind: "pageindex_index", id: crypto.randomUUID(), status: "SUCCEEDED", failureCode: null,
    sources: [source], deadlineAt: new Date().toISOString(), request: { idempotencyKey: "upload" },
    result: { schema, kind: "pageindex_index", remoteDocumentId } } as const
  const citationTag = "<doc=source_1.pdf;page=1>"
  const content = "42 million dollars. " + citationTag + " <doc=another.pdf;page=1>"
  const item = { indexRunId: index.id, source, remoteDocumentId, anchors: [{ source, pageStart: 1, citationTag }],
    research: { choices: [{ message: { content } }] } }
  const chat = { ...index, id: crypto.randomUUID(), kind: "pageindex_retrieve" as const, sources: [source],
    request: { idempotencyKey: "chat", question, indexRunIds: [index.id] },
    result: { schema, kind: "pageindex_retrieve", question, results: [item] } }
  const upload = { ...index, sources: [source] }
  expect(pdfAnswer(upload, chat)).toEqual({ text: "42 million dollars. (page 1) (unverified reference)", pages: [1] })
  expect(pdfAnswer(upload, { ...chat, sources: [{ ...source, versionId: crypto.randomUUID() }] })).toBeNull()

  const named = { ...upload, result: { ...index.result, remoteDocumentName: "source_1.pdf" } }
  const structured = (providerCitation: Record<string, unknown>, body = content) => pdfAnswer(named, {
    ...chat, result: { ...chat.result, results: [{ ...item, anchors: [{ source, pageStart: 1, pageEnd: 1, providerCitation }],
      research: { choices: [{ message: { content: body } }] } }] },
  })
  expect(structured({ document: "source_1.pdf", page: 1 })).toEqual({
    text: "42 million dollars. (page 1) (unverified reference)", pages: [1],
  })
  expect(structured({ doc_id: remoteDocumentId, page_index: 1, block_id: "b" },
    "<doc=doc-1;page=1;block=b> <doc=doc-1;page=1;block=z> <doc=doc-1;page=2>")?.text)
    .toBe("(page 1) (unverified reference) (unverified reference)")
  for (const citation of [{ document: "different.pdf", page: 1 }, { page: 1 },
    { document: "source_1.pdf", doc_id: "other", page: 1 }, { doc_id: remoteDocumentId, page: 2 },
    { document: "source_1.pdf", page: 1, page_index: 2 }]) expect(structured(citation)).toBeNull()
})

it("requires successful execution and confirmed sandbox termination, and decodes UTF-8", () => {
  const program = { stdoutBase64: Buffer.from("✓ 17575").toString("base64"), stderrBase64: "", failure: null, exitCode: 0 }
  const result = { program, schema: "finnor.modal-execution.v1", executionStatus: "PROGRAM_COMPLETED", terminationAcknowledged: true }
  expect(computeOutput(result)).toEqual({ stdout: "✓ 17575", stderr: "", exit: 0, ok: true })
  expect(computeOutput({ ...result, terminationAcknowledged: false })).toBeNull()
  expect(computeOutput({ ...result, program: { ...program, stdoutBase64: "###" } })).toBeNull()
  expect(computeOutput({ ...result, program: { ...program, exitCode: 1 } })?.ok).toBe(false)
  expect(computeOutput({ ...result, executionStatus: "PROGRAM_FAILED" })?.ok).toBe(false)
})

it("only offers search setup when missing grants are the sole reason", () => {
  const obs = { workforceStatus: "unassigned", capability: "search_web", ineligibility: { a: ["CAPABILITY_NOT_GRANTED"] } }
  expect(missingSearchPermission(obs)).toBe(true)
  expect(missingSearchPermission({ ...obs, capability: "computer_task" })).toBe(false)
  expect(missingSearchPermission({ ...obs, ineligibility: { a: ["CAPABILITY_NOT_GRANTED", "POLICY_PROHIBITED"] } })).toBe(false)
  const worker = { key: "existing", profileStatus: "enabled", activeRevision: { capabilityGrants: [{ kind: "action", capability: "submit_condition_evidence" }] } }
  const data = { page: { totalCount: 1, hasMore: false }, workers: [worker] }
  expect(researchSetup({ data, verifierReady: false })).toBe("both")
  expect(researchSetup({ data, verifierReady: true })).toBe("search")
  worker.activeRevision.capabilityGrants[0].capability = "search_web"
  expect(researchSetup({ data, verifierReady: true })).toBe("ready")
  expect(researchSetup({ data, verifierReady: false })).toBe("existing")
  expect(() => researchSetup({ data: { ...data, page: { totalCount: 2, hasMore: true } }, verifierReady: false })).toThrow()
})

it("only presents sourced, finalized public reads for the selected request", () => {
  const citation = { title: "Example domains", url: "https://www.iana.org/help/example-domains", evidenceKind: "WEB", provider: "firecrawl", citationId: "c1" }
  const output = { spokenSummary: "For documentation.", verification: { status: "partial", verified: 1 }, citations: [citation] }
  const receipt = { id: "r", domainActionId: "a", finalizedAt: new Date().toISOString(), failure: null, actualResult: { status: "success", output } }
  const action = { id: "a", status: "completed", actionType: "search_web", planNodeId: null, planRevisionId: null, groundedPayload: {}, predictedReceipt: {}, createdAt: "" }
  const work = { read: { complete: true, limit: 10, truncatedTables: [] }, actions: [action], receipts: [receipt], inputs: [{ id: "i", contextSnapshot: {} }] }
  expect(readResearch(work)).toEqual([{ ...output, id: "r" }])
  expect(readResearch({ ...work, receipts: [{ ...receipt, domainActionId: "b" }] })).toEqual([])
  expect(readResearch({ ...work, receipts: [{ ...receipt, finalizedAt: null }] })).toEqual([])
  expect(readResearch({ ...work, inputs: [...work.inputs, ...work.inputs] })).toEqual([])
  expect(readResearch({ ...work, read: { ...work.read, complete: false } })).toEqual([])
  citation.url = "javascript:alert(1)"
  expect(readResearch(work)).toEqual([])
})

it("offers an editable preview for explicit web lookups and keeps private or delegated work in chat", () => {
  const question = "Search the web for why IANA reserves example.com."
  expect(publicSearchPreview(question)).toBe(question)
  for (const text of ["Explain mean and median.", "Search the web for our internal claims", "Search online then email the team",
    "Search the web and monitor every day", "Search the web " + "X".repeat(400)]) expect(publicSearchPreview(text)).toBeNull()
})

it("does not display an unsafe link, mismatched source count, or unsupported answer", () => {
  const citation = { title: "IANA", url: "https://www.iana.org/help/example-domains", evidenceKind: "WEB", provider: "parallel", citationId: "1" }
  const data = { schema: "finnor.public-search.v1", spokenSummary: "For documentation.", verification: { verified: 1, status: "partial" }, citations: [citation] }
  expect(publicAnswer(data)).toEqual(data)
  expect(publicAnswer({ ...data, citations: [] })).toBeNull()
  expect(publicAnswer({ ...data, citations: [], verification: { status: "unavailable", verified: 0 } })?.spokenSummary).not.toContain("For documentation")
  for (const url of ["file:///Users/test", "https://user@www.iana.org/", "javascript:void(0)", "bad url"])
    expect(publicAnswer({ ...data, citations: [{ ...citation, url }] })).toBeNull()
})
