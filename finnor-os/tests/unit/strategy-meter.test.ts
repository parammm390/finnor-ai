import { expect, it } from "vitest";
import { fixed } from "../../packages/orchestration/src/mandate-intake";
import { sha256 } from "../../packages/planning/src/canonical";
import { randomUUID } from "node:crypto";
import { readStatements, checkMeter, meterProposal } from "../../packages/orchestration/src/strategy-meter";
import { challengeStrategies, chooseInvestigation, availableHeadroom } from "../../packages/orchestration/src/mandate-strategy";
import { Proposal, type ResearchSignal } from "../../packages/shared-types/src/mission-ports";
import type { AcceptedMandate } from "../../packages/shared-types/src/mandate-v1";
import type { PeWorldStateResult } from "../../packages/shared-types/src/operational-queries";

const companyId = randomUUID();
const day = (d: number) => new Date(Date.UTC(2031, 0, d)).toISOString();
const today = new Date(day(2));
const mandate = { root: { entityType: "external_organization", entityId: companyId },
  reportingCurrency: "USD", period: { startAt: day(1), endAt: day(30) },
  basis: { companyId, currency: "USD", availableCash: "90", liquidityFloor: "30",
    fundingCap: "60", approvalLimit: "60", commitments: [{ amount: "8", dueAt: day(7) }], reservedDecisions: [] },
} as unknown as AcceptedMandate;

const item = (zone: string, load: number, carrier = zone) => ({ zone, load, carrier });
function source() {
  const x = item("x", 4), y = item("y", 3), z = item("z", 8);
  const invoices = {
    posted: [[x], [x,y], [x,y,z], [x,item("x",7),y]].map((lines,i) =>
      ({ number: "s"+i, units: [4,7,15,10][i]!, lines })),
    unbilled: [{ number: "repeat", lines: [x,y] }, { number: "east", lines: [x,item("x",5,"a")] }],
  };
  const schedule = {
    dispatches: [item("p",8,"q"),item("p",6,"r"),item("w",5,"t")].map((attributes,i) => ({
      ref:"T"+i, earliest: day(5), latest: day(8), attributes, jointService: true,
      avoidable: ["16","12","10"][i]!, changeCost:"1",
    })),
  };
  const contract = { tariff: { orderBy: day(4), validThrough: day(8),
    jointService:true, unitPrice:"2", setupCost:"1", maxUnits:13 } };
  return { invoices, schedule, contract };
}

type Records = ReturnType<typeof source>;
function meterSheets(data: Records) {
  return Object.values(data).map(d => ({ sourceId: randomUUID(), versionId: randomUUID(),
    contentHash: "d".repeat(64), content: JSON.stringify({ companyId, currency: "USD", account: "south", ...d }) }));
}

function build(data: Records, cash = availableHeadroom(mandate), at = today) {
  const statements = meterSheets(data);
  const docs = readStatements(mandate, statements, +at);
  const p = docs && meterProposal(docs, cash);
  if (!p) return;
  const proposal = Proposal.parse(p);
  const sourceId = randomUUID(), versionId = randomUUID(), observationId = randomUUID();
  const sources: ResearchSignal[] = [...statements.map(s => ({ ...s, topics: [] })),
    { sourceId, versionId, contentHash: "f".repeat(64), topics: [], meterReading: sha256(observationId).slice(7) }];
  const world = { temporalCompleteness: { status: "complete" }, validAt: day(3),
    metricSeries: [{ id: "one", subjectType: "external_organization", subjectId: companyId,
      frequency:"instant", metricKey: proposal.meter!.ticket, unit:"billed_units", active:true }],
    metricObservations: [{ id:observationId, metricSeriesId:"one", periodStart:day(2), periodEnd:day(2), valueType:"number",
      valueNumeric:"5", evidenceSourceId:sourceId, evidenceVersionId:versionId }] } as unknown as PeWorldStateResult;
  const read = () => {
    checkMeter(proposal, companyId, world, day(1), sources, randomUUID());
    return Proposal.parse(proposal);
  };
  return { proposal, world, read, sources };
}
const incumbent = Proposal.parse({ key:"record/service", lever:"Pricing", activity:"pricing", experiment:"Compare prices",
  projectedNet:"8", cashRequired:"3", objections:[], source:"Existing quote", exposure:"rates" });
