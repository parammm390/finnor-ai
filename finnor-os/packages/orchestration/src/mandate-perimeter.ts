import { sha256 } from "../../planning/src/canonical";
import { Instant } from "../../shared-types/src/mandate-v1";
import type { Journey } from "../../shared-types/src/mission-evidence";
import { decimal, fixed } from "./mandate-intake";
import type { ActivitySource, Raw, IntakeGuard } from "./mandate-journeys";

type Check = NonNullable<Journey["perimeter"]>;
type Row = Record<string,unknown>;
type Observation = { id: string; lane: number; day: string; at: number; closed: number; value: bigint };
export type Table = { family?: string; dependent?: boolean; malformed:boolean; origin: ActivitySource["origin"]; keys: string[]; rows: Row[] };
export type InspectionCost = NonNullable<Check["read"]>;
type Outside = { id: string; lane: number; day: string; cap?: bigint };
type Frame = { table: Table; index: Map<string,Row>; roster: string; extra: Outside[]; columns: [number,number,number]; holdout: number };
const hash = (data: unknown) => sha256(data).slice(7);
const money = (n: unknown): n is string => typeof n === "string" && /^\d{1,22}(?:\.\d{1,12})?$/.test(n);
const key = (s: unknown): s is string => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(s);
// Money role and numeric calibration are independent conditions. Compact
// two-column books have a fixed local naming contract. If an export adds
// descriptors, require every one to be understood on *every* row. Never
// project a matching amount out of a differently typed record.
const role=(v:unknown)=>typeof v==="string"?v.trim().toUpperCase().replace(/[ ._-]+/g,"_"):"";
const contribution=(field:string,currency:string)=>["CONTRIBUTION","MARGIN","CONTRIBUTION_MARGIN","OPERATING_CONTRIBUTION","NET","SETTLED"]
  .some(label=>field.toUpperCase()===label+"_"+currency);
function measureKeys(t:Table) {
  return t.keys.filter(k=>["MEASURE","METRIC","BUSINESS_MEASURE","BUSINESSMEASURE","AMOUNT_TYPE","AMOUNTTYPE"].includes(role(k)));
}
function closingFields(t:Table,currency:string) {
  const typed=measureKeys(t).length>0;
  return t.keys.filter(k=>contribution(k,currency) || (typed &&
    ["AMOUNT_","VALUE_","EARNED_"].some(prefix=>k.toUpperCase()===prefix+currency)));
}
function validMeasure(t:Table,currency:string) {
  const fields=closingFields(t,currency), labels=measureKeys(t);
  const units=t.keys.filter(k=>["CURRENCY","CURRENCY_CODE","CURRENCYCODE"].includes(role(k)));
  if (fields.length!==1 || t.keys.length!==2+labels.length+units.length) return false;
  return t.rows.every(r=>labels.every(k=>["CONTRIBUTION","OPERATING_CONTRIBUTION","CONTRIBUTION_MARGIN"].includes(role(r[k])))
    && units.every(k=>r[k]===currency));
}
const byVersion = (a: Table,b: Table) => a.origin.versionId<b.origin.versionId?-1:a.origin.versionId>b.origin.versionId?1:0;
const dayOf = (at: number) => new Date(at).toISOString().slice(0,10);
const ids = (tables: Table[]) => tables.map(t=>t.origin.versionId).sort();

// Consider unlabelled, single-company tables only. Do not solicit an action,
// a process name, a treatment, a link column, or a fitted mapping.
export function auxiliary(source: ActivitySource, rows: unknown[]) {
  if (source.origin.derivedFrom.length || !rows.length) return;
  // A broken omitted row must not erase an otherwise recognizable
  // checkpoint. Detect overlap before requiring complete observations.
  const records=rows.map(row=>row && typeof row==="object" && !Array.isArray(row) ? row as Row : {});
  const keys=[...new Set(records.flatMap(r=>Object.keys(r)))].sort();
  if (!keys.length) return;
  const malformed=keys.length>20 || keys.some(k=>!key(k)) || records.some(r=>
    Object.keys(r).length!==keys.length || Object.values(r).some(v=>v!==null && typeof v==="object" && !(Array.isArray(v) && v.every(key))));
  return {origin:source.origin,keys,rows:records,malformed};
}

function unique(table: Table, column: string) {
  const map = new Map<string,Row>();
  for (const row of table.rows) {
    const id = row[column];
    if (!key(id) || map.has(id)) return;
    map.set(id,row);
  }
  return map;
}

