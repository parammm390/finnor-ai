import { isDeepStrictEqual } from "node:util";
import { OfficePackage, NS, children, descendants, xmlEscape, type SemanticIR, type SemanticNode, type XmlNode } from "@finnor/ooxml";
import { columnName, parseA1 } from "@finnor/spreadsheet-ir";

export type RangeObservation = { worksheetId: string; address: string; value: Record<string, unknown> };
type Readback =
  | { status: "divergent"; reason: string }
  | { status: "stale"; reason: string }
  | { status: "ranges_only"; coveredFormulas: number; formulaCount: number }
  | { status: "verified"; coveredFormulas: number; formulaCount: number };

const housekeeping = new Set(["docProps/app.xml", "docProps/core.xml", "xl/calcChain.xml"]);
const progressAttributes = ["calcId", "fullCalcOnLoad", "forceFullCalc", "calcCompleted"];
const isFormula = (n: SemanticNode) => n.kind === "cell" && n.data.formula !== null && n.data.formula !== undefined;

function omit(data: Record<string, unknown>, keys: string[]) {
  return Object.fromEntries(Object.entries(data).filter(([k]) => !keys.includes(k)));
}
function calculation(n: SemanticNode): Record<string, unknown> {
  return (n.data.calculation ?? {}) as Record<string, unknown>;
}
function requiresRebuild(v: Record<string, unknown>) {
  const truth = (x: unknown) => x === "true" || x === "1";
  const falsity = (x: unknown) => x === "false" || x === "0";
  return ["fullCalcOnLoad", "forceFullCalc", "calcCompleted"].some(k => v[k] !== undefined && !truth(v[k]) && !falsity(v[k]))
    || truth(v.fullCalcOnLoad) || truth(v.forceFullCalc) || falsity(v.calcCompleted);
}
function staticMatch(a: SemanticNode, b: SemanticNode) {
  if (a.kind !== b.kind || a.part !== b.part || a.path !== b.path) return false;
  if (a.hash === b.hash) return true;
  if (a.kind === "workbook" && a.id === "workbook") {
    return isDeepStrictEqual(omit(a.data, ["calculation"]), omit(b.data, ["calculation"]))
      && isDeepStrictEqual(omit(calculation(a), progressAttributes), omit(calculation(b), progressAttributes));
  }
  // Result type may change (number -> Error or String); protect EVERY other IR field
  // including formula text/attributes, formatting, dependencies and literal inputs.
  if (!isFormula(a) || !isFormula(b)) return false;
  const resultFields = ["cached", "calculation", "type"];
  return isDeepStrictEqual(omit(a.data, resultFields), omit(b.data, resultFields));
}
function rangeRef(address: unknown) {
  if (typeof address !== "string" || address.length > 512) return null;
  const split = address.lastIndexOf("!");
  let sheet: string | null = split >= 0 ? address.slice(0, split) : null;
  if (sheet !== null) {
    if (sheet.startsWith("'")) {
      if (!/^'(?:[^']|'')*'$/.test(sheet)) return null;
      sheet = sheet.slice(1, -1).replaceAll("''", "'");
    } else if (sheet.includes("'")) return null;
    if (!sheet) return null;
  }
  const [first, last, ...rest] = address.slice(split + 1).split(":");
  if (!first || rest.length) return null;
  try {
    const a = parseA1(first), b = parseA1(last ?? first);
    if (b.row < a.row || b.column < a.column) return null;
    return { sheet, row: a.row, col: a.column, height: b.row - a.row + 1, width: b.column - a.column + 1 };
  } catch { return null; }
}
type Region = NonNullable<ReturnType<typeof rangeRef>>;
function sameArea(a: Region, b: Region) { return a.row === b.row && a.col === b.col && a.width === b.width && a.height === b.height; }

function savedAgrees(node: SemanticNode | undefined, type: unknown, value: unknown) {
  const val = node && (isFormula(node) ? node.data.cached : node.data.value);
  if (type === "Empty") return (!node || (!isFormula(node) && val === null)) && (value === "" || value === null);
  if (!node || val === null || val === undefined || val !== value) return false;
  if (type === "Integer" || type === "Double")
    return node.data.type === "n" && typeof value === "number" && Number.isFinite(value) && (type !== "Integer" || Number.isInteger(value));
  if (type === "Boolean") return node.data.type === "b" && typeof value === "boolean";
  if (type === "Error") return node.data.type === "e" && typeof value === "string" && value.startsWith("#");
  if (type === "String") return ["s","str","inlineStr"].includes(String(node.data.type)) && typeof value === "string";
  // Date serial conversion, unknown types and absent type evidence cannot prove a typed match.
  return false;
}

