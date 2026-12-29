import { sha256 } from "../../planning/src/canonical";
import { Instant } from "../../shared-types/src/mandate-v1";
import type { Journey } from "../../shared-types/src/mission-evidence";
import { decimal, fixed } from "./mandate-intake";
import type { ActivitySource, Raw } from "./mandate-journeys";

type Check = NonNullable<Journey["perimeter"]>;
type Row = Record<string,unknown>;
type Observation = { id: string; lane: number; day: string; at: number; value: bigint };
export type Table = { origin: ActivitySource["origin"]; keys: string[]; rows: Row[] };
export type InspectionCost = NonNullable<Check["read"]>;
type Outside = { id: string; lane: number; day: string; cap?: bigint };
type Frame = { table: Table; index: Map<string,Row>; roster: string; extra: Outside[]; columns: [number,number,number]; holdout: number };
const hash = (data: unknown) => sha256(data).slice(7);
const money = (n: unknown): n is string => typeof n === "string" && /^\d{1,22}(?:\.\d{1,12})?$/.test(n);
const key = (s: unknown): s is string => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(s);
const byVersion = (a: Table,b: Table) => a.origin.versionId.localeCompare(b.origin.versionId);
const dayOf = (at: number) => new Date(at).toISOString().slice(0,10);
const ids = (tables: Table[]) => tables.map(t=>t.origin.versionId).sort();

