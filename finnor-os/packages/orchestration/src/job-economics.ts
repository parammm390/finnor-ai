import { z } from "zod";
import { signGate } from "./operating-experiment";

// Closed work, one row per execution. No label identifies a controllable
// field, a response curve, a control setting, an experiment or a winner.
// Money is exact in 1/10000 units. Even 160 * 4 * 2 * 10^12 < 2^53.
const code = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,31}$/);
const field = code.refine(x => !Object.hasOwn(Object.prototype,x));
const amount = z.string().regex(/^(0|[1-9]\d{0,7})(\.\d{1,4})?$/).transform(s => {
  const [whole, frac = ""] = s.split(".");
  return Number(whole) * 10000 + Number(frac.padEnd(4,"0"));
});
const row = z.strictObject({
  jobId: code, process: code, currency: z.string().regex(/^[A-Z]{3}$/),
  inputs: z.record(field, z.union([code, z.int().min(-1000000).max(1000000)])),
  cost: amount, uncertainty: amount, accepted: z.boolean(), setupCost: amount,
  leadTimeMs: z.int().min(0).max(31536000000), device: code, operator: code,
});
const sheet = z.array(row).min(32).max(640);
type Values = Record<string, string | number>;
type Reading = Pick<z.infer<typeof row>,"cost"|"accepted"|"uncertainty">;
type Job = { id: string; inputs: Values; paid: Record<string,Reading> };
export type Ledger = {
  process: string; currency: string; device: string; operator: string;
  setupCost: number; leadTimeMs: number; jobs: Job[]; axis: string; settings: string[]; columns: string[];
};
export function moneyText(x: number) {
  return (x < 0 ? "-" : "") + (Math.trunc(Math.abs(x)/10000) + "." + String(Math.abs(x)%10000).padStart(4,"0"))
    .replace(/0+$/,"").replace(/\.$/,"");
}

