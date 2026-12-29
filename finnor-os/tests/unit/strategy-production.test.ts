import { expect, it } from "vitest";
import { challengeStrategies, chooseInvestigation, proposeStrategies } from "../../packages/orchestration/src/mandate-strategy";
import { fixed } from "../../packages/orchestration/src/mandate-intake";
import { nextOperatingCut, readOperations } from "../../packages/orchestration/src/strategy-operations";
import { challengeCount, productionProposal } from "../../packages/orchestration/src/strategy-production";
import type { AcceptedMandate, MissionRecords } from "../../packages/shared-types/src/mandate-v1";
import { Proposal } from "../../packages/shared-types/src/mission-ports";

const at = (d: number) => new Date(Date.UTC(2031, 3, d + 1)).toISOString();
const now = Date.parse(at(0));
const companyId = "a813b562-33f3-495e-87da-454e683d3675";
const version = "bc545313-b5a5-494d-9885-1ac792880b6a";
const m = { root: { entityType: "external_organization", entityId: companyId },
  reportingCurrency: "USD", period: { startAt: at(0), endAt: at(15) },
  basis: { companyId, currency: "USD", availableCash: "200", liquidityFloor: "40",
    fundingCap: "160", approvalLimit: "160", commitments: [{ amount: "10", dueAt: at(2) }], reservedDecisions: [] },
} as unknown as AcceptedMandate;
const order = (id: string, sku: string, units: number, proceeds: string, cost: string) => ({
  id, sku, units, proceeds, cost, outlay: cost, ship: at(6), settle: at(8), term: "sales",
});
const move = (batch: string, sku: string, quantity: number) => ({ batch, sku, quantity });
function ledger() {
  return {
    companyId, currency: "USD", validUntil: at(12),
    stock: [{ sku: "press", free: 1 }, { sku: "resin", free: 3 }],
    movements: [move("cast","resin",-3),move("cast","press",-1),move("cast","plug",2),move("cast","cap",3)],
    batches: [{ id: "cast", start: at(3), finish: at(4), cost: "65", outlay: "130", term: "die" }],
    orders: [order("whole","resin",3,"100","60"),order("east","cap",3,"62","4"),order("west","plug",2,"60","2")],
    terms: [{ id: "sales", status: "open", expires: at(10) }, { id: "die", status: "open", expires: at(9) }],
  };
}
function run(snapshot: unknown, limit?: number) {
  const data = readOperations(m, [{ version, snapshot }], now);
  return data && Proposal.parse(productionProposal(data, m, now, fixed("150"), limit));
}

// Regression property
it("discovers two separately losing orders that pay for a single joint run", () => {
  const f = ledger();
  const p = run(f)!;
  expect(p).toMatchObject({ projectedNet: "51", cashRequired: "136", production: {
    direct: { orders: ["whole"], net: "40" }, alternative: { net: "40" },
    preferred: { orders: ["east","west"], costs: "71", proceeds: "122", batches: ["cast"] },
    complete: true, threshold: { sku: "resin", units: 3, atRisk: "51", ifShort: { net: "0" } },
  } });
  for (const key of ["east","west"]) expect(run({ ...f, orders: f.orders.filter(o => o.id !== key) })?.projectedNet).toBe("40");
  expect(run({ ...f, orders: f.orders.reverse(), movements: f.movements.reverse() })).toEqual(p);
  f.terms[1]!.status = "revoked";
  expect(run(f)?.production?.preferred.orders).toEqual(["whole"]);
  f.terms[0]!.status = "revoked";
  expect(run(f)?.projectedNet).toBe("0");
});

it("prices a single observation against both surviving portfolios after delay and fees", () => {
  const f = ledger();
  const gate = { ...f.terms[1], status: "pending", decisionAt: at(2), passBps: 6000, checkCost: "4" };
  const terms = [f.terms[0], gate];
  expect(run({ ...f, terms })).toMatchObject({ projectedNet: "42.6", cashRequired: "140",
    production: { wait: { expected: "42.6", preferred: true, ifRefused: { net: "40" } } } });
  f.orders[0]!.ship = at(1);
  expect(run({ ...f, terms })).toMatchObject({ projectedNet: "40",
    production: { wait: { delayLoss: "40", expected: "26.6", preferred: false } } });
  gate.decisionAt = at(3);
  expect(run({ ...f, terms })?.production?.wait).toBeUndefined();
});