const challenge = (p: typeof incumbent) => challengeStrategies(mandate, [incumbent,p], "120", [], undefined, today);

it.each([
  { entityType: "external_organization", entityId: "12345678-abcd-4321-8abc-123456789abc" },
  { entityType: "pe_fund", entityId: companyId },
  null,
] as const)("rejects a statement book without the corresponding company root (%j)", root => {
  expect(readStatements({ ...mandate, root }, meterSheets(source()), +today)).toBeUndefined();
});

it.each(["sourceId", "versionId", "ticket", "dispatch"] as const)("rejects a case-variant duplicate %s", field => {
  const data = source();
  if (field === "ticket") {
    data.invoices.posted[0]!.number = "INV-01";
    data.invoices.unbilled[0]!.number = "inv-01";
  }
  if (field === "dispatch") {
    data.schedule.dispatches[0]!.ref = "D1";
    data.schedule.dispatches[1]!.ref = "d1";
  }
  const sheets = meterSheets(data);
  if (field === "sourceId" || field === "versionId") {
    sheets[0]![field] = " 12345678-ABCD-4321-8ABC-123456789ABC ";
    sheets[1]![field] = "12345678-abcd-4321-8abc-123456789abc";
  }
  expect(readStatements(mandate, sheets, +today)).toBeUndefined();
});

it("treats equivalent company, currency and account casing as one perimeter", () => {
  const sheets = meterSheets(source());
  sheets[1]!.content = JSON.stringify({ ...JSON.parse(sheets[1]!.content),
    companyId: companyId.toUpperCase(), currency: "usd", account: "SOUTH" });
  const scoped = { ...mandate, root: { ...mandate.root!, entityId: companyId.toUpperCase() } };
  expect(readStatements(scoped, sheets, +today)).toBeDefined();
});

it.each([
  { account: "South-East" }, { account: "south " }, { currency: "eur" }, { currency: "Usd " },
  { companyId: "12345678-ABCD-4321-8ABC-123456789ABC" }, { companyId: ` ${companyId}` },
])("rejects a mixed or malformed sheet perimeter (%j)", fields => {
  const sheets = meterSheets(source());
  sheets[2]!.content = JSON.stringify({ ...JSON.parse(sheets[2]!.content), ...fields });
  expect(readStatements(mandate, sheets, +today)).toBeUndefined();
});

// Regression property
it("tests a disputed billing unit before displacing the incumbent and prices the whole cover", () => {
  const { proposal, read } = build(source())!;
  const before = challenge(proposal);
  expect(before.selected).toEqual(["record/service"]);
  expect(before.uncovered).toBe("112");
  // A question may be worth checking without being worth any booked amount.
  expect(before.proposals.find(p => p.meter)?.allocation).toBeUndefined();
  const first = chooseInvestigation("120", before.proposals, before.selected, today);
  expect(first).toMatchObject({proposal:{ projectedNet:null, meter:{ticket:"east",tested:2} }});
  // The third dispatch costs more to move than to keep. The remaining
  // two avoid 28 and cost 2 * 8 + 1 + 1 + 1. No single switch is viable.
  const after = read();
  expect(after).toMatchObject({ projectedNet:"9",cashRequired:"19",meter:{result:{status:"consistent", units:5}} });
  expect(after.meter?.predictions.find(p => p.units === 5)?.plan).toMatchObject({
    lots: [{ refs: ["T0","T1"],low:8,high:8 }], unchanged:["T2"], singleNet:"0" });
  expect(challenge(after)).toMatchObject({ selected:[proposal.key], uncovered:"111" });
  const alt = build(source())!;
  alt.world.metricObservations[0]!.valueNumeric = "9";
  expect(challenge(alt.read()).selected).toEqual([incumbent.key]);
});

