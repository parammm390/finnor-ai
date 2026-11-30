import { writeZip, xmlEscape } from "@finnor/ooxml";

/** Synthetic sourcing workbook for tests only. It is not the canonical V1
 * verification plan or functional allocation, and it carries no exclusivity terms. */
const labels = [
  "fixture_label", "opportunity_id", "currency", "indicated_enterprise_value_minor", "test_screen_ceiling_minor",
  "signed_loi", "exclusivity_assertion", "response_deadline_at", "processing_minutes",
];

export function sourcingIndicationWorkbook(values: string[]): Buffer {
  const sheetNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const relationshipsNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const relationships = (type: string, target: string) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationshipsNs}/${type}" Target="${target}"/></Relationships>`;
  const literal = (address: string, value: string) => `<c r="${address}" t="inlineStr"><is><t>${xmlEscape(value)}</t></is></c>`;
  const rows = ["TEST_ONLY_SYNTHETIC_SOURCING_FIXTURE", ...values].map((value, i) =>
    `<row r="${i + 1}">${literal(`A${i + 1}`, labels[i]!)}${literal(`B${i + 1}`, value)}</row>`).join("");
  const contents = {
    "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    "_rels/.rels": relationships("officeDocument", "xl/workbook.xml"),
    "xl/workbook.xml": `<workbook xmlns="${sheetNs}" xmlns:r="${relationshipsNs}"><sheets><sheet name="Sourcing Indication TEST v1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": relationships("worksheet", "worksheets/sheet1.xml"),
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="${sheetNs}"><sheetData>${rows}</sheetData></worksheet>`,
  };
  return writeZip(new Map(Object.entries(contents).map(([name, xml]) => [name, Buffer.from(xml)])));
}