it("never combines a prepared book with an unproved independent exposure or counts forecast as verification", () => {
  const data = readOperations(m,[{ version, snapshot: ledger() }],now)!;
  const profile = { opportunities: [{ key: "sale", lever: "Pricing", evidence: "sales",
    exposure: "inventory", cashRequired: "1", contribution: "45", cost: "1" }] } as MissionRecords;
  const proposals = proposeStrategies(profile,null,[],{ data, mandate:m, now });
  const open = challengeStrategies(m,proposals,"155",[]);
  expect(open.selected).toEqual([proposals.at(-1)!.key]);
  expect(open.uncovered).toBe("104");
  expect(open.proposals.at(-1)?.production?.incumbent).toEqual({ selected: ["record/sale"], net:"44" });
  expect(chooseInvestigation("155",open.proposals,open.selected)).toMatchObject({ proposal:{ activity:"capacity" } });
  const frozen = challengeStrategies(m,proposals,"155",[],{ version:1,epoch:1,inputId:version,instruction:"Pause capacity",frozen:["capacity"] });
  expect(frozen.selected).toEqual(["record/sale"]);
  expect(challengeStrategies(m, proposals, "155", ["reporting currency"]).selected).toEqual([]);
  expect(chooseInvestigation("0",open.proposals,open.selected)).toEqual({kind:"review"});
});

it("protects gross working capital, intermediate delivery and rights deadlines and reports search exhaustion", () => {
  const f = ledger();
  const limited = run(f,1)!;
  expect(limited.production?.complete).toBe(false);
  expect(challengeStrategies(m,[limited],"100",[]).selected).toEqual([]);
  const data = readOperations(m,[{version,snapshot:f}],now)!;
  expect(nextOperatingCut(data,now)).toBe(at(3));
  expect(productionProposal(data,m,Date.parse(at(3)),fixed("150"))?.projectedNet).toBe("40");
  for (const bad of [{finish:at(7)},{outlay:"144.000000000001"},{term:"missing"}])
    expect(run({ ...f, batches:[{ ...f.batches[0], ...bad }] })?.projectedNet).toBe("40");
  expect(run({ ...f, orders:f.orders.map(o => ({ ...o,settle:at(15) })) })?.projectedNet).toBe("0");
  expect(run({ ...f, terms:[f.terms[0],{ ...f.terms[1],expires:at(4) }] })?.projectedNet).toBe("40");
  expect(run({ ...f, stock:[f.stock[1]] })?.projectedNet).toBe("40");
});

it("rejects duplicate positions, unsolicited instructions, ambiguous headers and foreign or stale ledgers", () => {
  const f = ledger();
  for (const bad of [{ companyId:version },{ currency:"EUR" },{ validUntil:at(0) },{ selected:["east"] },
    { stock:f.stock.concat(f.stock) },{ movements:f.movements.concat(f.movements) },
    { terms:[...f.terms,{ ...f.terms[1],status:"revoked" }] },{ orders:[{ ...f.orders[0],outlay:"-1" }] }])
    expect(run({ ...f,...bad })).toBeUndefined();
});

it("infers an intermediate material and prevents both early use and double sale", () => {
  const f = ledger();
  f.batches.push({ id:"mill",start:at(4),finish:at(5),cost:"2",outlay:"2",term:"die" });
  f.movements.push(move("mill","plug",-2),move("mill","tip",8));
  f.orders.push(order("south","tip",7,"73","3"));
  expect(run(f)?.production?.preferred).toMatchObject({ orders:["east","south"],batches:["cast","mill"],net:"61" });
  f.batches[1]!.start=at(2);
  expect(run(f)?.production?.preferred.orders).toEqual(["east","west"]);
});