// Learn the column correspondence on earlier days. Freeze it for the last
// day. Reject every alternative which fails even one admission or allows
// post-service classification. Agreement on the observed support is a
// falsification test, never proof about unobserved people.
function frames(t: Table, known: Map<string,Observation>, currency: string, invalid: Set<string>) {
  const seen = [...known.values()];
  const latest = seen.map(x=>x.day).sort().at(-1)!;
  const fit = seen.filter(x=>x.day !== latest), test = seen.filter(x=>x.day === latest);
  const enough=[fit,test].every(block=>[0,1].every(lane=>block.filter(x=>x.lane===lane).length>=2));
  const days = new Set(seen.map(x=>x.day));
  const ceiling = t.keys.filter(k=>["CAP_"+currency,"CEILING_"+currency,"MAX_"+currency].includes(k.toUpperCase()));
  const found: Frame[] = [];
  // Discovery and validation have different denominators. A single
  // shared case with an earlier scan can falsify apparent completeness.
  // Missing cases, damaged times or duplicates defeat validation but must
  // never hide the overlap and restore a positive recommendation.
  if (t.keys.length>20) {
    if (t.rows.some(r=>Object.values(r).some(v=>key(v) && known.has(v)))) invalid.add(t.origin.versionId);
    return found;
  }
  const monetary=closingFields(t,currency).length>0;
  for (const [column,name] of t.keys.entries()) {
    const shared=t.rows.filter(r=>key(r[name]) && known.has(r[name]));
    if (!shared.length || (shared.length===t.rows.length && t.rows.length<=known.size)) continue;
    const before=(r:Row,k:string)=>{
      const v=r[k], x=known.get(String(r[name]));
      if (!x || typeof v!=="string" || !Instant.safeParse(v).success) return false;
      const at=Date.parse(v);
      return at<x.at && dayOf(at)===x.day;
    };
    const early=t.keys.filter(k=>k!==name && shared.some(r=>before(r,k)));
    if (!early.length && monetary) continue;
    invalid.add(t.origin.versionId);
    const index=unique(t,name);
    if (!index || t.malformed || !enough || !seen.every(x=>index.has(x.id)) || index.size<=known.size) continue;
    if (ceiling.length && (ceiling.length!==1 || seen.some(x=>{
      const amount=index.get(x.id)![ceiling[0]!];
      return !money(amount) || fixed(amount)<x.value;
    }))) continue;
    const complete=early.filter(k=>shared.every(r=>before(r,k)) && t.rows.every(r=>
      Instant.safeParse(r[k]).success && Date.parse(String(r[k]))<=Date.parse(t.origin.asOf)));
    for (const stamp of complete) for (const [group,g] of t.keys.entries()) {
      if (g===stamp || g===name || !t.rows.every(r=>key(r[g]))) continue;
      const map = new Map<string,number>();
      for (const x of fit) {
        const v=index.get(x.id)![g];
        if (!key(v) || map.has(v) && map.get(v)!==x.lane) break;
        map.set(v,x.lane);
      }
      if (map.size!==2 || !seen.every(x=>map.get(String(index.get(x.id)![g]))===x.lane)) continue;
      const extra: Outside[] = [];
      for (const [id,r] of index) if (!known.has(id)) {
        const lane=map.get(String(r[g])), at=Date.parse(String(r[stamp]));
        if (lane===undefined || !days.has(dayOf(at)) || at>Date.parse(t.origin.asOf)) break;
        const raw=ceiling.length===1?r[ceiling[0]!]:undefined;
        extra.push({id,lane,day:dayOf(at),cap:money(raw)?fixed(raw):undefined});
      }
      if (extra.length!==index.size-known.size) continue;
      const roster=hash([...index.keys()].sort().map(id=>[id,map.get(String(index.get(id)![g])),dayOf(Date.parse(String(index.get(id)![stamp])))]));
      found.push({ table:t, index, roster, extra, columns:[column+1,group+1,t.keys.indexOf(stamp)+1], holdout:test.length });
      invalid.delete(t.origin.versionId);
      if (found.length>8) return found;
    }
  }
  return found;
}

type Witness = { table: Table; values: Map<string,bigint>; columns: [number,number,number] };
// Search for a key on the checkpoint, including an alternate reference not
// present on tickets. A money column must use the reporting currency and
// reproduce *all* known receipts, not just an aggregate or the desired sign.
function project(frame: Frame, ledger: Table, known: Map<string,Observation>, currency: string, last: number) {
  const results: Witness[] = [];
  if (ledger.malformed || ledger.rows.length!==frame.index.size || Date.parse(ledger.origin.asOf)<last ||
      frame.table.origin.sourceId===ledger.origin.sourceId) return results;
  const amounts=closingFields(ledger,currency);
  if (!amounts.length) return results;
  for (const [c,id] of ledger.keys.entries()) {
    const entries=unique(ledger,id);
    if (!entries) continue;
    for (const [i,link] of frame.table.keys.entries()) {
      const links=[...frame.index.values()].map(r=>r[link]);
      if (!links.every(k=>key(k) && entries.has(k)) || new Set(links).size!==links.length) continue;
      for (const value of amounts) {
        if (value===id) continue;
        const values=new Map<string,bigint>();
        for (const [k,row] of frame.index) {
          const amount=entries.get(String(row[link]))![value];
          if (!money(amount) || known.has(k) && known.get(k)!.value!==fixed(amount)) break;
          values.set(k,fixed(amount));
        }
        if (values.size!==frame.index.size) continue;
        results.push({table:ledger,values,columns:[i+1,c+1,ledger.keys.indexOf(value)+1]});
        if (results.length>8) return results;
      }
    }
  }
  return results;
}

