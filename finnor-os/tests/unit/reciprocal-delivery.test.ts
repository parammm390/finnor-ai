import { answerMandate, type MandateBrief } from "../../packages/orchestration/src/mandate-answer";
import { expect, it } from "vitest";
import { exchangeReview } from "../../packages/orchestration/src/reciprocal-delivery";
import { availableHeadroom, challengeStrategies } from "../../packages/orchestration/src/mandate-strategy";
import { productionProposal } from "../../packages/orchestration/src/strategy-production";
import { readOperations } from "../../packages/orchestration/src/strategy-operations";
import { Proposal } from "../../packages/shared-types/src/mission-ports";
import type { AcceptedMandate } from "../../packages/shared-types/src/mandate-v1";

const at = (d: number) => new Date(Date.UTC(2031,1,d)).toISOString();
const now = Date.parse(at(1)), companyId = "6662641f-60d9-4bed-bd0d-845118ab44c1";
const terms = { party:"west", status:"indicative", inspector:"keeper", batch:"run",
  debit:"90", minimumCash:"18", inspectionCost:"3", until:at(3) };
const m = { root:{entityType:"external_organization",entityId:companyId}, reportingCurrency:"EUR",
  period:{startAt:at(1),endAt:at(25)},basis:{companyId,currency:"EUR",availableCash:"100",liquidityFloor:"50",
    fundingCap:"150",approvalLimit:"149",commitments:[{amount:"20",dueAt:at(8)}], reservedDecisions:[]}
} as unknown as AcceptedMandate;
function lab() {
  const orders = [45,40,31,10].map((proceeds,i)=>({id:"n"+i,sku:"returnable",term:"T",units:1,cost:"1",outlay:"1",
    proceeds:String(proceeds),ship:at(5),settle:at(10)}));
  return {companyId,currency:"EUR",validUntil:at(20),stock:[{sku:"returnable",free:4},{sku:"bench",free:1}],
    movements:[{batch:"run",sku:"bench",quantity:-1},{batch:"run",sku:"check",quantity:1}],
    batches:[{term:"T",id:"run",start:at(7),finish:at(9),cost:"90",outlay:"90"}],
    orders:[...orders,{id:"test",term:"R",sku:"check",proceeds:"130",ship:at(11),settle:at(12),cost:"1",outlay:"1",units:1}],
    terms:[{id:"T",expires:at(15),status:"open",dealing:{...terms}},{id:"R",expires:at(15),status:"open"}]};
}
function run(snapshot:unknown, mandate=m, limit?:number) {
  const data=readOperations(mandate,[{version:"35ad4fa4-557f-455c-b85e-d9d5418e7eb6",snapshot}],now)!;
  return Proposal.parse(productionProposal(data,mandate,now,availableHeadroom(mandate),limit));
}

it("chooses whole receivables jointly and prices the reservation before conceding",()=>{
  const result=run(lab());
  expect(result.projectedNet).toBe("122");
  expect(result.production?.exchange).toMatchObject({stage:"draft",offset:"71",payable:"19",cash:"27",gross:"98",
    remaining:"3",conditionalNet:"158",orders:["n1","n2"],schedule:{orders:["n0","n1","n2","n3","test"]}});
  const terms=structuredClone(m);
  terms.basis!.approvalLimit="97";
  // One fewer order covers the gross cap even though it reduces margin.
  expect(run(lab(),terms).production?.exchange).toMatchObject({gross:"97",conditionalNet:"149",
    schedule:{orders:["n0","n1","n2","test"]}});
  terms.basis!.approvalLimit="95";
  expect(run(lab(),terms).production?.exchange).toBeUndefined();
  terms.basis!.approvalLimit="149";
  for (const reserved of ["pricing","contact","procurement","capacity","unclear"]) {
    terms.basis!.reservedDecisions=[reserved];
    expect(challengeStrategies(terms,[result],"200",[],undefined,new Date(now)).proposals[0]?.production?.exchange).toBeUndefined();
  }
  const better={...result,key:"separate",production:undefined,projectedNet:"160",exposure:"other"};
  expect(challengeStrategies(m,[result,better],"200",[],undefined,new Date(now)).proposals[0]?.production?.exchange).toBeUndefined();
  expect(run(lab(),m,20).production?.exchange).toBeUndefined();
});

