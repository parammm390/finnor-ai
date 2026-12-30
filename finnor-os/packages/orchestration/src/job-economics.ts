import { z } from "zod";
import { signGate } from "./operating-experiment";

// Closed work, one row per execution. No label identifies a controllable
// field, a response curve, an experiment or a winner.
// Money is exact in 1/10000 units. Even 160 * 4 * 6 * 10^12 < 2^53.
const denominator=960;
export const minimumSigns=Math.ceil(Math.log2(denominator));
const code = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,31}$/);
const field = code.refine(x => !Object.hasOwn(Object.prototype,x));
const amount = z.string().regex(/^(0|[1-9]\d{0,7})(\.\d{1,4})?$/).transform(s => {
  const [whole, frac = ""] = s.split(".");
  return Number(whole) * 10000 + Number(frac.padEnd(4,"0"));
});
const fields = {
  jobId: code, process: code, currency: z.string().regex(/^[A-Z]{3}$/),
  inputs: z.record(field, z.union([code, z.int().min(-1000000).max(1000000)])),
  uncertainty: amount, accepted: z.boolean(), inUse: z.boolean().optional(), setupCost: amount,
  leadTimeMs: z.int().min(0).max(31536000000), device: code, operator: code,
};
// A sales register and an expense ledger can imply opposite decisions.
// Keep the basis fixed and debit all returned receipts and fulfillment.
// Uncertainty bounds the entire reported net for this execution.
const row = z.union([
  z.strictObject({...fields,cost:amount}).transform(r=>({...r,basis:"expense" as const})),
  z.strictObject({...fields,billed:amount,outlay:amount,refunded:amount}).transform(r=>
    ({...r,basis:"trade" as const,cost:r.outlay+r.refunded-r.billed})),
]);
const sheet = z.array(row).min(32).max(640);
type Values = Record<string, string | number>;
type Reading = Pick<z.infer<typeof row>,"cost"|"accepted"|"uncertainty">;
type Job = { id: string; current?: string; inputs: Values; paid: Record<string,Reading> };
export type Ledger = {
  process: string; currency: string; device: string; operator: string;
  basis: "expense" | "trade"; installed?: string | null; matchedIds?: string[];
  setupCost: number; leadTimeMs: number; jobs: Job[]; axis: string; settings: string[]; columns: string[];
};
export function moneyText(x: number) {
  return (x < 0 ? "-" : "") + (Math.trunc(Math.abs(x)/10000) + "." + String(Math.abs(x)%10000).padStart(4,"0"))
    .replace(/0+$/,"").replace(/\.$/,"");
}

// Validate the grammar first, then inspect the original member tokens.
// A reviver only sees the last value. Two readings for one member
// invalidate the source even if their names use different escapes.
function uniqueRecord(text:string):unknown {
  const parsed=JSON.parse(text);
  const objects:Set<string>[]=[];
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    const token=match[0];
    if (token==="{") objects.push(new Set());
    else if (token==="}") objects.pop();
    else if (token.startsWith('"')) {
      let i=match.index+token.length;
      while (i<text.length && /\s/.test(text[i]!)) i++;
      if (text[i]!==":") continue;
      const key=JSON.parse(token) as string, members=objects.at(-1)!;
      if (members.has(key)) return null;
      members.add(key);
    } else if (!/^-?\d+$/.test(token) || !Number.isSafeInteger(Number(token))) return null;
  }
  return parsed;
}

// Plain tabular exports use one input.<field> column per pre-run
// attribute. Reject ambiguous quoting, duplicate headers and ragged rows.
export function jobRows(body: string): unknown {
  const text=body.trim();
  if (text.startsWith("[") || text.startsWith("{")) {
    try { return uniqueRecord(text) } catch { return null }
  }
  const lines=text.split(/\r?\n/);
  if (lines.length<33 || lines.length>641 || text.includes('"')) return null;
  const separator=lines[0]!.includes("\t") ? "\t" : ",";
  const names=lines[0]!.split(separator).map(n=>n.trim());
  if (names.length>20 || new Set(names).size!==names.length || names.includes("inputs")) return null;
  const rows=[];
  for (const line of lines.slice(1)) {
    const cells=line.split(separator).map(n=>n.trim());
    if (cells.length!==names.length) return null;
    const entries: Record<string,unknown>=Object.create(null), inputs: Values=Object.create(null);
    for (const [i,name] of names.entries()) {
      const value=cells[i]!;
      if (name.startsWith("input.")) {
        const column=name.slice(6);
        if (!field.safeParse(column).success) return null;
        inputs[column]=/^-?(0|[1-9]\d{0,6})$/.test(value) ? Number(value) : value;
      } else if (name==="accepted" || name==="inUse") {
        if (value!=="true" && value!=="false") return null;
        entries[name]=value==="true";
      } else entries[name]=name==="leadTimeMs" && /^\d{1,11}$/.test(value) ? Number(value) : value;
    }
    rows.push({...entries,inputs});
  }
  return rows;
}
export function readJobs(input: unknown): Ledger | null {
  const p = sheet.safeParse(input);
  return p.success ? ledger(p.data) : null;
}
function ledger(rows: z.infer<typeof sheet>): Ledger | null {
  const a = rows[0]!;
  const columns = Object.keys(a.inputs).sort();
  if (columns.length < 1 || columns.length > 7) return null;
  const grouped = new Map<string,typeof rows>();
  for (const r of rows) {
    if (r.basis !== a.basis || r.currency !== a.currency || r.process !== a.process || r.device !== a.device ||
        r.operator !== a.operator || r.setupCost !== a.setupCost || r.leadTimeMs !== a.leadTimeMs ||
        Object.keys(r.inputs).length !== columns.length ||
        columns.some(k => typeof a.inputs[k] !== typeof r.inputs[k])) return null;
    const rows = grouped.get(r.jobId) ?? [];
    rows.push(r);
    grouped.set(r.jobId,rows);
  }
  if (grouped.size < 16 || grouped.size > 160) return null;
  // A cost contrast is unidentified if two settings moved together, or
  // an unreported execution could change the sign. Keep every job.
  const changed = columns.filter(k => [...grouped.values()].some(rs => rs.some(r => r.inputs[k] !== rs[0]!.inputs[k])));
  if (changed.length !== 1) return null;
  const axis = changed[0]!;
  const settings = [...new Set(rows.map(r => String(r.inputs[axis])))].sort();
  if (settings.length < 2 || settings.length > 4 || settings.some(k => Object.hasOwn(Object.prototype,k))) return null;
  const identified = a.inUse !== undefined;
  // Undefined means unobserved. Null means observed per job, with
  // different choices. Only a string denotes a single installed setting.
  let installed: string | null | undefined;
  const jobs: Job[] = [];
  for (const id of [...grouped.keys()].sort()) {
    const rows = grouped.get(id)!;
    if (rows.length !== settings.length || new Set(rows.map(r => r.inputs[axis])).size !== rows.length) return null;
    if (rows.some(r => (r.inUse !== undefined) !== identified)) return null;
    let current: string | undefined;
    if (identified) {
      const paid = rows.filter(r=>r.inUse);
      if (paid.length !== 1) return null;
      current = String(paid[0]!.inputs[axis]);
      installed = installed === undefined || current === installed ? current : null;
    }
    const inputs = { ...rows[0]!.inputs };
    delete inputs[axis];
    jobs.push({ id, current, inputs, paid: Object.fromEntries(rows.map(({inputs,cost,uncertainty,accepted}) =>
      [String(inputs[axis]), { cost, uncertainty, accepted }])) });
  }
  const { process, currency, device, operator, setupCost, leadTimeMs } = a;
  return { basis:a.basis,process,currency,device,operator,installed,setupCost,leadTimeMs,jobs,axis,settings,columns:columns.filter(k => k!==axis) };
}