// A gate code may identify the right lane for every admitted request and
// still invert the missing population. A second, earlier route record can
// anchor individual assignments via a different identifier. Its rows need
// not cover every omission. Require literal routes on all the known cases.
function anchors(frame: Frame, books: Table[], known: Map<string,Observation>, d: Journey) {
  const anchored=new Set<string>(), sources=new Set<string>();
  let conflict=false, service=false;
  const seen=[...known.values()];
  const routes=new Set(d.routes.map(r=>r.route));
  const window=new Map<string,{start:number;end:number}>();
  for (const x of seen) {
    const w=window.get(x.day) ?? {start:x.at,end:x.closed};
    window.set(x.day,{start:Math.min(x.at,w.start),end:Math.max(x.closed,w.end)});
  }
  const links=frame.table.keys.filter((k,i)=>i!==frame.columns[0]-1 && unique(frame.table,k));
  for (const book of books) {
    if (book.origin.sourceId===frame.table.origin.sourceId) continue;
    if (!book.rows.some(r=>Object.values(r).some(v=>key(v) && routes.has(v)))) continue;
    for (const link of links) {
      const fromFrame=(id:string)=>String(frame.index.get(id)![link]);
      const extras=new Set(frame.extra.map(x=>fromFrame(x.id)));
      if (!book.rows.some(r=>Object.values(r).some(v=>key(v) && extras.has(v)))) continue;
      sources.add(book.origin.versionId);
      if (book.dependent || (book.family && book.family===frame.table.family) ||
          book.malformed || book.rows.length>frame.index.size) { conflict=true;continue; }
      const clocks=book.keys.filter(k=>book.rows.every(r=>
        Instant.safeParse(r[k]).success && Date.parse(String(r[k]))<=Date.parse(book.origin.asOf)));
      let justified=false;
      for (const field of book.keys) {
        const indexed=unique(book,field);
        if (!indexed) continue;
        const get=(id:string)=>indexed.get(fromFrame(id));
        if (seen.some(r=>!get(r.id))) continue;
        const outside=frame.extra.filter(x=>get(x.id));
        if (!outside.length || outside.length+known.size!==book.rows.length) continue;
        const labels=book.keys.filter(k=>seen.every(x=>get(x.id)![k]===d.routes[x.lane]!.route));
        const early=clocks.filter(k=>seen.every(x=>{
          const at=Date.parse(String(get(x.id)![k]));
          return at<x.at && dayOf(at)===x.day;
        }));
        // Admission is not service. Look for an independently keyed
        // log in the interval between request and completion. A change
        // of route invalidates even a unanimous original assignment.
        const later=clocks.filter(k=>seen.every(x=>{
          const at=Date.parse(String(get(x.id)![k]));
          return x.at<at && at<=x.closed && dayOf(at)===x.day;
        }));
        if (!(early.length || later.length) || !labels.length) continue;
        justified=true;
        if (later.length) {
          service=true;
          if (outside.length!==frame.extra.length) conflict=true;
        }
        for (const x of outside) {
          const row=get(x.id)!;
          const checkpoint=Date.parse(String(frame.index.get(x.id)![frame.table.keys[frame.columns[2]-1]!]));
          const w=window.get(x.day)!;
          const valid=(k:string,after:boolean)=>{
            const at=Date.parse(String(row[k]));
            return dayOf(at)===x.day && (after ? Math.max(checkpoint,w.start)<at && at<=w.end : at<=checkpoint);
          };
          if (early.some(k=>!valid(k,false)) || later.some(k=>!valid(k,true))
            || labels.some(k=>row[k]!==d.routes[x.lane]!.route)) conflict=true;
          else anchored.add(x.id);
        }
      }
      if (!justified) conflict=true;
    }
  }
  return {anchored,sources:[...sources].sort(),conflict,service};
}

// With a fixed number of slots per lane, the minimum gives the smallest
// unverified receipts to the faster lane, the maximum the largest. Forcing
// a single placement exchanges it with the marginal receipt. This yields
// the exact change to the adverse bound for every possible follow-up in
// one sort per block. Do not expose a customer identifier.
function stress(d: Journey, frame: Frame, witness: Witness, verified: Set<string>, gap: bigint, allowance: bigint) {
  type Slot = { amount: bigint; lane: number; row: number };
  type Block = { free: Slot[]; locked: bigint };
  const days=new Map<string,Block>();
  const position=new Map([...frame.index.keys()].map((id,i)=>[id,i+1]));
  for (const r of frame.extra) {
    const block=days.get(r.day) ?? {free:[] as Slot[],locked:0n};
    const amount=witness.values.get(r.id)!;
    if (verified.has(r.id)) block.locked+=r.lane?-amount:amount;
    else block.free.push({amount,lane:r.lane,row:position.get(r.id)!});
    days.set(r.day,block);
  }
  let low=fixed(d.lower!),high=fixed(d.upper!),best=0n,row=0;
  const negative=gap<0n;
  const worse=new Map<string,bigint>();
  for (const [day,{free,locked}] of days) {
    free.sort((a,b)=>a.amount<b.amount?-1:a.amount>b.amount?1:a.row-b.row);
    const n=free.filter(x=>!x.lane).length, m=free.length-n;
    let adverse=locked;
    high+=locked;
    for (const [i,x] of free.entries()) {
      adverse+=(i<n?1n:-1n)*x.amount;
      high+=(i<m?-1n:1n)*x.amount;
      if (!n || !m) continue;
      const k=negative?m:n;
      const upward=Boolean(x.lane)===negative;
      const gain=2n*(upward?x.amount-free[k-1]!.amount:free[k]!.amount-x.amount);
      if (gain>best || gain===best && x.row<row) { best=gain;row=x.row; }
    }
    low+=adverse;
    worse.set(day,adverse);
  }
  const result: NonNullable<Check["sensitivity"]>={lower:decimal(low),upper:decimal(high),anchored:verified.size};
  if (row && (negative ? high>=0n : low<=allowance)) result.followUp={row,tightensBy:decimal(best)};
  return {result,worse,low};
}