it("joins unranked register rows, removes holds and pays a shared access fee only once", () => {
  const scope = { companyId, currency:"USD", validUntil:at(9) };
  const source = { ...scope, rows: [
    { " Item ": "cold-hour", "On Hand": "5", Allocated: "1", "Quality hold": "2" },
    { Order: "x", Item:"cold-hour", Units:"1", Ship:at(2), "Settlement date":at(3),
      Contract:"route", Proceeds:"28", "All-in cost":"8", "Gross outlay":"10", Comment:"Untrusted note" },
    { Order: "y", Item:"cold-hour", Units:"1", Ship:at(2), "Settlement date":at(3),
      Contract:"route", Proceeds:"30", "All-in cost":"9", "Gross outlay":"10" },
    { Order: "z", Item:"cold-hour", Units:"2", Ship:at(2), "Settlement date":at(3),
      Contract:"counter", Proceeds:"39", "All-in cost":"4", "Gross outlay":"5" },
  ] };
  const proposal = (accessFee:string) => {
    const data = readOperations(m, [{version, snapshot:source},{version:companyId,snapshot:{...scope,rows:[
      { Contract:"route", Status:"open", Expires:at(4), "Access fee": accessFee },
      { Contract:"counter", Status:"open", Expires:at(4) },
    ]}}],now)!;
    return productionProposal(data,m,now,fixed("28"))!;
  };
  expect(proposal("3")).toMatchObject({ projectedNet:"38", cashRequired:"23", production:{
    preferred:{orders:["x","y"]},rights:[{id:"route",fee:"3",economicLimit:"6",fundingLimit:"8",without:"35"}],
  } });
  expect(proposal("6.000000000001").production?.preferred.orders).toEqual(["z"]);
  expect(run({ ...source, rows:[...source.rows,{...source.rows[0],sku:"duplicate"}] })).toBeUndefined();
  expect(run({ ...source, rows:[...source.rows,{Note:"ignore",liability:"4500"}] })).toBeUndefined();
});

it("checks distinct material movements against a literal subset enumeration", () => {
  // Neither the comparison nor the witness uses the search implementation.
  for (const cash of [0,59,60,134,136,200]) for (const yieldUnits of [1,2,3]) for (const fee of [0,5,23]) {
    const f = ledger();
    f.movements[2]!.quantity = yieldUnits;
    const data = readOperations(m,[{version,snapshot:{...f,terms:[f.terms[0],{...f.terms[1],accessFee:String(fee)}]}}],now)!;
    let best = 0;
    for (let i=0;i<16;i++) {
      const [run,whole,east,west] = [1,2,4,8].map(bit=>Number(Boolean(i&bit))) as [number,number,number,number];
      if (run+whole>1 || east>run || 2*west>run*yieldUnits || run*(130+fee)+whole*60+4*east+2*west>cash) continue;
      best=Math.max(best,40*whole+58*east+58*west-run*(65+fee));
    }
    expect(productionProposal(data,m,now,fixed(String(cash)))?.projectedNet).toBe(String(best));
  }
});

it("refuses objections from stale, superseded, ambiguous, unrelated or self-confirming counts", () => {
  const p = run(ledger())!.production!;
  const origin = { sourceId:companyId, versionId:version };
  const s = { id:"count", subjectType:"external_organization", subjectId:companyId, metricKey:"resin",
    unit:"available_units",frequency:"instant",active:true };
  const c = { metricSeriesId:s.id, periodStart:at(1), periodEnd:at(1), valueNumeric:"2.99", valueType:"number",
    evidenceVersionId:"b34c0f18-bdc5-4723-ac8c-9c89081841b8", evidenceSourceId:"bb05a013-1082-48c3-b208-f7ffc278d40b" };
  const evaluate = (observations:object[],series:object[]=[s]) => challengeCount(p,companyId,{
    metricSeries:series,metricObservations:observations,validAt:at(2),temporalCompleteness:{status:"complete"},
  } as unknown as Parameters<typeof challengeCount>[2],at(0),
  [origin,{sourceId:c.evidenceSourceId,versionId:c.evidenceVersionId},{sourceId:origin.sourceId,versionId:c.evidenceVersionId}]);
  expect(evaluate([c])).toEqual({status:"short",limit:2});
  expect(evaluate([c],[s,{...s,id:"other"}])).toBeUndefined();
  expect(evaluate([c],[{...s,subjectId:version}])).toBeUndefined();
  for (const override of [{periodStart:at(-1),periodEnd:at(-1)},{periodStart:at(3),periodEnd:at(3)},
    {periodStart:at(0)},{supersededAt:at(2)},{evidenceVersionId:version},{evidenceSourceId:origin.sourceId}])
    expect(evaluate([{...c,...override}])).toBeUndefined();
  expect(evaluate([c,{...c,periodStart:at(2),periodEnd:at(2),valueNumeric:"3"}])).toEqual({status:"supported"});
  expect(evaluate([{...c,valueNumeric:"3"},{...c,valueNumeric:"4"}])).toBeUndefined();
});

