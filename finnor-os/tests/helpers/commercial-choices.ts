import type { InquiryScope } from "../../packages/epistemic-runtime/src/commercial-inquiry";
import { initialAcquisitionUsage } from "../../packages/epistemic-runtime/src/state";
import { OfficePackage, writeZip, xmlEscape } from "@finnor/ooxml";
import { sourcingIndicationWorkbook } from "../artifact-corpus/sourcing-indication";

export function commercialFixture(now = Date.parse("2026-09-01T12:00:00.000Z")) {
  const at = (seconds: number) => new Date(now + 1000 * seconds).toISOString();
  const scope: InquiryScope & { rightsRevision: string } = {
    scope: { tenantId: "fixture", principalId: "analyst", decisionId: "review", workId: "original" },
    now, purpose: "sourcing", basis: "v17", rightsRevision: "1",
    budget: { maxActions: 1, maxLatencyMs: 5000, maxCostUnits: 4, maxUserInterruptions: 0, deadline: at(28) },
    usage: initialAcquisitionUsage(),
  };
  const quote = { expiresAt: at(25), availableAt: at(1), feeMinor: "0", disclosureMinor: "0" };
  const terms = {
    unit: "synthetic-target-a", currency: "USD", commitBy: at(10), early: at(30), fixedDue: at(40), late: at(50),
    start: "180", held: "36", floor: "100", dueNow: "0",
    minimumSurplus: "1", lossLimit: "45", spendingLimit: "80", maxInquiryLoss: "4",
    collection: { id: "invoice", amount: "62", irrevocable: true },
    histories: ["0", "1"], reliefAvailable: 0, reliefUnitCost: "1",
    methods: [{ ...quote, kind: "binary", id: "routing" }],
    offers: [
      { kind: "acquisition", id: "whole", delivery: "all", price: "60", displaced: "0", expiresAt: at(25) },
      { kind: "partnership", id: "shared", delivery: "select", price: "44", displaced: "0", expiresAt: at(25),
        flexibility: { reductions: ["5"], premium: "1", allowReceiptCondition: true, reserveRegardless: false } },
    ],
  };
  return { terms, scope, at, quote };
}

/** A literal worksheet on a disposable sourcing fixture, with no grants. */
export function commercialAnnexWorkbook(dueNow = "3", reference = Date.now() + 20_000) {
  const { terms, at, quote } = commercialFixture(reference);
  const book = new OfficePackage(sourcingIndicationWorkbook([]));
  const parts = new Map([...book.parts].map(([name, part]) => [name, part.bytes]));
  const sheet = "xl/worksheets/sheet1.xml";
  const value = xmlEscape(JSON.stringify({ ...terms, dueNow,
    competingUse: { id: "incumbent", net: "10", expiresAt: at(25) },
    offers: [terms.offers[0], { ...terms.offers[1], sellerMinimumNow:"39",
        flexibility:{ ...terms.offers[1]!.flexibility, reductions:["1","2","5","8"] } },
      { id:"licence", kind:"license", delivery:"all", price:"40", displaced:"14", expiresAt:at(25) },
      { id:"pilot", kind:"smaller", delivery:"all", price:"40", displaced:"0", expiresAt:at(25),
        restrictions:["closing-condition"] }],
    methods: [...terms.methods,
      { ...quote, kind:"option", id:"option", feeMinor:"3", exerciseBy:at(15), availableAt:at(13) },
      { ...quote, kind:"detail", id:"roster", disclosureMinor:"5", restrictions:["disclosure-forbidden"] }],
  }));
  parts.set(sheet, Buffer.from(book.text(sheet).replace(/<sheetData>.*<\/sheetData>/,
    `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${value}</t></is></c></row></sheetData>`)));
  return writeZip(parts);
}
