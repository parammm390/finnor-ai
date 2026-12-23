import Link from "next/link"
import { useState } from "react"
import { z } from "zod"
import { workbookRecalculationReplySchema } from "../../../../finnor-os/packages/shared-types/src/workbook-recalculation"
import { RecordedFields } from "../controls/StructuredFields"

const WorkbookRecalculationReply = workbookRecalculationReplySchema(z)
const Request = z.object({ versionId: z.string().uuid(), ranges: z.array(z.object({ worksheetId: z.string(), address: z.string() })).min(1).max(100) })
const Metadata = z.object({ documentId: z.string().uuid(), version: z.object({ id: z.string().uuid(), parent_version_id: z.string().uuid(), origin: z.literal("readback") }), semantic: z.object({ calculationStatus: z.string() }) })
export type CalculationReceipt = z.infer<typeof WorkbookRecalculationReply>

export async function readCalculationReceipt(documentId: string, sourceVersion: string, body: Record<string, unknown>, wire: unknown, loadVersion: (version: string) => Promise<unknown>): Promise<CalculationReceipt> {
  const request = Request.parse(body)
  const r = WorkbookRecalculationReply.parse(wire)
  if (request.versionId !== sourceVersion) throw new Error("The reviewed source version changed.")
  if (r.status === "stale") {
    if (r.versionId !== sourceVersion) throw new Error("The calculation response names a different source version.")
    return r
  }
  const unavailable = r.status === "verified" && r.outputSource === "stored_readback" && r.outputStatus === "unavailable"
  if (!unavailable && (r.outputs.length !== request.ranges.length || !r.outputs.every((o, i) =>
    o.address === request.ranges[i].address && o.worksheetId === request.ranges[i].worksheetId)))
    throw new Error("The returned ranges do not match the reviewed request.")
  if (r.status === "ranges_verified" || (r.status === "verified" && r.outputSource !== undefined && !unavailable)) {
    for (const output of r.outputs) {
      const v = output.value
      if (typeof v.address !== "string" || !v.address || !Array.isArray(v.values) || !Array.isArray(v.valueTypes) ||
          !v.values.length || v.values.length !== v.valueTypes.length || !v.values.every((row, index) => Array.isArray(row) && row.length > 0 &&
            Array.isArray((v.valueTypes as unknown[])[index]) && row.length === ((v.valueTypes as unknown[][])[index]).length))
        throw new Error("The requested range values and their recorded types could not be confirmed.")
    }
  }
  if (r.status === "ranges_verified") {
    if (r.sourceVersionId !== sourceVersion || r.coveredFormulas >= r.formulaCount) throw new Error("Partial verification does not match the requested source and coverage.")
    return r // This response reports no new saved version.
  }
  const meta = Metadata.parse(await loadVersion(r.versionId))
  if (meta.documentId !== documentId || meta.version.id !== r.versionId || meta.version.parent_version_id !== sourceVersion || meta.semantic.calculationStatus !== "verified")
    throw new Error("The exact saved workbook version could not be independently verified.")
  return r
}

export function CalculationReceiptView({ receipt: r, documentId }: { receipt: CalculationReceipt; documentId: string }) {
  const [showOutputs, setShowOutputs] = useState(false)
  const historical = r.status === "verified" && r.outputSource === "stored_readback"
  const legacy = r.status === "verified" && r.outputSource === undefined
  const title = r.status === "stale" ? "Workbook recalculation not verified" : r.status === "ranges_verified" ? "Requested ranges verified; workbook not verified" : historical ? "Previously verified workbook version" : legacy ? "Earlier service marked this version verified" : "Saved workbook version verified"
  return <><strong>{title}</strong>
    {r.status === "stale" ? <p>No new verified version is reported. Source version: <code>{r.versionId}</code>. Reason: <code>{r.reason}</code>.</p> :
      r.status === "ranges_verified" ? <p>{r.coveredFormulas} of {r.formulaCount} formula cells were covered. No new FINNOR workbook version was recorded. Source version: <code>{r.sourceVersionId}</code>.</p> :
      <p>{historical ? "This is the original saved receipt, not a new provider calculation. " : legacy ? "The earlier response does not show whether this version passed the current formula checks. " : ""}This view stays on the version you opened. <Link href={`/centropy?artifactMode=draft&artifactDocumentId=${documentId}&artifactVersionId=${r.versionId}`}>{legacy ? "Open exact saved version" : "Open exact verified version"} <code>{r.versionId}</code></Link>.</p>}
    {historical && r.outputStatus === "unavailable" ? <p>The requested values could not be reconstructed from the saved version. No current provider values were substituted.</p> : null}
    {r.outputs.length ? <details onToggle={e => setShowOutputs(e.currentTarget.open)}><summary>{historical ? "Requested values from the saved workbook" : "Requested range observations"} ({r.outputs.length})</summary>{showOutputs ? r.outputs.map((o,i)=><section key={i}><strong><span className="ct-facts"><span>{o.worksheetId}</span><span>{o.address}</span></span></strong><RecordedFields value={{ values:o.value.values, valueTypes:o.value.valueTypes }} /></section>) : null}</details> : null}
  </>
}
