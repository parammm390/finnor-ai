import { semanticHash, type SemanticIR, type SemanticNode } from "@finnor/ooxml";
import { describe, expect, it } from "vitest";
import { composeIcArtifactEdits } from "./ic-artifact-packet";

function node(id: string, kind: string, part: string, path: string, data: SemanticNode["data"]): SemanticNode {
  return { id, kind, part, path, data, hash: semanticHash(data) };
}

function ir(kind: string, nodes: SemanticNode[]): SemanticIR {
  const artifact = { schema: `${kind}.v1`, kind, nodes, warnings: [], opaqueParts: {} };
  return { ...artifact, semanticHash: semanticHash(artifact) };
}

describe("IC edit set composition", () => {
  it("leaves both halves of overlapping, cited, and stale edits out of the exact packet", () => {
    const workbook = ir("xlsx", [1, 2, 3].map((row) => node(`cell:1!A${row}`, "cell", "sheet", `/sheet/A${row}`, { address: `A${row}`, formula: null, value: row })));
    const deck = ir("pptx", [
      node("shape:1:1", "shape", "slide1", "/slide/first", { editable: true, text: "Entry" }),
      node("shape:1:2", "shape", "slide1", "/slide/second", { editable: true, text: "Debt" }),
      node("slide:2", "slide", "slide2", "/slide", { ordinal: 1 }),
      node("shape:2:1", "shape", "slide2", "/slide/first", { editable: true, text: "Cited source" }),
    ]);
    const makeEdit = (id: string, row: number, shape: number, expectedHash = workbook.nodes[row - 1]!.hash) => ({
      id, basis_hash: "same exact basis", author_id: id, active: true,
      edit: {
        id, cells: [{ sheetId: "1", address: `A${row}`, expectedHash, value: 100 + row }],
        sections: [{ anchor: deck.nodes[shape]!.id, expectedHash: deck.nodes[shape]!.hash, text: `Updated ${row}` }],
      },
    });
    const first = makeEdit("first", 1, 0);
    const second = makeEdit("second", 2, 1);
    const result = composeIcArtifactEdits(workbook, deck, [
      first, makeEdit("overlap", 1, 1), makeEdit("cited", 2, 3),
      makeEdit("stale", 3, 1, "stale source"), second,
    ], new Set(), new Set(["slide:2"]));

    expect(result.accepted).toEqual([first.edit, second.edit]);
    expect(result.outcomes).toEqual([
      { id: "first", authorId: "first", status: "included" },
      { id: "overlap", authorId: "overlap", status: "conflict", code: "OVERLAPPING_EDIT_SET" },
      { id: "cited", authorId: "cited", status: "conflict", code: "CITED_ANCHOR_REQUIRES_REVIEW" },
      { id: "stale", authorId: "stale", status: "conflict", code: "STALE_ANCHOR" },
      { id: "second", authorId: "second", status: "included" },
    ]);
  });
});