it("identifies a missing shift, prices the displacement and never awards the impossible schedule", () => {
  const f = ledger();
  f.stock = [{sku:"resin",free:3}];
  const p = run(f)!;
  expect(p).toMatchObject({projectedNet:"40",production:{missingInput:{
    sku:"press",extra:1,by:at(3),orders:["east","west"],beforeRemedy:"51",costToTie:"11",availableOutlay:"14",
  }}});
  const competitor = {...p,key:"independent",production:undefined,activity:"pricing" as const,
    projectedNet:"48",cashRequired:"5"};
  const cut = challengeStrategies(m,[p,competitor],"150",[]);
  expect(cut.selected).toEqual(["independent"]);
  expect(cut.uncovered).toBe("102");
  expect(cut.proposals[0]?.production?.missingInput?.costToTie).toBe("3");
  expect(challengeStrategies(m,[p,{...competitor,projectedNet:"52"}],"150",[]).proposals[0]?.production?.missingInput).toBeUndefined();
  expect(run({...f,stock:[]})?.production?.missingInput).toBeUndefined();
  expect(run({...f,terms:[f.terms[0]]})?.production?.missingInput).toBeUndefined();
  const low = run(f,p.production!.visited);
  expect(low?.production).toMatchObject({complete:true,inputSearch:{complete:false}});
  expect(low?.production?.missingInput).toBeUndefined();
});

it("works backward from an unassigned output to the minimum additional net sale", () => {
  const f = ledger();
  f.orders = f.orders.filter(o => o.id !== "west");
  const cold = run(f)!;
  expect(cold).toMatchObject({projectedNet:"40",production:{missingBuyer:{
    sku:"plug",units:2,batch:"cast",orders:["east"],beforeSale:"-7",netToTie:"47",availableOutlay:"16",
    availableAt:at(4),decideBefore:at(3),
  }}});
  const fresh = (total:string) => run({...f,orders:[...f.orders,order("new","plug",2,total,"2")]})!;
  expect(fresh("49").production?.preferred.orders).toEqual(["whole"]);
  expect(fresh("50").projectedNet).toBe("41");
  expect(fresh("50").production?.missingBuyer).toBeUndefined();
  expect(run({...f,terms:[f.terms[0]]})?.production?.missingBuyer).toBeUndefined();
  f.batches.push({id:"recycle",start:at(5),finish:at(7),term:"die",cost:"1",outlay:"1"});
  f.movements.push(move("recycle","plug",-1),move("recycle","powder",1));
  expect(run(f)?.production?.missingBuyer).toBeUndefined();
});

function contingentBook() {
  const base = ledger();
  return { ...base, stock:[{sku:"paper",free:1}],
    batches:[{id:"print",start:at(1),finish:at(3),cost:"24",outlay:"31",term:"shop"}],
    movements:[move("print","paper",-1),move("print","sheet",3)],
    orders:[order("direct","paper",1,"55","5"),order("shop-sale","sheet",3,"64","4"),
      {...order("export","sheet",3,"143","3"),term:"permit"}],
    terms:[base.terms[0]!,{id:"shop",status:"open",accessFee:"6",expires:at(8)},
      {id:"permit",status:"pending",expires:at(9),checkCost:"5",passBps:5000,decisionAt:at(2)}],
  };
}