// In a routine log a job can have just one receipt. Find *all* complete
// matched strata without knowing the varying input. Preserve each identity.
// These comparisons generate hypotheses only. Every prospective check still
// requires actual within-job contrasts, including every alternative.
export function* matchedLogs(input: unknown) {
  const parsed = sheet.safeParse(input);
  if (!parsed.success) return;
  const rows = parsed.data;
  if (rows.some(r=>r.inUse===false || r.inUse!==rows[0]!.inUse) ||
      new Set(rows.map(r=>r.jobId)).size!==rows.length) return;
  const fields = Object.keys(rows[0]!.inputs).sort();
  if (fields.length>7 || rows.some(r=>Object.keys(r.inputs).sort().join("/")!==fields.join("/"))) return;
  for (const axis of fields) {
    const levels = new Set(rows.map(r=>r.inputs[axis]));
    if (levels.size<2 || levels.size>4) continue;
    const groups = new Map<string, Map<unknown,typeof rows>>();
    for (const r of rows) {
      const key = JSON.stringify(fields.filter(k=>k!==axis).map(k=>r.inputs[k]));
      const group = groups.get(key) ?? new Map<unknown,typeof rows>();
      const level = r.inputs[axis];
      const entries = group.get(level) ?? [];
      entries.push(r);
      group.set(level,entries);
      groups.set(key,group);
    }
    const paired = [];
    for (const group of groups.values()) {
      if (group.size!==levels.size) break;
      const order=[...group.values()].map(rs=>rs.sort((a,b)=>a.jobId.localeCompare(b.jobId)));
      const n=order[0]!.length;
      if (order.some(rs=>rs.length!==n)) break;
      for (let i=0; i<n; i++) for (const rs of order)
        // Matching two separate purchases cannot identify which of their
        // settings would have been used on the same future job.
        paired.push({ ...rs[i]!, inUse:undefined, jobId:order[0]![i]!.jobId });
    }
    if (paired.length!==rows.length) continue;
    const result = ledger(paired);
    if (result) yield {...result, matchedIds: rows.map(r=>r.jobId)};
  }
}

type Expression = { op: "value"|"difference"|"sum"|"distance"|"product"|"equal"; a: string; b?: string }
  | { op:"projection"; a:string; b:string; x:number; y:number };
type Cut = { joint?: string[]; table?: [string|number,string][]; quantity: Expression; threshold: number; low: string; high: string };
const settlement=z.strictObject({
  process:code, currency:z.string().regex(/^[A-Z]{3}$/), jobCount:z.int().min(16).max(160),
  axis:field, setting:code, atLeast:z.int().min(1).max(160), additionalCharge:amount,
});
export function accountTerms(input:unknown) {
  const got=settlement.safeParse(input);
  return got.success ? got.data : null;
}
type Settlement=z.infer<typeof settlement>;
export type JobRule = { first: Cut; limit?: { count:number; remaining:string }; then?: { from: string; to: string; quantity: Expression; threshold: number; below: boolean } };
function compute(e: Expression, inputs: Values) {
  const a = inputs[e.a] as number, b = inputs[e.b!] as number;
  switch (e.op) {
    case "value": return a;
    case "difference": return a-b;
    case "sum": return a+b;
    case "distance": return Math.abs(a-b);
    case "product": return a*b;
    case "equal": return Number(inputs[e.a] === e.b);
    case "projection": return e.x*a+e.y*b;
  }
}
function contextKey(f:Cut,inputs:Values) {
  return f.joint ? JSON.stringify(f.joint.map(k=>inputs[k])) : inputs[f.quantity.a];
}
export function selectSetting(rule: JobRule, inputs: Values, ordinal?:number) {
  if (rule.limit) {
    if (ordinal===undefined || !Number.isSafeInteger(ordinal) || ordinal<0)
      throw new RangeError("A capped policy requires the zero-based position in the complete job register");
    if (ordinal>=rule.limit.count) return rule.limit.remaining;
  }
  const {first:f,then:t} = rule;
  const value=f.table && contextKey(f,inputs);
  const key = f.table ? f.table.find(([x])=>x===value)?.[1] :
    f.low===f.high ? f.low : compute(f.quantity,inputs) <= f.threshold ? f.low : f.high;
  if (key===undefined) throw new RangeError("Outside the measured job combinations");
  if (t && key === t.from && (compute(t.quantity,inputs) <= t.threshold) === t.below) return t.to;
  return key;
}
function expression(e: Expression) {
  const { a,b,op }=e;
  if (op==="value") return a;
  if (op==="equal") return "indicator(" + a + " = " + b + ")";
  if (op==="distance") return "abs(" + a + " - " + b + ")";
  if (op==="projection") return "("+e.x+" * "+a+(e.y<0?" - ":" + ")+Math.abs(e.y)+" * "+b+")";
  return "(" + a + ({ sum:" + ",difference:" - ",product:" * " })[op] + b + ")";
}
export function ruleText({first:f,then:t,limit}: JobRule, axis: string) {
  if (limit) return "In ascending job ID order, set "+axis+" to "+f.low+" for only the first "+
    limit.count+" jobs. Keep "+limit.remaining+" on the rest.";
  const primary=f.table ? "Set "+axis+" by "+(f.joint?.join(", ") ?? f.quantity.a)+". "+
    f.table.map(([x,k])=>x+" gives "+k).join(", ")+"."
    : "Set " + axis + " to " + f.low + (f.low===f.high ? "." :
    " if " + expression(f.quantity) + " <= " + f.threshold + ", otherwise " + f.high + ".");
  return primary + (t ? " Replace " + t.from + " by " + t.to + " when " +
    expression(t.quantity) + (t.below ? " <= " : " > ") + t.threshold + "." : "");
}
function* quantities(b: Ledger): Generator<Expression> {
  for (const a of b.columns) {
    if (typeof b.jobs[0]!.inputs[a] === "number") yield { op:"value", a };
    else for (const v of [...new Set(b.jobs.map(j=>String(j.inputs[a])))].sort()) yield { op:"equal", a,b:v };
  }
  const numeric = b.columns.filter(c => typeof b.jobs[0]!.inputs[c] === "number");
  for (const [i,a] of numeric.entries()) for (const k of numeric.slice(i+1))
    for (const op of ["difference","sum","distance","product"] as const) yield { op,a,b:k };
}