it("compares exact concessions against every subset under distinct cash and delivery limits",()=>{
  for(const balance of [10,20,30,41]) for(const floor of [0,15,20,25,37]) {
    const test=lab(), mandate=structuredClone(m);
    mandate.basis!.availableCash=String(balance+70);
    test.terms[0]!.dealing!.minimumCash=String(floor);
    const result=run(test,mandate).production?.exchange;
    let best=122;
    // Each of four small orders can be dropped, sold separately or offset.
    for (let k=0;k<81;k++) {
      let proceeds=0, offset=0, used=0;
      for(let i=0;i<4;i++) {
        const mode=Math.floor(k/3**i)%3;
        const amount=Number(test.orders[i]!.proceeds);
        if(mode) {proceeds+=amount;used++}
        if(mode===2) offset+=amount;
      }
      if(!offset || offset>90) continue;
      const charge=Math.max(90,offset+floor)+used+4;
      if(charge-offset<=balance) best=Math.max(best,proceeds+130-charge);
    }
    expect(result?.conditionalNet).toBe(best>122 ? String(best) : undefined);
  }
});

it("will not recycle a consumed invoice, infer permission from silence or evade refusal through an alias",()=>{
  const f=lab();
  f.terms.push({id:"OTHER",status:"open",expires:at(16)});
  const refused={id:"alias",expires:at(16),status:"open",dealing:{party:"west",status:"refused"}};
  expect(run({...f,terms:[...f.terms,refused]}).production?.exchange).toBeUndefined();
  for (const change of [{until:at(1)},{inspector:"west"},{debit:"91"},{batch:"x"},{minimumCash:"30"}]) {
    Object.assign(f.terms[0]!,{dealing:{...terms,...change}});
    expect(run(f).production?.exchange).toBeUndefined();
  }
  f.terms[0]!.dealing={...terms};
  f.orders.forEach(o=>o.settle=o.ship);
  expect(run(f).production?.exchange).toBeUndefined();
});

it("keeps fewer titles exposed when the same margin fits either arrangement",()=>{
  const m2=structuredClone(m);
  m2.basis!.availableCash="135";
  const draft=run(lab(),m2).production?.exchange;
  expect(draft).toMatchObject({conditionalNet:"158",orders:["n0"],cash:"53",remaining:"12"});
  m2.basis!.availableCash="100";
  expect(run(lab(),m2).production?.exchange).toMatchObject({conditionalNet:"158",orders:["n1","n2"],cash:"27"});
});

it("finds a single replacement for an encumbered invoice before commitment",()=>{
  const liquid=structuredClone(m);
  liquid.basis!.availableCash="135";
  const book=lab(), primary=run(book,liquid).production!.exchange!;
  expect(primary.orders).toEqual(["n0"]);
  expect(primary.substitutes).toEqual([{orders:["n1"],offset:"40",payable:"50",cash:"58",remaining:"7"}]);
  const held=run({...book,orders:book.orders.map((o,i)=>({...o,encumbered:i===0}))},liquid).production!.exchange!;
  expect(held.orders).toEqual(["n1"]);
  expect(held.conditionalNet).toBe(primary.conditionalNet);
  expect(held.digest).not.toBe(primary.digest);
  expect(held.substitutes?.flatMap(x=>x.orders)).not.toContain("n0");
  const blocked=run({...book,orders:book.orders.map(o=>({...o,encumbered:true}))},liquid);
  expect(blocked.production?.exchange).toBeUndefined();
  expect(blocked.projectedNet).toBe("122");
});

