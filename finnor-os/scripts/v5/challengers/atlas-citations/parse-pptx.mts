// Read one node from an actual FINNOR package parse. No answer, version or
// expected hash is fed to the parser and it cannot search a second document.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { OfficePackage } from "../../../../packages/ooxml/src/index.ts";
import { parsePresentation } from "../../../../packages/presentation-ir/src/index.ts";

const [file, anchor, ...extra] = process.argv.slice(2);
if (!file || !anchor || extra.length) throw new Error("Usage: parse-pptx.mts <file> <anchor>");
const bytes = readFileSync(file);
const ir = parsePresentation(new OfficePackage(bytes));
const [shape, ...duplicates] = ir.nodes.filter(n => n.kind === "shape" && n.id === anchor);
if (!shape || duplicates.length) throw new Error("Expected exactly one shape at requested anchor");
const slides = ir.slides.filter(s => s.part === shape.part);
if (slides.length !== 1 || !slides[0] || typeof shape.data.text !== "string") throw new Error("Unlocated shape body");
console.log(JSON.stringify({ sha256: createHash("sha256").update(bytes).digest("hex"),
  semanticHash: ir.semanticHash, shapeHash: shape.hash, page: slides[0].ordinal + 1,
  anchor: shape.id, part: shape.part, shapeText: shape.data.text }));