// The paid schedule may already beat all fixed alternatives. A price
// can rely on neither input order nor the worst action as its baseline.
type Rival = string | JobRule | { current: true };
type Change = {job: Job; choice:string; alternative:string; gain:number};
function compare(jobs: Job[],rule: JobRule,other: Rival,changes?:Change[]) {
  let wins=0, total=0, changed=0, largest=0;
  for (const [i,j] of jobs.entries()) {
    const k=selectSetting(rule,j.inputs,i),alt=typeof other==="string" ? other :
      "current" in other ? j.current! : selectSetting(other,j.inputs,i);
    if (k===alt) continue;
    const p=j.paid[k]!,q=j.paid[alt]!;
    const gain=q.cost-p.cost-p.uncertainty-q.uncertainty;
    changes?.push({job:j,choice:k,alternative:alt,gain});
    changed++;
    if (gain>0) wins++;
    largest=Math.max(largest,gain);
    total+=gain;
  }
  return {wins,changed,total,stressed:total-largest};
}
const intact = (b: Ledger) => b.jobs.every(j => b.settings.every(k => j.paid[k]!.accepted));
export function uniform(rule: JobRule) {
  return !rule.limit && !rule.first.table && rule.first.low===rule.first.high && !rule.then;
}
function controls(b:Ledger,rule:JobRule,diagnostic=false) {
  const choices:Rival[]=b.settings.filter(k=>!uniform(rule) || k!==rule.first.low);
  if (!diagnostic && b.installed!==undefined && !choices.includes(b.installed ?? ""))
    choices.push({current:true});
  return choices;
}
const guarantee = (b: Ledger,rule: JobRule,diagnostic=false) =>
  Math.min(...controls(b,rule,diagnostic).map(k => compare(b.jobs,rule,k).stressed));
const upper = (r: Reading) => r.cost+r.uncertainty;

// Learn the units of an interaction from the observed disagreements.
// Require a distinct least-cost choice even after *both* errors. For a
// potential pair of columns, every cross-group pair constrains the slope
// of a separating line. Intersect those strict inequalities exactly, then
// take an interior rational. No grid of guessed coefficients or cutoffs.
function* projections(book:Ledger):Generator<JobRule> {
  const groups=new Map<string,Job[]>();
  for (const j of book.jobs) {
    const winner=book.settings.find(k=>book.settings.every(other=>k===other ||
      upper(j.paid[k]!)<j.paid[other]!.cost-j.paid[other]!.uncertainty));
    if (!winner) return;
    if (!groups.has(winner)) groups.set(winner,[]);
    groups.get(winner)!.push(j);
  }
  if (groups.size!==2 || [...groups.values()].some(g=>g.length<minimumSigns)) return;
  const [low,high]=[...groups.keys()].sort();
  const left=groups.get(low!)!,right=groups.get(high!)!;
  const fields=book.columns.filter(k=>typeof book.jobs[0]!.inputs[k]==="number");
  for (const [i,a] of fields.entries()) for (const b of fields.slice(i+1)) {
    directions: for (const sign of [1,-1]) {
      let lower:[number,number]|undefined,upper:[number,number]|undefined;
      // sign * (u_left - u_right) < slope * (v_right - v_left).
      // Coordinate differences <= 2e6, products and scores <= 8e12.
      for (const l of left) for (const r of right) {
        const dx=sign*(Number(l.inputs[a])-Number(r.inputs[a]));
        const dy=Number(r.inputs[b])-Number(l.inputs[b]);
        if (!dy && dx>=0) continue directions;
        if (dy>0 && (!lower || dx*lower[1]>lower[0]*dy)) lower=[dx,dy];
        if (dy<0 && (!upper || -dx*upper[1]<upper[0]*-dy)) upper=[-dx,-dy];
        if (lower && upper && lower[0]*upper[1]>=upper[0]*lower[1]) continue directions;
      }
      // A one-sided constraint already admits a single-column ordering.
      if (!lower || !upper) continue;
      const x=sign*(lower[1]+upper[1]), y=lower[0]+upper[0];
      const quantity:Expression={op:"projection",a,b,x,y};
      const threshold=Math.max(...left.map(j=>compute(quantity,j.inputs)));
      yield {first:{quantity,threshold,low:low!,high:high!}};
    }
  }
}
function ranges(b: Ledger) {
  return b.columns.map(k=>{
    const v=b.jobs.map(j=>j.inputs[k]!);
    if (typeof v[0]==="string") return {k,levels:[...new Set(v as string[])].sort()};
    const values=[...new Set(v as number[])].sort((a,b)=>a-b);
    return { k,values };
  });
}
function support(b:Ledger,rule:JobRule) {
  if (uniform(rule)) return [];
  const cuts=rule.first.table || rule.first.low===rule.first.high ? [] : [rule.first];
  return [...cuts,...(rule.then ? [rule.then] : [])].map(({quantity,threshold})=>{
    const points=[...new Set(b.jobs.map(j=>compute(quantity,j.inputs)))].sort((a,b)=>a-b);
    const next=points.find(v=>v>threshold);
    const gap=next!==undefined && next>threshold+1 && quantity.op!=="equal"
      ? "Two cuts fit. Test "+expression(quantity)+" at "+(threshold+1)+
        " if feasible. A cut at "+(next-1)+" would put it on the opposite side. Hold outside observed support."
      : undefined;
    return { quantity,points,gap };
  });
}
export type JobTest = {
  process: string; axis: string; settings: string[]; n: number; currency: string; setup: number; lead: number;
  settlement?:Settlement; support: ReturnType<typeof support>; domain: ReturnType<typeof ranges>; rule: JobRule; rival?: JobRule;
  coarser?: JobRule; lowerMargin?: number; predicted: number;
  protectPaidJobs?: true;
  basis: Ledger["basis"]; installed?: string | null; probe?: string; single: number; searched: number; incremental: number; winner: string;
};