it("prices the cost of a negative answer and keeps both paths funded until the decision",()=>{
  const liquid=structuredClone(m);
  liquid.basis!.availableCash="130";
  const book=lab();
  const screen=(change:Record<string,unknown>,quote=true)=>run({...book,terms:book.terms.map(t=>t.id==="T"?
    {...t,dealing:quote?t.dealing:undefined,diligence:{cost:"2",failureCost:"10",passBps:2609,by:at(2),...change}}:t)},liquid);
  const best=screen({});
  expect(best.production?.exchange).toMatchObject({gross:"100",cash:"55",conditionalNet:"156",versus:"122",
    diligence:{expectedNet:"122.0014",onFailure:"110",fallbackCash:"16",cost:"2",failureCost:"10"}});
  expect(best.projectedNet).toBe("122");
  for(const bad of [{passBps:2608},{passBps:0},{by:at(3)},{by:at(1)},{failureCost:"55",passBps:10000}])
    expect(screen(bad).production?.exchange).toBeUndefined();
  expect(screen({},false).production?.exchange).toBeUndefined();
  const rival={...best,key:"separate",production:undefined,projectedNet:"123",exposure:"alternative"};
  expect(challengeStrategies(liquid,[best,rival],"200",[],undefined,new Date(now)).proposals[0]!.production?.exchange).toBeUndefined();
});

function buyerBook() {
  const b=lab();
  const orders=b.orders.map((o,i)=>i>=4?o:{...o,term:"buyer"+i,advance:{buyer:"reader"+i,payee:"west",
    inspector:"keeper",discount:"2",until:at(3),readyAt:at(6),irrevocable:true}});
  const terms=b.terms.map(t=>t.id==="T"?{...t,dealing:{...t.dealing!,acceptsDirectPayment:true}}:t);
  return {...b,orders,terms:[...terms,...orders.slice(0,4).map(o=>({id:o.term,status:"open",expires:at(14)}))]};
}

it("prices independent direct payments without using quoted receipts as company cash",()=>{
  const book=buyerBook();
  const draft=run(book).production!.exchange!;
  expect(draft).toMatchObject({offset:"0",payable:"90",gross:"98",cash:"17",conditionalNet:"154",orders:["n0","n1"],
    directPayment:{total:"81",discount:"4",ownPayment:"9"}});
  expect(draft.directPayment!.legs.map(l=>l.buyer)).toEqual(["reader0","reader1"]);
  expect(run(book).projectedNet).toBe("122");
  expect(run({...book,terms:book.terms.map(t=>"dealing" in t&&t.dealing?
    {...t,dealing:{...t.dealing,acceptsDirectPayment:false}}:t)}).production?.exchange).toBeUndefined();
  for(const change of [{readyAt:at(8)},{readyAt:at(4)},{until:at(1)},{payee:"other"},{buyer:"keeper"},
    {buyer:"WEST"},{inspector:"other"},{discount:"46"}]){
    const orders=book.orders.map(o=>"advance" in o?{...o,advance:{...o.advance,...change}}:o);
    expect(run({...book,orders}).production?.exchange).toBeUndefined();
  }
  expect(run(book,m,18).production?.exchange).toBeUndefined();
});

it("compares mixed funding with independent enumeration and preserves the earlier commitment",()=>{
  for (const cash of [5,15,25,35,45,55]) for (const cut of [0,3,8,15]) {
    const mandate=structuredClone(m);mandate.basis!.availableCash=String(70+cash);
    const book=buyerBook(), prices=[45,40,31,10];
    const orders=book.orders.map((o,i)=>i<2?{...o,term:"T",advance:undefined}:
      "advance" in o?{...o,advance:{...o.advance,discount:String(cut)}}:o);
    let optimum=122;
    for(let state=0;state<81;state++){
      let off=0,direct=0,discount=0,earned=0,n=0,valid=true;
      for(const [i,face]of prices.entries()){
        const mode=Math.floor(state/3**i)%3;
        if(mode){earned+=face;n++}
        if(mode!==2)continue;
        if(i<2)off+=face;
        else if(cut<face){direct+=face-cut;discount+=cut}else valid=false;
      }
      const premium=Math.max(0,18+off-90),gross=94+n+premium;
      if(valid && off<=90 && direct<=90-off+premium && gross-off-direct<=cash)
        optimum=Math.max(optimum,earned+130-gross-discount);
    }
    const choice=run({...book,orders},mandate);
    expect(choice.projectedNet).toBe("122");
    expect(choice.production?.exchange?.conditionalNet??"122").toBe(String(optimum));
  }
});