it("compares a confirmed booking against the entire staffed alternative and keeps a tie", () => {
  const { proposal, read } = build(source())!;
  const other = { ...incumbent, key: "record/second", exposure: "freight", projectedNet: "3", cashRequired: "15", posts: [2] };
  const first = { ...incumbent, projectedNet: "5", cashRequired: "15", posts: [1] };
  const compare = (meter: typeof incumbent, net: string) => challengeStrategies(mandate,
    [first, meter, { ...other, projectedNet: net }], "120", [], undefined, today);
  const pending = compare(proposal, "3");
  expect(pending.proposals[1]!.meter?.incumbent).toBe("8");
  expect(pending.selected).toEqual(["record/second", "record/service"]);
  const unresolved = structuredClone(proposal.meter);
  const booked = read();
  const switchPlan = compare(booked, "3");
  expect(switchPlan.selected).toEqual([booked.key]);
  expect(switchPlan.proposals[1]).toMatchObject({ meter: { incumbent: "8" },
    allocation: { alternative: [2, 0], alternativeNet: "8", foregoneNet: "1" } });
  const tie = compare(booked, "4");
  expect(tie.selected).toEqual(pending.selected);
  expect(tie.proposals[1]!.meter?.incumbent).toBe("9");
  expect(tie.proposals[0]!.allocation?.alternative).toEqual([1]);
  expect(compare({ ...booked, meter: unresolved }, "3").selected).toEqual(pending.selected);
});

it("rejects ambiguous, foreign, stale and self-confirming readings and refutes a wrong prediction", () => {
  for (const change of ["foreign","stale","conflict","unverified","copy","miss","wrong unit","superseded"]) {
    const { world, sources, read } = build(source())!;
    const o = world.metricObservations[0]!;
    if (change === "superseded") o.id = randomUUID();
    if (change === "foreign") world.metricSeries[0]!.subjectId = randomUUID();
    if (change === "wrong unit") world.metricSeries[0]!.unit = "tonnes";
    if (change === "stale") o.periodStart = o.periodEnd = day(0);
    if (change === "conflict") world.metricObservations.push({ ...o, valueNumeric: "9" });
    if (change === "unverified") delete sources[3]!.meterReading;
    if (change === "copy") o.evidenceSourceId = sources[3]!.sourceId = sources[0]!.sourceId;
    if (change === "miss") o.valueNumeric = "6";
    const p = read();
    expect(p.meter?.result?.status).toBe(change === "miss" ? "refuted" : "unconfirmed");
    expect(challenge(p).selected).toEqual([incumbent.key]);
  }
});

it("never exchanges a permission, a date or a cash floor for an attractive fit", () => {
  for (const change of ["missing","capacity","calendar","rate","control","duplicate","cutoff","new field"]) {
    const data = source();
    const [a,b] = data.schedule.dispatches;
    if (change === "missing") Reflect.deleteProperty(a!, "jointService");
    if (change === "capacity") data.contract.tariff.maxUnits = 7;
    if (change === "calendar") { a!.latest = day(5); b!.earliest = day(6); }
    if (change === "rate") data.contract.tariff.unitPrice = "4";
    if (change === "control") a!.jointService = false;
    if (change === "duplicate") b!.ref = a!.ref;
    if (change === "cutoff") data.contract.tariff.orderBy = day(2);
    if (change === "new field") Object.assign(data.contract.tariff, { administrationFee: "15" });
    expect(build(data),change).toBeUndefined();
  }
  expect(build(source(), 18_999_999_999_999n)).toBeUndefined();
  expect(build(source(), 19_000_000_000_000n)?.read().projectedNet).toBe("9");
});

// Construct a witness by placing each obligation in its own existing
// service, an earlier invoice, or a new invoice. This grader knows the
// actual meter and never calls the product's inference or partition code.
type Job = Records["schedule"]["dispatches"][number];
function invoice(rows: Job[], peak: boolean) {
  const keys = [...new Set(rows.map(j => j.attributes.zone))];
  const values = keys.map(k => {
    const loads = rows.filter(j => j.attributes.zone === k).map(j => j.attributes.load);
    return peak ? Math.max(...loads) : loads.reduce((a,b) => a+b,0);
  });
  return peak ? values.reduce((a,b) => a+b,0) : Math.max(...values);
}
function grade(groups: Job[][], data: Records, peak: boolean, cash: number) {
  let spent = 0, gross = 0;
  const t = data.contract.tariff;
  for (const rows of groups) {
    if (rows.length > 1 && (!t.jointService || rows.some(r => !r.jointService))) return -Infinity;
    if (rows.some(r => rows.some(other => r.latest < other.earliest))) return -Infinity;
    const units = invoice(rows,peak);
    if (units > t.maxUnits) return -Infinity;
    spent += Number(t.setupCost) + Number(t.unitPrice)*units;
    for (const r of rows) {
      gross += Number(r.avoidable);
      spent += Number(r.changeCost);
    }
  }
  return spent > cash ? -Infinity : gross-spent;
}
function witness(data: Records, peak: boolean, cash: number) {
  const jobs = data.schedule.dispatches;
  let visits = 0;
  function place(i: number, groups: Job[][]): number {
    visits++;
    if (i === jobs.length) return grade(groups,data,peak,cash);
    const job = jobs[i]!;
    let best = Math.max(place(i+1,groups),place(i+1,[...groups,[job]]));
    for (let k=0; k<groups.length; k++)
      best = Math.max(best,place(i+1,groups.map((g,j) => k === j ? [...g,job] : g)));
    return best;
  }
  const net = place(0,[]);
  return { net, visits };
}