// Search the rectangular support of two observed jobs for a falsifier
// when models tie in sample. The resulting combination may be infeasible.
// Request a feasibility check, never treat it as an observation.
function distinguish(b:Ledger,first:JobRule,peer:JobRule) {
  for (const j of b.jobs) for (const k of b.columns) for (const other of b.jobs.slice(0,24)) {
    const inputs={...j.inputs,[k]:other.inputs[k]!};
    const one=selectSetting(first,inputs),two=selectSetting(peer,inputs);
    if (one===two) continue;
    const row=b.columns.map(c=>c+"="+inputs[c]).join(", ");
    return "If feasible, compare "+one+" against "+two+" at "+row+
      ". Tied rival predicts "+two+". "+ruleText(peer,b.axis);
  }
}

// A marginal comparison can be flat for every recorded input. Derive
// the smallest sufficient set of inputs from disagreements between jobs.
// Enumerate partitions, never the Cartesian product of possible jobs.
// In a given cell every setting has an additive upper cost, so minimizing
// each cell separately gives the exact minimum for that partition.
function* partitions(b:Ledger) {
  const columns=b.columns.filter(k=>{
    const count=new Set(b.jobs.map(j=>j.inputs[k])).size;
    return count>1 && count<=12;
  });
  const groups=Array.from({length:2**columns.length-1},(_,i)=>
    columns.filter((_,bit)=>(i+1)&(1<<bit))).filter(g=>g.length>=2);
  for (const fields of groups.sort((a,b)=>a.length-b.length)) {
    const cells=new Map<string,Job[]>();
    for (const j of b.jobs) {
      const key=JSON.stringify(fields.map(k=>j.inputs[k]));
      const entries=cells.get(key) ?? [];
      entries.push(j);
      cells.set(key,entries);
      if (cells.size>12) break;
    }
    if (cells.size>12 || [...cells.values()].some(rows=>rows.length<4)) continue;
    const table:NonNullable<Cut["table"]>=[];
    let total=0;
    for (const key of [...cells.keys()].sort()) {
      const prices=b.settings.map(k=>cells.get(key)!.reduce((a,j)=>a+upper(j.paid[k]!),0));
      const value=Math.min(...prices);
      table.push([key,b.settings[prices.indexOf(value)]!]);
      total+=value;
    }
    yield {fields,table,total};
  }
}