it("excludes internal counterparties from conditional financing",()=>{
  const basis=structuredClone(m);
  basis.basis!.reportingEntityId="branch";
  const book=buyerBook();
  expect(run(book,basis).production?.exchange?.directPayment?.total).toBe("81");
  for(const internal of [companyId.toUpperCase(),"BRANCH"]){
    for(const role of ["buyer","party","inspector"]){
      const orders=book.orders.map(o=>"advance" in o?{...o,advance:{...o.advance,[role==="party"?"payee":role]:internal}}:o);
      const terms=book.terms.map(t=>"dealing" in t&&t.dealing&&role!=="buyer"?
        {...t,dealing:{...t.dealing,[role]:internal}}:t);
      const plan=run({...book,orders,terms},basis);
      expect(plan.projectedNet).toBe("122");
      expect(plan.production?.exchange,role).toBeUndefined();
    }
  }
});

it("binds the independent buyer and release to each exclusive replacement",()=>{
  const m2=structuredClone(m);
  m2.basis!.availableCash="135";
  const book=buyerBook(), result=run(book,m2).production!.exchange!;
  expect(result.orders).toEqual(["n0"]);
  expect(result.substitutes).toHaveLength(1);
  const replacement=result.substitutes![0]!;
  expect(replacement).toMatchObject({orders:["n1"],cash:"60",remaining:"5",payable:"90",
    directPayment:{total:"38",ownPayment:"52",discount:"2",legs:[{buyer:"reader1",order:"n1",amount:"38"}]}});
  const blocked=run({...book,orders:book.orders.map((o,i)=>({...o,encumbered:i===0}))},m2).production!.exchange!;
  expect(blocked.directPayment).toEqual(replacement.directPayment);
  expect(blocked.conditionalNet).toBe(result.conditionalNet);
  const denied={...book,terms:book.terms.map(t=>t.id==="T"?{...t,dealing:{status:"refused",party:"west"}}:t)};
  expect(run(denied,m2).production?.exchange).toBeUndefined();
});

it("makes two simultaneous supplier releases feasible only together under one cash cap",()=>{
  const firm=structuredClone(m);
  firm.basis!.availableCash="90";
  const b=lab();
  const batches=["red","blue"].map(id=>({id,term:id,start:at(7),finish:at(9),cost:"20",outlay:"20"}));
  const orders=batches.flatMap(({id},i)=>[
    {id:"early"+i,sku:"stock",units:1,term:i?"outer":id,proceeds:"15",cost:"1",outlay:"1",ship:at(5),settle:at(10),
     ...(i&&{advance:{buyer:"north",payee:id,discount:"1",irrevocable:true,readyAt:at(6),until:at(4),inspector:"audit"+i}})},
    {id:"final"+i,sku:id,units:1,term:"sale",proceeds:"38",cost:"1",outlay:"1",ship:at(11),settle:at(12)}]);
  const terms=batches.map(({id},i)=>({id,status:"open",expires:at(15),dealing:{party:id,status:"indicative",inspector:"audit"+i,
    batch:id,debit:"20",minimumCash:"0",inspectionCost:"1",until:at(4),acceptsDirectPayment:true}}));
  const book={...b,batches,orders,terms:[...terms,...["sale","outer"].map(id=>({id,status:"open",expires:at(15)}))],
    stock:[{sku:"stock",free:2},{sku:"meter",free:2}],
    movements:batches.flatMap(({id})=>[{batch:id,quantity:-1,sku:"meter"},{batch:id,quantity:1,sku:id}])};
  const choice=run(book,firm),x=choice.production!.exchange!;
  expect(choice.projectedNet).toBe("28");
  expect(x).toMatchObject({gross:"46",cash:"17",remaining:"3",offset:"15",payable:"25",conditionalNet:"59",fee:"2"});
  expect(x.releases).toHaveLength(2);
  expect(x.releases!.find(r=>r.party==="blue")?.directPayment).toMatchObject({total:"14",ownPayment:"6"});
  expect(x.releases!.find(r=>r.party==="red")).toMatchObject({offset:"15",payable:"5",orders:["early0"]});
  expect(new Set(x.orders).size).toBe(2);
  const altered=structuredClone(firm);
  altered.basis!.approvalLimit="45";
  expect(run(book,altered).production?.exchange?.releases).toBeUndefined();
  const withdrawn={...book,orders:orders.map(o=>o.id==="early0"?{...o,encumbered:true}:o)};
  expect(run(withdrawn,firm).production?.exchange?.releases).toBeUndefined();
  expect(run({...book,batches:[batches[0],{...batches[1],start:at(8)}]},firm).production?.exchange?.releases).toBeUndefined();
  expect(run({...book,terms:book.terms.map(t=>t.id==="red"?{...t,dealing:{party:"red",status:"refused"}}:t)},firm)
    .production?.exchange?.releases).toBeUndefined();
});