export function readJobs(input: unknown): Ledger | null {
  const p = sheet.safeParse(input);
  if (!p.success) return null;
  const a = p.data[0]!;
  const columns = Object.keys(a.inputs).sort();
  if (columns.length < 2 || columns.length > 7) return null;
  const grouped = new Map<string,typeof p.data>();
  for (const r of p.data) {
    if (r.currency !== a.currency || r.process !== a.process || r.device !== a.device ||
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
  const settings = [...new Set(p.data.map(r => String(r.inputs[axis])))].sort();
  if (settings.length < 2 || settings.length > 4 || settings.some(k => Object.hasOwn(Object.prototype,k))) return null;
  const jobs: Job[] = [];
  for (const id of [...grouped.keys()].sort()) {
    const rows = grouped.get(id)!;
    if (rows.length !== settings.length || new Set(rows.map(r => r.inputs[axis])).size !== rows.length) return null;
    const inputs = { ...rows[0]!.inputs };
    delete inputs[axis];
    jobs.push({ id, inputs, paid: Object.fromEntries(rows.map(({inputs,cost,uncertainty,accepted}) =>
      [String(inputs[axis]), { cost, uncertainty, accepted }])) });
  }
  const { process, currency, device, operator, setupCost, leadTimeMs } = a;
  return { process,currency,device,operator,setupCost,leadTimeMs,jobs,axis,settings,columns:columns.filter(k => k!==axis) };
}

type Expression = { op: "value"|"difference"|"sum"|"distance"|"product"|"equal"; a: string; b?: string };
type Cut = { quantity: Expression; threshold: number; low: string; high: string };
export type JobRule = { first: Cut; then?: { from: string; to: string; quantity: Expression; threshold: number; below: boolean } };
function compute(e: Expression, inputs: Values) {
  const a = inputs[e.a] as number, b = inputs[e.b!] as number;
  switch (e.op) {
    case "value": return a;
    case "difference": return a-b;
    case "sum": return a+b;
    case "distance": return Math.abs(a-b);
    case "product": return a*b;
    case "equal": return Number(inputs[e.a] === e.b);
  }
}
export function selectSetting(rule: JobRule, inputs: Values) {
  const {first:f,then:t} = rule;
  const key = compute(f.quantity,inputs) <= f.threshold ? f.low : f.high;
  if (t && key === t.from && (compute(t.quantity,inputs) <= t.threshold) === t.below) return t.to;
  return key;
}
function expression(e: Expression) {
  const { a,b,op }=e;
  if (op==="value") return a;
  if (op==="equal") return "indicator(" + a + " = " + b + ")";
  if (op==="distance") return "abs(" + a + " - " + b + ")";
  return "(" + a + ({ sum:" + ",difference:" - ",product:" * " })[op] + b + ")";
}
export function ruleText({first:f,then:t}: JobRule, axis: string) {
  return "Set " + axis + " to " + f.low + " if " + expression(f.quantity) + " <= " + f.threshold +
    ", otherwise " + f.high + "." + (t ? " Replace " + t.from + " by " + t.to + " when " +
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

type Rival = string | JobRule;
function compare(jobs: Job[],rule: JobRule,other: Rival) {
  let wins=0, total=0, changed=0, largest=0;
  for (const j of jobs) {
    const k=selectSetting(rule,j.inputs),alt=typeof other==="string" ? other : selectSetting(other,j.inputs);
    if (k===alt) continue;
    const p=j.paid[k]!,q=j.paid[alt]!;
    const gain=q.cost-p.cost-p.uncertainty-q.uncertainty;
    changed++;
    if (gain>0) wins++;
    largest=Math.max(largest,gain);
    total+=gain;
  }
  return {wins,changed,total,stressed:total-largest};
}
const intact = (b: Ledger) => b.jobs.every(j => b.settings.every(k => j.paid[k]!.accepted));
const guarantee = (b: Ledger,rule: JobRule) => Math.min(...b.settings.map(k => compare(b.jobs,rule,k).stressed));
const upper = (r: Reading) => r.cost+r.uncertainty;
function ranges(b: Ledger) {
  return b.columns.map(k=>{
    const v=b.jobs.map(j=>j.inputs[k]!);
    if (typeof v[0]==="string") return {k,levels:[...new Set(v as string[])].sort()};
    return {k,min:Math.min(...v as number[]),max:Math.max(...v as number[])};
  });
}
export type JobTest = {
  process: string; axis: string; settings: string[]; n: number; currency: string; setup: number; lead: number;
  domain: ReturnType<typeof ranges>; rule: JobRule; rival?: JobRule; predicted: number;
  single: number; searched: number; incremental: number; winner: string;
};

// The first pass proposes measurements from the columns that did not
// change within a job. Sweep tied values together. Evaluate both sides
// against every setting in linear time per ordering, without eval().
export function analyzeJobs(b: Ledger, incumbent?: JobRule): JobTest | null {
  if (!intact(b) || incumbent?.then) return null;
  const {jobs,settings}=b, n=jobs.length;
  const domain=ranges(b);
  if (domain.some(d=>d.levels && d.levels.length>12)) return null;
  const baseline=settings.map(k=>jobs.reduce((v,j)=>v+upper(j.paid[k]!),0));
  const constant=Math.min(...baseline);
  const winner=settings[baseline.indexOf(constant)]!;
  let cost=incumbent ? jobs.reduce((v,j)=>v+upper(j.paid[selectSetting(incumbent,j.inputs)]!),0) : constant;
  let best: JobRule | undefined, simple: JobRule | undefined, searched=0;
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
        if (l+r>=cost) continue;
        cost=l+r;
        best={first:{quantity,threshold:x,low:settings[left.indexOf(l)]!,high:settings[right.indexOf(r)]!}};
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
  if (!best) return null;
  const rival=incumbent ?? (best!==simple ? simple : undefined);
  const predicted=guarantee(b,best);
  const incremental=rival ? compare(jobs,best,rival).stressed : predicted;
  if (predicted<=b.setupCost || incremental<=0) return null;
  return { process:b.process,axis:b.axis,settings,n,currency:b.currency,setup:b.setupCost,lead:b.leadTimeMs,
    domain, rule:best,...(rival ? {rival} : {}), predicted,incremental,
    single:simple ? Math.max(0,guarantee(b,simple)) : 0,searched,winner };
}

export function compatible(test: JobTest,b: Ledger) {
  return b.process===test.process && b.currency===test.currency && b.setupCost===test.setup &&
    b.leadTimeMs===test.lead && b.axis===test.axis && b.jobs.length===test.n &&
    b.settings.join("/")===test.settings.join("/") && b.columns.length===test.domain.length &&
    test.domain.every(({k,levels,min,max})=>b.jobs.every(({inputs:v})=>levels
      ? typeof v[k]==="string" && levels.includes(v[k] as string)
      : typeof v[k]==="number" && v[k]>=min! && v[k]<=max!));
}

export function exercise(test: JobTest,b: Ledger) {
  if (!compatible(test,b) || !intact(b)) return {valid:false as const,reason:"changed scope, calibration terms or quality"};
  const checks=b.settings.map(k=>compare(b.jobs,test.rule,k));
  const stressed=Math.min(...checks.map(c=>c.stressed));
  const alternative=test.rival ? compare(b.jobs,test.rule,test.rival) : null;
  if (alternative) checks.push(alternative);
  // At most four prospective cuts with six contrasts apiece in this
  // campaign. Exact one-sided fair signs, conditional on independent jobs.
  // A sign result does not bound a monetary mean or establish causation.
  const valid=stressed>test.setup && checks.every(c=>c.stressed>0 && signGate(c.wins,c.changed,480));
  return { valid,stressed,checks,reason:valid ? "cleared" : "failed signs, simpler rival or net advantage" };
}