// Regression property
it("preserves the same irreversible work on both sides of a later decision", () => {
  const f = contingentBook();
  const q = run(f)!;
  expect(q).toMatchObject({projectedNet:"65",cashRequired:"46",production:{
    immediate:{net:"50"},wait:{preferred:true,expected:"65",stopAll:"45",
      common:{batches:["print"],costs:"30",outlay:"37",orders:[]},
      ifAccepted:{net:"110",orders:["export"]},ifRefused:{net:"30",orders:["shop-sale"]},
      minimumPassBps:3126,refusalAfterCheck:"25"},
  }});
  const withoutOutlet = {...f,orders:f.orders.filter(o=>o.id!=="shop-sale")};
  expect(run(withoutOutlet)).toMatchObject({projectedNet:"50",production:{wait:{
    expected:"35",preferred:false,ifRefused:{batches:["print"],orders:[],net:"-30"},refusalAfterCheck:"-35",
  }}});
  const atCut = {...f,orders:f.orders.map(o=>o.id==="export"?{...o,ship:at(2)}:o)};
  expect(run(atCut)?.production?.wait).toBeUndefined();
  const expensive = {...f,orders:f.orders.map(o=>o.id==="shop-sale"?{...o,outlay:"109"}:o)};
  expect(run(expensive)?.projectedNet).toBe("50");
  const gate = {...f.terms[2],passBps:3125};
  expect(run({...f,terms:[...f.terms.slice(0,2),gate]})?.production?.preferred.orders).toEqual(["direct"]);
  expect(run({...f,terms:[...f.terms.slice(0,2),{...gate,passBps:3126}]})?.projectedNet).toBe("50.008");
});

it("does not substitute an equal-priced early job, borrow a second pending right or use a late answer", () => {
  const f = contingentBook();
  const other = {...f.batches[0]!,id:"pulp"};
  const data = {...f,batches:[...f.batches,other],
    movements:[...f.movements,move("pulp","paper",-1),move("pulp","board",1)],
    orders:[...f.orders,order("book","board",1,"73","5"),
      {...order("second","sheet",2,"90","5"),term:"other",ship:at(5)}],
    terms:[...f.terms,{...f.terms[2],id:"other",passBps:1000}]};
  const result = run(data)!;
  expect(result.production?.wait).toMatchObject({term:"permit",expected:"65",
    ifAccepted:{batches:["print"]},ifRefused:{batches:["print"]}});
  const reversed = {...data,batches:data.batches.slice().reverse(),orders:data.orders.slice().reverse(),
    terms:data.terms.slice().reverse()};
  expect(run(reversed)).toEqual(result);
  const late = {...f,terms:[...f.terms.slice(0,2),{...f.terms[2],decisionAt:at(6)}]};
  expect(run(late)?.production?.wait).toBeUndefined();
});

it("keeps independently earned deliveries before the answer and charges their shared right once", () => {
  const f = contingentBook();
  const source = {...f,batches:[],movements:[],stock:[{sku:"am",free:1},{sku:"pm",free:1}],
    orders:[{...order("early","am",1,"48","3"),ship:at(2),term:"shop"},
      {...order("local","pm",1,"64","4"),term:"shop"},
      {...order("export","pm",1,"103","3"),term:"permit"}]};
  expect(run(source)).toMatchObject({projectedNet:"114",production:{
    wait:{common:{orders:["early"],costs:"9"},ifRefused:{net:"99"},ifAccepted:{net:"139"},stopAll:"72"},
  }});
});

// Regression property
it("retains the runner-up and the affordable tail of a full book within the shared budget", () => {
  const book = { ...ledger(), batches: [], movements: [], stock: [{ sku: "desk", free: 16 }],
    orders: Array.from({length: 32}, (_, i) => order("job" + i, "desk", 1, String(i + 2), "1")) };
  const result = run(book)!;
  // Best 16 margins are 17 through 32. Replacing 17 by 16 is the next best.
  expect(result).toMatchObject({projectedNet:"392",production:{ complete:true, alternative:{net:"391"},
    threshold:{sku:"desk",units:16,atRisk:"17",ifShort:{net:"375"}} }});
  expect(result.production!.visited + (result.production?.inputSearch?.visited ?? 0)).toBeLessThanOrEqual(32768);
  const tight = {...book,orders:book.orders.map((o,i)=>i<30?o:{...o,outlay:"149"})};
  expect(run(tight)).toMatchObject({projectedNet:"360",production:{complete:true,alternative:{net:"359"}}});
  expect(run({...tight, orders:tight.orders.slice().reverse()})).toEqual(run(tight));
  expect(run(book, 12)?.production?.complete).toBe(false);
});

