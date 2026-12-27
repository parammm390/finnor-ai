import { writeZip, xmlEscape } from "@finnor/ooxml";

type Edit = {
  cash?: Record<string, string>; offer?: Record<string, string>; duplicate?: boolean;
  hidden?: boolean; formula?: boolean; reversed?: boolean; extra?: boolean;
};

// An analyst's two literal tables. The test supplies no winning offer,
// authorized reduction, proposed payment structure or expected result.
export function quoteWorkbook(commitBy: string, payable: string, edit: Edit = {}) {
  const later = (days: number) => new Date(Date.parse(commitBy) + days * 86_400_000).toISOString();
  const cash = {
    Opportunity: "unit-8", Currency: "USD", "Commit by": commitBy, "Early collection": later(1),
    "Fixed due": later(2), "Late collection": later(3), "Opening cash minor": "180", "Held cash minor": "36",
    "Cash floor minor": "100", "Payable now minor": payable, "Spending limit minor": "50",
    "Upfront limit minor": "50", "Minimum surplus minor": "10", "Loss limit minor": "50",
    "Receipt ID": "invoice-71", "Receipt minor": "62", "Irrevocable receipt": "yes", ...edit.cash,
  };
  const bid = {
    Offer: "lake", Opportunity: cash.Opportunity, Currency: "USD", Structure: "acquisition",
    "Price minor": "44", "Minimum upfront minor": "44", "Deferral fee minor": "0",
    "Allow collection condition": "no", "Reserve deferred": "no", "Displaced minor": "0",
    "Valid until": later(1), Status: "available",
  };
  const flexible = { ...bid, Offer: edit.duplicate ? "LAKE" : "pine", "Price minor": "46",
    "Minimum upfront minor": "30", "Deferral fee minor": "2", "Allow collection condition": "yes", ...edit.offer };
  const records = edit.reversed ? [flexible, bid] : [bid, flexible];
  const grid = [Object.keys(bid), ...records.map(record => Object.values(record))];
  if (edit.extra) for (const row of grid) row.push("unmapped");
  return operationsWorkbook(cash, grid, edit);
}

/** The same literal Field/Value sheet without any example offers. */
export function operationsWorkbook(cash: Record<string, string>, grid: string[][] = [], edit: Edit = {}) {
  const sheet = (rows: string[][]) => {
    const body = rows.map((row, i) => {
      const cells = row.map((v, j) => {
        const a = String.fromCharCode(65 + j) + (i + 1);
        if (rows === grid && edit.formula && a === "E3") return '<c r="E3"><f>40+6</f><v>46</v></c>';
        return /^\d{1,15}$/.test(v) ? '<c r="' + a + '"><v>' + v + '</v></c>'
          : '<c r="' + a + '" t="inlineStr"><is><t>' + xmlEscape(v) + '</t></is></c>';
      }).join("");
      return '<row r="' + (i + 1) + '"' + (rows === grid && edit.hidden && i === 2 ? ' hidden="1"' : '') + '>' + cells + '</row>';
    }).join("");
    return '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + body + '</sheetData></worksheet>';
  };
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const relationships = (pairs: string[][]) => '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + pairs.map(([type,target],i) => '<Relationship Id="rId' + (i+1) + '" Type="' + rel + '/' + type + '" Target="' + target + '"/>').join("") + '</Relationships>';
  const contents = {
    "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + [1,2].map(i => '<Override PartName="/xl/worksheets/sheet' + i + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join("") + '</Types>',
    "_rels/.rels": relationships([["officeDocument","xl/workbook.xml"]]),
    "xl/workbook.xml": '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="' + rel + '"><sheets><sheet name="Operations" sheetId="1" r:id="rId1"/><sheet name="Vendor bids" sheetId="2" r:id="rId2"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": relationships([["worksheet","worksheets/sheet1.xml"],["worksheet","worksheets/sheet2.xml"]]),
    "xl/worksheets/sheet1.xml": sheet([["Field","Value"], ...Object.entries(cash)]),
    "xl/worksheets/sheet2.xml": sheet(grid),
  };
  return writeZip(new Map(Object.entries(contents).map(([name, xml]) => [name, Buffer.from(xml)])));
}