it("locks bilateral invoices before the first of two dated exchanges, without spending later receipts",()=>{
  const firm=structuredClone(m);
  firm.basis!.availableCash="90";
  const batches=["mill","kiln"].map((id,i)=>({id,term:id,start:at(8-i),finish:at(9),cost:"20",outlay:"20"}));
  const orders=batches.flatMap(({id},i)=>[
    {id:"part"+i,sku:"stock",units:1,term:id,proceeds:"15",cost:"1",outlay:"1",ship:at(5),settle:at(10)},
    {id:"sale"+i,sku:id,units:1,term:"sale",proceeds:"38",cost:"1",outlay:"1",ship:at(11),settle:at(12)}]);
  const terms=batches.map(({id},i)=>({id,status:"open",expires:at(15),dealing:{party:id,status:"indicative",inspector:"audit"+i,
    batch:id,debit:"20",minimumCash:"0",inspectionCost:"1",until:at(4)}}));
  const book={...lab(),batches,orders,terms:[...terms,{id:"sale",status:"open",expires:at(15)}],
    stock:[{sku:"stock",free:2},{sku:"meter",free:2}],
    movements:batches.flatMap(({id})=>[{batch:id,quantity:-1,sku:"meter"},{batch:id,quantity:1,sku:id}])};
  const choice=run(book,firm);
  expect(choice.projectedNet).toBe("28");
  const x=choice.production!.exchange!;
  expect(x).toMatchObject({gross:"46",cash:"16",remaining:"4",offset:"30",payable:"10",conditionalNet:"60",fee:"2",
    at:at(7),batch:"kiln",releases:[{batch:"kiln",at:at(7),orders:["part1"]},{batch:"mill",at:at(8),orders:["part0"]}]});
  expect(exchangeReview(x)).toContain("before dispatch");
  const changed=run({...book,batches:[{...batches[0],start:at(6)},batches[1]]},firm).production!.exchange!;
  expect(changed.batch).toBe("mill");
  expect(changed.digest).not.toBe(x.digest);
  for(const patch of [{ship:at(7)},{settle:at(8)},{encumbered:true}]) {
    const adjusted=orders.map(o=>o.id==="part0"?{...o,...patch}:o);
    expect(run({...book,orders:adjusted},firm).production?.exchange?.releases).toBeUndefined();
  }
  const deny={...book,terms:book.terms.map(t=>t.id==="kiln"?{...t,dealing:{status:"refused",party:"kiln"}}:t)};
  expect(run(deny,firm).production?.exchange?.releases).toBeUndefined();
  const tight=structuredClone(firm);
  tight.basis!.availableCash="85";
  expect(run(book,tight).production?.exchange?.releases).toBeUndefined();
});

it("binds every line of a multi-item invoice to one credit and checks the extra stock",()=>{
  const base=lab();
  const packed={...base,orders:base.orders.map(o=>o.term==="T"?{...o,additional:[{sku:"seal",units:1}]}:o),
    stock:[...base.stock,{sku:"seal",free:4}]};
  const x=run(packed).production!.exchange!;
  expect(x.lots.length).toBeGreaterThan(0);
  expect(x.lots.every(l=>l.additional?.[0]?.sku==="seal" && l.additional[0].units===1)).toBe(true);
  expect(x.lots.reduce((sum,l)=>sum+Number(l.face),0)).toBe(Number(x.offset));
  const short={...packed,stock:[...base.stock,{sku:"seal",free:0}]};
  expect(run(short).production?.exchange).toBeUndefined();
});

