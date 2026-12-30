import { describe, expect, it } from "vitest";
import { OperatingBasis, type AcceptedMandate } from "../../packages/shared-types/src/mandate-v1";
import { reconcileDeliveries } from "../../packages/orchestration/src/delivery-settlement";
import { settlementDuties } from "../../packages/orchestration/src/mandate-settlement";

const at = (n:number) => new Date(Date.UTC(2030,1,n)).toISOString();
const agreement = "e".repeat(64), offsetId="a".repeat(64);
const beneficiary = "works", instrument = "payable", currency = "USD";
const settlement = { agreement,beneficiary,instrument,currency };
const supply = {agreement,beneficiary,instrument,units:2,grade:"A",effectiveAt:at(1),inspectBy:at(9),
  serviceUntil:at(12),offset:"72",offsetId};
const basis = OperatingBasis.parse({companyId:"e632eb52-7535-4255-8a2d-71cd868b24b8",reportingEntityId:"plant",
  perimeter:"plant",currency,accountingBasis:"accrual",
  commitments:[{obligation:"press",amount:"33",dueAt:at(10),supply}]});
function records() {
  const bank = [
    {...settlement,id:"p",at:at(3),amount:"23",direction:"cleared"},
    {...settlement,id:"q",at:at(4),amount:"10",direction:"cleared"},
  ];
  const invoice = {...settlement,id:"I",at:at(2),amount:"105",units:2,offset:"72",offsetId,entries:structuredClone(bank),disputed:false};
  const check = {agreement,id:"survey",at:at(12),offset:"72",offsetId,released:true,receipts:[
    {id:"L",at:at(3),units:1,rejected:0,returned:0,grade:"A"},
    {id:"M",at:at(5),units:1,rejected:1,returned:1,returnedAt:at(6),grade:"B"},
    {id:"N",at:at(8),units:1,rejected:0,returned:0,grade:"A"},
  ]};
  const read = () => new Map<string,unknown>([["FINANCIAL_SOURCE",[invoice]],["TREASURY_SOURCE",bank],["INDEPENDENT_VALUER",[check]]]);
  return {bank,invoice,check,read};
}
describe("release of an existing purchase", () => {
  it("requires usable replacement, independent release and settlement despite a full early payment", () => {
    const r=records();
    const match=()=>reconcileDeliveries(basis,r.read(),at(13)).released;
    expect(match()).toBe(true);
    const item=r.check.receipts.pop()!;
    expect(match()).toBe(false);
    r.check.receipts.push(item);
    r.check.receipts[1]!.returned=0;
    expect(match()).toBe(false);
    r.check.receipts[1]!.returned=1;
    expect(match()).toBe(true);
    const m = {basis,wording:"Earn more net profit.",intent:{}} as unknown as AcceptedMandate;
    expect(settlementDuties(m)).toEqual([expect.stringContaining("deliveries")]);
  });
  const changes: Record<string,(r: ReturnType<typeof records>)=>void> = {
    empty:r=>{r.bank[0]!.id=" "; r.invoice.entries[0]!.id=" "},
    swapped:r=>r.check.offsetId="f".repeat(64),
    instrument:r=>r.bank[0]!.instrument="other", beneficiary:r=>r.bank[1]!.beneficiary="other",
    currency:r=>r.bank[1]!.currency="CAD", amount:r=>r.bank[0]!.amount="32", timing:r=>r.bank[1]!.at=at(5),
    offset:r=>r.check.offset="0", term:r=>r.invoice.agreement="f".repeat(64), dispute:r=>r.invoice.disputed=true,
    partial:r=>{r.invoice.entries.pop();r.bank.pop()}, duplicate:r=>r.bank.push(r.bank[0]!),
    overpayment:r=>{for(const entries of [r.invoice.entries,r.bank]){
      entries[0]!.amount="43";entries[1]!.direction="returned";
    }},
    chargeback:r=>{for(const entries of [r.invoice.entries,r.bank])
      entries.push({...entries[0]!,id:"z",at:at(7),amount:"1",direction:"returned"})},
    grade:r=>r.check.receipts[0]!.grade="B", replay:r=>r.check.receipts[2]!.id="L",
    late:r=>r.check.receipts[2]!.at=at(10), service:r=>r.check.at=at(11), missing:r=>r.check.released=false,
    "future read":r=>r.check.at=at(15),
  };
  for(const [name,change] of Object.entries(changes)) it("keeps the duty on "+name,()=>{
    const r=records();
    change(r);
    expect(reconcileDeliveries(basis,r.read(),at(13)).released).toBe(false);
  });
});