// Consider unlabelled, single-company tables only. Do not solicit an action,
// a process name, a treatment, a link column, or a fitted mapping.
export function auxiliary(source: ActivitySource, rows: unknown[]) {
  if (source.origin.derivedFrom.length || !rows.length || rows.some(r=>!r || typeof r !== "object" || Array.isArray(r))) return;
  const keys = Object.keys(rows[0] as Row).sort();
  if (keys.length < 2 || keys.length > 20 || keys.some(k=>!key(k))) return;
  if (rows.some(row=>Object.keys(row as Row).length !== keys.length || !keys.every(k=>Object.hasOwn(row as Row,k)))) return;
  return { origin: source.origin, keys, rows: rows as Row[] };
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
  if ([fit,test].some(block=>[0,1].some(lane=>block.filter(x=>x.lane === lane).length < 2))) return [];
  const days = new Set(seen.map(x=>x.day));
  const ceiling = t.keys.filter(k=>["CAP_"+currency,"CEILING_"+currency,"MAX_"+currency].includes(k.toUpperCase()));
  const found: Frame[] = [];
  for (const [column,name] of t.keys.entries()) {
    const index = unique(t,name);
    if (!index || !seen.every(x=>index.has(x.id))) continue;
    const times = t.keys.filter(k=>k!==name && t.rows.every(r=>Instant.safeParse(r[k]).success));
    const early = times.filter(k=>seen.every(x=>{
      const at=Date.parse(String(index.get(x.id)![k]));
      return at < x.at && dayOf(at)===x.day;
    }));
    if (early.length) invalid.add(t.origin.versionId);
    if (ceiling.length && (ceiling.length!==1 || seen.some(x=>{
      const amount=index.get(x.id)![ceiling[0]!];
      return !money(amount) || fixed(amount)<x.value;
    }))) continue;
    for (const stamp of early) for (const [group,g] of t.keys.entries()) {
      if (g===stamp || g===name) continue;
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
  if (ledger.rows.length!==frame.index.size || Date.parse(ledger.origin.asOf)<last ||
      frame.table.origin.sourceId===ledger.origin.sourceId) return results;
  const amounts=ledger.keys.filter(k=>k.toUpperCase().endsWith("_"+currency) && !/^(cap|ceiling|max)_/i.test(k));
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
  let conflict=false;
  for (const book of books) {
    if (book.origin.sourceId===frame.table.origin.sourceId || book.rows.length<=known.size || book.rows.length>frame.index.size) continue;
    const clocks=book.keys.filter(k=>book.rows.every(r=>Instant.safeParse(r[k]).success));
    if (!clocks.length) continue;
    for (const field of book.keys) {
      const indexed=unique(book,field);
      if (!indexed) continue;
      for (const link of frame.table.keys) {
        if (link===frame.table.keys[frame.columns[0]-1] || !unique(frame.table,link)) continue;
        const get=(id:string)=>indexed.get(String(frame.index.get(id)![link]));
        const seen=[...known.values()];
        if (seen.some(r=>!get(r.id))) continue;
        const labels=book.keys.filter(k=>seen.every(x=>get(x.id)![k]===d.routes[x.lane]!.route));
        if (!labels.length) continue;
        const early=clocks.filter(k=>seen.every(x=>{
          const at=Date.parse(String(get(x.id)![k]));
          return at<x.at && dayOf(at)===x.day;
        }));
        if (!early.length) continue;
        for (const x of frame.extra) {
          const row=get(x.id);
          if (!row) continue;
          sources.add(book.origin.versionId);
          if (early.some(k=>dayOf(Date.parse(String(row[k])))!==x.day || Date.parse(String(row[k]))>Date.parse(book.origin.asOf))
            || labels.some(k=>row[k]!==d.routes[x.lane]!.route)) conflict=true;
          else anchored.add(x.id);
        }
      }
    }
  }
  return {anchored,sources:[...sources].sort(),conflict};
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

function decision(d: Journey, check: Check, status: Check["status"], reason: string) {
  check.status=status;
  d.perimeter=check;
  d.choice=status==="confirmed" || status==="robust" ? "test_faster" : status==="reversed" ? "protect_access" : "measure";
  d.reason=reason;
}

export function checkPerimeter(d: Journey, arrivals: Raw[], outcomes: Raw[], tables: Table[], previous: Journey | undefined,
  revision: number, recorded?: string, inspect?: (journey: Journey) => InspectionCost | undefined) {
  const old=previous?.perimeter;
  const required=recorded ?? old?.roster;
  const check: Check={ frames:[],witnesses:[],matched:0,outside:[0,0],holdout:0,lower:null,upper:null,
    revision:0,status:"unavailable",question:"Verify the independent starting population, then trace every unmatched arrival to a separate outcome." };
  if (d.choice!=="test_faster" || d.lower===null || d.upper===null) return;
  if (d.routes.some(r=>r.unresolved!==0)) {
    if (required) return decision(d,check,"unavailable","Missing individual outcomes prevent a check of the starting population.");
    return;
  }
  if (required && !tables.length) return decision(d,check,"unavailable","The independent starting population is no longer verifiable. Recheck it before using the ticket estimate.");
  if (!tables.length) return;
  const ends = new Map<string,bigint>();
  for (const t of outcomes) for (const r of t.rows) if (money(r.contribution)) ends.set(String(r.caseId),fixed(r.contribution));
  const known=new Map<string,Observation>();
  for (const t of arrivals) for (const r of t.rows) {
    const id=String(r.caseId),at=Date.parse(String(r.requestedAt)),value=ends.get(id);
    if (value===undefined || !Number.isFinite(at)) return;
    known.set(id,{id,day:dayOf(at),at,lane:Number(r.route!==d.forecast.faster),value});
  }
  if (tables.length>32) return decision(d,check,"ambiguous","Too many possible registers to rule out missing demand.");
  const contenders=tables.filter(t=>t.rows.length>known.size).sort(byVersion);
  const invalid=new Set<string>();
  const candidates=contenders.flatMap(t=>frames(t,known,d.currency,invalid));
  check.frames=[...new Set([...invalid,...candidates.map(c=>c.table.origin.versionId)])].sort();
  if (invalid.size) return decision(d,check,"ambiguous","An earlier register overlaps intake but its timing, assignment or limits cannot be reconciled. Verify before relying on the observed gain.");
  const frame=candidates[0];
  if (!frame) {
    if (required) return decision(d,check,"unavailable","Re-establish the independent starting population before relying on the surviving records.");
    return;
  }

  if (candidates.length!==1 || required && required!==frame.roster) {
    return decision(d,check,"ambiguous","Starting records disagree about eligibility or route. Reconcile missing and reassigned arrivals.");
  }
  check.matched=known.size;
  check.roster=frame.roster;
  check.columns=frame.columns;
  check.holdout=frame.holdout;
  const anchor=anchors(frame,contenders,known,d);
  if (anchor.sources.length) check.anchors=anchor.sources;
  if (anchor.conflict) return decision(d,check,"ambiguous","A separate route record contradicts the assignment learned at intake. Withhold the comparison and reconcile the original handoff.");
  check.basis=hash([d.forecast.basis,d.registers,d.outcomes,d.controls ?? [],check.frames,frame.roster,anchor.sources]);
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
  const ledgers=contenders.filter(t=>!check.frames.includes(t.origin.versionId) && t.rows.length===frame.index.size &&
    t.keys.some(k=>k.toUpperCase().endsWith("_"+d.currency)));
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
  const results=ledgers.flatMap(t=>project(frame,t,known,d.currency,Date.parse(d.lastEvent)));
  const witness=results[0];
  if (!witness || results.length>8 || results.some(w=>frame.extra.some(x=>w.values.get(x.id)!==witness.values.get(x.id))) ||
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