it("reprices only the dependencies certified by a separate current reading and survives loss of the feed",()=>{
  const source="2330c702-fbc9-46f7-b295-57ccecead9fc", version="338bfd7f-58eb-443e-9df1-5579563338ac";
  const provider="36df65ee-8741-4b55-80cf-a11bc855e5ac", observed="32599bcf-7089-4c89-95ca-c4edc87b45e4";
  const s=lab();
  Object.assign(s.batches[0]!, {requires:[{source:provider,key:"drift",unit:"mm",maximum:"0.02"}]});
  Object.assign(s.terms[0]!.dealing!,{requires:[{source:provider,key:"clearing",unit:"EUR",maximum:"90"}]});
  const reading={forVersion:version,observedAt:at(1),through:at(18)};
  const drift={...reading,key:"drift",unit:"mm",lower:"0.01",upper:"0.02"};
  const floor={...reading,key:"clearing",unit:"EUR",lower:"85",upper:"90"};
  const review=(operatingReadings:unknown[],from=provider,snapshot:unknown=s) => {
    const data=readOperations(m,[{source,version,snapshot},
      {source:from,version:observed,snapshot:{companyId,currency:"EUR",validUntil:at(20),operatingReadings}}],now);
    return data && Proposal.parse(productionProposal(data,m,now,availableHeadroom(m))).production;
  };
  expect(review([drift,floor])?.exchange?.conditionalNet).toBe("158");
  for(const change of [{upper:"0.020000000001"},{unit:"cm"},{through:at(8)},{observedAt:at(2)},
    {forVersion:observed},{lower:"1"}]){
    const p=review([{...drift,...change},floor]);
    expect(p?.preferred.net).toBe("122");
    expect(p?.exchange).toBeUndefined();
  }
  for(const readings of [[drift,drift,floor],[drift],[floor],[drift,{...floor,upper:"90.00001"}]]) {
    const p=review(readings);
    expect(p?.preferred.net).toBe("122");
    expect(p?.exchange).toBeUndefined();
  }
  expect(review([floor,drift],source)?.exchange).toBeUndefined();
  const sensor={source:provider,version:observed,snapshot:{companyId,currency:"EUR",
    validUntil:at(2),operatingReadings:[floor,drift]}};
  const book={source,version,snapshot:s};
  const previous=readOperations(m,[book,sensor],now)!;
  expect(previous.validUntil).toEqual(at(2));
  expect(productionProposal(previous,m,Date.parse(at(2)),availableHeadroom(m))).toBeUndefined();
  const stale=readOperations(m,[book,sensor],Date.parse(at(2)))!;
  expect(productionProposal(stale,m,Date.parse(at(2)),availableHeadroom(m))?.production?.exchange).toBeUndefined();
  expect(readOperations(m,[book,{...sensor,snapshot:{...sensor.snapshot,companyId:observed}}],now)).toBeUndefined();
  expect(readOperations(m,[book,{...sensor,snapshot:{...sensor.snapshot,currency:"CAD"}}],now)).toBeUndefined();
  const forged=readOperations(m,[{version,snapshot:s},sensor],now)!;
  expect(productionProposal(forged,m,now,availableHeadroom(m))?.production?.exchange).toBeUndefined();
  const missing=readOperations(m,[{source,version,snapshot:s}],now)!;
  const held=productionProposal(missing,m,now,availableHeadroom(m))!;
  expect(held.production?.preferred.net).toBe("122");
  expect(held.production?.exchange).toBeUndefined();
  expect(held.experiment).toContain("drift");
  const ordinary=structuredClone(m);
  ordinary.basis!.availableCash="180";
  const funded=readOperations(ordinary,[{source,version,snapshot:s},
    {source:provider,version:observed,snapshot:{companyId,currency:"EUR",validUntil:at(20),operatingReadings:[drift]}}],now)!;
  expect(productionProposal(funded,ordinary,now,availableHeadroom(ordinary))?.production?.preferred.net).toBe("161");
});

it("recalculates the whole portfolio when an observation disqualifies the best paying order",()=>{
  const s=lab(), provider="181f22b9-675e-4cdf-b430-c025180cdede";
  Object.assign(s.orders[0]!,{requires:[{source:provider,key:"margin",unit:"kPa",minimum:"1.01"}]});
  const result=run(s);
  expect(result.production?.preferred.orders).toEqual(["n1","n2","n3"]);
  expect(result.production?.exchange?.orders).toEqual(["n1","n2"]);
  expect(result.production?.exchange?.conditionalNet).toBe("114");
});

