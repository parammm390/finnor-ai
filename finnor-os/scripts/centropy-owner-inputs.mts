// The owner routes predate the consolidated OpenAPI catalogue. Keep their
// codecs on the server. Only the input shapes belong in the browser build.
import { readFileSync, writeFileSync } from "node:fs"
import { z } from "zod"
import { EvidenceRootSchema } from "@finnor/shared-types"
import { AllocationOperationSchemas } from "../packages/epistemic-runtime/src/allocation-contracts"
import { ExperimentRefSchema } from "../packages/epistemic-runtime/src/experiments"
import { RefOperation } from "../packages/private-equity/src/branch-fabric/contracts"
import { CatalogueRequestSchema, IdSchema, InvocationRequestSchema, ProjectionSchema } from "../packages/private-equity/src/interface-synthesis/contracts"
import { ReadSchema } from "../packages/private-equity/src/live-recompilation/contracts"
import { ProgrammeInterfaceRequestSchema } from "../packages/private-equity/src/program-synthesis/interface-contracts"
import { reviewedRebateBasisSchema } from "../packages/private-equity/src/reviewed-rebate-basis"

const uuid = z.string().uuid()
const programme = z.strictObject({ requestId: uuid })
const inputs: Record<string, z.ZodType> = {
  ...Object.fromEntries(Object.entries(AllocationOperationSchemas).map(([key, value]) => ["allocations/" + key, value])),
  "allocations/reserve-reviewed-capacity": reviewedRebateBasisSchema,
  "allocations/reviewed-portfolio": reviewedRebateBasisSchema,
  "branches/read": RefOperation,
  "actions/:id/revert": z.strictObject({ note: z.string().optional() }),
  "company-brain/continuation-read": ReadSchema,
  "company-brain/institution-sources": z.strictObject({ workId: uuid }),
  "company-brain/institution-status": programme,
  "company-brain/institution-witness": programme,
  "company-brain/interface-catalogue": CatalogueRequestSchema,
  "company-brain/interface-invoke": InvocationRequestSchema,
  "company-brain/interface-ports": ProjectionSchema,
  "company-brain/interface-read": IdSchema,
  "company-brain/program-interface-module": ProgrammeInterfaceRequestSchema,
  "company-brain/program-module": z.strictObject({ programId: uuid, moduleId: z.string().min(1).max(100) }),
  "company-brain/program-ports": z.strictObject({ root: EvidenceRootSchema }),
  "policies/r1-read": z.strictObject({ runId: uuid }),
  "policies/r1-record": z.strictObject({ schema: z.literal("finnor.r1.record-read.v1"), runId: uuid, ref: ExperimentRefSchema }),
}
const output = new URL("../../scripts/centropy/owner-inputs.generated.json", import.meta.url)
const serialized = JSON.stringify(Object.fromEntries(Object.entries(inputs).map(([route, codec]) =>
  [route, z.toJSONSchema(codec, { io: "input" })])), null, 2) + "\n"
if (process.argv.includes("--check")) {
  if (readFileSync(output, "utf8") !== serialized) throw new Error("Regenerate the owner request schemas")
} else writeFileSync(output, serialized)
