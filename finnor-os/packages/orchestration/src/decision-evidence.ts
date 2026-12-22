import { redactStructured } from "@finnor/security";
import { redactEconomicReadPayload } from "@finnor/shared-types";

const adverseState = /\b(?:blocked|declined|denied|failed|overdue|breach(?:es|ed)?|exception[s]?|disputed|divergent|mismatch|conflict(?:s|ing)?|contradiction[s]?|unresolved|discrepanc(?:y|ies)|unverified|reconciliation required)\b/i;
const flag = /^(?:is)?(?:blocked|overdue|failed|exception|conflict|mismatch|breach|disputed|unresolved)$/i;
const collection = /^(?:warnings?|blockers?|exceptions?|discrepancies|contradictions?|conflicts?|breaches|violations?|gaps?)$/i;

function priority(key: string, value: unknown): number {
  if (flag.test(key) && (value === true || typeof value === "number" && value > 0)) return 3;
  if (collection.test(key) && Array.isArray(value) && value.length) return 1;
  if (typeof value !== "string" || !value.trim() || /^(?:false|clear|none|ok|0|no |not )/i.test(value)) return 0;
  if (flag.test(key) || collection.test(key)) return 3;
  if (/^(?:status|state|outcome|severity|type|kind|risk|reason|finding|summary|description|note|message)$/i.test(key)) {
    if (adverseState.test(value.replace(/[_-]/g, " "))) return 3;
    if (/^(?:critical|high|urgent|unknown|warning)$/i.test(value)) return 2;
  }
  return 0;
}

/** Selection is for model attention only. Verification always uses canonical evidence.
 * Keep each selected item linked to its source location and never clip a value. */
export function decisionExceptions(input: unknown, budget = 3_600) {
  const candidates: Array<{ rank: number; path: string[]; fields: Record<string, unknown>; order: string }> = [];
  function visit(value: unknown, path: string[]) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, [...path, String(index)]));
      return;
    }
    const entries = Object.entries(value);
    const ranked = entries.map(([key, item]) => ({ key, item, rank: priority(key, item) }));
    const rank = ranked.reduce((best, item) => Math.max(best, item.rank), collection.test(path.at(-2) ?? "") ? 2 : 0);
    if (rank) {
      const fields: Record<string, unknown> = {};
      let remaining = 1_200;
      for (const { key, item } of ranked.sort((a, b) => b.rank - a.rank)) {
        const size = JSON.stringify({ [key]: item }).length;
        if (size > remaining || key === "__proto__") continue;
        fields[key] = item;
        remaining -= size;
      }
      candidates.push({ rank, path, fields, order: JSON.stringify(fields) });
    }
    for (const [key, item] of entries) visit(item, [...path, key]);
  }
  visit(redactStructured(redactEconomicReadPayload(input)), []);
  candidates.sort((a, b) => b.rank - a.rank || (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
  const items: Array<{ path: string[]; fields: Record<string, unknown> }> = [];
  let remaining = budget - 64;
  for (const { path, fields } of candidates) {
    const size = JSON.stringify({ path, fields }).length + 1;
    if (size > remaining) continue;
    items.push({ path, fields });
    remaining -= size;
  }
  return { items, omitted: candidates.length - items.length };
}
