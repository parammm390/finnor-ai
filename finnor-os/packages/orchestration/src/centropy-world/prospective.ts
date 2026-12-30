import type { PoolClient } from "pg";
import { Instant } from "../../../shared-types/src/mandate-v1";
import { sha256 } from "../../../planning/src/canonical";
import type { MandateRevision } from "../../../shared-types/src/mission-ports";
import type { Origin } from "../../../shared-types/src/mission-evidence";
import { fixed, decimal } from "../mandate-intake";
import type { Raw } from "../mandate-journeys";
import { fit, type Day } from "./route-check";
import type { Review } from "./statement";

export type Registration = { revision: number; at: number; versions: Set<string>; forecast: string };
const label = "Prospective routing forecast v1. ";

// Use the earliest committed forecast even if a newer revision did not see
// the source. A grant change must never let us silently choose another fold.
// No raw customer keys, outcomes or previous policy text leave this lookup.
export async function registrationsTx(client: PoolClient, head: MandateRevision, visible: string[]) {
  const m = head.mandate;
  const {rows} = await client.query<{id:string; revision:number; committed:Date|null; versions:string[]; forecast:string}>(`
    SELECT DISTINCT ON (s->>'versionId') s->>'versionId' AS id,r.revision,
      CASE WHEN current_setting('track_commit_timestamp')='on' THEN pg_xact_commit_timestamp(r.xmin) END AS committed,
      ARRAY(SELECT o->>'versionId' FROM jsonb_array_elements(r.body#>'{fieldEvidence,origins}') o) versions,
      s#>>'{topics,0}' AS forecast
    FROM finnor_os.work_mandate_revisions r
    CROSS JOIN LATERAL jsonb_array_elements(r.body->'research') s
    WHERE r.tenant_id=$1 AND r.work_id=$2 AND r.loop_id=$3 AND r.work_input_id=$4 AND r.owner_id=$5
      AND r.generation=$6 AND r.revision<=$7 AND coalesce(r.body#>>'{policy,epoch}','1')=$8
      AND r.body#>>'{fieldEvidence,limited}'='false' AND s->>'versionId'=ANY($9::text[])
      AND starts_with(s#>>'{topics,0}',$10)
    ORDER BY s->>'versionId',r.revision`,[m.tenantId,m.workId,m.loopId,m.workInputId,head.ownerId,
      head.generation,head.revision,String(head.policy?.epoch ?? 1),visible,label]);
  return new Map<string,Registration>(rows.map(r => [r.id,{revision:r.revision,at:r.committed?.getTime() ?? NaN,
    versions:new Set(r.versions),forecast:r.forecast}]));
}

type Request = { caseId:string; requestedAt:string; route:string; maxContribution:string };
type Result = { caseId:string; occurredAt:string; contribution:string };
type Population = { arrivals:Map<string,Request>; outcomes:Map<string,Result> };
type Inputs = { policies:Raw[]; arrivals:Raw[]; outcomes:Raw[]; disputed:Raw[] };
type Read = (arrivals:Raw[],outcomes:Raw[]) => Population | undefined;

// The only written input is the incumbent route effective at policyAt.
// Estimate differences from balanced day-by-quote cells, keeping zeroes.
// Reject missing matches, changes of arm and attempts to split duplicate IDs.
function match(data: Population, incumbent: string, alternative: string, after: number) {
  if (!data.arrivals.size || data.arrivals.size !== data.outcomes.size) return;
  const days = new Map<string,Day>();
  for (const [id,r] of data.arrivals) {
    const result = data.outcomes.get(id), when = Date.parse(r.requestedAt);
    if (!result || when <= after || Date.parse(result.occurredAt) < when ||
        (r.route !== incumbent && r.route !== alternative)) return;
    const day = new Date(when).toISOString().slice(0,10);
    const cells: Day = days.get(day) ?? new Map();
    const quote = fixed(r.maxContribution), value = fixed(result.contribution);
    if (value > quote) return;
    const c = cells.get(quote) ?? {balance:0,delta:0n,pairs:0};
    const other = r.route === alternative;
    c.balance += other ? 1 : -1;
    c.pairs += Number(other);
    c.delta += other ? value : -value;
    cells.set(quote,c);
    days.set(day,cells);
  }
  for (const day of days.values()) for (const c of day.values()) if (c.balance) return;
  return [...days.values()];
}