// WorkbookIR deliberately does not represent every worksheet setting (e.g. print
// orientation). For changed sheet/workbook parts compare the original XML outside
// cache/progress fields, not just a projection. Unknown provider rewrites are
// inconclusive rather than permanent divergence. Do not serialize or rewrite the file.
function maskedXml(pkg: OfficePackage, part: string, workbook: boolean): string | null {
  const raw = pkg.text(part), root = pkg.xml(part);
  const patches: Array<{ start: number; end: number; value: string }> = [];
  function maskedStart(n: XmlNode, ignore: string[]) {
    const attrs = Object.entries(n.attrs).filter(([k]) => !ignore.includes(k)).sort(([a],[b])=>a < b ? -1 : a > b ? 1 : 0);
    return "<"+n.name+attrs.map(([k,v])=>" "+k+'="'+xmlEscape(v)+'"').join("")+(raw.slice(n.start,n.openEnd).endsWith("/>")?"/>":">");
  }
  if (workbook) {
    const items = children(root, "calcPr", NS.sheet);
    if (items.length > 1) return null;
    for (const n of items) {
      const originalBody = n.openEnd === n.closeStart ? "" : raw.slice(n.openEnd,n.closeStart);
      if (Object.keys(n.attrs).every(k=>progressAttributes.includes(k)) && !originalBody)
        patches.push({ start:n.start, end:n.end, value:"" });
      else patches.push({ start:n.start, end:n.openEnd, value:maskedStart(n,progressAttributes) });
    }
  } else {
    if (root.local !== "worksheet" || root.uri !== NS.sheet) return null;
    for (const cell of descendants(root, "c", NS.sheet)) {
      const formulas = children(cell, "f", NS.sheet);
      if (!formulas.length) continue;
      const values = children(cell, "v", NS.sheet);
      if (formulas.length !== 1 || values.length > 1) return null;
      patches.push({ start:cell.start, end:cell.openEnd, value:maskedStart(cell,["t"]) });
      for (const v of values) {
        if (Object.keys(v.attrs).length || v.children.length) return null;
        patches.push({ start:v.start, end:v.end, value:"" });
      }
    }
  }
  let at = 0; const parts:string[] = [];
  for (const p of patches.sort((a,b)=>a.start-b.start)) {
    if (p.start < at) return null;
    parts.push(raw.slice(at,p.start),p.value); at = p.end;
  }
  parts.push(raw.slice(at)); return parts.join("");
}
// Save timestamps are not workbook content. Accept exactly a typed, valid UTC
// instant on the standard OPC core-properties part; compare all bytes outside
// this one leaf. A title, provenance field, duplicate/wrongly typed child or
// other XML change continues to withhold verification.
function coreSaveStamp(pkg: OfficePackage, part: string) {
  const core = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties";
  const terms = "http://purl.org/dc/terms/";
  if (!pkg.relationships("").some(r=>r.resolved===part && r.type===core.replace("/metadata/core-properties","/relationships/metadata/core-properties"))) return null;
  const raw=pkg.text(part), root=pkg.xml(part);
  if (root.local!=="coreProperties" || root.uri!==core) return null;
  const items=children(root,"modified",terms);
  if (!items.length) return {rest:raw,time:null};
  if (items.length!==1) return null;
  const n=items[0]!, attrs=Object.entries(n.attrs);
  if (n.children.length || attrs.length!==1 || raw.slice(n.openEnd,n.closeStart)!==n.text) return null;
  const [k,v]=attrs[0]!;
  const namespaced = (q:string, local:string, uri:string) => {
    const pieces=q.split(":"); return pieces.length===2 && !!pieces[0] && pieces[1]===local && root.attrs["xmlns:"+pieces[0]]===uri;
  };
  if (!namespaced(k,"type","http://www.w3.org/2001/XMLSchema-instance") || !namespaced(v,"W3CDTF",terms)) return null;
  const m=/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(n.text);
  if (!m) return null;
  const stamp=new Date(m[1]+"Z");
  if (!Number.isFinite(stamp.getTime()) || stamp.toISOString().slice(0,19)!==m[1]) return null;
  return {rest:raw.slice(0,n.start)+raw.slice(n.end),time:m[1]+"."+(m[2]??"").padEnd(9,"0")+"Z"};
}
function preservedOutsideCalculation(before:Buffer, after:Buffer, sheets:Set<string>) {
  if (before.equals(after)) return true;
  const original = new OfficePackage(before), saved = new OfficePackage(after);
  if (original.format !== saved.format || original.mainPart !== saved.mainPart) return false;
  for (const name of new Set([...original.parts.keys(),...saved.parts.keys()])) {
    const a=original.parts.get(name), b=saved.parts.get(name);
    if (a?.hash === b?.hash) continue;
    if (!a || !b) return false;
    if (name === "docProps/core.xml") {
      const left=coreSaveStamp(original,name),right=coreSaveStamp(saved,name);
      if (!left || !right?.time || left.rest!==right.rest || (left.time!==null && right.time<left.time)) return false;
      continue;
    }
    if (name === "xl/calcChain.xml") {
      const derived=(p:OfficePackage)=>p.relationships(p.mainPart).some(r=>r.resolved===name && r.type===NS.officeRel+"/calcChain")
          && p.xml(name).local==="calcChain" && p.xml(name).uri===NS.sheet;
      if (!derived(original) || !derived(saved)) return false;
      continue;
    }
    const workbook = name === original.mainPart;
    if (!workbook && !sheets.has(name)) return false;
    const x=maskedXml(original,name,workbook), y=maskedXml(saved,name,workbook);
    if (x === null || y === null || x !== y) return false;
  }
  return true;
}

