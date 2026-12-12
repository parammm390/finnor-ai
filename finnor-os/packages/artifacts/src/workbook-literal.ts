import { NS, OfficePackage, children, descendants, ensure, sha256, textContent } from "@finnor/ooxml";
import { parseWorkbook } from "@finnor/spreadsheet-ir";

// Numeric IR is display-compatible with older readers and can round. Reopen
// the exact immutable bytes and require a single, uncalculated literal before
// passing a decimal into any decision. Never silently use a formula cache.
export async function readWorkbookLiteral(bytes: Buffer, pin: {
  digest: string; anchor: string; hash: string; deadline: number;
}) {
  const { digest, anchor, hash, deadline } = pin;
  ensure(Number.isSafeInteger(deadline) && Date.now() < deadline && sha256(bytes) === digest, "WORKBOOK_PIN_MISMATCH");
  const pkg = await OfficePackage.open(bytes, deadline);
  const nodes = parseWorkbook(pkg).nodes.filter(n => n.kind === "cell" && n.id === anchor);
  const node = nodes[0];
  ensure(node && nodes.length === 1 && node.hash === hash && node.data.formula === null, "WORKBOOK_ANCHOR_MISMATCH");
  const cell = descendants(pkg.xml(node.part), "c", NS.sheet).find(c => c.attrs.r === node.data.address);
  ensure(cell && cell.path === node.path, "WORKBOOK_ANCHOR_MISMATCH");
  const value = children(cell, "v", NS.sheet);
  const inline = children(cell, "is", NS.sheet);
  const text = inline[0] && children(inline[0], "t", NS.sheet);
  const raw = node.data.type === "n" && !inline.length ? value[0]?.text
    : node.data.type === "inlineStr" && !value.length && text?.length === 1 && inline[0]?.children.length === 1
      ? textContent(text[0]!) : undefined;
  ensure(raw !== undefined && raw.length <= 256 && /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,3})?$/.test(raw),
    "LITERAL_DECIMAL_REQUIRED");
  ensure(Date.now() < deadline && sha256(bytes) === digest, "WORKBOOK_PIN_MISMATCH");
  return { digest, anchor, hash, raw, sheet: node.data.sheet, address: node.data.address, part: node.part, path: node.path };
}
