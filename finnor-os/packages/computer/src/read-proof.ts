import type { StructuredPageObservation } from "./contracts";

export const etaLabel = String.raw`(?:ETA|expected delivery(?: date)?|estimated (?:delivery|arrival)(?: date)?|delivery date)`;
const etaRequest = new RegExp("\\b" + etaLabel + "\\b", "i");
const month = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
const date = new RegExp("^(?:\\d{4}-\\d{2}-\\d{2}|" + month + " \\d{1,2}(?:,? \\d{4})?|\\d{1,2} " + month + "(?: \\d{4})?)$", "i");
function validDate(value: string) {
  if (!date.test(value)) return false;
  const iso = /^(\d{4})-(\d\d)-(\d\d)$/.exec(value);
  const words = value.replace(",", "").split(" ");
  const year = Number(iso?.[1] ?? words[2] ?? 2000);
  const m = iso ? Number(iso[2]) : 1 + "jan feb mar apr may jun jul aug sep oct nov dec".split(" ").indexOf(words.find(w => /^[a-z]/i.test(w))!.slice(0, 3).toLowerCase());
  const day = Number(iso?.[3] ?? words.find(w => /^\d{1,2}$/.test(w)));
  return year >= 1000 && m > 0 && m <= 12 && day >= 1 && day <= new Date(Date.UTC(year, m, 0)).getUTCDate();
}

function clean(text: string) { return text.trim().replace(/\s+/g, " "); }
function escape(text: string) { return text.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&"); }

export type InvoiceField = "amount due" | "posted credit" | "payment status";

export function invoiceField(request: string, target: string): InvoiceField | undefined {
  const match = /^(?:what is|find|read|show)(?: the)? (amount due|posted credit|payment status) (?:for|on|of) invoice #?([A-Za-z0-9_.-]+?)[?.]?$/i.exec(clean(request));
  if (!match || match[2] !== target) return undefined;
  const field = match[1]!.toLowerCase();
  return field === "amount due" || field === "posted credit" || field === "payment status" ? field : undefined;
}

function invoiceValue(field: InvoiceField, value: string) {
  if (field === "payment status") return /^(?:unpaid|paid|partially paid|pending|overdue|past due|void|cancelled|refunded|disputed)$/i.test(value);
  return /^(?:(?:USD|GBP|EUR|CAD|AUD|INR) |[$£€₹])(?:0|[1-9]\d{0,11}|[1-9]\d{0,2}(?:,\d{3}){1,3})(?:\.\d{2})?$/.test(value);
}

export function targetRows(text: string, target: string): string[] {
  if (!target.trim()) return [];
  const exact = new RegExp("(?<![\\p{L}\\p{N}_.-])" + escape(target) + "(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])", "u");
  return text.split(/\r?\n/).filter(row => exact.test(row)).map(clean);
}

// Evidence is a single visible record. Never join a page title, two records,
// a stale observation or a cropped partial field to make a proof.
export function verifiedRead(observation: StructuredPageObservation, target: string,
  request: string, evidence: string, result: Record<string, unknown>): Record<string, unknown> | null {
  if (observation.truncated || /…$/.test(observation.text) || !clean(evidence)) return null;
  const rows = targetRows(observation.text, target);
  if (rows.length !== 1 || rows[0]!.length > 1500 || !rows[0]!.includes(clean(evidence))) return null;
  const row = rows[0]!;
  const head = new RegExp("^(?:(?:Order|Record|Invoice|Shipment)\\s*#?\\s+)?"+escape(target)+"(?:[.:,|]?\\s+|\\s*\\|\\s*)");
  if (!head.test(row)) return null;
  const field = row.replace(head, "").replace(/\.$/, "");
  if (/\b(?:amount due|posted credit|payment status)\b/i.test(request)) {
    const name = invoiceField(request, target);
    if (!name || !row.startsWith("Invoice ") || !field.startsWith(name + ": ")) return null;
    const value = field.slice(name.length + 2);
    if (!invoiceValue(name, value) || !clean(evidence).includes(field) || result.answer !== value ||
        Object.keys(result).some(key => key !== "answer")) return null;
    return { target, field: name, answer: value };
  }
  if (etaRequest.test(request)) {
    const value = new RegExp("^" + etaLabel + "\\s*[:|=-]?\\s+(.+)$", "i").exec(field)?.[1];
    if (!value || !validDate(value) || !clean(evidence).includes(value)) return null;
    if (Object.keys(result).some(k => !["order","eta","answer"].includes(k))
      || ("order" in result && result.order !== target)
      || (!("eta" in result) && !("answer" in result))
      || ("eta" in result && result.eta !== value) || ("answer" in result && result.answer !== value)) return null;
    return { order: target, eta: value, answer: value, field: "eta" };
  }
  // Other reads require a literal labelled field named in the request.
  const pair = /^([a-z][a-z ]{0,47})\s*[:|]\s*(.{1,500})$/i.exec(field);
  if (!pair || !new RegExp("\\b"+escape(pair[1]!.trim())+"\\b","i").test(request)
    || !clean(evidence).includes(field) || result.answer !== pair[2]
    || Object.keys(result).some(k => k !== "answer")) return null;
  return { target, field: pair[1]!.trim(), answer: pair[2] };
}