/**
 * A FullRebuild reply and an allowable semantic diff are not saved-output proof.
 * This compares the two actual product representations. It does not calculate Excel formulas.
 */
export function verifyCalculationReadback(before: SemanticIR, after: SemanticIR, observations: readonly RangeObservation[], bytes: { source: Buffer; saved: Buffer }): Readback {
  const divergent = { status: "divergent", reason: "EXCEL_RECALCULATION_CHANGED_UNEXPECTED_SEMANTICS" } as const;
  const stale = (reason: string) => ({ status: "stale", reason } as const);
  if (before.kind !== after.kind || before.schema !== after.schema || !isDeepStrictEqual(before.warnings, after.warnings)) return divergent;
  for (const key of new Set([...Object.keys(before.opaqueParts), ...Object.keys(after.opaqueParts)])) {
    if (!housekeeping.has(key) && before.opaqueParts[key] !== after.opaqueParts[key]) return divergent;
  }
  const nodes = new Map(after.nodes.map(n => [n.id, n]));
  if (before.nodes.length !== nodes.size || nodes.size !== after.nodes.length || new Set(before.nodes.map(n => n.id)).size !== nodes.size) return divergent;
  const sheets = new Map<string, string>();
  let count = 0, changedCache = false, baseNeedsRebuild = false, savedNeedsRebuild = false;
  for (const a of before.nodes) {
    const b = nodes.get(a.id);
    if (!b || !staticMatch(a, b)) return divergent;
    if (b.kind === "worksheet") {
      if (typeof b.data.name !== "string" || !b.id.startsWith("sheet:") || sheets.has(b.data.name)) return divergent;
      sheets.set(b.data.name, b.id.slice(6));
    }
    if (b.kind === "workbook" && b.id === "workbook") {
      savedNeedsRebuild ||= requiresRebuild(calculation(b));
      baseNeedsRebuild ||= requiresRebuild(calculation(a));
    }
    if (isFormula(b)) {
      ++count;
      savedNeedsRebuild ||= b.data.cached === null || b.data.calculation === "cached_stale" || b.data.calculation === "uncalculated";
      baseNeedsRebuild ||= a.data.calculation === "cached_stale" || a.data.calculation === "uncalculated";
      changedCache ||= a.data.cached !== b.data.cached || a.data.type !== b.data.type;
    }
  }
  if (!preservedOutsideCalculation(bytes.source, bytes.saved, new Set(after.nodes.filter(n=>n.kind==="worksheet").map(n=>n.part))))
    return stale("EXCEL_UNPROVEN_NONCALCULATION_PART_CHANGE");
  if (savedNeedsRebuild) return stale("EXCEL_SAVED_CALCULATION_INCOMPLETE");
  if (!nodes.has("workbook") || !sheets.size || !observations.length) return stale("EXCEL_RANGE_EVIDENCE_MISSING");
  const covered = new Set<string>();
  for (const { worksheetId, address, value } of observations) {
    const request = rangeRef(address), actual = rangeRef(value.address);
    if (!request || !actual?.sheet || !sameArea(request, actual) || (request.sheet !== null && request.sheet !== actual.sheet))
      return stale("EXCEL_RANGE_IDENTITY_UNVERIFIED");
    const sheetId = sheets.get(actual.sheet);
    const relation = value.worksheet as { id?: unknown; name?: unknown } | undefined;
    if (sheetId === undefined || (relation !== undefined && (!relation || typeof relation !== "object" || relation.name !== actual.sheet))
      || (worksheetId !== actual.sheet && !(relation?.id === worksheetId && relation.name === actual.sheet)))
      return stale("EXCEL_RANGE_IDENTITY_UNVERIFIED");
    const values = value.values, types = value.valueTypes;
    if (!Array.isArray(values) || !Array.isArray(types) || values.length !== actual.height || types.length !== actual.height
      || [[value.rowCount, actual.height], [value.columnCount, actual.width], [value.rowIndex, actual.row-1], [value.columnIndex,actual.col-1], [value.cellCount, actual.width*actual.height]].some(([got,expected]) => got !== undefined && got !== expected))
      return stale("EXCEL_RANGE_SHAPE_UNVERIFIED");
    for (let r = 0; r < values.length; ++r) {
      const row = values[r], ty = types[r];
      if (!Array.isArray(row) || !Array.isArray(ty) || row.length !== actual.width || ty.length !== actual.width) return stale("EXCEL_RANGE_SHAPE_UNVERIFIED");
      for (let c = 0; c < row.length; ++c) {
        const id = 'cell:'+sheetId+'!'+columnName(actual.col+c)+(actual.row+r), n = nodes.get(id);
        if (!savedAgrees(n, ty[c], row[c])) return stale("EXCEL_SAVED_RANGE_VALUE_UNVERIFIED");
        if (n && isFormula(n)) covered.add(id);
      }
    }
  }
  // A dirty source followed only by clearing flags and echoing the very same cache
  // is indistinguishable from not calculating it at all. Do not promote that state.
  if (count && baseNeedsRebuild && !changedCache) return stale("EXCEL_UNCHANGED_DIRTY_CACHE_UNPROVEN");
  return { status: covered.size === count ? "verified" : "ranges_only", coveredFormulas: covered.size, formulaCount: count };
}