// The first pass proposes measurements from the columns that did not
// change within a job. Sweep tied values together. Evaluate both sides
// against every setting in linear time per ordering, without eval().
export function analyzeJobs(b: Ledger, incumbent?: JobRule, diagnostic=false): JobTest | null {
  if (!intact(b) || incumbent?.then) return null;
  const {jobs,settings}=b, n=jobs.length;
  const domain=ranges(b);
  if (domain.some(d=>d.levels && d.levels.length>12)) return null;
  const baseline=settings.map(k=>jobs.reduce((v,j)=>v+upper(j.paid[k]!),0));
  const constant=Math.min(...baseline);
  const winner=settings[baseline.indexOf(constant)]!;
  let cost=incumbent ? jobs.reduce((v,j)=>v+upper(j.paid[selectSetting(incumbent,j.inputs)]!),0) : constant;
  let best: JobRule | undefined, simple: JobRule | undefined, searched=0;
  const ties: JobRule[]=[];
  for (const quantity of quantities(b)) {
    const items=jobs.map(j=>({j,x:compute(quantity,j.inputs)})).sort((l,r)=>l.x-r.x);
    if (!incumbent) {
      const left=settings.map(()=>0), right=baseline.slice();
      for (let i=0;i<n-1;i++) {
        const {j,x}=items[i]!;
        for (const [s,k] of settings.entries()) {
          const charge=upper(j.paid[k]!);
          left[s]=left[s]!+charge; right[s]=right[s]!-charge;
        }
        if (x===items[i+1]!.x || i+1<4 || n-i-1<4) continue;
        const l=Math.min(...left),r=Math.min(...right);
        searched+=settings.length**2;
        if (l+r>cost || (l+r===cost && (!best || ties.length>=8))) continue;
        const rule={first:{quantity,threshold:x,low:settings[left.indexOf(l)]!,high:settings[right.indexOf(r)]!}};
        if (l+r===cost) { ties.push(rule); continue }
        ties.length=0;
        cost=l+r;
        best=rule;
        if (quantity.op==="value" || quantity.op==="equal") simple=best;
      }
    } else {
      // A downstream question is search on the exceptions to a frozen
      // routing decision. The new action must beat that decision itself.
      for (const from of settings) for (const to of settings) {
        if (from===to) continue;
        const deltas=items.map(({j})=>selectSetting(incumbent,j.inputs)===from ?
          upper(j.paid[to]!)-upper(j.paid[from]!) : 0);
        const all=deltas.reduce((a,v)=>a+v,0);
        const original=jobs.reduce((v,j)=>v+upper(j.paid[selectSetting(incumbent,j.inputs)]!),0);
        let left=0;
        for (let i=0;i<n-1;i++) {
          left+=deltas[i]!;
          const x=items[i]!.x;
          if (x===items[i+1]!.x) continue;
          for (const below of [true,false]) {
            const price=original+(below ? left : all-left);
            searched++;
            if (price>=cost) continue;
            cost=price;
            best={first:incumbent.first,then:{quantity,from,to,threshold:x,below}};
          }
        }
      }
    }
  }
  // Without shared capacity constraints, one setting per level minimizes
  // the whole table exactly. Count the entire assignment space. Prefer
  // a threshold on ties and retain the strongest simpler challenger.
  const threshold=best;
  if (!incumbent) for (const d of domain) {
    const values=d.levels ?? d.values!;
    if (values.length<3 || values.length>12) continue;
    const groups=values.map(x=>jobs.filter(j=>j.inputs[d.k]===x));
    if (groups.some(g=>g.length<4)) continue;
    const table:NonNullable<Cut["table"]>=[];
    let total=0;
    for (const [i,group] of groups.entries()) {
      const prices=settings.map(k=>group.reduce((a,j)=>a+upper(j.paid[k]!),0));
      const value=Math.min(...prices);
      total+=value;
      table.push([values[i]!,settings[prices.indexOf(value)]!]);
    }
    searched+=settings.length**values.length;
    if (total>=cost) continue;
    cost=total;
    ties.length=0;
    best={first:{table,quantity:{op:"value",a:d.k},threshold:0,low:winner,high:winner}};
  }
  const simpler=best;
  // Compare an interaction against the best viable smaller table.
  // Keep a separate minimum for each arity. Even a cheaper training
  // fit can be unusable if its choice in a cell depends on a tie.
  const boundary=cost;
  const frontier=new Map<number,{rule:JobRule;cost:number}>();
  if (!incumbent) for (const {fields,table,total} of partitions(b)) {
    searched+=settings.length**table.length;
    if (total>=boundary) continue;
    const rule:JobRule={first:{joint:fields,table,quantity:{op:"value",a:fields[0]!},threshold:0,low:winner,high:winner}};
    if (total<(frontier.get(fields.length)?.cost ?? boundary) && everyCellPays(b,rule,diagnostic))
      frontier.set(fields.length,{rule,cost:total});
    if (total>=cost) continue;
    cost=total;
    ties.length=0;
    best=rule;
  }
  // A fitted separator has to defeat the strongest previously found rule,
  // including tables. Never count matching its in-sample cost as a win.
  const prior=best;
  if (!incumbent && cost>jobs.reduce((v,j)=>v+Math.min(...settings.map(k=>upper(j.paid[k]!))),0)) {
    for (const rule of projections(b)) {
      searched++;
      if (prior && compare(jobs,rule,prior).changed<minimumSigns) continue;
      if (controls(b,rule,diagnostic).some(k=>compare(jobs,rule,k).changed<minimumSigns)) continue;
      const total=jobs.reduce((v,j)=>v+upper(j.paid[selectSetting(rule,j.inputs)]!),0);
      if (total>=cost) continue;
      best=rule;
      cost=total;
      ties.length=0;
      break;
    }
  }
  const fixed:JobRule={first:{quantity:{op:"value",a:b.axis},threshold:0,low:winner,high:winner}};
  if (!best && !incumbent && (diagnostic || b.installed!==winner)) best=fixed;
  if (!best) return null;
  function challengers(rule:JobRule) {
    if (rule===fixed && !incumbent) return {};
    const rival=incumbent ?? (rule.first.quantity.op==="projection" ? prior :
      rule.first.joint ? simpler : rule.first.table ? threshold : rule!==simple ? simple : undefined);
    const width=rule.first.joint?.length ?? 0;
    // Keep the original rival as well. A cheaper table on the opening
    // book can fail while that original alternative still works.
    let lower:{rule:JobRule;cost:number}|undefined;
    for (const [size,other] of frontier)
      if (size<width && (!lower || other.cost<lower.cost)) lower=other;
    return {rival,coarser:lower?.rule};
  }
  let {rival,coarser}=challengers(best);
  // Require an attainable design against every named alternative,
  // including a simpler rule or a prior discovery. Use the full opening
  // mix as the witness. Never resample favorable groups to get power.
  const design=controls(b,best,diagnostic);
  if (rival) design.push(rival);
  if (coarser) design.push(coarser);
  const preferred=best;
  const protectPaidJobs=design.some(control=>compare(jobs,preferred,control).changed<minimumSigns);
  if (protectPaidJobs) {
    // An untestable exception must not veto a testable coarser policy.
    // Keep every measured field and every paid job in the comparison.
    if (incumbent || diagnostic || best===fixed || b.installed===undefined) return null;
    const tables=[...frontier.values()].map(x=>x.rule).filter(r=>
      r.first.joint!.length < (preferred.first.joint?.length ?? 0));
    const proposals=[...new Set([...tables,simpler,threshold,simple,fixed])].filter((x):x is JobRule=>!!x && x!==best);
    const eligible=proposals.flatMap(rule=>{
      if (!improvesPaidJobs(b,rule)) return [];
      const {rival:comparison,coarser:lower}=challengers(rule);
      const against=controls(b,rule);
      if (comparison) against.push(comparison);
      if (lower) against.push(lower);
      if (against.some(k=>{
        const check=compare(jobs,rule,k);
        return check.changed<minimumSigns || !signGate(check.wins,check.changed,denominator) ||
          check.stressed<=(k===comparison || k===lower ? 0 : b.setupCost);
      })) return [];
      return [{rule,comparison,lower,gain:guarantee(b,rule)}];
    });
    const candidate=eligible.sort((x,y)=>y.gain-x.gain)[0];
    if (!candidate) return null;
    best=candidate.rule;
    rival=candidate.comparison;
    coarser=candidate.lower;
    if (best===fixed) simple=undefined;
    ties.length=0;
  }
  const predicted=guarantee(b,best,diagnostic);
  const lowerMargin=coarser ? compare(jobs,best,coarser).stressed : undefined;
  const incremental=rival ? compare(jobs,best,rival).stressed : predicted;
  if (lowerMargin!==undefined && lowerMargin<=0) return null;
  if (predicted<=b.setupCost || incremental<=0) return null;
  const probe=ties.map(peer=>distinguish(b,best!,peer)).find(Boolean);
  return { ...(protectPaidJobs ? {protectPaidJobs:true as const} : {}), basis:b.basis,installed:b.installed,probe, process:b.process,axis:b.axis,settings,n,currency:b.currency,setup:b.setupCost,lead:b.leadTimeMs,
    support:support(b,best), domain, rule:best,...(rival ? {rival} : {}),...(coarser ? {coarser,lowerMargin} : {}), predicted,incremental,
    single:simple ? Math.max(0,guarantee(b,simple)) : 0,searched,winner };
}

// A volume cliff can make the best per-job setting a loss for the
// account. Bound the entire conversion even at favorable meter errors.
// Compare a precommitted prefix with paid use, without taking credit
// for a fee the company was never actually paying.
function fullMargin(b: Ledger,bill:Settlement) {
  return b.jobs.reduce((total,j)=>{
    const paid=j.paid[j.current!]!,choice=j.paid[bill.setting]!;
    return total+paid.cost-choice.cost+paid.uncertainty+choice.uncertainty;
  },-bill.additionalCharge-b.setupCost);
}
export function capConversion(b:Ledger,test:JobTest,bill:Settlement):JobTest|null {
  if (bill.currency!==b.currency || bill.process!==b.process || bill.axis!==b.axis ||
      bill.jobCount!==b.jobs.length || bill.atLeast>b.jobs.length || bill.atLeast<=minimumSigns ||
      b.settings.length!==2 || !b.installed || b.installed===bill.setting ||
      !uniform(test.rule) || test.winner!==bill.setting || fullMargin(b,bill)>0) return null;
  const rule={...test.rule,limit:{count:bill.atLeast-1,remaining:b.installed}};
  const predicted=compare(b.jobs,rule,b.installed).stressed;
  return predicted>test.setup ? {...test,rule,settlement:bill,predicted,incremental:predicted} : null;
}

