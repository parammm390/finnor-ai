// Route wiring only: request parsing, registered owner invocation and HTTP serialization.
// Native owner results were recorded separately on actual local DB/HTTP; this test
// does not create sessions, call a provider or assert new authorization coverage.
import { expect, it, vi } from "vitest"
import { z } from "zod"
import fixture from "../../../src/components/centropy/canvas/__fixtures__/observed-calculation.json"
import { workbookRecalculationReplySchema } from "../../packages/shared-types/src/workbook-recalculation"
const { owner } = vi.hoisted(()=>({owner:vi.fn()}))
vi.mock("@finnor/artifacts",()=>({recalculateArtifactWorkbook:owner,ArtifactError:class extends Error {}}))
vi.mock("../../apps/api/lib/auth",()=>({requireContext:async()=>({tenantId:"disposable",userId:"recorded-employee"})}))
vi.mock("../../apps/api/lib/artifacts",async(importOriginal)=>{
  const real=await importOriginal<typeof import("../../apps/api/lib/artifacts")>()
  return {...real,requireReadableArtifact:async()=>undefined}
})
import { POST } from "../../apps/api/app/api/documents/[id]/artifact/[...action]/route"

function expectExactDispatch(calls: readonly (readonly unknown[])[], expected: unknown) {
  expect(calls).toHaveLength(1)
  const [call] = calls
  if (!call) throw new Error("Workbook owner was not called")
  expect(call[1]).toStrictEqual(expected)
}

it("rejects absent, repeated and wrong-version workbook dispatches", () => {
  const payload = { documentId: fixture.documentId, versionId: fixture.source, ranges: [{ worksheetId: "Summary", address: "D5" }] }
  const call = [{}, payload]
  expectExactDispatch([call], payload)
  for (const calls of [[], [call, call], [[{}, { ...payload, versionId: fixture.legacy.source }]], [[{}, { ...payload, ranges: [] }]]]) {
    expect(() => expectExactDispatch(calls, payload)).toThrow()
  }
})

for (const name of ["stale","partial","fresh","historical","legacy"] as const) {
  it("keeps the exact "+name+" owner result intact through POST /documents/:id/artifact/recalculate",async()=>{
    const isLegacy=name==="legacy", wire=isLegacy?fixture.legacy.response:fixture[name]
    const documentId=isLegacy?fixture.legacy.documentId:fixture.documentId, versionId=isLegacy?fixture.legacy.source:fixture.source
    const declared=wire.outputs.length?wire.outputs:fixture.partial.outputs
    const ranges=declared.map(({worksheetId,address})=>({worksheetId,address}))
    owner.mockReset();owner.mockResolvedValueOnce(wire)
    const response=await POST(new Request("http://localhost/api/documents/"+documentId+"/artifact/recalculate",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({versionId,ranges})}),{params:Promise.resolve({id:documentId,action:["recalculate"]})})
    expect(owner).toHaveBeenCalledOnce();expectExactDispatch(owner.mock.calls, {documentId,versionId,ranges})
    expect(response.status).toBe(200);expect(response.headers.get("cache-control")).toBe("private, no-store")
    const received=await response.json();expect(received).toEqual(wire);expect(workbookRecalculationReplySchema(z).parse(received)).toEqual(wire)
  })
}