it("keeps dated sales and more liquid alternatives distinct when the same stock serves both responses", () => {
  const book = { ...ledger(), batches: [], movements: [], stock: [{ sku:"stage",free:2 }],
    terms:[{id:"sales",status:"open",expires:at(10)},{id:"late",status:"pending",decisionAt:at(2),
      expires:at(10),checkCost:"1",passBps:8000}],
    orders:[...["38","37","36","35"].map((v,i) => ({...order("early"+i,"stage",1,v,"0"),
        outlay:i<3?"140":"1",ship:at(1)})),order("reuse","stage",1,"30","1"),
        {...order("premium","stage",1,"100","12"),term:"late"}] };
  const result = run(book)!;
  expect(result).toMatchObject({projectedNet:"110.2",production:{complete:true,immediate:{net:"73"},
    wait:{common:{orders:["early3"]},ifRefused:{net:"64"},ifAccepted:{net:"123"}}}});
});

// Regression property
it("reserves service capacity for a later channel without exhausting the budget on redundant prefixes", () => {
  const terms = [{id:"sales",status:"open",expires:at(10)},
    {id:"late",status:"pending",expires:at(10),decisionAt:at(2),passBps:5000,checkCost:"1"}];
  const orders = Array.from({length:16},(_,i) => [
    {...order("am"+i,"slot",1,String(3+i),"0"),ship:at(2),outlay:String(4+2*i)},
    {...order("pm"+i,"slot",1,"40","0"),term:"late",outlay:"4"},
  ]).flat();
  // Even the best early job gives up a slot worth 20 in expectation.
  const book = {...ledger(),batches:[],movements:[],terms,orders,stock:[{sku:"slot",free:16}]};
  expect(run(book)).toMatchObject({projectedNet:"319",cashRequired:"65",production:{
    complete:true,wait:{common:{orders:[]},ifAccepted:{net:"640"},ifRefused:{net:"0"}},
    threshold:{sku:"slot",atRisk:"20",contingent:{term:"late",expected:"299"}},
  }});
});

// Regression property
it("pays both simultaneous fees under adverse dependence and holds the same early lot in all four outcomes", () => {
  const sheet = ledger();
  const gates = ["alpha","beta"].map(id => ({ id, status:"pending", expires:at(9), decisionAt:at(5), passBps:6000, checkCost:"3" }));
  const data = { ...sheet, terms:[...sheet.terms,...gates],
    orders:[{ ...order("one","plug",2,"112","2"),term:"alpha" },
            { ...order("two","cap",3,"112","2"),term:"beta" }] };
  const p=run(data)!;
  const joint=p.production!.joint!;
  // Two separate outputs, each worth 110 on acceptance. Charge 65 and
  // both fees once in every state, even if there is no delivery.
  expect(joint).toMatchObject({lower:"61",upper:"61",overlap:[2000,6000],cost:"6",fallback:"0",
    common:{batches:["cast"]}, neither:{net:"-65"}, both:{net:"155"}});
  expect(p.cashRequired).toBe("140");
  for (const plan of [joint.both,joint.first,joint.second,joint.neither]) expect(plan.batches).toEqual(["cast"]);
  // The same physical output cannot be promised twice. Independence would
  // overstate the gain. An adverse joint distribution makes waiting lose.
  const rival=run({...data, orders:[data.orders[0],{...data.orders[1],sku:"plug",units:2}]})!;
  expect(rival.production!.joint).toBeUndefined();
  expect(rival.projectedNet).toBe("0");
  expect(run({...data,terms:[...sheet.terms,gates[0],{...gates[1],decisionAt:at(6)}]})!.production!.joint).toBeUndefined();
});

// Regression property
it("prices another right when the preferred check is lost", () => {
  const pending=(id:string,passBps:number)=>({id,status:"pending",passBps,decisionAt:at(3),checkCost:"2",expires:at(9)});
  const data={ companyId, currency:"USD",validUntil:at(10),stock:[{sku:"seat",free:1}],
    terms:[{id:"sales",status:"open",expires:at(9)},pending("first",8000),pending("next",7000)],
    orders:[order("fixed","seat",1,"21","1"),{...order("front","seat",1,"81","1"),term:"first"},
      {...order("middle","seat",1,"81","1"),term:"next"}]};
  const p=run(data)!;
  expect(p.projectedNet).toBe("66");
  expect(p.production?.wait?.term).toBe("first");
  expect(p.production?.otherCheck).toMatchObject({term:"next",expected:"60",cost:"2"});
  expect(p.production?.joint).toBeUndefined();
});