function improvesPaidJobs(b:Ledger,rule:JobRule) {
  if (b.installed===undefined) return false;
  const check=compare(b.jobs,rule,{current:true});
  return check.changed>=minimumSigns && check.wins===check.changed;
}

function covered(rule:JobRule,b:Ledger) {
  const f=rule.first;
  if (!f.joint || !f.table) return true;
  const counts=new Map(f.table.map(([key])=>[key,0]));
  for (const j of b.jobs) {
    const key=contextKey(f,j.inputs)!;
    if (!counts.has(key)) return false;
    counts.set(key,counts.get(key)!+1);
  }
  return [...counts.values()].every(n=>n>=4);
}

export function compatible(test: JobTest,b: Ledger) {
  return b.basis===test.basis && !b.matchedIds && (test.installed===undefined || test.installed===b.installed) && b.process===test.process && b.currency===test.currency && b.setupCost===test.setup &&
    b.leadTimeMs===test.lead && b.axis===test.axis && b.jobs.length===test.n &&
    b.settings.join("/")===test.settings.join("/") && b.columns.length===test.domain.length &&
    covered(test.rule,b) && (!test.rival || covered(test.rival,b)) && (!test.coarser || covered(test.coarser,b)) &&
    test.support.every(({quantity,points})=>b.jobs.every(j=>points.includes(compute(quantity,j.inputs)))) &&
    test.domain.every(({k,levels,values})=>b.jobs.every(({inputs:v})=>levels
      ? typeof v[k]==="string" && levels.includes(v[k] as string)
      : typeof v[k]==="number" && values!.includes(v[k])));
}

// Canonical directed ray through two prices. Multiplying both charges
// by a positive factor leaves this key unchanged. Preserve the signs
// of sales contributions as well as zero and negative costs.
function divisor(x:number,y:number) {
  x=Math.abs(x); y=Math.abs(y);
  while (y) [x,y]=[y,x%y];
  return x || 1;
}

// A single rate and a fixed fee can turn old totals into superficially
// different readings after rounding. For a positive rate the sorted order
// on each arm is preserved. Check both marginal distributions, so mere
// rearrangement within an input cell never establishes fresh volume.
function compatibleTariff(earlier:Job[],later:Job[],arms:string[]) {
  if (earlier.length!==later.length || earlier.length<2) return false;
  const prices=(jobs:Job[],k:string)=>jobs.map(j=>j.paid[k]!.cost).sort((a,b)=>a-b);
  const x=arms.flatMap(k=>prices(earlier,k));
  const y=arms.flatMap(k=>prices(later,k));
  if (new Set(x).size<3) return false;
  // One grid step is the combined slack of two half-step rounding
  // intervals. Cap at a cent even for whole-number presentations.
  const step=y.every(n=>n%100===0)?100:y.every(n=>n%10===0)?10:1;
  // Eliminate the common fee. Every pair bounds the same slope, and
  // intersecting those bounds is equivalent to finding a common fee.
  let low=0n,lowDen=1n,high=0n,highDen=0n;
  for (let i=0;i<x.length;i++) for (let j=0;j<i;j++) {
    const delta=x[i]!-x[j]!;
    const difference=y[i]!-y[j]!;
    if (!delta) {
      if (Math.abs(difference)>step) return false;
      continue;
    }
    const rise=delta>0?difference:-difference;
    if (rise+step<=0) return false;
    const run=BigInt(Math.abs(delta));
    const lower=BigInt(rise-step),upper=BigInt(rise+step);
    if (lower*lowDen>low*run) { low=lower; lowDen=run; }
    if (!highDen || upper*highDen<high*run) { high=upper; highDen=run; }
    if (low*highDen>high*lowDen) return false;
  }
  return true;
}

