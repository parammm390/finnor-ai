import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { canExerciseAuthorityTx } from "../../authority/src/index";
import { authorizeBeliefCandidateCut } from "../../private-equity/src/belief-authorization";
import { PeDomainError } from "../../private-equity/src/types";
import { sha256 } from "../../planning/src/canonical";
import type { TenantContext } from "../../shared-types/src/index";
import { Instant, type AcceptedMandate, type MissionRecords } from "../../shared-types/src/mandate-v1";
import type { MandateRevision, StrategyProposal } from "../../shared-types/src/mission-ports";
import { decimal, fixed } from "./mandate-intake";
import { restriction } from "./mission-policy";
import { challengeStrategies } from "./mandate-strategy";
import { describeRule, designOperatingTest, evaluateOperatingTest, operatingTerms, reviseOperatingTest, testRevision, type OperatingTest } from "./operating-experiment";

const prefix = "paired-costs:";
const observation = "evidence_source:";
const sourceList = z.tuple([z.uuid(), z.uuid(), z.uuid()]).refine(ids => new Set(ids).size === 3);
const window = z.strictObject({ usableUntil: Instant, historyVersion: z.uuid().optional(), adoptionMs: z.number().int().min(0).max(365 * 86400000) });
const log = z.strictObject({
  schema: z.literal("finnor.paired-costs.v1"), workInputId: z.uuid(), opportunity: z.string().max(256),
  stage: z.enum(["history", "validation", "replication"]), terms: operatingTerms, measurements: z.unknown(),
});
type Witness = { source: string; version: string; digest: string; cutoff: number };
type Study = { key: string; sources: Witness[] };
type Plan = { study: Study; test: OperatingTest; protocol: string; delta: bigint };

export function operatingSources(profile: MissionRecords | null) {
  // A zero-contribution record with a source link supplies an unpriced
  // opportunity. Infer the instrument from the authorized source itself.
  // Preserve ordinary estimates and label-only references on old Work.
  const studies = (profile?.opportunities ?? []).filter(p => p.evidence.startsWith(prefix) ||
    (p.evidence.startsWith(observation) && fixed(p.contribution) === 0n));
  return studies.map(p => {
    if (p.evidence.startsWith(observation)) {
      const source = z.uuid().safeParse(p.evidence.slice(observation.length));
      return { key: "record/" + p.key, ids: source.success ? [source.data] : [] };
    }
    const ids = sourceList.safeParse(p.evidence.slice(prefix.length).split(":"));
    return { key: "record/" + p.key, ids: ids.success ? ids.data : [] };
  });
}

/** The ordinary world reader requires the entire candidate cut. Check
 * that same policy before queueing the read, while retaining the ability
 * to compare an independent owner quote without reading withdrawn logs. */
export async function canReadOperatingWorldTx(client: PoolClient, ctx: TenantContext) {
  try {
    await authorizeBeliefCandidateCut({ auth: ctx }, client);
    return true;
  } catch (error) {
    if (error instanceof PeDomainError && error.code === "PE_ENTITY_NOT_FOUND") return false;
    throw error;
  }
}

/** Only book the identities here. The ordinary lexical reader must never
 * inspect the reserved results. Include even withdrawal in the material cut. */
