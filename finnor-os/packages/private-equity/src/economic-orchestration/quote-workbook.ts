import { descendants, NS, semanticHash, type OfficePackage } from "@finnor/ooxml";
import type { WorkbookIR } from "@finnor/spreadsheet-ir";
import { z } from "zod";

const amount = z.string().regex(/^(0|[1-9]\d{0,29})$/);
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const instant = z.iso.datetime().refine(value => /:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value))
  .transform(value => new Date(value).toISOString());
const flag = z.enum(["yes", "no"]).transform(value => value === "yes");
const cashFields = z.object({
  opportunity: identifier, currency: z.string().regex(/^[A-Z]{3}$/),
  "commit by": instant, "early collection": instant, "fixed due": instant, "late collection": instant,
  "opening cash minor": amount, "held cash minor": amount, "cash floor minor": amount,
  "payable now minor": amount, "spending limit minor": amount, "upfront limit minor": amount,
  "minimum surplus minor": amount, "loss limit minor": amount, "receipt id": identifier,
  "receipt minor": amount, "irrevocable receipt": flag,
}).strict();
const offerFields = z.object({
  opportunity: identifier, currency: z.string().regex(/^[A-Z]{3}$/), offer: identifier,
  structure: z.enum(["acquisition", "partnership", "license", "smaller"]),
  "price minor": amount, "minimum upfront minor": amount, "deferral fee minor": amount,
  "allow collection condition": flag, "reserve deferred": flag, "displaced minor": amount,
  "valid until": instant, status: z.enum(["available", "withdrawn"]),
}).strict();

type Cell = { sheet: string; address: string; id: string; hash: string; value: string };
const cite = ({ sheet, address, id, hash }: Cell) => ({ sheet, address, id, hash });
const key = (text: string) => text.trim().toLowerCase().replace(/[_ ]+/g, " ");

// Recognize headers, never a special sheet name or an embedded decision.
// Both sheets are complete, visible rectangles. A hidden or ambiguous row
// must not silently drop a more competitive bid or a liability.
function table(pkg: OfficePackage, book: WorkbookIR, sheet: WorkbookIR["sheets"][number]) {
  const xml = pkg.xml(sheet.part);
  if (sheet.visibility !== "visible" || descendants(xml, "mergeCell", NS.sheet).length
      || descendants(xml, "autoFilter", NS.sheet).length
      || descendants(xml, "sheetFormatPr", NS.sheet).some(n => ["1", "true"].includes(n.attrs.zeroHeight ?? ""))
      || ["row", "col"].some(tag => descendants(xml, tag, NS.sheet).some(n =>
        !["0", "false"].includes(n.attrs.hidden ?? "0") || Number(n.attrs.ht) === 0 || Number(n.attrs.width) === 0))) return null;
  const rows: Cell[][] = [];
  for (const node of book.nodes) {
    if (node.kind !== "cell" || node.data.sheet !== sheet.name) continue;
    const { address, type, formula, value } = node.data;
    if (typeof address !== "string" || !/^[A-L]([1-9]|1[0-8])$/.test(address)
        || formula !== null || !["inlineStr", "str", "s", "n"].includes(String(type))
        || typeof value !== "string" || !value || value.length > 128 || value.trim() !== value
        || (type === "n" && (!/^\d{1,15}$/.test(value) || ![null, "0", "1"].includes(node.data.numberFormatId as string | null)))) return null;
    const row = Number(address.slice(1)) - 1, col = address.charCodeAt(0) - 65;
    const line = rows[row] ??= [];
    if (line[col]) return null;
    // Calculations use the original literal. The artifact service hashes
    // numeric cells with its normal IR scalar (only safe integers above).
    const hash = type === "n" ? semanticHash({ ...node.data, value: Number(value) }) : node.hash;
    line[col] = { sheet: sheet.name, address, id: node.id, hash, value };
  }
  const width = rows[0]?.length;
  if (!width || !Array.from(rows).every(row => row?.length === width && Array.from(row).every(Boolean))) return null;
  const header = rows[0]!.map(cell => key(cell.value));
  if (new Set(header).size !== width) return null;
  return { header, data: rows.slice(1) };
}

export function readQuoteBook(pkg: OfficePackage, book: WorkbookIR) {
  if (book.sheets.length !== 2 || book.warnings.length || book.nodes.length > 1024
      || new Set(book.sheets.map(s => key(s.name))).size !== 2
      || book.sheets.some(s => / TEST v1$/i.test(s.name))) return null;
  const tables = book.sheets.map(sheet => table(pkg, book, sheet));
  const cash = tables.find(t => t?.header.join("|") === "field|value");
  const offers = tables.find(t => t?.header.includes("offer"));
  if (!cash || !offers || !offers.data.length || offers.data.length > 8
      || offers.header.length !== Object.keys(offerFields.shape).length
      || !offers.header.every(name => Object.hasOwn(offerFields.shape, name))) return null;
  const labels = cash.data.map(row => key(row[0]!.value));
  if (new Set(labels).size !== labels.length || !labels.every(name => Object.hasOwn(cashFields.shape, name))) return null;
  const parsed = cashFields.safeParse(Object.fromEntries(cash.data.map((row,i) => [labels[i], row[1]!.value])));
  if (!parsed.success) return null;
  const terms = parsed.data;
  if (!(terms["commit by"] < terms["early collection"] && terms["early collection"] < terms["fixed due"]
      && terms["fixed due"] < terms["late collection"])) return null;
  const ids = new Set<string>();
  const quotes = [];
  for (const row of offers.data) {
    const bid = offerFields.safeParse(Object.fromEntries(row.map((cell,i) => [offers.header[i], cell.value])));
    if (!bid.success) return null;
    const offer = bid.data;
    if (offer.opportunity !== terms.opportunity || offer.currency !== terms.currency || ids.has(key(offer.offer))
        || BigInt(offer["price minor"]) === 0n || BigInt(offer["minimum upfront minor"]) > BigInt(offer["price minor"])) return null;
    ids.add(key(offer.offer));
    quotes.push({ ...offer, priceCell: cite(row[offers.header.indexOf("price minor")]!) });
  }
  return { terms, quotes, payableCell: cite(cash.data[labels.indexOf("payable now minor")]![1]!) };
}

export type QuoteBook = NonNullable<ReturnType<typeof readQuoteBook>>;
