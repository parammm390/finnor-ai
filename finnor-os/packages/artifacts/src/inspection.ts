import { ensure, type SemanticIR, type SemanticNode } from "@finnor/ooxml";
import { rangeAddresses } from "@finnor/spreadsheet-ir";

export const ARTIFACT_WINDOW_SIZE = 24;
type InspectionNode = Pick<SemanticNode, "id" | "kind" | "part" | "hash" | "data">;
type Section = { id: string; title: string; kind: "anchors" | "worksheet" | "slide" | "document" | "pdf"; total: number };
type InspectionIdentity = { documentId: string; versionId: string; semanticHash: string };
type SectionIndex = { descriptor: Section; nodes: InspectionNode[]; addresses?: Map<string, InspectionNode[]> };

function inspectionNode(node: SemanticNode): InspectionNode {
  const d = node.data;
  const data: InspectionNode["data"] = {
    sheetId: d.sheetId, sheet: d.sheet, address: d.address, value: d.value, formula: d.formula,
    cached: d.cached, calculation: d.calculation, name: d.name, text: d.text, editable: d.editable,
    style: d.style, page: d.page, status: d.status,
  };
  return { id: node.id, kind: node.kind, part: node.part, hash: node.hash, data };
}

/** Original IDs and hashes are copied from the immutable version's IR. Sections
 * refer to those nodes, so pagination never invents new coordinates or hashes. */
export function prepareArtifactInspection(documentId: string, versionId: string, ir: SemanticIR) {
  const identity: InspectionIdentity = { documentId, versionId, semanticHash: ir.semanticHash };
  const indexes = new Map<string, SectionIndex>();
  function section(id: string, title: string, kind: Section["kind"]) {
    const entry: SectionIndex = { descriptor: { id, title, kind, total: 0 }, nodes: [] };
    if (kind === "worksheet") entry.addresses = new Map();
    indexes.set(id, entry);
    return entry;
  }
  const anchors = section("anchors", "Semantic anchors", "anchors");
  const document = ir.kind === "docx" ? section("document", "Document structure", "document") : null;
  const pdf = ir.kind === "pdf" ? section("pdf", "PDF pages", "pdf") : null;
  for (const node of ir.nodes) {
    if (node.kind === "worksheet") section(node.id, String(node.data.name ?? node.id), "worksheet");
    if (node.kind === "slide") section(node.id, `Slide ${indexes.size}`, "slide");
  }
  let encodedBytes = 2;
  for (const item of ir.nodes) {
    const node = inspectionNode(item);
    encodedBytes += (anchors.nodes.length ? 1 : 0) + Buffer.byteLength(JSON.stringify(node));
    anchors.nodes.push(node);
    if (node.kind === "cell") {
      const sheet = indexes.get(`sheet:${node.data.sheetId}`);
      const address = String(node.data.address);
      if (sheet?.addresses) {
        sheet.nodes.push(node);
        const matches = sheet.addresses.get(address);
        if (matches) matches.push(node);
        else sheet.addresses.set(address, [node]);
      }
    } else if (node.kind === "paragraph" && typeof node.data.text === "string") {
      document?.nodes.push(node);
    } else if (node.kind === "page") {
      pdf?.nodes.push(node);
    } else if (node.id.startsWith("shape:")) {
      const slide = node.id.slice("shape:".length).split(":", 1)[0];
      indexes.get(`slide:${slide}`)?.nodes.push(node);
    }
  }
  for (const index of indexes.values()) index.descriptor.total = index.nodes.length;
  const sections = Array.from(indexes.values(), index => index.descriptor);
  return {
    identity, sections, indexes,
    initialSection: sections.find(s => s.id !== anchors.descriptor.id)?.id ?? anchors.descriptor.id,
    // Charge the serialized records plus headroom for objects, maps and string storage.
    weight: encodedBytes * 2 + anchors.nodes.length * 768,
  };
}

export type ArtifactInspection = ReturnType<typeof prepareArtifactInspection>;

export function artifactInspectionWindow(index: ArtifactInspection, section: string, range: string, offset: number) {
  const entry = index.indexes.get(section);
  ensure(entry, "INVALID_INSPECTION_SECTION");
  ensure(!range || entry.addresses, "INVALID_INSPECTION_RANGE");
  ensure(Number.isSafeInteger(offset) && offset >= 0 && offset % ARTIFACT_WINDOW_SIZE === 0, "INVALID_PAGINATION");
  const nodes = range
    ? rangeAddresses(range, 5_000).flatMap(address => entry.addresses!.get(address) ?? [])
    : entry.nodes;
  ensure(offset === 0 || offset < nodes.length, "INVALID_PAGINATION");
  return {
    ...index.identity, section, range, offset, total: nodes.length,
    nodes: nodes.slice(offset, offset + ARTIFACT_WINDOW_SIZE),
  };
}

export function locateArtifactAnchor(index: ArtifactInspection, id: string, hash: string) {
  const sections = index.sections.filter(item => item.kind !== "anchors");
  sections.push(index.sections.find(item => item.kind === "anchors")!);
  for (const section of sections) {
    const ordinal = index.indexes.get(section.id)!.nodes.findIndex(node => node.id === id && node.hash === hash);
    if (ordinal >= 0) return { ...index.identity, anchorId: id, anchorHash: hash, section: section.id, ordinal };
  }
  return null;
}