// Two independent closing systems can cover the same population under
// unrelated batch identifiers. Their intersections, not the individual
// outcomes, are the unknowns. A closing book is admissible only when it
// partitions the checkpoint once, by day, and independently reproduces
// all known contributions on separate calibration batches.
type Packet = { row:number; members:string[]; amount:bigint; day:string };
type Partition = { groups:Packet[]; columns:[number,number,number] };
function partition(frame:Frame, book:Table, known:Map<string,Observation>, currency:string, last:number): Partition | undefined {
  if (book.malformed || Date.parse(book.origin.asOf)<last || book.origin.sourceId===frame.table.origin.sourceId) return;
  const amounts=closingFields(book,currency);
  const lists=book.keys.filter(k=>book.rows.every(r=>Array.isArray(r[k])));
  if (amounts.length!==1 || lists.length!==1) return;
  const list=lists[0]!, amount=amounts[0]!;
  const days=new Map([...frame.extra,...known.values()].map(x=>[x.id,x.day]));
  let match:Partition|undefined;
  for (const [i,link] of frame.table.keys.entries()) {
    if (!unique(frame.table,link)) continue;
    const pending=new Map([...frame.index].map(([id,r])=>[String(r[link]),id]));
    const groups:Packet[]=[];
    for (const r of book.rows) {
      const value=r[amount], keys=r[list] as unknown[];
      if (!money(value) || !keys.length || !keys.every(key)) break;
      const ids:string[]=[];
      for (const k of keys) {
        const id=pending.get(k);
        if (!id) break;
        pending.delete(k);
        ids.push(id);
      }
      if (ids.length!==keys.length) { groups.length=0;break; }
      const day=days.get(ids[0]!)!;
      if (ids.some(id=>days.get(id)!==day)) { groups.length=0;break; }
      groups.push({row:groups.length+1,members:ids,amount:fixed(value),day});
    }
    if (pending.size || !groups.length || groups.length!==book.rows.length) continue;
    const outside=groups.filter(g=>!known.has(g.members[0]!));
    if (groups.some(g=>g.members.some(id=>known.has(id)!==known.has(g.members[0]!)))) continue;
    if (groups.some(g=>known.has(g.members[0]!) && g.amount!==g.members.reduce((s,id)=>s+known.get(id)!.value,0n))) continue;
    if (match) return;
    match={groups:outside,columns:[i+1,book.keys.indexOf(list)+1,book.keys.indexOf(amount)+1]};
  }
  return match;
}

type Edge = { packets:Packet[]; ids:Outside[] };

// A non-tree edge closes a cycle. Measuring the corresponding intersection
// breaks that cycle. The remaining forest is solvable by subtraction.
// Prefer larger intersections as probes when the graph permits a choice.
// This count identifies all cell sums. A decision can need fewer.
function probes(edges:Edge[]) {
  const parent=new Map<Packet,Packet>();
  const find=(p:Packet)=>{
    let root=p;
    while (parent.has(root)) root=parent.get(root)!;
    if (root!==p) parent.set(p,root);
    return root;
  };
  const ask:NonNullable<Check["subtotals"]>=[];
  for (const edge of edges.sort((a,b)=>a.ids.length-b.ids.length)) {
    const a=edge.packets[0]!,b=edge.packets[1]!;
    const root=find(a),other=find(b);
    if (root!==other) parent.set(root,other);
    else ask.push({first:a.row,second:b.row,members:edge.ids.length});
  }
  return ask;
}