export function prospective(g: Inputs, currency: string, family: (o: Origin) => string,
  registrations: ReadonlyMap<string,Registration>, read: Read): Review {
  const policy = g.policies[0]!, origin = policy.origin, row = policy.rows[0]!;
  const tapes = [...g.arrivals,...g.outcomes];
  const versions = [...new Set([...g.policies,...tapes,...g.disputed].map(b=>b.origin.versionId))].sort();
  const gap = (why:string): Review => ({origin,versions,disputed:true,topics:[
    "Prospective comparison unsupported",why,"Verify the dated incumbent, independent arrival register and complete dispositions",
  ]});
  const incumbent = row.route, effective = Date.parse(String(row.policyAt));
  const committed = (b:Raw) => Date.parse(b.committedAt ?? "");
  if (g.policies.length !== 1 || policy.rows.length !== 1 || g.disputed.length || row.currency !== currency ||
      typeof incumbent !== "string" || !Instant.safeParse(row.policyAt).success || !Number.isFinite(effective) || effective > Date.parse(origin.asOf) ||
      !Number.isFinite(committed(policy)) || !tapes.length || tapes.some(b=>!(committed(b)>committed(policy))))
    return gap("Require a unique incumbent filed before the comparison data");
  const families = new Set(g.arrivals.map(b=>family(b.origin)));
  if (tapes.some(b=>family(b.origin)===family(origin)) || g.outcomes.some(b=>families.has(family(b.origin))))
    return gap("The policy, requests and results need separate origins");
  const pin = registrations.get(origin.versionId);
  const inTraining = (b:Raw) => !pin || pin.versions.has(b.origin.versionId);
  const training = tapes.filter(inTraining);
  const old = read(g.arrivals.filter(inTraining),g.outcomes.filter(inTraining));
  const routes = new Set(old && [...old.arrivals.values()].map(r=>r.route));
  routes.delete(incumbent);
  const alternative = [...routes][0];
  const days = old && alternative && routes.size===1 ? match(old,incumbent,alternative,effective) : undefined;
  const rule = days && fit(days);
  if (!rule || !days || !alternative || !old) return gap("No stable matched training comparison against both constant routes");
  const digest = sha256({policy:origin.versionId,training:training.map(b=>b.origin.versionId).sort(),
    alternative,below:rule.fastBelow,threshold:decimal(rule.boundary),currency}).slice(7);
  const forecast = label + "Choose the other observed route " + (rule.fastBelow ? "at or below " : "above ") +
    currency + " " + decimal(rule.boundary) + ", otherwise the written route. Training fingerprint " + digest;
  const plan = "Compare all subsequent independent arrivals in matched UTC day and quote pairs against both constants. Keep losses and refusals";
  const review = (status:string, next:string): Review => ({origin,versions,topics:[forecast,plan,status,next],disputed:false});
  if (!pin) return review("Training only over " + days.length + " days. Commit this forecast before new intake",
    "No prospective result yet. Check independent intake and disposition coverage");
  if (pin.forecast !== forecast || !Number.isFinite(pin.at) || training.some(b=>committed(b)>=pin.at))
    return gap("The committed training inputs or forecast cannot be reproduced");
  const fresh = (b:Raw) => !inTraining(b);
  const intake = g.arrivals.filter(fresh), results = g.outcomes.filter(fresh);
  if (!intake.length && !results.length) return review("Frozen at Work revision " + pin.revision,
    "Await later requests and their separate outcomes");
  if (tapes.filter(fresh).some(b=>committed(b)<=pin.at || Date.parse(b.origin.asOf)<=pin.at) ||
      intake.some(b=>b.versionNumber !== 1) ||
      (results.length && Math.min(...results.map(committed)) <= Math.max(...intake.map(committed))))
    return gap("Use a new intake frozen after registration and before results");
  const test = read(intake,results);
  if (!test || [...test.arrivals.keys()].some(id=>old.arrivals.has(id))) return gap("Check overlapping or conflicting case IDs");
  const sample = match(test,incumbent,alternative,pin.at);
  if (!sample) return gap("Complete the later matched population before evaluating the forecast");
  const quotes = [...rule.levels.keys()];
  const min = quotes.reduce((a,b)=>a<b?a:b), max = quotes.reduce((a,b)=>a>b?a:b);
  let chosen = 0n, other = 0n, pairs = 0;
  const arms = new Set<boolean>();
  for (const day of sample) for (const [quote,c] of day) {
    if (quote<min || quote>max) return gap("The new load is outside training support");
    const useOther = (quote<=rule.boundary)===rule.fastBelow;
    if (useOther) chosen += c.delta;
    arms.add(useOther);
    other += c.delta;
    pairs += c.pairs;
  }
  if (arms.size !== 2) return gap("Check both sides of the frozen rule");
  return review("Work revision " + pin.revision + " on " + pairs + " later pairs. " + currency +
    " difference against written " + decimal(chosen) + ", against other " + decimal(chosen-other),
    (chosen>0n && chosen>other ? "Both constants trailed" : "No improvement over both constants") +
    ". Observational only. Check selection and staffing before any authorized trial");
}
