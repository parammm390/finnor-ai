import { z } from "zod"

const Count = z.number().int().nonnegative()
const Identity = z.object({ documentId: z.string().uuid(), versionId: z.string().uuid(), semanticHash: z.string().regex(/^[a-f0-9]{64}$/) })
const NodeSchema = z.object({ id: z.string(), kind: z.string(), hash: z.string(), part: z.string(), data: z.record(z.string(), z.unknown()) })
export const ArtifactWindowSchema = Identity.extend({
  section: z.string(), range: z.string(), total: Count, offset: Count, nodes: z.array(NodeSchema),
})
export const ArtifactPlanSchema = Identity.extend({
  sections: z.array(z.object({ id: z.string(), title: z.string(), kind: z.enum(["anchors", "worksheet", "slide", "document", "pdf"]), total: Count })),
  windowSize: z.literal(24),
  first: ArtifactWindowSchema,
})
export const ArtifactLocationSchema = Identity.extend({ anchorId: z.string(), anchorHash: z.string(), section: z.string(), ordinal: Count })
export type ArtifactInspectionPlan = z.infer<typeof ArtifactPlanSchema>
export type ArtifactNode = z.infer<typeof NodeSchema>
export type ArtifactWindow = z.infer<typeof ArtifactWindowSchema>

export function sameArtifactIdentity(plan: z.infer<typeof Identity>, window: z.infer<typeof Identity>) {
  return plan.documentId === window.documentId && plan.versionId === window.versionId && plan.semanticHash === window.semanticHash
}

export function validArtifactWindow(plan: ArtifactInspectionPlan, window: ArtifactWindow) {
  const section = plan.sections.find(section => section.id === window.section)
  return sameArtifactIdentity(plan, window) && section &&
    (window.range ? section.kind === "worksheet" && window.total <= section.total : window.total === section.total) &&
    window.offset % plan.windowSize === 0 && (window.offset === 0 || window.offset < window.total) &&
    window.nodes.length === Math.min(plan.windowSize, window.total - window.offset)
}