// Optimize the decision across both partitions at once. Represent each
// intersection by two parallel capacities. Money that can belong to the
// preferred route costs zero. Each unit forced onto the other route costs
// one. Unverified memberships may all move against the decision. Thus
// reversing the preference gives the two outer bounds, even in a cycle.
function reconcileCycle(edges:Edge[],due:Map<Packet,bigint>,assigned:Set<string>) {
  if (edges.length>256 || edges.some(e=>e.ids.some(x=>x.cap===undefined))) return;
  const left=new Set(edges.map(e=>e.packets[0]!));
  const right=new Set(edges.map(e=>e.packets[1]!));
  type Arc = {from:Packet; to:Packet; capacity:bigint; cost:number; reverse:Arc};
  let budget=2_000_000;
  function extreme(prefer:number) {
    const arcs=new Map<Packet,Arc[]>(), links=new Map<Edge,Arc[]>();
    for (const p of [...left,...right]) arcs.set(p,[]);
    for (const e of edges) {
      const a=e.packets[0]!,b=e.packets[1]!;
      const free=e.ids.reduce((n,x)=>!assigned.has(x.id) || x.lane===prefer ? n+x.cap! : n,0n);
      const total=e.ids.reduce((n,x)=>n+x.cap!,0n);
      const pair=[free,total-free].map((capacity,cost)=>{
        const forward={from:a,to:b,capacity,cost} as Arc;
        const back={from:b,to:a,capacity:0n,cost:-cost,reverse:forward};
        forward.reverse=back;
        arcs.get(a)!.push(forward);
        arcs.get(b)!.push(back);
        return forward;
      });
      links.set(e,pair);
    }
    const balance=new Map(due);
    for (const start of left) while (balance.get(start)!>0n) {
      // Each augmentation preserves minimum cost for the supplied
      // balances. Rerouting earlier units can have negative cost, so a
      // first reachable destination need not be the cheapest.
      const dist=new Map([[start,0]]),back=new Map<Packet,Arc>();
      const queue=[start],pending=new Set(queue);
      for (const p of queue) {
        pending.delete(p);
        for (const arc of arcs.get(p)!) {
          if (--budget<0) return;
          const cost=dist.get(p)!+arc.cost;
          if (!arc.capacity || cost>=(dist.get(arc.to) ?? Infinity)) continue;
          dist.set(arc.to,cost);
          back.set(arc.to,arc);
          if (!pending.has(arc.to)) { queue.push(arc.to); pending.add(arc.to); }
        }
      }
      let end:Packet|undefined;
      for (const p of right) if (balance.get(p)!>0n && dist.has(p) && (!end || dist.get(p)!<dist.get(end)!)) end=p;
      if (!end) return;
      let amount=balance.get(start)!;
      if (balance.get(end)!<amount) amount=balance.get(end)!;
      const path:Arc[]=[];
      for (let p:Packet=end;p!==start;) {
        const arc=back.get(p);
        if (!arc || path.length>=arcs.size) return;
        path.push(arc);
        if (amount>arc.capacity) amount=arc.capacity;
        p=arc.from;
      }
      for (const arc of path) {
        arc.capacity-=amount;
        arc.reverse.capacity+=amount;
      }
      balance.set(start,balance.get(start)!-amount);
      balance.set(end,balance.get(end)!-amount);
    }
    if ([...balance.values()].some(v=>v!==0n)) return;
    const gain=new Map<string,bigint>(),paid=new Map<Edge,bigint>();
    for (const [e,pair] of links) {
      const day=e.packets[0]!.day;
      const favored=pair[0]!.reverse.capacity,other=pair[1]!.reverse.capacity;
      gain.set(day,(gain.get(day) ?? 0n)+favored-other);
      paid.set(e,favored+other);
    }
    return {gain,paid,arcs,links};
  }
  const upper=extreme(0);
  if (!upper) return;
  // A cell varies iff some available residual arc can return through
  // other cells. A transfer between parallel arcs changes no cell total.
  const variable=edges.filter(e=>{
    const pair=upper.links.get(e)!;
    return [pair[0]!.from,pair[0]!.to].some(start=>{
      const excluded=new Set(pair.flatMap(a=>[a,a.reverse]));
      const step=[...excluded].find(a=>a.from===start && a.capacity>0n);
      if (!step) return false;
      const seen=new Set([step.to]);
      for (const p of seen) for (const arc of upper.arcs.get(p)!) {
        if (excluded.has(arc) || !arc.capacity) continue;
        if (arc.to===start) return true;
        seen.add(arc.to);
      }
      return false;
    });
  });
  const lower=variable.length ? extreme(1) : upper;
  if (!lower) return;
  return {paid:upper.paid,variable,best:upper.gain,adverse:lower.gain};
}

function crossing(frame:Frame, parts:Partition[], assigned:Set<string>) {
  const books=parts.map(p=>new Map(p.groups.flatMap(g=>g.members.map(id=>[id,g] as const))));
  const cells=new Map<string,Edge>();
  const incident=new Map<Packet,Set<Edge>>(),due=new Map<Packet,bigint>();
  for (const p of parts.flatMap(p=>p.groups)) {incident.set(p,new Set());due.set(p,p.amount);}
  for (const row of frame.extra) {
    const packets=books.map(book=>book.get(row.id)!);
    const id=packets.map(p=>p.row).join("/");
    if (!cells.has(id)) cells.set(id,{packets,ids:[]});
    const e=cells.get(id)!;
    for (const group of packets) incident.get(group)!.add(e);
    e.ids.push(row);
  }
  // Eliminate leaves. In a cycle, totals can move around the cycle
  // without changing either book. Refuse a point estimate there.
  const queue=[...incident.keys()].filter(p=>incident.get(p)!.size===1);
  const days=new Map<string,{low:bigint;high:bigint;worst:bigint;best:bigint}>();
  let intersections=0;
  function account(edge:Edge,amount:bigint) {
    const p=edge.packets[0]!;
    if (amount<0n) return;
    const day=days.get(p.day) ?? {low:0n,high:0n,worst:0n,best:0n};
    let fast=0n,other=0n,unknown=0n,knownFast=0n,knownOther=0n;
    for (const r of edge.ids) {
      if (r.cap===undefined) return;
      if (r.lane) other+=r.cap; else fast+=r.cap;
      if (!assigned.has(r.id)) unknown+=r.cap;
      else if (r.lane) knownOther+=r.cap; else knownFast+=r.cap;
    }
    if (amount>fast+other) return;
    const difference=(cap:bigint)=>2n*(cap<amount?cap:amount)-amount;
    day.low-=difference(other);
    day.high+=difference(fast);
    // Permit each unverified assignment to move against the decision.
    // This outer bound may be loose, even when group sizes are fixed.
    day.worst-=difference(knownOther+unknown);
    day.best+=difference(knownFast+unknown);
    days.set(p.day,day);
    intersections++;
    return true;
  }
  for (const p of queue) {
    const edge=incident.get(p)!.values().next().value;
    if (!edge) continue;
    const amount=due.get(p)!;
    if (!account(edge,amount)) return;
    for (const end of edge.packets) {
      const links=incident.get(end)!;
      links.delete(edge);
      due.set(end,due.get(end)!-amount);
      if (links.size===1) queue.push(end);
    }
  }
  if ([...incident].some(([p,links])=>due.get(p)!<0n || !links.size && due.get(p)!==0n)) return;
  if (intersections!==cells.size) {
    if (parts.length!==2) return;
    const residual=reconcileCycle([...new Set([...incident.values()].flatMap(set=>[...set]))],due,assigned);
    if (!residual) return;
    if (residual.variable.length) {
      const requests=probes(residual.variable);
      if (!requests.length) return;
      for (const [date,best] of residual.best) {
        const block=days.get(date) ?? {low:0n,high:0n,worst:0n,best:0n};
        block.worst-=residual.adverse.get(date)!;
        block.best+=best;
        days.set(date,block);
      }
      return {requests,days};
    }
    // Use a solved amount only when no alternating residual path
    // could change it. Never treat an arbitrary feasible plan as truth.
    for (const [edge,amount] of residual.paid) if (!account(edge,amount)) return;
  }
  return {days,intersections};
}

