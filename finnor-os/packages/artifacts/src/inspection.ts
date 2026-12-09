import { ensure, type SemanticIR, type SemanticNode } from "@finnor/ooxml";
import { rangeAddresses } from "@finnor/spreadsheet-ir";

export const ARTIFACT_WINDOW_SIZE = 24;
type InspectionNode = Pick<SemanticNode, "id" | "kind" | "part" | "hash" | "data">;
export type InspectionSection = { id: string; title: string; kind: "anchors" | "worksheet" | "slide" | "document" | "pdf"; total: number };
export type InspectionIdentity = { documentId: string; versionId: string; semanticHash: string };
type Section = InspectionSection;
type SectionIndex = { descriptor: Section; nodes: InspectionNode[]; addresses?: Map<string, InspectionNode[]> };

export function inspectionNode(node: SemanticNode): InspectionNode {
  const d = node.data;
  const data: InspectionNode["data"] = {
    sheetId: d.sheetId, sheet: d.sheet, address: d.address, value: d.value, formula: d.formula,
    cached: d.cached, calculation: d.calculation, name: d.name, text: d.text, editable: d.editable,
    style: d.style, page: d.page, status: d.status,
  };
  return { id: node.id, kind: node.kind, part: node.part, hash: node.hash, data };
}

function inspectionSections(ir: SemanticIR): Section[] {
  const sections = new Map<string, Section>();
  const add = (id: string, title: string, kind: Section["kind"]) => sections.set(id, { id, title, kind, total: 0 });
  add("anchors", "Semantic anchors", "anchors");
  if (ir.kind === "docx") add("document", "Document structure", "document");
  if (ir.kind === "pdf") add("pdf", "PDF pages", "pdf");
  for (const node of ir.nodes) {
    if (node.kind === "worksheet") add(node.id, String(node.data.name ?? node.id), "worksheet");
    if (node.kind === "slide") add(node.id, `Slide ${sections.size}`, "slide");
  }
  return [...sections.values()];
}

export function inspectionSectionId(node: SemanticNode, kind: SemanticIR["kind"]): string | undefined {
  if (node.kind === "cell") return `sheet:${node.data.sheetId}`;
  if (node.kind === "paragraph" && typeof node.data.text === "string") return kind === "docx" ? "document" : undefined;
  if (node.kind === "page") return kind === "pdf" ? "pdf" : undefined;
  if (node.id.startsWith("shape:")) return `slide:${node.id.slice("shape:".length).split(":", 1)[0]}`;
  return undefined;
}

export type InspectionDirectory = ReturnType<typeof prepareInspectionDirectory>;

export function prepareInspectionDirectory(ir: SemanticIR, chunkSize: number) {
  const sections = inspectionSections(ir);
  const byId = new Map(sections.map(section => [section.id, section]));
  const chunks: Array<{ ordinal: number; counts: Record<string, number> }> = [];
  for (let ordinal = 0; ordinal < ir.nodes.length; ordinal += chunkSize) {
    const end = Math.min(ir.nodes.length, ordinal + chunkSize);
    const counts: Record<string, number> = Object.create(null);
    counts.anchors = end - ordinal;
    for (let index = ordinal; index < end; index++) {
      const section = inspectionSectionId(ir.nodes[index]!, ir.kind);
      if (section && byId.has(section)) counts[section] = (counts[section] ?? 0) + 1;
    }
    for (const [id, count] of Object.entries(counts)) byId.get(id)!.total += count;
    chunks.push({ ordinal, counts });
  }
  return { sections, initialSection: sections[1]?.id ?? "anchors", chunks };
}

/** Original IDs and hashes are copied from the immutable version's IR. Sections
 * refer to those nodes, so pagination never invents new coordinates or hashes. */
export function prepareArtifactInspection(documentId: string, versionId: string, ir: SemanticIR) {
  const identity: InspectionIdentity = { documentId, versionId, semanticHash: ir.semanticHash };
  const indexes = new Map<string, SectionIndex>();
  const sections = inspectionSections(ir);
  for (const descriptor of sections) indexes.set(descriptor.id, {
    descriptor, nodes: [], ...(descriptor.kind === "worksheet" ? { addresses: new Map() } : {}),
  });
  const anchors = indexes.get("anchors")!;
  let encodedBytes = 2;
  for (const item of ir.nodes) {
    const node = inspectionNode(item);
    encodedBytes += (anchors.nodes.length ? 1 : 0) + Buffer.byteLength(JSON.stringify(node));
    anchors.nodes.push(node);
    const section = indexes.get(inspectionSectionId(item, ir.kind) ?? "");
    section?.nodes.push(node);
    if (!section?.addresses) continue;
    const address = String(node.data.address);
    const matches = section.addresses.get(address);
    if (matches) matches.push(node);
    else section.addresses.set(address, [node]);
  }
  for (const index of indexes.values()) index.descriptor.total = index.nodes.length;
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