it("compares source identities as UUIDs and retains vetoes on measurement feeds in either order",()=>{
  const source="bd76e2fc-8729-4a04-bbab-cfd7feb42742", version="928a415e-5df3-4dfd-9215-54ee7f9e9429";
  const remote="4d982171-4963-4bc6-af71-eeaa5e681ea8", edition="adf452d5-15a4-40d7-be21-69953435320a";
  const snapshot=lab();
  Object.assign(snapshot.batches[0]!,{requires:[{source:remote,key:"lift",unit:"kg",minimum:"8"}]});
  const counter={key:"lift",unit:"kg",lower:"8",upper:"9",observedAt:at(1),through:at(15),forVersion:version};
  const sensor={source:remote,version:edition,snapshot:{companyId,currency:"EUR",validUntil:at(20),operatingReadings:[counter]}};
  const book={source,version,snapshot};
  const quote=(xs:Parameters<typeof readOperations>[1])=>{
    const data=readOperations(m,xs,now);
    return data && productionProposal(data,m,now,availableHeadroom(m))?.production;
  };
  const veto={...sensor,exchangeRefused:true};
  for(const xs of [[book,veto],[veto,book]]) {
    const p=quote(xs);
    expect(p?.preferred.net).toBe("122");
    expect(p?.exchange).toBeUndefined();
  }
  expect(quote([{...book,source:remote.toUpperCase()},sensor])).toBeUndefined();
  expect(quote([book,{...sensor,version:version.toUpperCase()}])).toBeUndefined();
  expect(quote([book,{...sensor,source:remote.toUpperCase()}])?.exchange?.conditionalNet).toBe("158");
  const other={...counter,lower:"0",upper:"1",forVersion:version.toUpperCase()};
  expect(quote([book,{...sensor,snapshot:{...sensor.snapshot,operatingReadings:[other,counter]}}])?.exchange).toBeUndefined();
});

it.each([false, true])("surfaces a better conditional inquiry without funding its ordinary plan (idle %s)", idle => {
  const book = lab();
  if (idle) for (const o of book.orders) if (o.sku === "returnable") o.cost = o.proceeds;
  const candidate = run(book);
  const quote = candidate.production!.exchange!;
  expect(quote?.stage).toBe("draft");
  expect(candidate.projectedNet).toBe(idle ? "0" : "122");
  const rival = Proposal.parse({ key: "record/alternative", activity: "capacity", lever: "Capacity",
    source: "Independent estimate", experiment: "Check available labor", exposure: "labor",
    projectedNet: idle ? "10" : "145", cashRequired: "15", posts: [1], objections: [] });
  const challenge = (other = rival, terms = m, time = now) =>
    challengeStrategies(terms, [candidate, other], "200", [], undefined, new Date(time));
  const result = challenge();
  expect(result.selected).toEqual([rival.key]);
  expect(result.uncovered).toBe(idle ? "190" : "55");
  const offer = result.proposals[0]!;
  if (idle) expect(offer.objections).toContain("Nonpositive contribution after costs");
  expect(offer.production!.exchange).toMatchObject({ digest: quote.digest, versus: rival.projectedNet });
  const brief = { current: { ...result, mandate: m, revision: 3, research: [], unknowns: [],
    next: { kind: "review", reason: "Retain the funded fallback" } }, events: [], now: new Date(now) } as unknown as MandateBrief;
  const answer = (time: number) => answerMandate({ ...brief, now: new Date(time) }, "inventions", "What changed?");
  expect(answer(now)).toContain("Conditional net EUR " + quote.conditionalNet + " versus EUR " + rival.projectedNet);
  expect(answer(now)).toContain("permission remain unverified");
  expect(answer(Date.parse(quote.until))).not.toContain("Conditional net");
  expect(challenge({ ...rival, projectedNet: quote.conditionalNet }).proposals[0]!.production!.exchange).toBeUndefined();
  expect(challenge(rival, m, Date.parse(quote.until)).proposals[0]!.production!.exchange).toBeUndefined();
  for (const reserved of ["pricing", "contact", "procurement", "capacity"]) {
    const terms = structuredClone(m);
    terms.basis!.reservedDecisions = [reserved];
    expect(challenge(rival, terms).proposals[0]!.production!.exchange).toBeUndefined();
  }
});