function decision(d: Journey, check: Check, status: Check["status"], reason: string) {
  check.status=status;
  d.perimeter=check;
  d.choice=status==="confirmed" || status==="robust" ? "test_faster" : status==="reversed" ? "protect_access" : "measure";
  d.reason=reason;
}

export function checkPerimeter(d: Journey, arrivals: Raw[], outcomes: Raw[], tables: Table[], previous: Journey | undefined,
  revision: number, recorded?: IntakeGuard, inspect?: (journey: Journey) => InspectionCost | undefined) {
  const old=previous?.perimeter;
  const required=recorded?.roster ?? old?.roster;
  const observed=required || recorded?.checkpoint || old?.frames.length;
  const assigned=recorded?.assignment || old?.anchors?.length;
  const check: Check={ frames:[],witnesses:[],matched:0,outside:[0,0],holdout:0,lower:null,upper:null,
    revision:0,status:"unavailable",question:"Verify the independent starting population, then trace every unmatched arrival to a separate outcome." };
  if (d.choice!=="test_faster" || d.lower===null || d.upper===null) return;
  if (observed && !tables.length) return decision(d,check,"unavailable","The independent starting population is no longer verifiable. Recheck it before using the ticket estimate.");
  if (!tables.length) return;
  if (tables.length>32) return decision(d,check,"ambiguous","Too many possible registers to rule out missing demand.");
  if (d.routes.some(r=>r.unresolved!==0)) {
    const admitted=new Set(arrivals.flatMap(t=>t.rows.map(r=>String(r.caseId))));
    const overlapping=tables.filter(t=>t.rows.some(r=>Object.values(r).some(v=>key(v) && admitted.has(v))));
    if (observed || overlapping.length) {
      check.frames=ids(overlapping);
      return decision(d,check,"unavailable","A daily total covers admitted cases only. Resolve the wider population and missing outcomes before relying on this comparison.");
    }
    return;
  }
  const ends = new Map<string,{value:bigint;closed:number}>();
  for (const t of outcomes) for (const r of t.rows) if (money(r.contribution)) ends.set(String(r.caseId),{value:fixed(r.contribution),closed:Date.parse(String(r.occurredAt))});
  const known=new Map<string,Observation>();
  for (const t of arrivals) for (const r of t.rows) {
    const id=String(r.caseId),at=Date.parse(String(r.requestedAt)),value=ends.get(id);
    if (value===undefined || !Number.isFinite(at)) return;
    known.set(id,{id,day:dayOf(at),at,lane:Number(r.route!==d.forecast.faster),...value});
  }
  const contenders=[...tables].sort(byVersion);
  const invalid=new Set<string>();
  const candidates=contenders.flatMap(t=>frames(t,known,d.currency,invalid));
  check.frames=[...new Set([...invalid,...candidates.map(c=>c.table.origin.versionId)])].sort();
  if (invalid.size) return decision(d,check,"ambiguous","An earlier register overlaps intake but its timing, assignment or limits cannot be reconciled. Verify before relying on the observed gain.");
  const frame=candidates[0];
  if (!frame) {
    if (observed) return decision(d,check,"unavailable","Re-establish the independent starting population before relying on the surviving records.");
    return;
  }

  if (candidates.length!==1 || required && required!==frame.roster) {
    return decision(d,check,"ambiguous","Starting records disagree about eligibility or route. Reconcile missing and reassigned arrivals.");
  }
  if (frame.table.dependent)
    return decision(d,check,"ambiguous","The starting record shares an origin with the service records. Obtain a separate intake check.");
  check.matched=known.size;
  check.roster=frame.roster;
  check.columns=frame.columns;
  check.holdout=frame.holdout;
  const anchor=anchors(frame,contenders,known,d);
  if (anchor.sources.length) check.anchors=anchor.sources;
  if (anchor.service) check.service=true;
  if ((recorded?.service || old?.service) && !anchor.service)
    return decision(d,check,"unavailable","Restore the service record before relying on earlier assignments.");
  if (assigned && !anchor.sources.length)
    return decision(d,check,"unavailable","The route witness is no longer available. Recheck the earlier assignment before relying on the comparison.");
  if (anchor.conflict) return decision(d,check,"ambiguous","A separate route record contradicts the assignment learned at intake. Withhold the comparison and reconcile the original handoff.");
  check.basis=hash(["batch-6",d.forecast.basis,d.registers,d.outcomes,d.controls ?? [],check.frames,frame.roster,anchor.sources]);
  const locked=old?.basis===check.basis && old.revision<=revision ? old : undefined;
  check.revision=locked?.revision ?? revision+1;
  const byDay=new Map<string,{gap:bigint;original:bigint;n:number[]}>();
  for (const r of known.values()) {
    const row=byDay.get(r.day) ?? {gap:0n,n:[0,0],original:0n};
    row.gap+=r.lane?-r.value:r.value;
    row.original=row.gap;
    byDay.set(r.day,row);
  }
  let lower=fixed(d.lower),upper=fixed(d.upper),floor=true,ceiling=true;
  for (const x of frame.extra) {
    const row=byDay.get(x.day)!;
    if (x.lane) { check.outside[1]++;row.n[1]!++; if(x.cap===undefined)floor=false;else lower-=x.cap; }
    else { check.outside[0]++;row.n[0]!++; if(x.cap===undefined)ceiling=false;else upper+=x.cap; }
  }
  check.lower=floor?decimal(lower):null;
  check.upper=ceiling?decimal(upper):null;
  check.question="Reconcile "+frame.extra.length+" outside arrivals against a separate closing record. A net advantage for "+
    d.forecast.alternative+" above "+d.upper+" among these arrivals reverses the recorded difference.";
  if ([...byDay.values()].some(day=>day.n[0]!==day.n[1])) return decision(d,check,"ambiguous","Unequal exposure by day. Match eligibility and timing before comparing service.");
  if (d.split) return decision(d,check,"ambiguous","The allocation covers admitted requests only. Test the population excluded before assignment.");
  const composition=fixed(d.quoteSensitivity ?? "0");
  // Even the missing group labels might be wrong. Stress the cap
  // calculation with the largest possible adverse allocation each day.
  const losses=new Map<string,bigint>();
  let safe=fixed(d.lower);
  for (const [day,{n}] of byDay) {
    const caps=frame.extra.filter(x=>x.day===day).map(x=>x.cap ?? 0n).sort((a,b)=>a>b?-1:a<b?1:0);
    const loss=caps.slice(0,n[1]).reduce((a,b)=>a+b,0n);
    losses.set(day,loss);
    safe-=loss;
  }
  if (floor && ceiling && safe>0n && [...byDay].every(([key,day])=>day.gap-losses.get(key)!>composition))
    return decision(d,check,"robust","Even assigning every omitted request its adverse limit leaves a gain. Verify eligibility before a reversible trial.");
  const links=new Set(frame.table.keys.filter(k=>unique(frame.table,k))
    .flatMap(k=>frame.table.rows.map(r=>String(r[k]))));
  const ledgers=tables.filter(t=>!check.frames.includes(t.origin.versionId) && !anchor.sources.includes(t.origin.versionId) &&
    (t.rows.length===frame.index.size || t.rows.some(r=>Object.values(r).some(Array.isArray)) ||
      t.rows.some(r=>Object.values(r).some(v=>key(v) && links.has(v)))) &&
    closingFields(t,d.currency).length>0);
  const reliedOn = new Set([frame.table.family,...tables.filter(t=>anchor.sources.includes(t.origin.versionId)).map(t=>t.family)]);
  if (ledgers.some(t=>t.dependent || (t.family && reliedOn.has(t.family)))) {
    check.witnesses=ids(ledgers);
    return decision(d,check,"inconclusive","A closing source shares an origin with an operating register. Obtain an independent close.");
  }
  if (ledgers.some(t=>!validMeasure(t,d.currency))) {
    check.witnesses=ids(ledgers);
    return decision(d,check,"inconclusive","Verify the definition and currency of contribution for every closing entry before using the amounts.");
  }
  const inspected=hash(ids(ledgers));
  if (locked?.inspected===inspected && locked.read) {
    return decision(d,locked,locked.status,previous!.reason);
  }
  if (ledgers.length) check.available=true;
  const funded=locked && ledgers.length ? inspect?.(d) : undefined;
  if (!funded) return decision(d,check,"seek",check.question);
  check.inspected=inspected;
  check.read=funded;
  check.witnesses=ids(ledgers);
  const last=Math.max(Date.parse(d.lastEvent),
    ...frame.table.rows.map(r=>Date.parse(String(r[frame.table.keys[frame.columns[2]-1]!]))),
    ...outcomes.flatMap(o=>o.rows.map(r=>Date.parse(String(r.occurredAt)))));
  if (ledgers.some(t=>t.keys.some(k=>Array.isArray(t.rows[0]![k])))) {
    const partitions=ledgers.sort(byVersion).map(t=>partition(frame,t,known,d.currency,last));
    const packets=partitions.filter((p):p is Partition=>!!p);
    const cross=packets.length===ledgers.length && packets.length<=3 ? crossing(frame,packets,anchor.anchored) : undefined;
    if (!cross) return decision(d,check,"inconclusive","The closing batches do not identify consistent intersections. Check membership, amounts and unresolved overlaps.");
    if (cross.requests) {
      let floor=fixed(d.lower),ceiling=fixed(d.upper),positive=true;
      for (const [day,block] of byDay) {
        const bounds=cross.days.get(day);
        if (!bounds) continue;
        floor+=bounds.worst;ceiling+=bounds.best;
        if (block.original+bounds.worst<=composition) positive=false;
      }
      check.lower=decimal(floor);check.upper=decimal(ceiling);
      if ((floor>0n && positive) || ceiling<0n) {
        check.question="No further subtotal is needed. Verify that the checkpoint covered eligible demand before testing any change.";
        return ceiling<0n
          ? decision(d,check,"reversed","Even the favorable batch limits reverse the recorded gain. Preserve the alternative.")
          : decision(d,check,"robust","Both closing books leave some amounts unknown. A reversible trial survives every allocation within their daily limits.");
      }
      if (cross.requests.length>32) return decision(d,check,"inconclusive","Too many unresolved intersections. Seek a different grouping.");
      check.subtotals=cross.requests;
      check.question="Request "+cross.requests.length+" intersection "+(cross.requests.length===1?"subtotal":"subtotals")+
        " in a separate close. Include the remaining members of each day and the known calibration batches.";
      return decision(d,check,"inconclusive","Both books allow offsetting transfers that leave all reported totals unchanged. Verify the intersections before changing service.");
    }
    let low=fixed(d.lower),high=fixed(d.upper),worst=low,best=high,positive=true;
    for (const [day,block] of byDay) {
      const b=cross.days.get(day);
      if (!b) continue;
      low+=b.low; high+=b.high; worst+=b.worst; best+=b.best;
      if (block.original+b.worst<=composition) positive=false;
    }
    check.batches={columns:packets.map(p=>p.columns),intersections:cross.intersections};
    check.lower=decimal(low);check.upper=decimal(high);
    check.sensitivity={lower:decimal(worst),upper:decimal(best),anchored:anchor.anchored.size};
    if (high<0n) return decision(d,check,"reversed","The reconciled closing batches reverse the gain under the recorded assignment. Preserve the alternative and investigate access.");
    if (worst>0n && positive) return decision(d,check,"confirmed","Closing batches support a reversible test even under adverse assignments. Individual outcomes and causes remain unknown.");
    // One book can hide the decisive transfer inside a mixed batch.
    // Ask for one side of that batch, never a list of personal amounts.
    // The complementary sum follows by subtraction. Record positions
    // relative to the frozen checkpoint and the exact book version.
    if (packets.length===1 && anchor.anchored.size===frame.extra.length && worst<=0n && best>0n &&
        [...byDay].every(([day,b])=>b.original+(cross.days.get(day)?.best ?? 0n)>composition)) {
      const rows=new Map([...frame.index.keys()].map((id,i)=>[id,i+1]));
      const extra=new Map(frame.extra.map(x=>[x.id,x]));
      const splits=packets[0]!.groups.flatMap(group=>{
        const members=group.members.map(id=>extra.get(id)!);
        if (!group.amount || group.amount===members.reduce((v,x)=>v+x.cap!,0n)) return [];
        const sides=[0,1].map(lane=>members.filter(x=>x.lane===lane && x.cap!>0n)).sort((a,b)=>a.length-b.length);
        if (!sides[0]!.length) return [];
        return [{batch:group.row,positions:sides[0]!.map(x=>rows.get(x.id)!).sort((a,b)=>a-b)}];
      });
      if (splits.length && splits.length<=32 && splits.every(p=>p.positions.length<=64)) {
        check.splits=splits;
        check.question="Request a contribution subtotal for each specified subset. Keep its complement, other groups and calibration batches separate in the second book.";
        return decision(d,check,"inconclusive","Different transfers inside a mixed closing batch can change the decision without changing any reported total.");
      }
    }
    return decision(d,check,"inconclusive","The closing totals allow competing assignments. Seek a different grouping or verify the omitted routes.");
  }
  const results=ledgers.flatMap(t=>project(frame,t,known,d.currency,last));
  const witness=results[0];
  if (!witness || results.length>8 || ledgers.some(t=>!results.some(w=>w.table===t)) ||
    results.some(w=>frame.extra.some(x=>w.values.get(x.id)!==witness.values.get(x.id))) ||
    frame.extra.some(x=>x.cap!==undefined && witness.values.get(x.id)!>x.cap))
    return decision(d,check,"inconclusive","No unique closing calculation survived the known receipts, limits and alternative links. Verify the disputed records.");
  check.projection=witness.columns;
  let effect=0n;
  for (const x of frame.extra) {
    const delta=witness.values.get(x.id)!*(x.lane?-1n:1n);
    effect+=delta;
    byDay.get(x.day)!.gap+=delta;
  }
  lower=fixed(d.lower)+effect;
  upper=fixed(d.upper)+effect;
  check.lower=decimal(lower); check.upper=decimal(upper);
  const test=stress(d,frame,witness,anchor.anchored,upper,composition);
  check.sensitivity=test.result;
  if (upper<0n && fixed(test.result.upper)>=0n)
    return decision(d,check,"reversed","The inferred groups reverse the gain, but reassignment could restore it. Preserve the alternative and verify the original route before acting.");
  if (upper<0n) return decision(d,check,"reversed","The independent register reverses the apparent gain. Protect access and check why demand did not reach intake.");
  if (lower>0n && (test.low<=0n || [...byDay].some(([key,day])=>day.original+ (test.worse.get(key) ?? 0n)<=composition)))
    return decision(d,check,"inconclusive","An assignment change before enrollment could erase the apparent gain. Verify the original routes outside intake.");
  if (lower>0n && [...byDay.values()].every(day=>day.gap>composition))
    return decision(d,check,"confirmed","The comparison stays positive on each day after tracing missing demand. Check shared causes in a reversible trial.");
  return decision(d,check,"inconclusive","The added population leaves no stable advantage across days. Retain the alternative.");
}