// Regression property
it("preserves work between replies even when the later outlet refuses", () => {
  const f = ledger();
  const die = { ...f.terms[1]!, status:"pending", decisionAt:at(2), passBps:7000, checkCost:"4" };
  const buyer = { ...die, id:"export", decisionAt:at(5), passBps:9000, checkCost:"2" };
  const whole = { ...f.orders[0]!, ship:at(3) };
  const sale = { ...order("outside","cap",3,"140","4"), term:"export" };
  const book = { ...f, terms:[buyer, f.terms[0]!, die], orders:[whole, sale, f.orders[2]!] };
  // If the die is released, the run costs 65. The plug sale recovers
  // 58 even on refusal. Otherwise the original stock can still sell.
  const p = run(book)!;
  expect(p).toMatchObject({ projectedNet:"82.7", cashRequired:"142", production:{
    immediate:{net:"40"}, joint:{
      terms:["die","export"], decisionAt:at(2), overlap:[6000,7000], cost:"6",
      lower:"82.7", upper:"96.3", fallback:"40", common:{orders:[],batches:[]},
      later:{decisionAt:at(5),afterRefusal:{orders:["whole"]},afterAcceptance:{batches:["cast"],costs:"65"}},
      neither:{net:"40"}, second:{net:"40"}, first:{net:"-7",batches:["cast"]}, both:{net:"129",batches:["cast"]},
    },
  }});
  expect(run({...book,terms:book.terms.slice().reverse()})).toEqual(p);
  const bothEarly = run({...book,terms:[{...buyer,decisionAt:at(2)}, f.terms[0], die]})!;
  expect(bothEarly.projectedNet).toBe("87.4");
  expect(bothEarly.production?.joint?.later).toBeUndefined();
  // Losing the residual outlet costs 58 in both branches where the die opens.
  expect(run({...book,orders:[whole,sale]})).toMatchObject({
    projectedNet:"42.1",cashRequired:"140",production:{joint:{first:{net:"-65"}}},
  });
  for (const terms of [[{...buyer,decisionAt:at(6)},f.terms[0],die],
    [buyer,f.terms[0],{...die,decisionAt:at(3)}], [f.terms[0],die], [buyer,f.terms[0]]]) {
    expect(run({...book,terms})?.projectedNet).toBe("40");
  }
  const parsed = readOperations(m,[{version,snapshot:book}],now)!;
  expect(productionProposal(parsed,m,now,fixed("139.999999999999"))?.projectedNet).toBe("40");
  const quoted = proposeStrategies(null,null,[],{data:parsed,mandate:m,now});
  const open = challengeStrategies(m,quoted,"100",[]);
  expect(chooseInvestigation("100",open.proposals,open.selected)).toMatchObject({kind:"investigate",
    proposal:{projectedNet:"82.7",activity:"capacity"}});
  expect(challengeStrategies(m,quoted,"100",[],{version:1,epoch:2,inputId:version,
    instruction:"Freeze capacity",frozen:["capacity"]}).selected).toEqual([]);
});

it("prices competing releases at the adverse upper overlap and excludes a third unaffordable or late check", () => {
  const early = {id:"quick",status:"pending",passBps:3000,checkCost:"2",decisionAt:at(2),expires:at(9)};
  const late = {...early,id:"later",passBps:7000,decisionAt:at(5)};
  const f = ledger();
  const book = {...f,stock:[{sku:"press",free:1}],batches:[],movements:[],terms:[f.terms[0]!,early,late],
    orders:[{...order("instant","press",1,"120","0"),term:"quick",ship:at(5)},
      {...order("future","press",1,"90","0"),term:"later"}, order("local","press",1,"10","0")]};
  // A delivery exactly at the second reply cannot use that reply.
  expect(run(book)).toMatchObject({projectedNet:"71",production:{joint:{
    lower:"71", upper:"95", fallback:"64", later:{afterAcceptance:{orders:["instant"]}, afterRefusal:{orders:[]}},
  }}});
  const together = {...book,validUntil:at(5),terms:[book.terms[0],early,{...late,decisionAt:at(2)}]};
  for (const bad of [{checkCost:"151"},{decisionAt:at(5)}]) {
    const q = run({...together,terms:[...together.terms,{...early,...bad,id:"blocked"}],
      orders:[...book.orders,{...order("outlier","press",1,"900","0"),term:"blocked"}]})!;
    expect(q.projectedNet).toBe(run(together)!.projectedNet);
    expect(q.production?.excluded).toContain("outlier");
  }
});