it("compares both meter families against independently enumerated whole schedules", () => {
  const scores = [true,false].map(peak => {
    let wins = 0, total = 0, loss = 0, excess = 0, largest = 0, maxVisits = 0;
    for (let i=0; i<256; i++) {
      const data = source();
      const { invoices, schedule, contract } = data;
      const x = item("p",4,"north"), y = item("r",3,"north"), z = item("p",2,"north");
      invoices.posted = [[x],[x,y],[x,y,z],[x,z],[y,z]].map((lines,k) => ({
        number:"s"+k, units: (peak ? [4,7,7,4,5] : [4,4,6,6,3])[k]!, lines }));
      invoices.unbilled = [{ number:"receipt",lines:[x,y,item("r",5,"north")] }];
      const rate = i & 4 ? 2 : 1, available = i & 128 ? 12 : 75;
      contract.tariff.unitPrice = String(rate);
      contract.tariff.jointService = !(i & 8);
      schedule.dispatches = [8,6,5,7,3].slice(0,i & 1 ? 5 : 3).map((size,j) => ({
        ref:"p"+j, attributes:item("Z"+(i & 2 ? j%2 : Math.floor(j/2)),size,"north"),
        earliest:day(i & 32 && j%2 ? 7 : 5), latest:day(j%2 ? 8 : 6), jointService: !(i & 16 && !j),
        changeCost:i & 64 ? "3" : "1", avoidable:String(rate*size),
      }));
      const rival = witness(data,peak,available);
      const trial = build(data, BigInt(available)*10n**12n);
      let achieved = 0;
      if (trial) {
        const units = peak ? 9 : 8;
        trial.world.metricObservations[0]!.valueNumeric = String(units);
        const p = trial.read();
        const plan = p.meter!.predictions.find(row => row.units === units)!.plan;
        const refs = [...plan.unchanged,...plan.lots.flatMap(l => l.refs)];
        expect(refs.sort()).toEqual(schedule.dispatches.map(j => j.ref).sort());
        const groups = plan.lots.map(l => l.refs.map(ref => schedule.dispatches.find(j => j.ref === ref)!));
        achieved = grade(groups,data,peak,available);
        expect(achieved, "book " + i).toBe(Number(p.projectedNet));
      }
      if (achieved > 0) wins++;
      total += achieved;
      largest = Math.max(largest,achieved);
      loss += Math.max(0,rival.net-achieved);
      excess += Math.max(0,achieved-rival.net);
      maxVisits = Math.max(maxVisits,rival.visits);
    }
    return { peak, cases:256, wins, total, largest, loss, excess, maxVisits };
  });
  if (process.env.REPORT_METER) process.stdout.write(JSON.stringify(scores) + "\n");
  for (const s of scores) {
    expect(s.wins).toBeGreaterThan(0);
    expect(s.wins).toBeLessThan(s.cases);
    expect(s.maxVisits).toBeLessThan(100000);
    expect(s.loss).toBe(0);
    expect(s.excess).toBe(0);
  }
}, 30_000);