// A novel receipt for an unchanged job supplies no evidence for a switch.
// Match the decisive pair only, so changing a third price cannot create
// a new contrast. Pool all prior jobs, including those previously unused.
// Cover a common translation and allow separately rebased input groups.
// A single pair always admits some nonzero translation. Require two
// witnesses for a group-specific offset. Count exact matches even alone.
function repeatedChanges(b:Ledger,changes:Change[],seen:Ledger[]) {
  const shifts=new Map<number,number>();
  const byColumn=b.columns.map(()=>new Map<string|number,Map<number,number>>());
  const pairs=new Map<string,Change[]>();
  for (const change of changes) {
    const key=JSON.stringify([change.choice,change.alternative]);
    const group=pairs.get(key) ?? [];
    group.push(change);
    pairs.set(key,group);
  }
  let most=0, scaled=0, rounded=0, replaced=0;
  // An arbitrary pair can always be fitted by an affine map. A change
  // in both scale and level needs a second, different price pair.
  const transforms=new Map<string,{price:number;delta:number;n:number;varied:boolean}>();
  for (const group of pairs.values()) {
    const {choice,alternative}=group[0]!;
    const cell=(j:Job)=>JSON.stringify(b.columns.map(k=>j.inputs[k]));
    const active=new Map<string,Job[]>();
    for (const {job} of group) {
      const key=cell(job),jobs=active.get(key) ?? [];
      jobs.push(job);
      active.set(key,jobs);
    }
    // Match entire cells against one earlier date at a time. A different
    // price list can apply in each cell. A cell can be charged only once.
    for (const old of seen) {
      const priorCells=new Map<string,Job[]>();
      // A different fixed charge may have been added per hidden group.
      // Match only unambiguous jobs within each input cell, once per
      // date. Require two different cost contrasts to witness an offset.
      const shiftsByAmount=new Map<number,{first:number;several:boolean;matches:number}>();
      function unique(jobs:Job[]) {
        const prices=new Map<string,{price:number;gap:number}|null>();
        for (const j of jobs) {
          const price=j.paid[choice]!.cost, gap=j.paid[alternative]!.cost-price;
          if (!gap) continue;
          const id=JSON.stringify([cell(j),gap]);
          prices.set(id,prices.has(id)?null:{price,gap});
        }
        return prices;
      }
      const earlier=unique(old.jobs);
      for(const [id,row] of unique(group.map(c=>c.job))) {
        const prior=earlier.get(id);
        if (!row || !prior) continue;
        const delta=row.price-prior.price;
        const part=shiftsByAmount.get(delta) ?? {first:row.gap,several:false,matches:0};
        part.several ||= row.gap!==part.first;
        part.matches++;
        shiftsByAmount.set(delta,part);
      }
      replaced=Math.max(replaced,[...shiftsByAmount.values()].reduce((n,v)=>n+(v.several?v.matches:0),0));
      for (const job of old.jobs) {
        const key=cell(job),jobs=priorCells.get(key) ?? [];
        jobs.push(job);
        priorCells.set(key,jobs);
      }
      for (const [key,jobs] of active) {
        const before=priorCells.get(key);
        if (before && compatibleTariff(before,jobs,[choice,alternative])) {
          rounded+=jobs.length;
          active.delete(key);
        }
      }
    }
    const rays=new Map<string,number>();
    type Pair={price:number;delta:number;n:number};
    const contexts=new Map<string,Map<string,Pair>>();
    const after=new Map<string,Map<string,Pair>>();
    const prior=new Map<string,Map<number,number>>();
    const current=new Map<string,Map<number,number>>();
    function add(index:typeof prior,j:Job) {
      const price=j.paid[choice]!.cost;
      const alt=j.paid[alternative]!.cost;
      const inputs=b.columns.map(k=>j.inputs[k]);
      const d=divisor(price,alt);
      const ray=JSON.stringify([inputs,price/d,alt/d]);
      const count=rays.get(ray) ?? 0;
      if (index===prior) rays.set(ray,count+1);
      else if (count) { scaled++; rays.set(ray,count-1); }

      const delta=alt-price;
      if (delta) {
        const context=JSON.stringify(inputs);
        const target=index===prior ? contexts : after;
        const entries=target.get(context) ?? new Map<string,Pair>();
        const key=price+"/"+delta;
        entries.set(key,{price,delta,n:1+(entries.get(key)?.n ?? 0)});
        target.set(context,entries);
      }
      const key=JSON.stringify([inputs,delta]);
      const counts=index.get(key) ?? new Map<number,number>();
      counts.set(price,(counts.get(price) ?? 0)+1);
      index.set(key,counts);
    }
    for (const old of seen) for (const j of old.jobs) add(prior,j);
    for (const {job} of group) add(current,job);
    for (const [key,entries] of after) {
      const before=contexts.get(key);
      if (!before) continue;
      for (const a of before.values()) for (const c of entries.values()) {
        if (a.delta===c.delta || (a.delta>0)!==(c.delta>0)) continue;
        const d=divisor(a.delta,c.delta);
        const u=Math.abs(c.delta)/d,v=Math.abs(a.delta)/d;
        // Cross products of amounts can exceed safe integer precision.
        const offset=BigInt(c.price)*BigInt(v)-BigInt(a.price)*BigInt(u);
        const id=u+"/"+v+"/"+offset;
        const match=transforms.get(id) ?? {price:a.price,delta:a.delta,n:0,varied:false};
        match.n+=Math.min(a.n,c.n);
        match.varied ||= match.price!==a.price || match.delta!==a.delta;
        if (match.varied) most=Math.max(most,match.n);
        transforms.set(id,match);
      }
    }
    for (const [key,prices] of current) {
      const old=prior.get(key);
      if (!old) continue;
      const [values]=JSON.parse(key) as [(string|number)[],number];
      for (const [price,n] of prices) for (const [before,m] of old) {
        const shift=price-before;
        const count=(shifts.get(shift) ?? 0)+Math.min(n,m);
        most=Math.max(most,count);
        shifts.set(shift,count);
        for (const [i,parts] of byColumn.entries()) {
          const level=values[i]!;
          const offsets=parts.get(level) ?? new Map<number,number>();
          offsets.set(shift,(offsets.get(shift) ?? 0)+Math.min(n,m));
          parts.set(level,offsets);
        }
      }
    }
  }
  for (const parts of byColumn) {
    let sum=0;
    for (const offsets of parts.values()) {
      let largest=offsets.get(0) ?? 0;
      for (const matches of offsets.values()) if (matches>=2) largest=Math.max(largest,matches);
      sum+=largest;
    }
    most=Math.max(most,sum);
  }
  // The same job may satisfy several models. Use the largest suspected
  // overlap, not their sum. This cannot prove custody or identify every
  // combination of unrelated adjustments.
  return Math.max(most,scaled,rounded,replaced);
}

// Apply the same group condition to the competing operating table at
// registration as to the chosen one at confirmation. Every included
// cell must cover both errors and the loss of its largest favorable job.
function everyCellPays(b:Ledger,rule:JobRule,diagnostic:boolean) {
  const f=rule.first;
  if (!f.joint || !f.table || rule.then) return true;
  return f.table.every(([key,setting])=>{
    const jobs=b.jobs.filter(j=>contextKey(f,j.inputs)===key);
    return b.settings.every(k=>k===setting || compare(jobs,rule,k).stressed>0) &&
      (diagnostic || b.installed===undefined || jobs.every(j=>j.current===setting) ||
        compare(jobs,rule,{current:true}).stressed>0);
  });
}

// A service charge added to both amounts changes their ratio even when
// the two readings still come from a single metered lot. For positive
// balances subtract one possible common charge f, then compare the
// difference divided by the sum. Scaling both balances preserves it.
// Rounding each bill by at most half a grid unit gives the closed
// interval [difference - grid, difference + grid] / (sum - 2f).
function sparseAllocation(changes:Change[]) {
  if (changes.length<minimumSigns) return false;
  const pairs=changes.map(({job,choice,alternative})=>
    [job.paid[choice]!.cost,job.paid[alternative]!.cost] as const);
  const amounts=pairs.flat();
  const grid=amounts.every(v=>v%100===0)?100:amounts.every(v=>v%10===0)?10:1;
  const limit=BigInt(2*Math.min(...amounts)-grid);
  if (limit<=0n) return false;
  const charges=pairs.map(([x,y])=>({low:BigInt(y-x-grid),high:BigInt(y-x+grid),sum:BigInt(x+y)}));
  // Scan integer fees in accounting units. A chain of ten disjoint
  // intervals rules out every sparse explanation until two neighbors
  // touch. Solve those linear inequalities exactly to skip whole ranges.
  let fee=0n;
  for (let pass=0;pass<64;pass++) {
    const ranges=charges.map(r=>({...r,den:r.sum-2n*fee}));
    ranges.sort((a,b)=>{
      const d=a.high*b.den-b.high*a.den;
      return d<0n?-1:d>0n?1:0;
    });
    // Earliest right endpoints stab every interval skipped by this
    // greedy scan. If fewer than ten suffice, the objection is real.
    const chain:typeof ranges=[];
    for (const range of ranges) {
      const last=chain.at(-1);
      if (!last || range.low*last.den>last.high*range.den) chain.push(range);
    }
    if (chain.length<minimumSigns) return true;
    // Spread the certificate across the entire chain. Using just the
    // first ten can cause tiny jumps as nearly coincident prices cross.
    let previous=chain[0]!, next=limit;
    for (let i=1;i<minimumSigns;i++) {
      const range=chain[Math.floor(i*(chain.length-1)/(minimumSigns-1))]!;
      const speed=2n*(range.low-previous.high);
      if (speed>0n) {
        const slack=range.low*previous.den-previous.high*range.den;
        const touch=fee+(slack+speed-1n)/speed;
        if (touch<next) next=touch;
      }
      previous=range;
    }
    if (2n*next>=limit) return false;
    fee=next;
  }
  return true; // No certificate inside the work limit. Request the meter records.
}

