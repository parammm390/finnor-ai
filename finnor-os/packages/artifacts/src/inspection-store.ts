import { sql, type SQL } from "drizzle-orm";
import { ensure, type SemanticIR, type SemanticNode } from "@finnor/ooxml";
import { rangeAddresses } from "@finnor/spreadsheet-ir";
import {
  ARTIFACT_WINDOW_SIZE, inspectionNode, inspectionSectionId,
  type InspectionDirectory, type InspectionIdentity,
} from "./inspection";
import type { Db } from "@finnor/db";

export function chunkedArtifactInspection(
  db: Db,
  tenantId: string,
  identity: InspectionIdentity,
  kind: SemanticIR["kind"],
  storage: { parserSchema: string; directory: InspectionDirectory },
) {
  const { sections, initialSection, chunks } = storage.directory;
  const sectionById = new Map(sections.map(section => [section.id, section]));
  async function selectChunks(filter: SQL) {
    return (await db.execute<{ start_ordinal: number; nodes: SemanticNode[] }>(sql`
      SELECT start_ordinal,nodes FROM finnor_os.artifact_ir_snapshot_chunks
      WHERE tenant_id=${tenantId}::uuid AND version_id=${identity.versionId}::uuid
        AND parser_schema=${storage.parserSchema} AND ${filter}
      ORDER BY start_ordinal
    `)).rows;
  }

  const belongs = (node: SemanticNode, section: string) =>
    section === "anchors" || inspectionSectionId(node, kind) === section;

  return {
    identity,
    sections,
    initialSection,
    async window(section: string, range: string, offset: number) {
      const descriptor = sectionById.get(section);
      ensure(descriptor, "INVALID_INSPECTION_SECTION");
      ensure(!range || descriptor.kind === "worksheet", "INVALID_INSPECTION_RANGE");
      ensure(Number.isSafeInteger(offset) && offset >= 0 && offset % ARTIFACT_WINDOW_SIZE === 0, "INVALID_PAGINATION");
      let total = descriptor.total;
      let nodes: SemanticNode[] = [];
      if (range) {
        const addresses = rangeAddresses(range, 5_000);
        const ids = addresses.map(address => `cell:${section.slice("sheet:".length)}!${address}`);
        const matches = new Map(ids.map(id => [id, [] as SemanticNode[]]));
        const rows = await selectChunks(sql`node_ids ?| ${sql.param(ids)}::text[]`);
        for (const row of rows) {
          for (const node of row.nodes) {
            if (belongs(node, section)) matches.get(node.id)?.push(node);
          }
        }
        const ordered = ids.flatMap(id => matches.get(id)!);
        total = ordered.length;
        nodes = ordered.slice(offset, offset + ARTIFACT_WINDOW_SIZE);
      } else if (offset < total) {
        const after = Math.min(total, offset + ARTIFACT_WINDOW_SIZE);
        let first = 0;
        const slices = new Map<number, { from: number; until: number }>();
        for (const chunk of chunks) {
          const next = first + (chunk.counts[section] ?? 0);
          if (next > offset && next > first) {
            slices.set(chunk.ordinal, { from: Math.max(0, offset - first), until: Math.min(next, after) - first });
          }
          if (next >= after) break;
          first = next;
        }
        ensure(slices.size, "IR_SNAPSHOT_INCOMPLETE");
        const rows = await selectChunks(sql`start_ordinal = ANY(${sql.param([...slices.keys()])}::integer[])`);
        for (const { start_ordinal, nodes: part } of rows) {
          const slice = slices.get(start_ordinal)!;
          nodes.push(...part.filter(node => belongs(node, section)).slice(slice.from, slice.until));
        }
        ensure(nodes.length === after - offset, "IR_SNAPSHOT_INCOMPLETE");
      }
      ensure(offset === 0 || offset < total, "INVALID_PAGINATION");
      return { ...identity, section, range, offset, total, nodes: nodes.map(inspectionNode) };
    },
    async locate(anchorId: string, anchorHash: string) {
      const candidates = new Map((await selectChunks(sql`node_ids ? ${anchorId}::text`)).map(row => [row.start_ordinal, row.nodes]));
      if (!candidates.size) return null;
      const counts = new Map<string, number>();
      const ranks = new Map(sections.filter(section => section.id !== "anchors").map(({ id }, rank) => [id, rank]));
      let found: (InspectionIdentity & { anchorId: string; anchorHash: string; section: string; ordinal: number }) | null = null;
      let best = Infinity;
      for (const chunk of chunks) {
        const part = candidates.get(chunk.ordinal);
        if (part) {
          for (const [index, node] of part.entries()) {
            if (node.id !== anchorId || node.hash !== anchorHash) continue;
            const specific = inspectionSectionId(node, kind);
            const section = specific && ranks.has(specific) ? specific : "anchors";
            const rank = ranks.get(section) ?? ranks.size;
            if (rank >= best) continue;
            const preceding = part.slice(0, index).filter(candidate => belongs(candidate, section)).length;
            found = { ...identity, anchorId, anchorHash, section, ordinal: (counts.get(section) ?? 0) + preceding };
            best = rank;
          }
        }
        if (best === 0) break;
        for (const [section, count] of Object.entries(chunk.counts)) counts.set(section, (counts.get(section) ?? 0) + count);
      }
      return found;
    },
  };
}