export async function operatingCutTx(client: PoolClient, ctx: TenantContext, m: AcceptedMandate,
  records: ReturnType<typeof operatingSources>): Promise<Study[]> {
  if (!m.root || !m.period || !records.length || records.length > 4 || ctx.role !== "owner" ||
      ctx.userId !== ctx.employeeId || !m.basis || !m.reportingCurrency) return [];
  const refs = records.flatMap(r => r.ids);
  if (!refs.length || new Set(refs).size !== refs.length) return [];
  const allowed: string[] = [];
  for (const id of refs.sort()) {
    if (await canExerciseAuthorityTx(ctx, { operation: "query", capability: "query:evidence_source",
      resource: { type: "evidence_source", id }, risk: "low", workId: m.workId }, client)) allowed.push(id);
  }
  if (!allowed.length) return [];
  const { rows } = await client.query<Omit<Witness, "cutoff"> & { availability: unknown }>(`
    SELECT s.id AS source, v.id AS version, v.content_hash AS digest, v.snapshot AS availability
      FROM finnor_os.evidence_sources s
      CROSS JOIN LATERAL (
        SELECT id,content_hash,snapshot,as_of,retrieved_at,scope FROM finnor_os.evidence_source_versions
        WHERE tenant_id=s.tenant_id AND source_id=s.id ORDER BY version_number DESC LIMIT 1
      ) v
      WHERE s.tenant_id=$1 AND s.id=ANY($2::uuid[]) AND s.source_type='tenant_observation'
        AND s.scope='tenant' AND v.scope='tenant' AND v.as_of<=statement_timestamp()
        AND v.retrieved_at<=statement_timestamp() AND octet_length(v.snapshot::text)<=256
        AND EXISTS (SELECT 1 FROM finnor_os.evidence_chunks c WHERE c.tenant_id=s.tenant_id
          AND c.source_id=s.id AND c.version_id=v.id AND c.scope='tenant' AND c.entity_refs @> $3::jsonb)
      ORDER BY s.id`, [m.tenantId, allowed, JSON.stringify([{ type: m.root.entityType, id: m.root.entityId }])]);
  const witnesses = new Map<string, Witness>();
  const origins = new Map<string, string | undefined>();
  for (const row of rows) {
    const timing = window.safeParse(row.availability);
    if (!timing.success) continue;
    const cutoff = Math.min(Date.parse(timing.data.usableUntil), Date.parse(m.period.endAt),
      Date.parse(m.grant.controllerDeadline)) - timing.data.adoptionMs;
    origins.set(row.source, timing.data.historyVersion);
    if (cutoff > Date.now()) witnesses.set(row.source, { source: row.source, version: row.version, digest: row.digest, cutoff });
  }
  return records.flatMap(({ key, ids }) => {
    if (!ids.length || !ids.every(id => witnesses.has(id))) return [];
    const sources = ids.map(id => witnesses.get(id)!);
    // Do not refit on changed history and silently reuse the old holdouts.
    if (ids.slice(1).some(id => origins.get(id) !== sources[0]!.version)) return [];
    return [{ key, sources }];
  });
}

async function readLog(client: PoolClient, r: MandateRevision, study: Study, index: number) {
  const single = study.sources.length === 1;
  const w = study.sources[single ? 0 : index]!;
  const { rows: [row] } = await client.query<{ content: string }>(`
    SELECT content FROM finnor_os.evidence_source_versions
    WHERE tenant_id=$1 AND source_id=$2 AND id=$3 AND content_hash=$4 AND scope='tenant'
      AND octet_length(content)<=131072`, [r.mandate.tenantId, w.source, w.version, w.digest]);
  if (!row || createHash("sha256").update(row.content).digest("hex") !== w.digest) return null;
  let raw: unknown;
  try { raw = JSON.parse(row.content); if (JSON.stringify(raw) !== row.content) return null } catch { return null }
  if (!raw || typeof raw !== "object" || !("workInputId" in raw) || raw.workInputId !== r.mandate.workInputId ||
      !("opportunity" in raw) || typeof raw.opportunity !== "string" || "record/" + raw.opportunity !== study.key) return null;
  if (single) {
    const { measureTransfers } = await import("./transfer-measurement");
    const run = measureTransfers(raw, index);
    return run?.terms.unit === r.mandate.reportingCurrency ? run : null;
  }
  const parsed = log.safeParse(raw);
  if (!parsed.success) return null;
  const data = parsed.data;
  return data.terms.unit === r.mandate.reportingCurrency && data.stage === ["history", "validation", "replication"][index]
    ? { ...data, protocol: "Replay matched digital charges on the original and a separate meter." } : null;
}

