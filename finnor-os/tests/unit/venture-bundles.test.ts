import { it, expect } from "vitest";
import { bundles, parsePurchases } from "../../packages/shared-types/src/venture-bundles";

const book=[
  {id:"a",buyer:"East",title:"Pump purchase"},
  {id:"b",buyer:"North",title:"Supply of pumps"},
  {id:"c",buyer:"West",title:"Pump repairs"},
  {id:"d",buyer:"South",title:"Pump maintenance"},
];
const joint={id:"e",buyer:"Other",title:"Supply and maintenance of pumps"};
it("creates a testable combination from independent purchases without a sector seed",()=>{
  const early=bundles(book);
  expect(early).toHaveLength(1);
  expect(early[0]).toMatchObject({topic:"pump",first:"supply",second:"maintenance",u:2,v:2,joint:[],combined:[]});
  const later=bundles(book,[joint]);
  expect(later).toEqual(early.map(c=>({...c,combined:[joint]})));
  expect(bundles([...book,joint])[0]?.joint).toEqual([joint]);
  expect(bundles(book,[],3)).toEqual([]);
});
it("withdraws the idea on duplicated buyers, missing stages or data without an offer",()=>{
  expect(bundles(book.slice(1))).toEqual([]);
  expect(bundles(book.map((x,i)=>i===0?{...x,buyer:"North Ltd"}:x))).toEqual([]);
  expect(bundles(book.map((x,i)=>i===0?{...x,buyer:"West Plc"}:x))).toEqual([]);
  expect(bundles(book.map(x=>({...x,title:"Purchased something unusual"})))).toEqual([]);
});
it("refuses overlapping dates by procurement ID, excessive inputs and nonintegral thresholds",()=>{
  expect(()=>bundles(book,[book[0]!])).toThrow();
  expect(()=>bundles(Array(5001).fill(joint))).toThrow();
  expect(()=>bundles(book,[],1.5)).toThrow();
});
it("accepts tabbed or separated purchases and rejects ambiguous input without evaluating formulas",()=>{
  expect(parsePurchases("East | Test pump\nWest\t=3+4\n")).toEqual([{buyer:"East",title:"Test pump"},{buyer:"West",title:"=3+4"}]);
  for(const row of ["", "missing title", "X|", "|Y", "a|b|c","A|"+"x".repeat(261)])expect(()=>parsePurchases(row)).toThrow();
});
