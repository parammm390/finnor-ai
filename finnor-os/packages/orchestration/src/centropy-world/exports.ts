/** Parse only observation tables. No type guessing on money, IDs, dates or
 * instructions. Unknown columns in a ticket are inert. A damaged table must
 * not turn into an empty source or a successfully read prefix. */
const columns = [
  "delegationId", "availableFrom", "availableUntil", "actionType", "amountUsd", "policyAt", "process", "caseId", "route", "requestedAt", "currency", "maxContribution", "operatorId",
  "startedAt", "finishedAt", "occurredAt", "status", "contribution", "competitorId",
  "dueAt", "exceptionAt", "invoiceLineId", "billedAt", "amount", "unit", "quantity",
  "returnId", "returnedAt", "paymentId", "paidAt", "restricted", "tax", "cost",
  "returns", "ownershipBps", "exposure", "eliminated", "closedAt", "net", "cash", "refund",
  "lotId", "grossUnits", "reservedUnits", "blockedUnits", "proceeds", "variableCost", "unitTax", "trialId", "verdict",
  "measuredAt", "availableUnits", "perUnit", "fixedCost", "through", "referenceAt",
  "capability", "method", "integrationMs", "price", "integrationCost", "runningCost",
  "failureCost", "trials", "failures", "rightsUntil", "benchmarkAt", "requiredTrials",
];
const fold = (value: string) => value.toLowerCase().replace(/[ _-]/g, "");
const dictionary = new Map(columns.map(column => [fold(column), column]));

export function isObservationTable(content: string) {
  const line = content.slice(0, 2048).split(/[\n\r]/, 1)[0]!;
  const fields = line.split(/[,\t;]/).map(cell => fold(cell.replace(/^"|"$/g, "")));
  return fields.includes("process") &&
    (fields.includes("lotid") || fields.includes("proceeds") || fields.includes("delegationid") || fields.includes("policyat") || fields.includes("caseid") || fields.includes("availableunits") || fields.includes("capability"));
}

function delimited(text: string): unknown[] | null {
  const delimiter = text.match(/[,\t;]/)?.[0];
  if (!delimiter) return null;
  const records: unknown[] = [];
  let fields: string[] | undefined;
  let cells: string[] = [], value = "", quoted = false, closed = false;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i] ?? "\n";
    if (quoted) {
      if (c !== '"') value += c;
      else if (text[i + 1] === '"') { value += c; i++; }
      else { quoted = false; closed = true; }
    } else if (c === delimiter || c === "\n" || c === "\r") {
      if (c === "\r" && text[i+1] === "\n") i++;
      cells.push(value);
      value = "";
      closed = false;
      if (cells.length > 64) return null;
      if (c === delimiter) continue;
      if (!fields) {
        fields = cells.map(s => dictionary.get(fold(s)) ?? s);
        if (fields.some(s => !s.trim() || s.length > 96) || new Set(fields.map(fold)).size !== fields.length) return null;
      } else {
        if (cells.length !== fields.length || records.length >= 4096) return null;
        records.push(Object.fromEntries(fields.flatMap((key, j) => cells[j] === "" ? [] : [[key, cells[j]]])));
      }
      cells = [];
    } else if (closed) return null;
    else if (c !== '"') value += c;
    else if (value) return null;
    else quoted = true;
  }
  return quoted || !records.length ? null : records;
}

export function observationRows(content: string): unknown[] | null {
  const text = content.replace(/^\uFEFF/, "").replace(/[\r\n]+$/, "");
  if (!/^[\[{]/.test(text.trimStart())) return isObservationTable(text) ? delimited(text) : [];
  try {
    const raw: unknown = JSON.parse(text);
    return Array.isArray(raw) ? raw : [raw];
  } catch {
    try { return text.split(/\r?\n/).map(line => JSON.parse(line) as unknown); }
    catch { return /"(?:process|caseId)"\s*:/.test(text) ? null : []; }
  }
}