it("does not release the same receivable twice or require cash on a wholly offset invoice",()=>{
  const first=records(),second=records(), full=structuredClone(basis);
  full.commitments![0]!.amount="0";
  first.invoice.amount="72";
  first.invoice.entries=[];
  first.bank.length=0;
  expect(reconcileDeliveries(full,first.read(),at(13)).released).toBe(true);
  full.commitments!.push(structuredClone(basis.commitments![0]!));
  const other="b".repeat(64);
  full.commitments![1]!.supply!.agreement=other;
  second.check.agreement=second.invoice.agreement=other;
  second.check.id="survey2";
  second.invoice.id="other";
  for(const r of second.check.receipts)r.id+="-2";
  for(const r of [...second.bank,...second.invoice.entries])r.agreement=other;
  const read=()=>new Map<string,unknown>([["FINANCIAL_SOURCE",[first.invoice,second.invoice]],
    ["TREASURY_SOURCE",second.bank],["INDEPENDENT_VALUER",[first.check,second.check]]]);
  expect(reconcileDeliveries(full,read(),at(13)).released).toBe(false);
  second.invoice.offsetId=second.check.offsetId=full.commitments![1]!.supply!.offsetId="c".repeat(64);
  expect(reconcileDeliveries(full,read(),at(13)).released).toBe(true);
});

it("matches each buyer's directed payment, its discount and timing even when totals agree",()=>{
  const direct={buyer:"reader",claim:"c".repeat(64),amount:"23",face:"25",discount:"2",by:at(5)};
  function trial(){
    const r=records(), scoped=structuredClone(basis);
    scoped.commitments![0]!.supply!.directed=[{...direct}];
    const invoice=Object.assign(r.invoice,{directed:[{...direct}]}), survey=Object.assign(r.check,{directed:[{...direct}]});
    const link={claim:direct.claim,payer:direct.buyer};
    const paid=Object.assign(r.bank[0]!,link), booked=Object.assign(r.invoice.entries[0]!,link);
    return {scoped,invoice,survey,paid,booked,r,judge:()=>reconcileDeliveries(scoped,r.read(),at(13)).released};
  }
  expect(trial().judge()).toBe(true);
  const changes:Record<string,(t:ReturnType<typeof trial>)=>void>={
    ledger:t=>t.invoice.directed[0]!.amount="22", inspector:t=>t.survey.directed[0]!.discount="1",
    missing:t=>t.survey.directed=[], swap:t=>t.paid.payer=t.booked.payer="another",
    unlinked:t=>t.booked.claim="d".repeat(64), unscoped:t=>t.scoped.commitments![0]!.supply!.directed=undefined,
    shifted:t=>{t.paid.amount=t.booked.amount="22";t.r.bank[1]!.amount=t.invoice.entries[1]!.amount="11"},
    late:t=>{t.paid.at=t.booked.at=at(6);t.r.bank[1]!.at=t.invoice.entries[1]!.at=at(7)},
    repeated:t=>{t.paid.claim=t.booked.claim=offsetId;
      for(const a of [t.scoped.commitments![0]!.supply!.directed!,t.invoice.directed,t.survey.directed])a[0]!.claim=offsetId},
    invalidFace:t=>{for(const a of [t.scoped.commitments![0]!.supply!.directed!,t.invoice.directed,t.survey.directed])a[0]!.face="24"},
  };
  for(const [name,change]of Object.entries(changes)){const t=trial();change(t);expect(t.judge(),name).toBe(false)}
});

