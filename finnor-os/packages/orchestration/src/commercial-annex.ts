import { OfficePackage } from "@finnor/ooxml";
import { parseWorkbook } from "@finnor/spreadsheet-ir";
import { commercialTerms } from "./commercial-choices";

/** A synthetic workbook may propose terms in a single literal cell.
 * The document cannot grant an information release, option, vote or payment.
 * The existing comparison, including the exclusivity hold, remains intact. */
export function conditionalAnnex(bytes: Buffer, unit: string, currency: string, ceiling: string) {
  const book = parseWorkbook(new OfficePackage(bytes));
  const name = "Commercial alternatives TEST v1";
  const sheets = book.sheets.filter(s => s.name === name);
  if (!sheets.length) return null;
  const cells = book.nodes.filter(n => n.kind === "cell" && n.data.sheet === name);
  const cell = cells[0];
  if (sheets.length !== 1 || cells.length !== 1 || !cell || cell.data.address !== "A1" || cell.data.formula !== null
      || !["inlineStr", "s", "str"].includes(String(cell.data.type)) || typeof cell.data.value !== "string"
      || cell.data.value.length > 32_000) return { error: "ambiguous-annex" } as const;
  let value: unknown;
  try { value = JSON.parse(cell.data.value); } catch { return { error: "invalid-annex" } as const; }
  const terms = commercialTerms.safeParse(value);
  // Only the literal, compact representation is supported. Duplicate keys,
  // coerced numbers or other ambiguous encodings require source correction.
  if (JSON.stringify(value) !== cell.data.value || !terms.success || terms.data.fullDelivery || terms.data.unit !== unit || terms.data.currency !== currency
      || BigInt(terms.data.spendingLimit) > BigInt(ceiling)) return { error: "incompatible-annex" } as const;
  return { terms: terms.data, anchor: { sheet: name, address: "A1", id: cell.id, hash: cell.hash } };
}
