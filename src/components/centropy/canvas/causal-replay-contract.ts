import { z } from "zod"

export const ReplayViewSchema = z.enum(["path", "moments", "gaps"])
const Count = z.number().int().nonnegative()
const Hash = z.string().regex(/^[a-f0-9]{64}$/)
const WindowSchema = z.object({ workId: z.string().uuid(), revision: Hash, total: Count, offset: Count })
const Edge = z.object({
  id: z.string(), from: z.string(), to: z.string(), fromStage: z.string().nullable(), toStage: z.string().nullable(),
  relation: z.string(), certainty: z.enum(["proven", "missing"]), evidenceCount: Count, explanation: z.string(),
})
const Moment = z.object({ at: z.string().datetime(), headline: z.string(), stage: z.string(), nodeCount: Count })
export const ReplayWindowSchema = z.discriminatedUnion("section", [
  WindowSchema.extend({ section: z.literal("path"), items: z.array(Edge) }),
  WindowSchema.extend({ section: z.literal("moments"), items: z.array(Moment) }),
  WindowSchema.extend({ section: z.literal("gaps"), items: z.array(z.string()) }),
])

export const ReplayPlanSchema = z.object({
  plan: z.object({
    work: z.object({ id: z.string().uuid(), status: z.string(), objective: z.string() }),
    revision: Hash,
    windowSize: z.literal(24),
    totals: z.object({ path: Count, moments: Count, gaps: Count }),
    explanation: z.object({ trigger: z.string(), context: z.string(), plan: z.string(), governance: z.string(), execution: z.string(), verification: z.string(), outcome: z.string() }),
    completeness: z.object({ status: z.string(), provenEdges: Count, missingEdges: Count }),
    readOnlyGuarantee: z.object({ method: z.literal("GET"), sideEffectsPossible: z.literal(false), mutationControlsIncluded: z.literal(false) }),
    truncated: z.record(z.string(), z.boolean()),
    asOf: z.string().datetime(),
  }),
  first: ReplayWindowSchema,
})

export type ReplayView = z.infer<typeof ReplayViewSchema>
export type ReplayPlan = z.infer<typeof ReplayPlanSchema>
export type ReplayWindowPage = z.infer<typeof ReplayWindowSchema>
export type ReplayItem = z.infer<typeof Edge> | z.infer<typeof Moment> | string