function method(content: string): NonNullable<MandateRevision["method"]> {
  return { file: "SKILL.md", version: 1, status: "draft", content, digest: sha256(content) };
}
const money = (ticks: string, test: OperatingTest) => BigInt(ticks) * fixed("1") / BigInt(test.terms.ticksPerUnit);
const label = (key: string) => key.replace(/^record\//, "").replace(/[^A-Za-z0-9_. -]/g, " ").slice(0, 56);
function describe(t: OperatingTest) {
  const full = describeRule(t.rule, t.terms.features);
  return full.length <= 370 ? full : describeRule(t.rule, t.terms.features.map((_, i) => "column " + (i + 1)));
}
function register(r: MandateRevision, plan: Plan, next?: Plan) {
  const { test: t, study } = plan;
  const { terms } = t;
  const cutoff = Math.min(...study.sources.map(w => w.cutoff));
  return method([
    "Can " + label(study.key) + " beat the feasible portfolio after conversion, measurement and operating costs?",
    plan.protocol,
    "On " + t.history.ids.length + " digital pairs, " + describe(t) + ". Retain control outside the observed ranges and combinations of discrete values.",
    "Ignore repeat wins and retain losses. Revisit the rule if a new operating mix invalidates the comparison.",
    "Predicted gross " + t.predicted + " ticks vs switching all " + (t.global ?? "unsafe") +
      " and the best rule with at most one cut " + t.oneCut.gross + ".",
    "The global prediction had " + t.residuals + " contrary cases. Absolute placebo discrepancy " + t.placebo + " ticks.",
    "Forecast improvement over the feasible fallback " + terms.unit + " " + decimal(plan.delta) +
      (next ? ". Next best test " + label(next.study.key) + " at " + decimal(next.delta) : ". No other positive test."),
    "Test the fixed rule on two disjoint cuts. Use the lesser of billed savings less two error bounds and drift-adjusted savings less four.",
    "Both cuts must beat control after dropping the largest gain, exceed fixed cost " + terms.fixedCost +
      " plus materiality " + terms.materiality + " ticks and preserve output. A selective rule must beat switching all when safe.",
    "Require one-sided sign tail <= 1/" + t.signDenominator + " per cut, counting ties against. Searched " +
      t.partitions + " partitions on history only. Volume " + terms.volume + " at " + terms.ticksPerUnit + " ticks/" + terms.unit + ".",
    "Reverse on a failed repeat, changed evidence or expiry at " + new Date(cutoff).toISOString() + ".",
    "Evidence versions " + study.sources.map(w => w.version).join(", "),
    "Locked " + sha256({ test: t, study, work: r.mandate.workId, input: r.mandate.workInputId,
      generation: r.generation, owner: r.ownerId, evidence: r.evidenceDigest }),
  ].join("\n"));
}

function projected(r: MandateRevision, proposals: StrategyProposal[]) {
  const result = challengeStrategies(r.mandate, proposals, r.measures.gap, r.unknowns, r.policy);
  return result.proposals.filter(p => result.selected.includes(p.key)).reduce((n, p) => n + fixed(p.projectedNet!), 0n);
}

/** Propose and challenge run on separate committed Work revisions. Only one
 * question can consume the two protected cuts. Nothing here authorizes a
 * dispatch, changes a finance measure or creates another controller. */
export async function investigateOperatingCostsTx(client: PoolClient, r: MandateRevision, studies: Study[],
  profile: MissionRecords | null, phase: "propose" | "challenge", allowRevision: boolean) {
  const records = operatingSources(profile);
  const targets = r.proposals.filter(p => records.some(candidate => candidate.key === p.key));
  if (!targets.length) return;
  for (const p of targets) {
    // Even a persuasive owner estimate is not the missing measurement.
    delete p.estimate;
    p.projectedNet = null;
    p.experiment = "Hold for current, authorized, timely paired digital evidence. Keep the alternative available.";
  }
  const fallback = projected(r, r.proposals);
  const plans: Plan[] = [];
  for (const study of studies) {
    const p = targets.find(p => p.key === study.key);
    if (!p || r.measures.gap === "0" || restriction(p.activity ?? "other", r.mandate.basis?.reservedDecisions, r.policy)) continue;
    const original = await readLog(client, r, study, 0);
    const quote = profile?.opportunities?.find(row => "record/" + row.key === p.key && row.evidence === p.source);
    if (!original || !quote || fixed(quote.cost) * BigInt(original.terms.ticksPerUnit) !== BigInt(original.terms.fixedCost) * fixed("1")) continue;
    const t = designOperatingTest(original.terms, original.measurements, targets.length);
    if (!t || !t.viable) {
      p.experiment = "History did not establish a material, quality-preserving switch after controls. Obtain fresh matched cases.";
      continue;
    }
    const prediction = money((BigInt(t.predicted) - BigInt(t.terms.fixedCost)).toString(), t);
    const delta = projected(r, r.proposals.map(q => p === q ? { ...q, projectedNet: decimal(prediction) } : q)) - fallback;
    if (delta <= 0n) {
      p.experiment = "No feasible portfolio improvement after costs and current restrictions. Reserved readings left unused.";
      continue;
    }
    p.experiment = "Unverified potential portfolio gain " + t.terms.unit + " " + decimal(delta) + ". Reserved readings pending.";
    plans.push({ study, test: t, delta, protocol: original.protocol });
  }
  plans.sort((a, b) => a.delta === b.delta ? a.study.key.localeCompare(b.study.key) : a.delta > b.delta ? -1 : 1);
  const plan = plans[0];
  if (!plan) {
    r.method = method("No admissible decision-changing comparison. Recheck the original units, time, access, quality and net advantage before opening new results.");
    return;
  }
  const lock = register(r, plan, plans[1]);
  // Keep enough space for results in the existing 4096 character Work
  // field. Never truncate the commitment or open a cut we cannot report.
  if (lock.content.length > 2850) {
    r.method = method("Prediction too large to audit in this Work. Retain the fallback and simplify the operating terms.");
    return;
  }
  if (phase === "propose") { r.method = lock; return }
  const { study, test } = plan;
  const p = targets.find(p => p.key === study.key)!;
  const prior = r.method;
  const firstPass = prior?.digest === lock.digest && prior.content === lock.content;
  if (r.event !== "proposed" || !prior || prior.digest !== sha256(prior.content) ||
      !(firstPass || prior.content.startsWith(lock.content + "\nRevision "))) {
    p.experiment = "No matching prior prediction. Leave reserved results sealed.";
    return;
  }
  const a = await readLog(client, r, study, 1);
  if (!a || sha256(a.terms) !== sha256(test.terms) || study.sources.some(s => s.cutoff <= Date.now())) {
    p.experiment = "Withhold the estimate. Validation unavailable or inconsistent.";
    return;
  }
  const revision = reviseOperatingTest(test, a.measurements);
  if (revision && (allowRevision || !firstPass)) {
    const { next, failed } = revision;
    const updated = method([lock.content, "Revision " + sha256(next) + " after " + failed + ".",
      "New prediction for the unopened repeat sample — " + describe(next) +
        ". Predicted gross " + next.predicted + " ticks under the same rejection rules. Exploratory only."].join("\n"));
    if (updated.content.length > 2600) {
      p.experiment = "Validation failed. Revised test exceeds the reporting limit. Keep the fallback and leave the repeat sealed.";
      return;
    }
    if (firstPass) {
      r.method = updated;
      p.experiment = "Validation overturned the initial rule. Test a revised explanation on the unopened second instrument.";
      return "retest" as const;
    }
    if (updated.digest !== prior.digest) return;
  } else if (!firstPass) return;
  const b = await readLog(client, r, study, 2);
  if (!b || sha256(b.terms) !== sha256(test.terms) ||
      study.sources.some(s => s.cutoff <= Date.now())) {
    p.experiment = "Withhold the estimate. Evidence, units, scope or usable time changed.";
    return;
  }
  const result = evaluateOperatingTest(test, a.measurements, b.measurements);
  if (result.status === "hold") {
    p.experiment = "Withhold the estimate due to " + result.reason + ". Obtain fresh originals.";
    return;
  }
  const summary = (s: typeof result.validation) => s.wins + "/" + s.active + " wins in " + s.pairs +
    " pairs, " + s.repeated + " repeats, gross " + s.gross + ", stressed " + s.stressed + ", error " + s.error + ", placebo " + s.placebo +
    ", all " + (s.global ?? "unsafe") + " ticks. " + (s.failure ?? "Passed");
  if (result.forecastTicks !== null) {
    p.projectedNet = decimal(money(result.forecastTicks, test));
    p.estimate = { contribution: decimal(money(result.forecastTicks, test) + money(String(test.terms.fixedCost), test)),
      incrementalCost: decimal(money(String(test.terms.fixedCost), test)) };
    p.experiment = "Both digital samples cleared the tests. Review the conditional rule in the investigation method and recheck on new originals before rollout.";
  } else {
    p.experiment = "Keep the fallback. " + (result.validation.failure ? "Validation" : "Replication") +
      " failed due to " + result.reason + ". Check a fresh paired sample and calibration.";
  }
  const diagnostic = !firstPass && revision && testRevision(test, revision.next, b.measurements);
  if (diagnostic) p.experiment = "Keep the fallback. The revised rule " + (diagnostic.failure ? "failed" : "survived") +
    " one new comparison. Require fresh confirmation and replication before any forecast.";
  const findings = [prior.content, "Prediction " + prior.digest, "Validation · " + summary(result.validation),
    "Replication · " + summary(result.replication), result.distinctOperatorLabels ? "Different reported operators." : "Shared operator.",
    ...(diagnostic ? ["Revised rule · " + summary(diagnostic)] : []),
    "Assumes independent cases, representative mix, comparable placebo drift and valid calibration. Operator independence, causal transport, originality, adoption and cash remain unverified.",
    p.experiment].join("\n");
  if (findings.length > 4096) {
    delete p.estimate;
    p.projectedNet = null;
    p.experiment = "Withhold the forecast. The full comparison exceeds the reporting limit.";
    r.method = method(prior.content + "\n" + p.experiment + " " + sha256(findings));
  } else r.method = method(findings);
}
