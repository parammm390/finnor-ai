import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { OfficePackage } from "@finnor/ooxml";
import { parseWorkbook, patchWorkbook, columnName } from "@finnor/spreadsheet-ir";
import { verifyCalculationReadback, type RangeObservation } from "../../packages/artifacts/src/calculation-readback";
import corrections from "./workbook-lbo-corrections.json";

export const source = readFileSync(fileURLToPath(new URL("../artifact-corpus/lbo-style.xlsx", import.meta.url)));
export const parse = (b: Buffer) => parseWorkbook(new OfficePackage(b));
const root = parse(source);
export const view = (before:Buffer,after:Buffer,obs:RangeObservation[]) => verifyCalculationReadback(parse(before),parse(after),obs,{source:before,saved:after});
export function xml(bytes: Buffer, part: string, mutate: (xml: string) => string) {
  const p = new OfficePackage(bytes), a = p.text(part), b = mutate(a); assert.notEqual(b,a);
  return p.patch(new Map([[part, Buffer.from(b)]]), [part]);
}
export const clear = (b:Buffer) => xml(b,"xl/workbook.xml",s=>s.replace('fullCalcOnLoad="1" forceFullCalc="1"', 'fullCalcOnLoad="0" forceFullCalc="0"'));
// Provider-shaped fixture, not a calculator. Expected changed values below are independent
// of the native parser and verifier; untouched corpus values are only used as no-op controls.
export const baseReads: RangeObservation[] = root.nodes.filter(n => n.kind==="cell" && n.data.formula!==null).map(n => ({
  worksheetId: String(n.data.sheet), address:String(n.data.address), value:{address:"'"+n.data.sheet+"'!"+n.data.address, values:[[n.data.cached]], valueTypes:[["Double"]]},
}));
export function one(s:string,a:string,value:unknown,type:string): RangeObservation {
  return { worksheetId:s,address:a,value:{address:"'"+s+"'!"+a, values:[[value]],valueTypes:[[type]]} };
}
function build(edit: keyof typeof corrections) {
  const p=new OfficePackage(source), v={D5:26,D6:5,D9:4}[edit];
  const dirty=patchWorkbook(p,[{type:"set_value", sheetId:"2",address:edit,value:v,expectedHash:root.nodes.find(n=>n.id==="cell:2!"+edit)!.hash}]);
  let saved=clear(dirty);
  const reads=structuredClone(baseReads);
  for (const [key,x] of Object.entries(corrections[edit])) {
    const n = root.nodes.find(n=>n.id==="cell:"+key)!;
    const address=String(n.data.address), sheet=String(n.data.sheet);const p=new OfficePackage(saved), s=p.text(n.part);
    const item=p.xml(n.part); const row=item.children.find(z=>z.local==="sheetData")!.children.flatMap(z=>z.children).find(z=>z.attrs.r===address)!;
    const cached=row.children.find(z=>z.local==="v")!;
    let cell=s.slice(row.start,cached.openEnd)+String(x)+s.slice(cached.closeStart,row.end);
    if (typeof x==="string") cell=cell.replace(/^<c\b[^>]*>/,str=>str.replace(/ t="[^"]*"/,"").slice(0,-1)+' t="e">');
    saved=xml(saved,n.part,txt=>txt.slice(0,row.start)+cell+txt.slice(row.end));
    const i=reads.findIndex(z=>z.worksheetId===sheet&&z.address===address);
    reads[i]=one(sheet,address,x,typeof x==="string"?"Error":"Double");
  }
  return {dirty,saved,reads};
}
export const cases = Object.fromEntries((["D5","D6","D9"] as const).map(s=>[s,build(s)])) as Record<"D5"|"D6"|"D9",ReturnType<typeof build>>;
export const first=cases.D5, div=cases.D6;

export const stamp = (bytes:Buffer, timestamp = "2026-12-11T00:00:00Z") =>
  xml(bytes,"docProps/core.xml",s=>s.replace("</cp:coreProperties>",'<dcterms:modified xsi:type="dcterms:W3CDTF">'+timestamp+'</dcterms:modified></cp:coreProperties>'));
export function compact(reads:RangeObservation[]) {
  const rectangles = [["Summary",5,14,4,4],["Operating Build",7,9,4,9],["Debt Schedule",7,10,4,8]] as const;
  return rectangles.map(([sheet,r0,r1,c0,c1])=>{
    const values: unknown[][]=[], valueTypes:unknown[][]=[];
    for (let row=r0;row<=r1;row++) {
      const vals:unknown[]=[], types:unknown[]=[];
      for (let col=c0;col<=c1;col++) {
        const a=columnName(col)+row, found=reads.find(r=>r.worksheetId===sheet&&r.address===a);
        if(!found) {assert.equal(sheet+"!"+a,"Summary!D13");const n=root.nodes.find(x=>x.id==="cell:1!D13");assert(!n || (n.data.formula===null && n.data.value===null));}
        vals.push(found?(found.value.values as unknown[][])[0]![0]:"");types.push(found?(found.value.valueTypes as unknown[][])[0]![0]:"Empty");
      }
      values.push(vals);valueTypes.push(types);
    }
    const address=columnName(c0)+r0+":"+columnName(c1)+r1;
    return { worksheetId:sheet,address,value:{address:"'"+sheet+"'!"+address,values,valueTypes} };
  });
}
