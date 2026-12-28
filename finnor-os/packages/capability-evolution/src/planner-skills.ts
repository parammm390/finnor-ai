import { z } from "zod";
import { digest } from "../../governed-execution/src/canonical";

const hex = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.string().uuid();
const quantity = z.number().int().min(0).max(1_000_000_000);
const index = z.number().int().min(0).max(2);
export const Columns = z.array(z.enum(["from", "after", "through", "before", "percent", "bps", "per_mille"])).length(3)
  .refine(columns => [["from", "after"], ["through", "before"], ["percent", "bps", "per_mille"]]
    .every(group => columns.filter(c => group.includes(c)).length === 1));
export const Terms = z.object({
  schema: z.literal("finnor.volume-terms.v1"), companyId: uuid, columns: Columns,
  rows: z.array(z.tuple([quantity, quantity, quantity])).min(2).max(16),
}).strict();
export const Schedule = z.array(z.object({
  from: quantity, before: quantity, bps: z.number().int().min(0).max(10000),
}).strict()).min(2).max(16);
export type Terms = z.infer<typeof Terms>;
export type Schedule = z.infer<typeof Schedule>;
export const Program = z.object({
  // A straight-line integer projection over the incident's columns. No source code.
  from: z.tuple([index, z.union([z.literal(0), z.literal(1)])]),
  before: z.tuple([index, z.union([z.literal(0), z.literal(1)])]),
  bps: z.tuple([index, z.union([z.literal(1), z.literal(10), z.literal(100)])]),
}).strict();
export const Tool = z.object({
  name: z.literal("canonical_volume_schedule"), version: hex, columns: Columns, program: Program,
  input: z.literal("finnor.volume-terms.v1"), output: z.literal("half-open-integer-volume-bps.v1"),
  requires: z.tuple([z.literal("current_document"), z.literal("isolated_integer_projection")]),
  failure: z.literal("reject_gap_overlap_overflow_or_unit_mismatch"), maxRows: z.literal(16),
  maxWallMs: z.literal(1000), retire: z.literal("disable_planner_activation"),
  tests: z.tuple([z.literal("reconstruct_source"), z.literal("reject_discontinuity")]),
}).strict();
export type Tool = z.infer<typeof Tool>;
const skill = z.object({
  id: z.enum(["bind_subject", "reconcile_terms"]), version: hex,
  purpose: z.string().min(1).max(180),
  inputs: z.array(z.enum(["selected_company:uuid", "title:string", "terms:finnor.volume-terms.v1"])).min(1).max(3),
  prerequisites: z.array(z.enum(["current_scope", "unique_selection", "current_document"])).min(1).max(3),
  allowedActions: z.tuple([z.literal("create_task")]),
  prohibitedEffects: z.tuple([z.literal("dispatch"), z.literal("grant"), z.literal("recognize_profit")]),
  expectedEvidence: z.enum(["same_company_and_title", "lossless_contiguous_schedule"]),
  expiresAt: z.string().datetime(), cost: z.object({ maxWorkerCalls: z.literal(1), maxWallMs: z.literal(1000) }).strict(),
  stop: z.literal("first_proposal_or_unverified_prerequisite"),
}).strict();
export const Catalog = z.object({
  schema: z.literal("finnor.planner-skills.v1"), status: z.literal("QUARANTINED"),
  origin: z.literal("CONTROLLED_INCIDENT_PROPOSER_NO_MODEL"),
  tenantId: uuid, principalId: uuid, authorityRevision: z.number().int().nonnegative(),
  attemptId: uuid, incidentDigest: hex, actionSchemaDigest: hex, vertical: z.enum(["none", "private_equity"]),
  methods: z.array(skill).min(1).max(2), tool: Tool.nullable(),
  artifacts: z.array(z.object({ name: z.literal("SKILL.md"), method: skill.shape.id, markdown: z.string().max(3000) }).strict()).min(1).max(2),
}).strict();
export type Catalog = z.infer<typeof Catalog>;
export type Incident = Pick<Catalog, "tenantId" | "principalId" | "authorityRevision" | "attemptId" | "incidentDigest" | "actionSchemaDigest" | "vertical"> & {
  failure: "MISSING_TASK_SUBJECT" | "UNKNOWN_SCHEDULE_OPERATION" | "NO_MODEL_TASK_BINDING" | "NO_MODEL_SCHEDULE_OPERATION"; columns: Terms["columns"] | null;
};
export const Subject = z.object({ entityType: z.literal("external_organization"), entityId: uuid }).strict();
export const Example = z.object({
  subject: Subject, title: z.string().trim().min(3).max(180), terms: Terms.nullable(),
}).strict();
export type Example = z.infer<typeof Example>;

export function schemaDigest(schema: z.ZodType) {
  return digest(z.toJSONSchema(schema, { io: "input", target: "draft-07", reused: "inline" }));
}

/** Only an affirmative, single task request can produce a title. Never mine
 * memory, quotations, attached text, a model response or a path for intent. */
export function taskIntent(input: string) {
  if (input.length > 320 || /[^\p{L}\p{N} ,.!-]/u.test(input) ||
      /\b(?:not|never|no|avoid|without|except|unless|if|instead|ignore|then|and|or|cancel|stop|don|assign|send|pay|urgent|due|tomorrow|by|before|after)\b/iu.test(input)) return null;
  const task = /^(?:please )?(?:create|open|log|add|raise|set up|record) (?:a |an )?(?:(?:follow[- ]up|review|internal) )?(?:task|to-do|reminder) (?:to |for )?([\p{L}\p{N} ,-]{3,180}?) for (?:this|the selected) (?:company|supplier|business|organization)[.!]?$/iu.exec(input.trim());
  const title = task?.[1]?.trim();
  if (!title || title.length < 3) return null;
  const schedule = /\b(?:tiers?|tiered|bands?|brackets?|volume breaks?)\b/i.test(title);
  if (schedule && !/\b(?:normalize|normalise|convert|reconcile|standardize|standardise)\b/i.test(title)) return null;
  return { title, schedule };
}