// When two charges are allocated to many orders in the same proportions,
// the total matters for cash but the orders may share one measurement.
// Challenge the signs and the largest-loss case on that coarser unit.
// A price relationship is a sensitivity check, never proof of custody.
function allocationStress(changes:Change[],overlap:number,required:number) {
  const rates=new Map<string,{scale:number;varies:boolean;net:number}>();
  const members=changes.map(({job,choice,alternative,gain})=>{
    const x=job.paid[choice]!.cost,y=job.paid[alternative]!.cost;
    const scale=divisor(x,y);
    const key=(x/scale)+"/"+(y/scale);
    const rate=rates.get(key) ?? {scale,varies:false,net:0};
    rate.varies ||= rate.scale!==scale;
    rate.net+=gain;
    rates.set(key,rate);
    return {key,rate,job,gain};
  });
  // The same posted amount can apply to unrelated inputs. A changed
  // scale on the same rate is also consistent with dividing a single
  // meter total among orders. Collapse those across *all* inputs.
  const units=new Map<string,number>();
  for (const {key,rate,job,gain} of members) {
    const id=rate.varies ? key : key+":"+JSON.stringify(Object.keys(job.inputs).sort().map(k=>job.inputs[k]));
    units.set(id,(units.get(id) ?? 0)+gain);
  }
  const amounts=[...rates.values()].map(g=>g.net);
  const net=amounts.reduce((sum,value)=>sum+value,0)-Math.max(0,...amounts);
  // Stress the full common-rate model, then test the allocation model
  // after deducting earlier overlap from the favorable units first.
  const remaining=Math.max(0,units.size-overlap);
  const wins=Math.max(0,[...units.values()].filter(x=>x>0).length-overlap);
  return {units:rates.size,net,valid:rates.size>=minimumSigns && net>required &&
    signGate(amounts.filter(x=>x>0).length,rates.size,denominator) &&
    remaining>=minimumSigns && signGate(wins,remaining,denominator)};
}

type Reserve = {seen:Ledger[]; displaced:number};
export function exercise(test: JobTest,b: Ledger,diagnostic=false,reserve?:Reserve) {
  if (!compatible(test,b) || !intact(b)) return {valid:false as const,reason:"changed scope, calibration terms or quality"};
  if (test.protectPaidJobs && !improvesPaidJobs(b,test.rule))
    return {valid:false as const,reason:"The simpler switch no longer improves every changed job over paid use"};
  // The incumbent is one constant. The only other constant must be
  // dominated even on its optimistic whole-account bound at every cut.
  if (test.settlement && (!b.installed || fullMargin(b,test.settlement)>0))
    return {valid:false as const,reason:"The fee no longer rules out a full conversion"};
  if (!everyCellPays(b,test.rule,diagnostic))
    return {valid:false as const,reason:"A measured combination no longer pays"};
  const rivals=test.settlement ? [b.installed!] : controls(b,test.rule,diagnostic);
  const contrast=(control:Rival,required:number)=>{
    const changes:Change[]=[];
    const check=compare(b.jobs,test.rule,control,changes);
    const overlap=reserve ? repeatedChanges(b,changes,reserve.seen) : 0;
    // Worst case removes wins first. Stress the remaining evidence
    // again without its largest win. Give no price credit for the excluded jobs.
    const remaining=check.changed-overlap;
    const wins=Math.max(0,check.wins-overlap);
    const lost=changes.map(x=>Math.max(0,x.gain)).sort((a,b)=>b-a)
      .slice(0,overlap+1).reduce((sum,x)=>sum+x,0);
    const supported=remaining>=minimumSigns && check.total-lost>required &&
      signGate(wins,remaining,denominator);
    const stress=allocationStress(changes,overlap,required);
    const sparse=!!reserve && stress.valid && sparseAllocation(changes);
    return {...check,remaining,supported,stress,sparse,stressed:reserve ? Math.min(check.total-lost,stress.net) : check.stressed};
  };
  const checks=rivals.map(k=>contrast(k,test.setup+(reserve?.displaced ?? 0)));
  const stressed=Math.min(...checks.map(c=>c.stressed));
  if (test.rival) checks.push(contrast(test.rival,0));
  if (test.coarser) checks.push(contrast(test.coarser,0));
  // Either four original and two extension checks, or one failed
  // comparison then two policies on each diagnostic book. Each uses
  // at most four constants, paid use and two rivals. Under independent
  // fair signs the campaign allowance is at most 42/960.
  // A sign result does not bound a monetary mean or establish causation.
  const enough=checks.every(c=>c.changed>=minimumSigns);
  const valid=enough && stressed>test.setup && checks.every(c=>c.stressed>0 && signGate(c.wins,c.changed,denominator));
  if (reserve && checks.some(c=>c.sparse || (c.stress.units<c.changed && !c.stress.valid)))
    return {valid:false as const,unsupported:true as const,stressed,checks,
      reason:"Possible shared readings after fees or rounding. Obtain independent meter records before counting allocated amounts as separate evidence"};
  if (reserve && checks.some(c=>!c.supported && (valid || (c.changed>=minimumSigns && c.remaining<minimumSigns))))
    return {valid:false as const,unsupported:true as const,stressed,checks,reason:"Insufficient fresh support after removing repeated changes from a contrast"};
  return { valid,stressed,checks,reason:valid ? "cleared" : !enough ? "too few changes to test the advantage" :
    "failed signs, simpler rival or net advantage" };
}