/** Local typed values, not a new Graph observation. OOXML stores a single numeric
 * representation; report it as Double without claiming the provider's prior Integer/Double label. */
export function storedCalculationRanges(ir: SemanticIR, requests: readonly Pick<RangeObservation,"worksheetId"|"address">[]) {
  const sheets=new Map(ir.nodes.filter(n=>n.kind==="worksheet").map(n=>[String(n.data.name),n.id.slice(6)]));
  const nodes=new Map(ir.nodes.filter(n=>n.kind==="cell").map(n=>[n.id,n]));
  const outputs:RangeObservation[]=[]; let totalCells=0,totalBytes=0;
  for (const request of requests) {
    const target=rangeRef(request.address), sheet=sheets.get(request.worksheetId);
    // Never guess an external worksheet identifier or materialize an unbounded rectangle.
    if (!target || sheet===undefined || (target.sheet!==null && target.sheet!==request.worksheetId)
      || target.height*target.width>5_000 || (totalCells+=target.height*target.width)>40_000) return null;
    const values:unknown[][]=[], valueTypes:string[][]=[];
    for(let r=0;r<target.height;r++){
      const row:unknown[]=[], types:string[]=[];
      for(let c=0;c<target.width;c++){
        const n=nodes.get("cell:"+sheet+"!"+columnName(target.col+c)+(target.row+r));
        const raw=n && (isFormula(n)?n.data.cached:n.data.value);
        if (!n || (raw===null && !isFormula(n))) {types.push("Empty");row.push("");continue;}
        const type=n.data.type==="e"?"Error":n.data.type==="n"?"Double":n.data.type==="b"?"Boolean":
          ["str","s","inlineStr"].includes(String(n.data.type))?"String":null;
        if (!type || !savedAgrees(n,type,raw)) return null;
        types.push(type); row.push(raw);
      }
      values.push(row);valueTypes.push(types);
    }
    const start=columnName(target.col)+target.row, end=columnName(target.col+target.width-1)+(target.row+target.height-1);
    const qualified="'"+request.worksheetId.replaceAll("'","''")+"'!"+start+(start===end?"":":"+end);
    const output={...request,value:{address:qualified,values,valueTypes}};
    const bytes=Buffer.byteLength(JSON.stringify(output)); if(bytes>1_048_576 || (totalBytes+=bytes)>4_194_304)return null;
    outputs.push(output);
  }
  return outputs;
}
