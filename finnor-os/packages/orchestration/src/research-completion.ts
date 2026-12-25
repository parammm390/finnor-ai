import { normalizeWebUrl } from "@finnor/tools/firecrawl";
import { withTenant } from "@finnor/db";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { safeReadFallbackForInstruction } from "./read-routing";

const normalized = (value: string) => value.trim().replace(/\s+/g, " ");

// Only a single explicit public read can close on a web receipt. A research
// subtask cannot stand in for a deliverable, an ongoing watch or a side effect.
export function standaloneWebResearch(instruction: string) {
  const text = normalized(instruction);
  return /^(?:please )?(?:(?:can|could|would) you )?(?:search (?:the )?web|search online|research\b|look up\b|find (?:public |online )?sources\b)/i.test(text)
    && !/\b(?:also|then|afterwards|calculate|compute|model|draft|write|produce|prepare|build|generate|file|report to|share|post|deliver|save|export|upload|publish|schedule|monitor|watch|track|notify|alert|check every|daily|weekly|monthly|every|browser|computer|delegate|handoff|follow up|spreadsheet|workbook|presentation|memo|deck|internal|our|crm|erp|inbox|calendar|until|recurring|purchase|buy|book|cancel|sign|trigger|forward|transfer|download|edit)\b/i.test(text)
    && safeReadFallbackForInstruction(text, ["search_web"]) !== null;
}

const receipt = z.object({
  status: z.literal("success"),
  output: z.object({
    spokenSummary: z.string().trim().min(1),
    verification: z.object({ status: z.enum(["verified", "partial"]), verified: z.number().int().positive() }),
    citations: z.array(z.object({
      citationId: z.string().trim().min(1),
      title: z.string().trim().min(1),
      provider: z.enum(["firecrawl", "parallel", "exa"]),
      evidenceKind: z.literal("WEB"),
      url: z.string().url(),
    })).min(1).max(10),
  }),
});

export function verifiedWebReceipt(value: unknown) {
  const result = receipt.safeParse(value);
  if (!result.success) return false;
  const { citations, verification } = result.data.output;
  if (verification.verified !== citations.length) return false;
  // Recheck persisted results as well as newly produced ones. A duplicated
  // source or a reused citation ID is not evidence for an additional page.
  try {
    return new Set(citations.map(row => row.citationId)).size === citations.length &&
      new Set(citations.map(row => normalizeWebUrl(row.url).href)).size === citations.length;
  } catch { return false; }
}

export async function checkWebResearch(params: {
  tenantId: string; workId: string; loopId: string; planRevisionId?: string; statement: string;
}) {
  const missing = { satisfied: false, basis: "No finalized, source-backed answer matches the current public question.", evidenceRefs: [] };
  if (!params.planRevisionId || !standaloneWebResearch(params.statement)) return missing;
  const question = normalized(params.statement);
  return withTenant(params.tenantId, async db => {
    const result = await db.execute(sql`SELECT a.id, r.id AS receipt_id, r.actual_result, a.payload->>'query' AS query, i.instruction_text
      FROM finnor_os.work_plan_revisions p
      JOIN finnor_os.work_objective_loops l ON l.tenant_id=p.tenant_id AND l.work_id=p.work_id AND l.id=p.objective_loop_id
      JOIN finnor_os.work_inputs i ON i.tenant_id=p.tenant_id AND i.work_id=p.work_id AND i.id=p.work_input_id
      JOIN finnor_os.work_objective_steps s ON s.tenant_id=p.tenant_id AND s.work_id=p.work_id AND s.plan_revision_id=p.id
        AND s.objective_loop_id=l.id AND s.objective_revision=l.revision AND s.execution_state='completed'
      JOIN finnor_os.domain_actions a ON a.tenant_id=p.tenant_id AND a.work_id=p.work_id AND a.plan_revision_id=p.id
        AND a.id=s.domain_action_id AND a.objective_step_id=s.id AND a.status='completed' AND a.action_type='search_web'
      JOIN finnor_os.decision_receipts r ON r.tenant_id=p.tenant_id AND r.work_id=p.work_id AND r.domain_action_id=a.id
        AND r.finalized_at IS NOT NULL AND r.failure IS NULL
      WHERE p.tenant_id=${params.tenantId}::uuid AND p.work_id=${params.workId}::uuid AND p.id=${params.planRevisionId}::uuid
        AND p.status='active' AND p.objective_loop_id=${params.loopId}::uuid
        AND i.id=finnor_os.current_work_input_id(p.tenant_id,p.work_id)
      ORDER BY s.step_number DESC, r.finalized_at DESC LIMIT 1`);
    const row = result.rows[0];
    if (!row || typeof row.query !== "string" || typeof row.instruction_text !== "string" ||
        normalized(row.query) !== question || normalized(row.instruction_text) !== question || !verifiedWebReceipt(row.actual_result)) return missing;
    return { satisfied: true, basis: "The current public search returned a finalized answer with verified sources.",
      evidenceRefs: [{ type: "domain_action", id: String(row.id) }, { type: "decision_receipt", id: String(row.receipt_id) }] };
  });
}
