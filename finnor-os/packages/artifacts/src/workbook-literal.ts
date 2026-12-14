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

type PayableSource = {
  documentId: string; versionId: string; parentVersionId: string | null; digest: string; bytes: Buffer;
};

/** A version pair supplied by the authorized document owner. This narrow
 * fixture contract accepts one explicit, whole-unit amount per version.
 * Neither the value nor the workbook itself authorizes a purchase. */
export async function readPayableAmendment(previous: PayableSource, current: PayableSource,
  scope: { entityId: string; contractId: string; currency: string; deadline: number }) {
  const { entityId, contractId, currency, deadline } = scope;
  ensure(previous.documentId && previous.documentId === current.documentId && previous.versionId &&
    current.versionId && previous.versionId !== current.versionId && current.parentVersionId === previous.versionId &&
    entityId && contractId && /^[A-Z]{3}$/.test(currency) && Number.isSafeInteger(deadline), "PAYABLE_SCOPE_MISMATCH");
  const sheet = "Due now TEST v1";
  async function inspect({bytes, digest, documentId, versionId}: PayableSource) {
    ensure(Date.now() < deadline && sha256(bytes) === digest, "WORKBOOK_PIN_MISMATCH");
    const pkg = await OfficePackage.open(bytes, deadline);
    const ir = parseWorkbook(pkg);
    const candidates = ir.sheets.filter(s => s.name.toLowerCase() === sheet.toLowerCase());
    ensure(candidates.length === 1 && candidates[0]?.name === sheet, "PAYABLE_SHEET_MISMATCH");
    const cells = ir.nodes.filter(n => n.kind === "cell" && n.data.sheet === sheet);
    const literals = new Map<string, string>();
    const xml = descendants(pkg.xml(candidates[0]!.part), "c", NS.sheet);
    ensure(cells.length === 8 && xml.length === 8, "PAYABLE_ROW_MISMATCH");
    for (const c of xml) {
      const address = c.attrs.r;
      const inline = children(c, "is", NS.sheet);
      const text = inline[0] && children(inline[0], "t", NS.sheet);
      ensure(address && /^[AB][1-4]$/.test(address) && !literals.has(address) && c.attrs.t === "inlineStr" &&
        c.children.length === 1 && inline.length === 1 && inline[0]!.children.length === 1 &&
        text?.length === 1 && text[0]!.children.length === 0, "PAYABLE_LITERAL_REQUIRED");
      literals.set(address, textContent(text[0]!));
    }
    const amount = literals.get("B4");
    ensure(amount && /^(0|[1-9][0-9]{0,29})$/.test(amount) &&
      ["entity", "contract", "currency", "due_now"].every((s,i) => literals.get("A" + (i+1)) === s) &&
      [entityId, contractId, currency].every((s,i) => literals.get("B" + (i+1)) === s), "PAYABLE_ROW_MISMATCH");
    const cell = cells.find(n => n.data.address === "B4");
    ensure(cell && cell.data.value === amount && cell.data.formula === null && sha256(bytes) === digest &&
      Date.now() < deadline, "PAYABLE_PIN_MISMATCH");
    return { documentId, versionId, digest, amount, sheet, address: "B4", anchor: cell.id, hash: cell.hash };
  }
  const before = await inspect(previous);
  const after = await inspect(current);
  const delta = String(BigInt(after.amount) - BigInt(before.amount));
  const dependencyDigest = sha256(JSON.stringify([sheet, entityId, contractId, currency, before, after, delta]));
  return { previous: before, current: after, delta, dependencyDigest, executable: false as const };
}