it("designs a check from prior lines when nobody supplied a test ticket", () => {
  const data = source();
  data.invoices.unbilled = [];
  data.invoices.posted.push({number:"fifth",lines:[item("x",5,"new")],units:5});
  const { proposal, read, world } = build(data)!;
  const review = proposal.meter!;
  expect(review.sample).toHaveLength(2);
  expect(review.sample![0]!.number).not.toBe(review.sample![1]!.number);
  const lines = review.sample!.map(ref => data.invoices.posted.find(b => b.number === ref.number)!.lines[ref.line-1]!);
  expect(lines[0]!.zone).toBe(lines[1]!.zone);
  expect(lines[0]!.carrier).not.toBe(lines[1]!.carrier);
  const [a,b] = lines.map(row => row.load);
  const units = Math.max(a!,b!);
  expect(review.predictions.map(x => x.units).sort((a,b) => a-b)).toEqual([units,a!+b!]);
  world.metricObservations[0]!.valueNumeric = String(units);
  expect(read().projectedNet).toBe("9");
  world.metricObservations[0]!.valueNumeric = "11.3";
  expect(read().projectedNet).toBeNull();
});

// Regression property
it("preserves individual service when the provider withdraws only the right to combine", () => {
  const data = source();
  data.schedule.dispatches[0]!.avoidable = "30";
  const joint = build(data)!.read();
  expect(joint.projectedNet).toBe("23");
  data.contract.tariff.jointService = false;
  const solo = build(data)!.read();
  expect(solo).toMatchObject({projectedNet:"12",cashRequired:"18"});
  expect(solo.meter!.predictions.find(r => r.units === 5)!.plan).toMatchObject({
    lots:[{ refs:["T0"] }], unchanged:["T1","T2"], singleNet:"12",
  });
  data.schedule.dispatches[0]!.jointService = false;
  expect(build(data)!.read().projectedNet).toBe("12");
  data.contract.tariff.validThrough = day(4);
  expect(build(data)).toBeUndefined();
});

// Regression property
it("compares the invoice at risk before choosing which archived charges to reconcile", () => {
  const a = item("blue",7,"east"), b = item("red",4,"east");
  const data = source();
  data.invoices.posted = [[a],[{...a,carrier:"west"}],[b],[{...b,carrier:"west"}],[a,b]].map((lines,i) => ({
    number:"R"+i, lines, units:[7,7,4,4,11][i]!,
  }));
  data.contract.tariff = {unitPrice:"1",setupCost:"2",maxUnits:100,jointService:true,orderBy:day(3),validThrough:day(8)};
  data.schedule.dispatches = ["east","west"].flatMap(carrier =>
    ["N","P","H"].map((zone,i) => ({
      ref:carrier+i, attributes:item(zone,5+i,carrier), earliest:day(carrier==="east"?4+i:4),
      latest:day(carrier==="east"?4+i:6), avoidable:String(7+i), changeCost:"0", jointService:true,
    })));
  data.invoices.unbilled = [];
  const { proposal, read, world } = build(data)!;
  const sample = proposal.meter!.sample!;
  const lines = sample.map(ref => data.invoices.posted.find(b => b.number === ref.number)!.lines[ref.line-1]!);
  expect(lines[0]!.zone).toEqual(lines[1]!.zone);
  expect(lines[0]!.carrier).not.toEqual(lines[1]!.carrier);
  const n = lines[0]!.load;
  world.metricObservations[0]!.valueNumeric = String(n);
  expect(read().projectedNet).toBe("24");
  world.metricObservations[0]!.valueNumeric = String(2*n);
  expect(read().projectedNet).toBe("6");

  // Force an ambiguous ticket. The same guaranteed saving supports
  // multiple covers. Only the aligned cover improves one rival bill
  // without sacrificing any other. Do not recognize that upside.
  data.invoices.unbilled = [{number:"repeat",lines:[a,a]}];
  const ambiguous = build(data)!;
  ambiguous.world.metricObservations[0]!.valueNumeric = "7";
  const chosen = ambiguous.read();
  expect(chosen).toMatchObject({projectedNet:"6",cashRequired:"42"});
  const plan = chosen.meter!.predictions.find(p=>p.units===7)!.plan;
  expect(plan.lots.map(l=>l.refs.join("/")).sort()).toEqual(["east0/west0","east1/west1","east2/west2"]);
  const constrained = build(data,fixed("41"))!;
  expect(constrained.proposal.meter!.predictions.every(p=>fixed(p.plan.expense)<=fixed("41"))).toBe(true);
});
