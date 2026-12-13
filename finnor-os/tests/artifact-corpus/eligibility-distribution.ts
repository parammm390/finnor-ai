import { OfficePackage, writeZip, xmlEscape } from "@finnor/ooxml";

const labels = [
  "contract_id", "currency", "eligible_units", "minor_units_per_unit", "cap_minor_units",
  "cost_minor_units", "exercise_deadline_at", "processing_minutes",
];

export function eligibilityDistributionWorkbook(values: string[], formulaCell?: number): Buffer {
  return termsWorkbook("Eligibility Distribution v1", labels, values, formulaCell);
}

export function portfolioServiceRebateWorkbook(values: string[]): Buffer {
  return termsWorkbook("Portfolio Service Rebate v1", [
    ...labels, "operating_entity_id", "service_period_start", "service_period_end_exclusive",
  ], values);
}

export function withTermsWorksheet(workbook: Buffer, worksheetWorkbook: Buffer, sheetName: string): Buffer {
  const base = new OfficePackage(workbook);
  const worksheet = new OfficePackage(worksheetWorkbook);
  const parts = new Map([...base.parts].map(([name, part]) => [name, part.bytes]));
  // These synthetic workbooks use consecutive one-based sheet and relationship IDs.
  const index = base.parts.has("xl/worksheets/sheet2.xml") ? 3 : 2;
  if (base.parts.has("xl/worksheets/sheet" + index + ".xml")) throw Error("Worksheet already exists");
  const append = (part: string, closingTag: string, entry: string) =>
    parts.set(part, Buffer.from(base.text(part).replace(closingTag, entry + closingTag)));
  append("[Content_Types].xml", "</Types>",
    `<Override PartName="/xl/worksheets/sheet${index}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);
  append("xl/workbook.xml", "</sheets>", `<sheet name="${xmlEscape(sheetName)}" sheetId="${index}" r:id="rId${index}"/>`);
  append("xl/_rels/workbook.xml.rels", "</Relationships>",
    `<Relationship Id="rId${index}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index}.xml"/>`);
  parts.set(`xl/worksheets/sheet${index}.xml`, worksheet.parts.get("xl/worksheets/sheet1.xml")!.bytes);
  return writeZip(parts);
}

export function termsWorkbook(name: string, fieldLabels: string[], values: string[], formulaCell?: number): Buffer {
  const sheetNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const relationshipsNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const relationships = (type: string, target: string) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationshipsNs}/${type}" Target="${target}"/></Relationships>`;
  const literal = (address: string, value: string) => `<c r="${address}" t="inlineStr"><is><t>${xmlEscape(value)}</t></is></c>`;
  const rows = values.map((value, i) => {
    const row = i + 1;
    const cell = i === formulaCell ? `<c r="B${row}"><f>1+1</f><v>2</v></c>` : literal(`B${row}`, value);
    return `<row r="${row}">${literal(`A${row}`, fieldLabels[i]!)}${cell}</row>`;
  }).join("");
  const contents = {
    "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    "_rels/.rels": relationships("officeDocument", "xl/workbook.xml"),
    "xl/workbook.xml": `<workbook xmlns="${sheetNs}" xmlns:r="${relationshipsNs}"><sheets><sheet name="${name}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": relationships("worksheet", "worksheets/sheet1.xml"),
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="${sheetNs}"><sheetData>${rows}</sheetData></worksheet>`,
  };
  return writeZip(new Map(Object.entries(contents).map(([name, xml]) => [name, Buffer.from(xml)])));
}