it("distinguishes simultaneous funding from ambiguous reversals and self payment",()=>{
  function simultaneous(buyer:string){
    const r=records(), scoped=structuredClone(basis);
    const d={buyer,claim:"b".repeat(64),amount:"23",face:"25",discount:"2",by:at(5)};
    scoped.commitments![0]!.supply!.directed=[d];
    Object.assign(r.invoice,{directed:[{...d}]});
    Object.assign(r.check,{directed:[{...d}]});
    for(const entries of [r.invoice.entries,r.bank]){
      Object.assign(entries[0]!,{payer:buyer,claim:d.claim});
      entries[1]!.at=at(3);
    }
    return {r,scoped,check:()=>reconcileDeliveries(scoped,r.read(),at(13)).released};
  }
  const distinct=simultaneous("external");
  expect(distinct.check()).toBe(true);
  for(const entries of [distinct.r.invoice.entries,distinct.r.bank]){
    entries.push({...entries[1]!,id:"return",amount:"1",direction:"returned"},
      {...entries[1]!,id:"replace",amount:"1"});
  }
  expect(distinct.check()).toBe(false);
  for(const key of [basis.companyId.toUpperCase(),basis.reportingEntityId,"ＰＬＡＮＴ"]){
    const own=simultaneous(key);
    own.r.invoice.entries[1]!.at=own.r.bank[1]!.at=at(4);
    expect(own.check()).toBe(false);
  }
  const self=simultaneous("external");
  self.scoped.reportingEntityId=beneficiary;
  expect(self.check()).toBe(false);
});

it("requires independent agreement on the opening instant of a payment window",()=>{
  const r=records(), scoped=structuredClone(basis);
  const d={buyer:"publisher",claim:"b".repeat(64),amount:"23",face:"25",discount:"2",notBefore:at(3),by:at(3)};
  scoped.commitments![0]!.supply!.directed=[d];
  const book=Object.assign(r.invoice,{directed:[{...d}]}), survey=Object.assign(r.check,{directed:[{...d}]});
  const pay=(time:string)=>{
    for(const items of [r.bank,r.invoice.entries])
      Object.assign(items[0]!,{at:time,payer:d.buyer,claim:d.claim});
    return reconcileDeliveries(scoped,r.read(),at(13)).released;
  };
  expect(pay(at(3))).toBe(true);
  expect(pay(new Date(Date.parse(at(3))-1).toISOString())).toBe(false);
  expect(pay(new Date(Date.parse(at(3))+1).toISOString())).toBe(false);
  survey.directed[0]!.notBefore=at(2);
  expect(pay(at(3))).toBe(false);
  survey.directed[0]!.notBefore=d.notBefore;
  for(const row of [book.directed[0]!,survey.directed[0]!,d])row.notBefore=at(4);
  expect(pay(at(3))).toBe(false);
});

it("requires each independent supplier payment at its own agreed instant",()=>{
  const rows=[2,3].map((day,i)=>{
    const {bank,invoice,check}=records();
    const party="vendor"+i, ref=(i?"b":"c").repeat(64), title=(i?"1":"2").repeat(64);
    const dueAt=at(day);
    const contract={...supply,agreement:ref,beneficiary:party,offsetId:title,effectiveAt:dueAt};
    const obligation={obligation:"purchase"+i,amount:"33",dueAt,supply:contract};
    const entries=bank.map(v=>({...v,id:v.id+i,at:dueAt,agreement:ref,beneficiary:party}));
    return {obligation,entries,invoice:{...invoice,agreement:ref,beneficiary:party,id:"bill"+i,offsetId:title,
      at:dueAt,entries:structuredClone(entries)},check:{...check,agreement:ref,id:"survey"+i,offsetId:title,
      receipts:check.receipts.map(v=>({...v,id:v.id+i}))}};
  });
  const terms=OperatingBasis.parse({...basis,commitments:rows.map(r=>r.obligation)});
  const packet=new Map<string,unknown>([["FINANCIAL_SOURCE",rows.map(r=>r.invoice)],
    ["INDEPENDENT_VALUER",rows.map(r=>r.check)],["TREASURY_SOURCE",rows.flatMap(r=>r.entries)]]);
  const review=()=>reconcileDeliveries(terms,packet,at(13)).released;
  expect(review()).toBe(true);
  const late=rows[1]!;
  late.entries[0]!.at=late.invoice.entries[0]!.at=late.invoice.at=at(2);
  expect(review()).toBe(false);
  late.entries[0]!.at=late.invoice.entries[0]!.at=late.invoice.at=at(3);
  expect(review()).toBe(true);
  late.check.released=false;
  expect(review()).toBe(false);
});

