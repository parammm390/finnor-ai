import type { ComputerTaskInput } from "@finnor/shared-types";
import type { ComputerRunnerDecision } from "./contracts";
import { redactComputerValue } from "./redaction";

type Completion = Extract<ComputerRunnerDecision, { kind: "complete" }>;
const normalize = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
const token = /[\p{L}\p{N}_/-]/u;

// Accept a whole identifier only. A title, another row or a prefix match
// cannot supply missing evidence for this record.
function recordLines(text: string, id: string) {
  if (!id.trim() || /[\r\n]/.test(id)) return [];
  const target = normalize(id);
  return text.split(/[\r\n]+/).filter(line => {
    const value = normalize(line);
    const at = value.indexOf(target);
    return at >= 0 && !token.test(value[at - 1] ?? "") && !token.test(value[at + target.length] ?? "");
  });
}

export function boundedObservation(text: string, identifier?: string): string {
  if (identifier && text.length > 4000) {
    const matches = recordLines(text, identifier);
    if (matches.length) {
      if (matches.length !== 1 || matches[0]!.length > 4000) return "[Ambiguous or oversized record]";
      return String(redactComputerValue(matches[0]));
    }
  }
  return String(redactComputerValue(text));
}

const months = "january february march april may june july august september october november december".split(" ");
function calendarDate(value: string) {
  const iso = /^(\d{4})-(\d\d)-(\d\d)$/.exec(value);
  const named = /^(?:([a-z]+) (\d{1,2})|(\d{1,2}) ([a-z]+))(?:,? (\d{4}))?$/i.exec(value);
  if (!iso && !named) return false;
  const name = (named?.[1] ?? named?.[4])?.toLowerCase();
  const month = iso ? Number(iso[2]) - 1 : months.findIndex(m => m === name || m.slice(0, 3) === name);
  const day = Number(iso?.[3] ?? named?.[2] ?? named?.[3]);
  const year = Number(iso?.[1] ?? named?.[5] ?? 2000);
  return year >= 1000 && month >= 0 && month < 12 && day >= 1 && day <= new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

export function requestsDeliveryDate(task: ComputerTaskInput) {
  return /\beta\b|(?:expected|estimated) delivery|delivery date/i.test([task.task, ...task.successCriteria].join(" "));
}

// Bind the requested field to an adjacent value on a single unambiguous
// record. Do not infer a year, accept a partial date or select among conflicts.
export function deliveryEvidence(text: string, identifier: string) {
  const rows = recordLines(text, identifier);
  if (rows.length !== 1 || rows[0]!.length > 4000) return null;
  const row = rows[0]!.trim().replace(/\s+/g, " ");
  const at = row.toLowerCase().indexOf(normalize(identifier));
  if (!/^(?:(?:supplier |purchase )?(?:order|shipment|record)(?: (?:id|number|no\.?))?\s*[:#-]?\s*)?$/i.test(row.slice(0, at))) return null;
  const rest = row.slice(at + normalize(identifier).length);
  const field = /^[\s.,:|–—]*((?:eta|(?:expected|estimated) delivery(?: date)?|delivery date)(?:\s*[:=|–—-]\s*|\s+)(.+?))\.?$/i.exec(rest);
  if (!field || !calendarDate(field[2]!)) return null;
  return { order: identifier, eta: field[2]!, evidenceText: row };
}

function supported(value: unknown, record: string, depth = 0): boolean {
  if (depth > 6 || value == null) return false;
  if (typeof value === "object") {
    const items = Object.values(value);
    return items.length > 0 && items.length <= 100 && items.every(item => supported(item, record, depth + 1));
  }
  const literal = normalize(String(value));
  return !!literal && record.includes(literal);
}

export function verifiedRead(task: ComputerTaskInput, text: string, claim: Completion) {
  if (task.mode !== "READ_ONLY") return null;
  const id = task.target.identifier;
  const rows = recordLines(text, id);
  const evidence = normalize(claim.evidenceText);
  if (!evidence || evidence.length > 4000 || rows.length !== 1 || rows[0]!.endsWith("…")) return null;
  const row = normalize(rows[0]!);
  if (!row.includes(evidence) || !supported(claim.result, row)) return null;
  if (!requestsDeliveryDate(task)) return { result: claim.result, evidenceText: claim.evidenceText };

  const observed = deliveryEvidence(text, id);
  if (!observed || !evidence.includes(normalize(observed.eta))) return null;
  const { eta, order, answer } = claim.result;
  if (order !== undefined && order !== id) return null;
  if (eta !== undefined ? eta !== observed.eta : typeof answer !== "string" || !normalize(answer).includes(normalize(observed.eta))) return null;
  if (Object.keys(claim.result).some(key => !["eta", "order", "answer"].includes(key))) return null;
  return { result: { order: id, eta: observed.eta }, evidenceText: observed.evidenceText };
}
