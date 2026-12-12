import { describe, expect, it } from "vitest";
import { sha256 } from "@finnor/ooxml";
import type { RangeObservation } from "../../packages/artifacts/src/calculation-readback";
import { source, parse, view, xml, clear, baseReads, one, cases, first, div, stamp, compact } from "../helpers/workbook-saved-calculation";
describe("persisted calculation evidence rather than provider acknowledgement alone",()=>{
  it("pins the real registered LBO and preserves a true, fully observed no-op",()=>{
    expect(sha256(source)).toBe("521553d74f08a5ab5cb3c8231e2328e7487a8db7f58e33a579b979ad6fd4a634");
    expect(view(source,source,baseReads)).toEqual({status:"verified",coveredFormulas:47,formulaCount:47});
  });
  it.each(["D5","D6","D9"] as const)("%s: stale original caches fail; independently corrected persisted caches pass",k=>{
    const v=cases[k];expect(view(v.dirty,v.dirty,v.reads)).toMatchObject({status:"stale"});
    expect(view(v.dirty,clear(v.dirty),v.reads)).toMatchObject({status:"stale",reason:"EXCEL_SAVED_RANGE_VALUE_UNVERIFIED"});
    expect(view(v.dirty,v.saved,v.reads)).toEqual({status:"verified",coveredFormulas:47,formulaCount:47});
  });
  it("clearing flags and echoing every stale value is not recalculation evidence",()=>{
    expect(view(first.dirty,clear(first.dirty),baseReads)).toEqual({status:"stale",reason:"EXCEL_UNCHANGED_DIRTY_CACHE_UNPROVEN"});
  });
  it("a matching 208, duplicated 47 times, verifies one cell not a workbook",()=>{
    const r=one("Summary","D5",208,"Integer");
    expect(view(first.dirty,first.saved,Array(47).fill(r))).toEqual({status:"ranges_only",coveredFormulas:1,formulaCount:47});
    expect(view(first.dirty,first.saved,[one("Summary","D5",200,"Integer")])).toMatchObject({status:"stale"});
  });
  it("type-aware error versus identical-looking text in saved cache and observation",()=>{
    const e=one("Summary","D12","#DIV/0!","Error"), s=one("Summary","D12","#DIV/0!","String");
    const toText=xml(div.saved,"xl/worksheets/sheet1.xml",txt=>txt.replace(/(<c\b[^>]*r="D12"[^>]*)t="e"/,'$1t="str"'));
    expect(view(div.dirty,div.saved,[e])).toMatchObject({status:"ranges_only",coveredFormulas:1});
    expect(view(div.dirty,div.saved,[s])).toMatchObject({status:"stale"});
    expect(view(div.dirty,toText,[e])).toMatchObject({status:"stale"});
    expect(view(div.dirty,toText,[s])).toMatchObject({status:"ranges_only",coveredFormulas:1});
  });
  it.each([
    (s:string)=>s.replace(/(<c\b[^>]*r="D5"[^>]*\bs=")\d+/, '$10'),
    (s:string)=>s.replace('<f aca="false">Assumptions!D5*Assumptions!D6</f>','<f ca="1">Assumptions!D5*Assumptions!D6</f>'),
    (s:string)=>s.replace('<f aca="false">Assumptions!D5*Assumptions!D6</f>','<f aca="false">Assumptions!D5*Assumptions!D7</f>'),
  ])("changed cached value does not hide style or formula metadata/text mutation",f=>{
    expect(view(first.dirty,xml(first.saved,"xl/worksheets/sheet1.xml",f),first.reads)).toMatchObject({status:"divergent"});
  });
  it.each([
    (s:string)=>s.replace('date1904="false"','date1904="true"'),
    (s:string)=>s.replace('<calcPr ', '<calcPr iterate="true" '),
  ])("workbook policy is not a disposable calculation marker",f=>{
    expect(view(first.dirty,xml(first.saved,"xl/workbook.xml",f),first.reads)).toMatchObject({status:"divergent"});
  });
  it.each(['fullCalcOnLoad="true"','forceFullCalc="true"','calcCompleted="false"'])("non-numeric flags and incomplete rebuild: %s",flag=>{
    const b=xml(first.saved,"xl/workbook.xml",s=>s.replace('fullCalcOnLoad="0" forceFullCalc="0"',flag));
    expect(view(first.dirty,b,first.reads)).toMatchObject({status:"stale",reason:"EXCEL_SAVED_CALCULATION_INCOMPLETE"});
  });
  it("missing typed numeric/boolean cache cannot impersonate zero/false",()=>{
    for(const type of ["n","b"]){ const b=xml(div.saved,"xl/worksheets/sheet1.xml",s=>s.replace(/(<c\b[^>]*\br="D7"[^>]*)(><f\b[^>]*>[^<]+<\/f>)<v>0<\/v>/,
      (_m,open:string,mid:string)=>open.replace(/ t="[^"]*"/,"")+' t="'+type+'"'+mid+'<v/>'));
      expect(parse(b).nodes.find(n=>n.id==="cell:1!D7")!.data.cached).toBeNull();expect(view(div.dirty,b,div.reads)).toMatchObject({status:"stale"});}
  });
  it("an unmodeled print-orientation change is not masked by 47 matching caches",()=>{
    const b=xml(first.saved,"xl/worksheets/sheet1.xml",s=>s.replace('orientation="portrait"','orientation="landscape"'));
    expect(parse(b).semanticHash).toEqual(parse(first.saved).semanticHash);
    expect(view(first.dirty,b,first.reads)).toEqual({status:"stale",reason:"EXCEL_UNPROVEN_NONCALCULATION_PART_CHANGE"});
  });
  it("admits only a standalone typed valid save timestamp while preserving authored metadata",()=>{
    const t=stamp(first.saved), full=compact(first.reads), part="docProps/core.xml";
    expect(view(first.dirty,t,full)).toEqual({status:"verified",coveredFormulas:47,formulaCount:47});
    for(const test of [
      (s:string)=>s.replace("2026-12-11T00:00:00Z","2026-02-30T00:00:00Z"),
      (s:string)=>s.replace('xsi:type="dcterms:W3CDTF"','xsi:type="dc:W3CDTF"'),
      (s:string)=>s.replace(/<dc:title><\/dc:title>/,"<dc:title>changed</dc:title>"),
      (s:string)=>s.replace("2026-12-11T00:00:00Z","<!--not a timestamp annotation-->2026-12-11T00:00:00Z"),
      (s:string)=>s.replace("</cp:coreProperties>",'<dcterms:modified xsi:type="dcterms:W3CDTF">2026-12-12T00:00:00Z</dcterms:modified></cp:coreProperties>'),
    ]) expect(view(first.dirty,xml(t,part,test),full)).toMatchObject({status:"stale"});
    const back=xml(t,part,s=>s.replace("2026-12-11","2026-12-10"));
    expect(view(t,back,full)).toMatchObject({status:"stale"});
  });
  it("binds sheet, requested rectangle, dimensions and raw value type",()=>{
    const r:RangeObservation={worksheetId:"Assumptions",address:"$D$5:D6",value:{address:"Assumptions!D5:D6",values:[[26],[8]],valueTypes:[["Integer"],["Double"]]}};
    expect(view(first.dirty,first.saved,[r])).toMatchObject({status:"ranges_only",coveredFormulas:0});
    for(const change of [{address:"Summary!D5:D6"},{address:"Assumptions!D6:D7"},{rowCount:1},{rowIndex:2},{values:[[26,8]]},{valueTypes:[["Integer"]]},{values:[["26"],[8]]},{valueTypes:undefined}])
      expect(view(first.dirty,first.saved,[{...r,value:{...r.value,...change}}])).toMatchObject({status:"stale"});
    const opaque={...r,worksheetId:"{opaque-provider-id}"};
    expect(view(first.dirty,first.saved,[opaque])).toMatchObject({status:"stale"});
    expect(view(first.dirty,first.saved,[{...opaque,value:{...r.value,worksheet:{id:opaque.worksheetId,name:"Assumptions"}}}])).toMatchObject({status:"ranges_only"});
  });
});