function closing() {
  const duties = structuredClone(basis);
  const rows = ["north","south","east"].map((party,i) => {
    const {invoice,check,bank} = records();
    const ref = String(i+1).repeat(64), title = String(i+4).repeat(64);
    const contract = {...supply, agreement:ref, beneficiary:party, offsetId:title};
    const duty = {obligation:party, amount:"33", dueAt:at(10), supply:contract};
    const entries = bank.map(e => ({...e, agreement:ref, beneficiary:party, at:at(10), id:e.id+i}));
    return {duty, entries, book:{...invoice,agreement:ref,beneficiary:party,offsetId:title,
        entries:structuredClone(entries),id:"i"+i},
      survey:{...check,agreement:ref,offsetId:title,id:"s"+i,
        receipts:check.receipts.map(x=>({...x,id:x.id+i}))}};
  });
  duties.commitments = rows.map(r=>r.duty);
  const read = (cash:unknown=rows.flatMap(r=>r.entries)) => reconcileDeliveries(OperatingBasis.parse(duties),
    new Map<string,unknown>([["FINANCIAL_SOURCE",rows.map(r=>r.book)],["TREASURY_SOURCE",cash],
      ["INDEPENDENT_VALUER",rows.map(r=>r.survey)]]),at(14));
  return {rows,read};
}

it("holds one early movement across a common exchange close even when the two accounts agree",()=>{
  const {rows,read}=closing();
  expect(read().released).toBe(true);
  const early = new Date(Date.parse(at(10))-1).toISOString();
  for (const r of rows) {
    r.entries[0]!.at=r.book.entries[0]!.at=early;
    expect(read().released).toBe(false);
    r.entries[0]!.at=r.book.entries[0]!.at=at(10);
  }
  for (const r of rows) for(const e of [...r.entries,...r.book.entries]) e.at=early;
  expect(read().released).toBe(false);
  for (const r of rows) Object.assign(r.duty.supply,{release:{kind:"independent"}});
  expect(read().released).toBe(true);
});

it("keeps a mixed exchange together without converting unrelated deadlines to payment instants",()=>{
  const {rows,read}=closing();
  const a=rows[0]!, b=rows[1]!, c=rows[2]!;
  const buyer={claim:"9".repeat(64),buyer:"retailer",face:"25",discount:"2",amount:"23",by:at(10)};
  for(const r of [b.duty.supply,b.book,b.survey]) Object.assign(r,{directed:[buyer]});
  for(const e of [b.book.entries[0]!,b.entries[0]!]) Object.assign(e,{payer:buyer.buyer,claim:buyer.claim});
  for(const r of [b,c]) {
    for (const item of [r.duty.supply,r.book,r.survey]) Object.assign(item,{offset:"0",offsetId:undefined});
    r.book.amount="33";
  }
  for(const e of [...c.book.entries,...c.entries])e.at=at(5);
  expect(read().released).toBe(true);
  a.book.entries[0]!.at=a.entries[0]!.at=at(7);
  expect(read().released).toBe(false);
});

it("demands one settled destination transaction covering exactly the agreed transfers and duties",()=>{
  const {rows,read}=closing();
  const agreements=rows.map(r=>r.duty.supply.agreement), group="8".repeat(64);
  const receipt={group,reference:"custody-42"};
  const movements=rows.flatMap(r=>r.entries);
  for(const r of rows) {
    Object.assign(r.duty.supply,{release:{kind:"atomic",group,agreements,at:at(10)}});
    for(const row of [r.book,r.survey]) Object.assign(row,{receipt:{...receipt}});
  }
  const commit={...receipt,agreements,at:at(10),status:"committed",entries:movements.map(e=>e.id)};
  const cash={movements,commits:[commit]};
  expect(read(cash).released).toBe(true);
  expect(read().released).toBe(false);
  for(const change of [{status:"pending"},{reference:"another"},{group:"7".repeat(64)},{at:at(9)},
    {agreements:agreements.slice(1)}, {entries:commit.entries.slice(1)},
    {entries:[...commit.entries,commit.entries[0]]},{entries:[...commit.entries,"foreign"]}])
    expect(read({movements,commits:[{...commit,...change}]}).released).toBe(false);
  expect(read({movements,commits:[commit,commit]}).released).toBe(false);
  expect(read({movements,commits:commit.entries.map(id=>({...commit,entries:[id]}))}).released).toBe(false);
  const last = rows.pop()!;
  expect(read({movements:rows.flatMap(r=>r.entries),commits:[commit]}).released).toBe(false);
  rows.push(last);
  Object.assign(last.survey,{receipt:{group,reference:"another"}});
  expect(read(cash).released).toBe(false);
});
