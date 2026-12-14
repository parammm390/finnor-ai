import { expect, it, vi } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { z } from "zod"
import { CalculationReceiptView, readCalculationReceipt } from "./CalculationReceiptView"
import fixture from "./__fixtures__/observed-calculation.json"
import document from "../../../../finnor-os/openapi.json"
import { workbookRecalculationReplySchema } from "../../../../finnor-os/packages/shared-types/src/workbook-recalculation"
import type { paths } from "../../../lib/centropy/openapi-types"
import catalogue from "../../../lib/centropy/human-forms.generated.json"

type Reply = paths["/api/documents/{id}/artifact/recalculate"]["post"]["responses"][200]["content"]["application/json"]
const registered = document.paths["/api/documents/{id}/artifact/recalculate"].post
const source = fixture.source, doc = fixture.documentId
const schema = workbookRecalculationReplySchema(z)
const request = (outputs: { worksheetId: string; address: string }[] = fixture.partial.outputs) =>
  ({ versionId: source, ranges: outputs.map(({ worksheetId, address }) => ({ worksheetId, address })) })
const pinned = (id: string) => Promise.resolve({ documentId: doc, version: { id, parent_version_id:source, origin:"readback" }, semantic: { calculationStatus: "verified" } })
const view = async (wire:unknown, load = vi.fn(pinned), req = request()) => {
  const receipt: Reply = await readCalculationReceipt(doc, source, req, wire, load)
  return { markup:renderToStaticMarkup(<CalculationReceiptView documentId={doc} receipt={schema.parse(receipt)} />), load }
}

it("uses the generated product form and the generated HTTP 200 schema", () => {
  const form=catalogue.forms.find(f=>f.routePattern==="documents/:id/artifact/recalculate")
  expect(form?.method).toBe("POST")
  const { $schema: _standaloneDialect, ...embedded } = z.toJSONSchema(schema,{io:"input",target:"draft-07",reused:"inline"})
  expect(registered.responses[200].content["application/json"].schema).toEqual(embedded)
})
it("displays actual one-of-47 output without a fabricated version or metadata read", async () => {
  const {markup,load}=await view(fixture.partial)
  expect(markup).toContain("Requested ranges verified; workbook not verified")
  expect(markup).toContain("1 of 47"); expect(markup).toContain("Requested range observations")
  expect(markup).not.toContain("Open exact verified");expect(load).not.toHaveBeenCalled()
})
it("keeps a genuine stale source separate from a failed submission",async()=>{
  const {markup,load}=await view(fixture.stale)
  expect(markup).toContain("Workbook recalculation not verified");expect(markup).toContain(fixture.stale.reason);expect(load).not.toHaveBeenCalled()
})
for(const [name,wire] of [["fresh",fixture.fresh],["historical",fixture.historical]] as const)
  it("reads the exact "+name+" immutable version without fetching or selecting the latest head", async()=>{
    const {markup,load}=await view(wire,vi.fn(pinned),request(wire.outputs))
    expect(load.mock.calls).toEqual([[wire.versionId]])
    expect(markup).toContain("artifactVersionId="+wire.versionId)
    expect(markup).not.toContain(fixture.independentlyAdvancedVersion)
    expect(markup).toContain(name==="fresh"?"Saved workbook version verified":"Previously verified workbook version")
  })
it("does not replace unavailable historical values with current values or drop the verified link",async()=>{
  const r={status:"verified",versionId:fixture.historical.versionId,outputSource:"stored_readback",outputStatus:"unavailable",outputs:[],reason:"EXCEL_HISTORICAL_RANGE_MAPPING_UNAVAILABLE"}
  const {markup,load}=await view(r)
  expect(load.mock.calls).toEqual([[r.versionId]]);expect(markup).toContain("could not be reconstructed");expect(markup).not.toContain("Requested values from the saved workbook")
})
it("accepts the older globally verified response without claiming a fresh calculation",async()=>{
  const v = fixture.legacy
  const load = vi.fn(async (id:string)=>({documentId:v.documentId,version:{id,parent_version_id:v.source,origin:"readback"},semantic:{calculationStatus:"verified"}}))
  const result = await readCalculationReceipt(v.documentId,v.source,{...request(v.response.outputs),versionId:v.source},v.response,load)
  const markup=renderToStaticMarkup(<CalculationReceiptView documentId={v.documentId} receipt={result} />)
  expect(load.mock.calls).toEqual([[v.response.versionId]]);expect(markup).toContain("Earlier service marked this version verified");expect(markup).toContain("passed the current formula checks")
})
it("withholds mismatched source, ranges, coverage and canonical metadata",async()=>{
  const fail=(w:unknown)=>readCalculationReceipt(doc,source,request(),w,vi.fn(pinned))
  await expect(fail({...fixture.partial,sourceVersionId:fixture.fresh.versionId})).rejects.toThrow()
  await expect(fail({...fixture.partial,outputs:[]})).rejects.toThrow()
  await expect(fail({...fixture.partial,outputs:fixture.partial.outputs.map(o=>({...o,value:{address:o.value.address,values:[["observed"]],valueTypes:[]}}))})).rejects.toThrow()
  await expect(fail({...fixture.partial,coveredFormulas:47})).rejects.toThrow()
  await expect(fail({...fixture.partial,versionId:source})).rejects.toThrow()
  const sibling=fixture.nativeVersions.find(v=>v.id===fixture.independentlyAdvancedVersion)!
  // Real independent later child, same document, wrong parent. Even an otherwise
  // favorable verified/readback fixture state cannot turn it into this operation's child.
  const original=fixture.nativeVersions.find(v=>v.id===fixture.historical.versionId)!
  await expect(readCalculationReceipt(doc,sibling.id,{...request(fixture.historical.outputs),versionId:sibling.id},fixture.historical,()=>Promise.resolve({
    documentId:doc,version:{...original,origin:"readback"},semantic:{calculationStatus:"verified"}}))).rejects.toThrow()
  const alias={...fixture.historical,versionId:sibling.id}
  await expect(readCalculationReceipt(doc,source,request(alias.outputs),alias,()=>Promise.resolve({
    documentId:doc,version:{...sibling,origin:"readback"},semantic:{calculationStatus:"verified"}}))).rejects.toThrow()
  await expect(readCalculationReceipt(doc,source,request(fixture.fresh.outputs),fixture.fresh,()=>Promise.resolve({
    documentId:doc,version:{id:fixture.fresh.versionId,parent_version_id:source,origin:"finnor_edit"},semantic:{calculationStatus:"verified"}}))).rejects.toThrow()
  for (const meta of [{ documentId:fixture.fresh.versionId,version:{id:fixture.fresh.versionId},semantic:{calculationStatus:"verified"}},
    {documentId:doc,version:{id:fixture.independentlyAdvancedVersion},semantic:{calculationStatus:"verified"}},
    {documentId:doc,version:{id:fixture.fresh.versionId},semantic:{calculationStatus:"stale"}}])
    await expect(readCalculationReceipt(doc,source,request(fixture.fresh.outputs),fixture.fresh,()=>Promise.resolve(meta))).rejects.toThrow()
})
