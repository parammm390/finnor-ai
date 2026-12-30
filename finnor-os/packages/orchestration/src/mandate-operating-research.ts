import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { canExerciseAuthorityTx } from "../../authority/src/index";
import { authorizeBeliefCandidateCut } from "../../private-equity/src/belief-authorization";
import { PeDomainError } from "../../private-equity/src/types";
import { sha256 } from "../../planning/src/canonical";
import type { TenantContext } from "../../shared-types/src/index";
import { Instant, type AcceptedMandate, type MissionRecords } from "../../shared-types/src/mandate-v1";
import { MissionRevision, type MandateRevision, type StrategyProposal } from "../../shared-types/src/mission-ports";
import { challengeReplacement, proposeReplacement, uniformLoss } from "./residual-study";
import { designOfferTest, evaluateOfferTest } from "./operating-offers";
import { learnMargin, replayMargin, type PriorMargin } from "./margin-learning";
import { designScreen } from "./research-screen";
import type { Transfers } from "./transfer-measurement";
import { decimal, fixed } from "./mandate-intake";
import { restriction } from "./mission-policy";
import { challengeStrategies } from "./mandate-strategy";
import { describeRule, designOperatingTest, evaluateOperatingTest, operatingTerms, marginPanel, reviseOperatingTest, testRevision, type OperatingTest } from "./operating-experiment";

import { adoptionNet } from "./centropy-lab/capability";
import { readStudy, researchScope, planStudy, assessChallenge, unexpectedEvidence,
  type Protocol, type Registration } from "./centropy-lab/protocol";
const prefix = "paired-costs:";
const governed = "paired-costs-v2:";
const offers = "randomized-offers:";
const observation = "evidence_source:";
const sourceList = z.tuple([z.uuid(), z.uuid(), z.uuid()]).refine(ids => new Set(ids).size === 3);
const dates = z.object({ occurredAt: Instant.optional(), validFrom: Instant.optional(),
  validTo: Instant.optional(), validUntil: Instant.optional(), expiresAt: Instant.optional() });
const window = z.strictObject({ ...dates.shape, usableUntil: Instant, historyVersion: z.uuid().optional(), adoptionMs: z.number().int().min(0).max(365 * 86400000) });
const log = z.strictObject({
  schema: z.literal("finnor.paired-costs.v1"), workInputId: z.uuid(), opportunity: z.string().max(256),
  stage: z.enum(["history", "validation", "replication"]), terms: operatingTerms, measurements: z.unknown(),
});
type Witness = { source: string; version: string; digest: string; cutoff: number };
type Review = { review: NonNullable<MissionRecords["deliveryReview"]>; sequence: number; generation: number;
  authority: number; policy?: MandateRevision["policy"]; admitting?: boolean };
type Study = { key: string; sources: Witness[]; pending?: string[]; parent?: { digest: string; program: NonNullable<StrategyProposal["deliveryTest"]>["program"] } };
type Plan = { experiment?: Protocol; study: Study; parentCutoff?: number; test: OperatingTest; protocol: string; delta: bigint; displaced: bigint; transfers?: Transfers; replacement?: ReturnType<typeof proposeReplacement>["winner"]; screen?: NonNullable<ReturnType<typeof designScreen>> };

export function operatingSources(profile: MissionRecords | null) {
  // A zero-contribution record with a source link supplies an unpriced
  // opportunity. Infer the instrument from the authorized source itself.
  // Preserve ordinary estimates and label-only references on old Work.
  const studies = (profile?.opportunities ?? []).filter(p => p.evidence.startsWith(prefix) || p.evidence.startsWith(governed) || p.evidence.startsWith(offers) ||
    (p.evidence.startsWith(observation) && fixed(p.contribution) === 0n));
  return studies.map(p => {
    if (p.evidence.startsWith(observation)) {
      const source = z.uuid().safeParse(p.evidence.slice(observation.length));
      return { key: "record/" + p.key, ids: source.success ? [source.data] : [] };
    }
    const tag = p.evidence.startsWith(offers) ? offers : p.evidence.startsWith(governed) ? governed : prefix;
    const ids = sourceList.safeParse(p.evidence.slice(tag.length).split(":"));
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
  records: ReturnType<typeof operatingSources>, transfer?: Review): Promise<Study[]> {
  if (!m.root || !m.period || !records.length || records.length > 4 || ctx.role !== "owner" ||
      ctx.userId !== ctx.employeeId || !m.basis || !m.reportingCurrency) return [];
  const refs = records.flatMap(r => r.ids);
  if (!refs.length || new Set(refs).size !== refs.length) return [];
  const link = transfer?.review;
  if (link && refs.includes(link.recipientId) && !refs.includes(link.sourceId)) refs.push(link.sourceId);
  const allowed: string[] = [];
  for (const id of refs.sort()) {
    if (await canExerciseAuthorityTx(ctx, { operation: "query", capability: "query:evidence_source",
      resource: { type: "evidence_source", id }, risk: "low", workId: m.workId }, client)) allowed.push(id);
  }
  if (!allowed.length) return [];
  const { rows } = await client.query<Omit<Witness, "cutoff"> & {
    availability: unknown; metadata: unknown; time_refs: unknown; checked_at: Date;
  }>(`
    SELECT s.id AS source, v.id AS version, v.content_hash AS digest, v.snapshot AS availability,
      s.metadata, c.time_refs, statement_timestamp() AS checked_at
      FROM finnor_os.evidence_sources s
      CROSS JOIN LATERAL (
        SELECT id,content_hash,snapshot,as_of,retrieved_at,created_at,scope FROM finnor_os.evidence_source_versions
        WHERE tenant_id=s.tenant_id AND source_id=s.id ORDER BY version_number DESC LIMIT 1
      ) v
      JOIN finnor_os.evidence_chunks c ON c.tenant_id=s.tenant_id AND c.source_id=s.id
        AND c.version_id=v.id AND c.ordinal=1 AND c.scope='tenant' AND c.entity_refs=$3::jsonb
      WHERE s.tenant_id=$1 AND s.id=ANY($2::uuid[]) AND s.source_type='tenant_observation'
        AND s.scope='tenant' AND v.scope='tenant' AND v.as_of<=statement_timestamp()
        AND v.retrieved_at<=statement_timestamp() AND v.created_at<=statement_timestamp()
        AND s.created_at<=statement_timestamp() AND s.updated_at<=statement_timestamp()
        AND octet_length(v.snapshot::text)<=512 AND octet_length(s.metadata::text)<=65536
        AND octet_length(c.time_refs::text)<=65536
        AND NOT EXISTS (SELECT 1 FROM finnor_os.evidence_chunks x WHERE x.tenant_id=s.tenant_id
          AND x.version_id=v.id AND (x.scope IS DISTINCT FROM 'tenant' OR x.source_id<>s.id
            OR x.entity_refs IS DISTINCT FROM c.entity_refs OR x.time_refs IS DISTINCT FROM c.time_refs
            OR x.created_at>statement_timestamp()))
      ORDER BY s.id`, [m.tenantId, allowed, JSON.stringify([{ type: m.root.entityType, id: m.root.entityId }])]);
  const witnesses = new Map<string, Witness>();
  const origins = new Map<string, string | undefined>();
  for (const row of rows) {
    const timing = window.safeParse(row.availability);
    // A later snapshot cannot extend a source or chunk's right to be used.
    // Check before opening history or either reserved result. All chunks
    // must carry the same window. Reject malformed or future-only terms.
    if (!timing.success || !Array.isArray(row.time_refs) || row.time_refs.length > 64) continue;
    const refs = z.array(dates).safeParse([row.metadata, timing.data, ...row.time_refs]);
    if (!refs.success) continue;
    let start = -Infinity;
    let end = Math.min(Date.parse(timing.data.usableUntil), Date.parse(m.period.endAt),
      Date.parse(m.grant.controllerDeadline));
    for (const ref of refs.data) {
      for (const bound of [ref.occurredAt, ref.validFrom]) if (bound) start = Math.max(start, Date.parse(bound));
      for (const bound of [ref.validTo, ref.validUntil, ref.expiresAt]) if (bound) end = Math.min(end, Date.parse(bound));
    }
    const cutoff = end - timing.data.adoptionMs;
    if (!(start <= +row.checked_at && cutoff > +row.checked_at)) continue;
    origins.set(row.source, timing.data.historyVersion);
    if (cutoff > Date.now()) witnesses.set(row.source, { source: row.source, version: row.version, digest: row.digest, cutoff });
  }
  // An authorized, genuinely empty reserve can receive its first result
  // later. Never turn a denied, malformed or expired result into an empty one.
  const missing = allowed.filter(id => !witnesses.has(id));
  const empty = new Set(missing.length ? (await client.query<{ id: string }>(`
    SELECT s.id FROM finnor_os.evidence_sources s
    WHERE s.tenant_id=$1 AND s.id=ANY($2::uuid[]) AND s.source_type='tenant_observation'
      AND s.scope='tenant' AND NOT EXISTS (SELECT FROM finnor_os.evidence_source_versions v
        WHERE v.tenant_id=s.tenant_id AND v.source_id=s.id)`, [m.tenantId, missing])).rows.map(s => s.id) : []);
  const studies: Study[] = records.flatMap(({ key, ids }) => {
    const history = ids.length && witnesses.get(ids[0]!);
    if (!history || !ids.slice(1).every(id => empty.has(id) ||
        (witnesses.has(id) && origins.get(id) === history.version))) return [];
    const sources = ids.filter(id => !empty.has(id)).map(id => witnesses.get(id)!);
    return [{ key, sources, ...(sources.length < ids.length && { pending: ids }) }];
  });
  // Permission to learn from a different archive is never implicit in the
  // right to inspect either one. Recheck the signed review and both live
  // source heads even on readback. A revoked parent invalidates the cut.
  if (transfer && link && link.sourceId !== link.recipientId) {
    const recipient = studies.find(s => !s.pending && s.sources.length === 1 && s.sources[0]!.source === link.recipientId);
    const source = witnesses.get(link.sourceId);
    if (recipient && source && source.version === link.sourceVersion &&
        recipient.sources[0]!.version === link.recipientVersion && Date.parse(link.expiresAt) > Date.now()) {
      const { rows: [row] } = await client.query(`
        SELECT r.body FROM finnor_os.work_mandate_evidence e
        JOIN finnor_os.work_mandate_revisions r USING(tenant_id,work_id,work_input_id,revision,generation)
        WHERE e.tenant_id=$1 AND e.work_id=$2 AND e.work_input_id=$3 AND e.submitted_by=$4 AND r.owner_id=$4
          AND e.sequence=$5 AND e.revision=$6 AND e.generation=$7 AND e.body->'deliveryReview'=$8::jsonb`,
      [ctx.tenantId, m.workId, m.workInputId, ctx.userId, transfer.sequence, link.revision, transfer.generation, JSON.stringify(link)]);
      const result = MissionRevision.safeParse(row?.body);
      if (result.success) {
        const prior = result.data;
        const selected = prior.proposals.find(p => p.key === prior.decisionRead?.proposalKey && prior.selected.includes(p.key));
        const proof = selected?.deliveryTest;
        if (selected && prior.event === "review" && prior.authorityRevision === transfer.authority &&
            prior.mandate.basis?.companyId === m.basis.companyId && prior.mandate.root?.entityId === m.root.entityId &&
            prior.mandate.root.entityType === m.root.entityType && prior.method?.digest === link.methodDigest &&
            sha256(prior.method.content) === link.methodDigest && proof && !proof.reviewedParent &&
            proof.sourceId === source.source && proof.sourceVersion === source.version && proof.contentHash === source.digest &&
            !restriction(selected.activity ?? "other", m.basis.reservedDecisions, transfer.policy)) {
          if (transfer.admitting) {
            // Once, under both current grants and the evidence submission
            // lock. Immutable version pins make later reads metadata-only.
            const before = await readLog(client, prior, { key: selected.key, sources: [source] }, 0);
            const after = await readLog(client, prior, recipient, 0);
            const { separateArchives } = await import("./transfer-measurement");
            if (!before || !after || !("transfers" in before) || !("transfers" in after) ||
                !separateArchives(before.transfers, after.transfers)) return studies;
          }
          recipient.parent = { digest: link.methodDigest, program: proof.program };
          recipient.sources[0]!.cutoff = Math.min(recipient.sources[0]!.cutoff, source.cutoff, Date.parse(link.expiresAt));
        }
      }
    }
  }
  return studies;
}

async function readOriginal(client: PoolClient, r: MandateRevision, study: Study, index: number) {
  if (study.sources.some(s => s.cutoff <= Date.now())) return null;
  if (study.pending && index !== 0) return null;
  const single = !study.pending && study.sources.length === 1;
  const w = study.sources[single ? 0 : index]!;
  const { rows: [row] } = await client.query<{ content: string; version_number:number }>(`
    SELECT content,version_number FROM finnor_os.evidence_source_versions
    WHERE tenant_id=$1 AND source_id=$2 AND id=$3 AND content_hash=$4 AND scope='tenant'
      AND octet_length(content)<=131072`, [r.mandate.tenantId, w.source, w.version, w.digest]);
  if (!row || createHash("sha256").update(row.content).digest("hex") !== w.digest) return null;
  let raw: unknown;
  try { raw = JSON.parse(row.content); if (JSON.stringify(raw) !== row.content) return null } catch { return null }
  if (!raw || typeof raw !== "object" || !("workInputId" in raw) || raw.workInputId !== r.mandate.workInputId ||
      !("opportunity" in raw) || typeof raw.opportunity !== "string" || "record/" + raw.opportunity !== study.key) return null;
  return {raw,sourceVersion:row.version_number};
}

async function readLog(client: PoolClient, r: MandateRevision, study: Study, index: number) {
  const item = await readOriginal(client, r, study, index);
  if (!item) return null;
  const {raw,sourceVersion}=item;
  if (!study.pending && study.sources.length === 1) {
    const { prepareTransfers } = await import("./transfer-measurement");
    const run = prepareTransfers(raw);
    return run?.terms.unit === r.mandate.reportingCurrency ? { ...run, transfers: run } : null;
  }
  const source = r.proposals.find(p=>p.key===study.key)?.source;
  if (source?.startsWith(governed)) {
    const ids=study.pending??study.sources.map(s=>s.source);
    if(source!==governed+ids.join(":")) return null;
    const verified=readStudy(raw,r,study,index,Date.now(),sourceVersion);
    return verified ? { ...verified, verified, protocol:"Two independently attested digital comparisons." } : null;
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
// A different Work, principal, permission revision, company, policy or
// corrected witness cannot donate a learned operand. Do not read old
// examples or run historical code. Rebuild from the current authorized
// history and compare its identity to the previous selected result.
function origin(r: MandateRevision, study: Study, test: OperatingTest) {
  return sha256({ work: r.mandate.workId, input: r.mandate.workInputId, owner: r.ownerId, root: r.mandate.root,
    company: r.mandate.basis?.companyId, policy: r.policy, authority: r.authorityRevision, generation: r.generation,
    study, terms: test.terms, rule: test.rule }).slice(7);
}

function comparison(study: Study, t: OperatingTest) {
  const ids = study.pending ?? study.sources.map(s => s.source);
  return { registration: sha256([study.sources[0]!.version, ...ids]).slice(7),
    validation: study.sources.find(s => s.source === ids[1])?.version ?? null,
    replication: study.sources.find(s => s.source === ids[2])?.version ?? null,
    predictor: sha256({ key: study.key, history: study.sources[0]!.version, terms: t.terms, rule: t.rule }).slice(7) };
}

async function previousTests(client: PoolClient, r: MandateRevision) {
  const { rows } = await client.query<Registration & { supported: string | null; selected: string[] }>(`
    SELECT c->>'registration' AS registration, c->>'validation' AS validation, c->>'replication' AS replication, c->>'predictor' AS predictor,
      c->>'supportedMargin' AS supported, body->'selected' AS selected,
      CASE WHEN body->>'event'='proposed' THEN body#>>'{method,digest}' END AS commitment,
      CASE WHEN current_setting('track_commit_timestamp')='on'
        THEN ceil(extract(epoch FROM pg_xact_commit_timestamp(work_mandate_revisions.xmin))*1000)::float8 END AS committed
    FROM finnor_os.work_mandate_revisions
    CROSS JOIN LATERAL (SELECT body->'method'->'comparison' AS c) proof
    WHERE tenant_id=$1 AND work_id=$2 AND work_input_id=$3 AND owner_id=$4 AND generation=$5
      AND (body->>'event'='challenged' OR (body->>'event'='proposed' AND
        (c->>'validation' IS NULL OR c->>'replication' IS NULL))) AND c IS NOT NULL
    ORDER BY revision DESC LIMIT 65`, [r.mandate.tenantId, r.mandate.workId, r.mandate.workInputId, r.ownerId, r.generation]);
  return rows;
}

/** A dedicated randomized opportunity competes with the funded fallback.
 * The three references share the paired reader's source and expiry checks
 * but the analytical path never treats different customers as a pair. */
const offerLog = z.strictObject({
  schema: z.literal("finnor.randomized-offers.v1"), workInputId: z.uuid(), opportunity: z.string().max(256),
  stage: z.enum(["history", "validation", "replication"]), terms: z.unknown(), measurements: z.unknown(),
});
async function investigateOffers(client: PoolClient, r: MandateRevision, study: Study, p: StrategyProposal,
  quote: NonNullable<MissionRecords["opportunities"]>[number], phase: "propose" | "challenge") {
  const prior = r.method;
  delete r.method;
  p.experiment = "Hold for current randomized evidence with untreated customers and complete costs.";
  if (r.mandate.reportingCurrency !== "USD" || r.measures.gap === "0" || p.activity !== "contact" ||
      restriction("contact", r.mandate.basis?.reservedDecisions, r.policy) || fixed(quote.contribution) !== 0n) return;
  const until = Math.min(...study.sources.map(v => v.cutoff),
    p.expiresAt ? Date.parse(p.expiresAt) - (p.leadTimeMs ?? 0) : Infinity);
  if (until <= Date.now()) return;
  const read = async (i: number) => {
    const result = offerLog.safeParse((await readOriginal(client, r, study, i))?.raw);
    return result.success && result.data.stage === ["history", "validation", "replication"][i] ? result.data : null;
  };
  const original = await read(0);
  if (!original) return;
  const test = designOfferTest(original.terms, original.measurements);
  if (!test) return;
  const { terms: t, history, policy, touches } = test;
  const cents = (n: number) => decimal(BigInt(n) * fixed("1") / 100n);
  const priced = t.outcome.basis === "contribution";
  const fee = t.outcome.basis === "contribution" ? t.outcome.fixedCost : 0;
  if (fixed(quote.cost) !== fixed(cents(fee)) || fixed(quote.cashRequired) < fixed(cents(test.cost))) {
    p.experiment = "Reconcile the quote and reserve all contact and fixed costs before comparison.";
    return;
  }
  const ids = study.pending ?? study.sources.map(s => s.source);
  const version = (id: string) => study.sources.find(s => s.source === id)?.version ?? null;
  const receipt = {
    registration: sha256([study.sources[0]!.version, ...ids]).slice(7),
    validation: version(ids[1]!), replication: version(ids[2]!),
    predictor: sha256({ work: r.mandate.workId, input: r.mandate.workInputId, history: study.sources[0]!.digest,
      key: p.key, quote, test, owner: r.ownerId, authority: r.authorityRevision, generation: r.generation,
      policy: r.policy, company: r.mandate.basis?.companyId, root: r.mandate.root }).slice(7),
  };
  const previous = await previousTests(client, r);
  const earlier = previous.some(c => c.registration === receipt.registration && c.predictor === receipt.predictor &&
    !c.validation && !c.replication);
  const revised = previous.some(c => c.registration === receipt.registration &&
    ((c.validation && c.validation !== receipt.validation) || (c.replication && c.replication !== receipt.replication)));
  const invalid = previous.length > 64 || previous.some(c =>
    (c.registration === receipt.registration && c.predictor !== receipt.predictor) ||
    ((c.validation && [receipt.validation, receipt.replication].includes(c.validation) ||
      c.replication && [receipt.validation, receipt.replication].includes(c.replication)) && c.predictor !== receipt.predictor));
  if (invalid) { p.experiment = "The plan changed. Register fresh randomized cohorts before relying on it."; return }
  const summary = [
    "Compare " + t.offers.join(" and ") + " with no contact over " + t.days + " days. " +
      (priced ? "Contribution after contact and fixed costs." : "Customer spend only. Margin and full cost missing."),
    "History " + history.population + ". Allocate " + touches + " of " + t.capacity +
      " slots by incremental outcome. Shrink each cell toward its arm mean by 256 observations. Randomize within partial cells.",
    "Counts by group in order of no contact, first and second offer.",
    policy.map(c => c.key + " " + c.mix.join("/")).join(", "),
    "Require two positive simultaneous lower bounds against hold, uniform first, uniform second and purchase targeting.",
    "Predictor " + receipt.predictor, "Authorized versions " + study.sources.map(s => s.version).join(", "),
    "Until " + new Date(until).toISOString() + ". No permission to contact or financial recognition.",
  ].join("\n");
  const locked = { ...method(summary), comparison: receipt };
  if (summary.length > 2700) return;
  if (study.pending || phase === "propose") {
    r.method = locked;
    p.experiment = study.pending ? "Await both randomized cohorts. Preserve the fallback." : "Challenge the locked allocation on both cohorts.";
    return;
  }
  if (r.event !== "proposed" || !prior || prior.content !== summary || prior.digest !== locked.digest ||
      prior.comparison?.predictor !== receipt.predictor) return;
  const left = await read(1), right = await read(2);
  if (!left || !right || [left,right].some(c => sha256(c.terms) !== sha256(original.terms))) return;
  const result = evaluateOfferTest(test, left.measurements, right.measurements);
  if (!result || until <= Date.now()) return;
  const describe = (panel: typeof result.left) => Object.entries(panel)
    .map(([k,v]) => k + " " + cents(v.point) + " (" + cents(v.lower) + ")").join(", ");
  const accepted = earlier && !revised && result.forecastCents !== null;
  p.experiment = !priced ? "Spend is not profit. Obtain contribution after returns and full incremental costs. Keep the fallback." :
    !earlier ? "Retrospective comparison only. Lock the allocation before either new cohort arrives." :
    revised ? "A cohort changed. Obtain fresh confirmation before relying on this decision." :
    !accepted ? "Retain the fallback. At least one lower bound did not beat a competing policy." :
    "Compare the conditional contribution with funded alternatives. Verify performance independently before recognition.";
  const findings = [summary, "USD difference (simultaneous lower bound) on the history mix.",
    "Validation " + describe(result.left), "Replication " + describe(result.right),
    "Assumes independent, disjoint randomized cohorts, complete reporting, stable bounds and representative mix. Check these assumptions separately.",
    p.experiment].join("\n");
  if (findings.length > 4096) return;
  r.method = { ...method(findings), comparison: receipt };
  if (accepted && result.forecastCents !== null) {
    if (!p.expiresAt || Date.parse(p.expiresAt) > until) p.expiresAt = new Date(until).toISOString();
    p.projectedNet = cents(result.forecastCents);
    p.estimate = { contribution: cents(result.forecastCents + test.cost), incrementalCost: cents(test.cost) };
  }
}

function register(r: MandateRevision, plan: Plan, receipts: string[], spent: bigint, next?: Plan) {
  const { test: t, study } = plan;
  const { terms } = t;
  const cutoff = Math.min(plan.parentCutoff ?? Infinity, ...study.sources.map(w => w.cutoff));
  return method([
    "Can " + label(study.key) + " beat the feasible portfolio after conversion, measurement and operating costs?",
    plan.protocol,
    ...(t.rule.margin ? [
      "History contradicted the old rule on " + t.rule.margin.misses + " pairs, starting at row " +
      (t.rule.margin.firstMiss + 1) + ". Missed " + t.rule.margin.regret + " ticks at volume. " +
      "Fit on two halves (" + t.rule.margin.attempts.join(", ") + " coefficients tried).",
      "Require exact margins, including skipped rows, and a second sign test on changes vs the old rule after removing the largest gain from the lift.",
      ...(t.rule.margin.inheritedFrom ? ["Reused current result " + t.rule.margin.inheritedFrom + "."] : []),
    ] : []),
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
    ...receipts,
    ...(spent > 0n ? ["Pilot cost across all studies " + terms.unit + " " + decimal(spent) + "."] : []),
    "Reverse on a failed repeat, changed evidence or expiry at " + new Date(cutoff).toISOString() + ".",
    "Evidence versions " + study.sources.map(w => w.version).join(", "),
    ...(study.pending ? ["Forecast only. Await the missing measurements on the registered sources. Retain the fallback."] : []),
    ...(t.rule.margin || study.pending ? ["Predictor " + comparison(study, t).predictor] : []),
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
  // A different registered comparison used the available question.
  // Do not re-open the declined pilot or consume its holdout.
  if (phase==="challenge" && r.proposals.some(p=>p.key.startsWith("contrast/"))) return;
  for (const p of targets) {
    // Even a persuasive owner estimate is not the missing measurement.
    delete p.estimate;
    p.projectedNet = null;
    p.experiment = "Hold for current, authorized, timely paired digital evidence. Keep the alternative available.";
  }
  const campaigns = targets.filter(p => p.source.startsWith(offers));
  for (const p of campaigns) p.experiment = "Require one dedicated randomized comparison and authorized, current sources.";
  if (campaigns.length && records.length === 1) {
    const p = campaigns[0]!;
    const study = studies.find(s => s.key === p.key);
    const quote = profile?.opportunities?.find(q => "record/" + q.key === p.key && q.evidence === p.source);
    if (study && quote) await investigateOffers(client, r, study, p, quote, phase);
    else delete r.method;
    return;
  }
  const fallback = projected(r, r.proposals);
  const plans: Plan[] = [];
  let spent = 0n;
  const receipts: string[] = [];
  const prior = r.method;
  if (phase === "challenge" && (r.event !== "proposed" || !prior || prior.digest !== sha256(prior.content))) {
    delete r.method;
    return;
  }
  const previous = studies.some(s => s.pending || s.sources.length === 3) ? await previousTests(client, r) : [];
  const candidates = new Map<Study, { original: NonNullable<Awaited<ReturnType<typeof readLog>>>;
    base?: OperatingTest; fitted?: OperatingTest; experiment?: Protocol }>();
  const available: Array<PriorMargin & { test: OperatingTest; until: number }> = [];
  const deadline = Math.min(Date.now() + 1000, Date.parse(r.mandate.grant.controllerDeadline));
  // First reconstruct eligible donors. A different order of proposals
  // cannot turn another untested candidate in this pass into a parent.
  for (const study of studies) {
    const p = targets.find(p => p.key === study.key);
    if (!p || p.source.startsWith(offers) || r.measures.gap === "0" || restriction(p.activity ?? "other", r.mandate.basis?.reservedDecisions, r.policy)) continue;
    const original = await readLog(client, r, study, 0);
    const quote = profile?.opportunities?.find(row => "record/" + row.key === p.key && row.evidence === p.source);
    if (!original || !quote || fixed(quote.cost) * BigInt(original.terms.ticksPerUnit) !== BigInt(original.terms.fixedCost) * fixed("1")) continue;
    if ("transfers" in original) {
      candidates.set(study, { original });
      continue;
    }
    let experiment:Protocol|undefined;
    if ("verified" in original) {
      if(original.verified.stage!=="history") continue;
      const result=planStudy(original.verified,researchScope(r,study.pending??study.sources.map(w=>w.source)),Date.now());
      if(!result || result.decision==="hold") {
        p.experiment=result?.reason??"Hold. Rights, scope, incentive or approval of the imported method changed.";
        continue;
      }
      experiment=result;
    }
    const base = designOperatingTest(original.terms, original.measurements, targets.length);
    if (!base) continue;
    const until = Math.min(...study.sources.map(w => w.cutoff),
      p.expiresAt ? Date.parse(p.expiresAt) - (p.leadTimeMs ?? 0) : Infinity);
    if (until <= Date.now()) continue;
    const fitted = await learnMargin(base, original.measurements,
      Math.min(deadline, until,experiment?.deadline??Infinity),experiment?.prior);
    if (experiment?.prior && !fitted.rule.margin) {
      p.experiment="No independently reproducible fit using the permitted prior. Retain the fallback.";
      continue;
    }
    candidates.set(study, { original, base, fitted, experiment });
    // Governed transfers have their own exact authorization. Do not mix
    // them with the original within-Work donor mechanism in either direction.
    if (experiment || !fitted.rule.margin || study.pending) continue;
    const id = origin(r, study, fitted);
    if (previous.some(row => row.supported === id && row.selected.includes(study.key))) {
      available.push({ origin: id, program: fitted.rule.margin.program, test: fitted, until });
    }
  }
  const pilot = (n: number, ticks: number) => (BigInt(n) * fixed("1") + BigInt(ticks - 1)) / BigInt(ticks);
  for (const [study, { original, base, fitted, experiment }] of candidates) {
    const p = targets.find(p => p.key === study.key)!;
    const transfers = "transfers" in original ? original.transfers : undefined;
    const unit = BigInt(original.terms.ticksPerUnit);
    const improvement = (net: bigint) => projected(r, r.proposals.map(q => p === q ? { ...q, projectedNet: decimal(net) } : q)) - fallback;
    let input: unknown = "measurements" in original ? original.measurements : null;
    if (transfers) {
      const history = transfers.panels[0]!.frame.cases;
      const fee = pilot(transfers.discovery.length * transfers.probeCharge, original.terms.ticksPerUnit);
      const upper = history.reduce((n, row) => n + BigInt(Math.max(0, row.control - transfers.minAlternative)), 0n)
        * BigInt(transfers.terms.volume) / BigInt(history.length);
      const ceiling = (upper - BigInt(transfers.terms.fixedCost)) * fixed("1") / unit;
      if (ceiling <= 0n || improvement(ceiling) <= spent + fee) {
        p.experiment = "Even free payloads after mandatory framing cannot improve this portfolio. No probe. Reserved readings left unused.";
        continue;
      }
      const prefix = "Pilot byte counts " + study.sources[0]!.version + " ";
      const locked = prior?.content.split("\n").find(line => line.startsWith(prefix))?.slice(prefix.length);
      if (phase === "challenge" && !locked) continue;
      const { discoveryPanel } = await import("./transfer-measurement");
      const result = discoveryPanel(transfers, phase === "challenge" ? locked : undefined);
      spent += fee;
      if (!result) {
        r.method = method("Withhold measurement after a failed pilot. Reconcile the attempt before another investigation. " +
          transfers.terms.unit + " " + decimal(spent) + " pilot cost reserved.");
        return;
      }
      receipts.push(prefix + result.receipt);
      input = result.measurements;
    }
    const screen = transfers ? designScreen(original.terms, input, targets.length) : null;
    let t = fitted ?? screen?.test;
    let parentCutoff: number | undefined;
    if (!experiment && base && !fitted?.rule.margin) {
      const compatible = available.filter(a => a.test.terms.id === base.terms.id &&
        a.test.terms.unit === base.terms.unit && a.test.terms.ticksPerUnit === base.terms.ticksPerUnit &&
        sha256(a.test.terms.features) === sha256(base.terms.features) &&
        sha256(a.test.rule.domain) === sha256(base.rule.domain) &&
        sha256(a.test.rule.combinations) === sha256(base.rule.combinations));
      if (compatible.length === 1) {
        const ancestor = compatible[0]!;
        t = await learnMargin(base, input, Math.min(deadline, ancestor.until, ...study.sources.map(w => w.cutoff)), ancestor);
        if (t.rule.margin) parentCutoff = ancestor.until;
      }
    }
    if (base && t) {
      const lock = comparison(study, t);
      const reserve = [lock.validation, lock.replication].filter(Boolean);
      if (previous.length > 64 || previous.some(row => row.predictor !== lock.predictor &&
          (reserve.includes(row.validation) || reserve.includes(row.replication) ||
            (row.registration === lock.registration && (!row.validation || !row.replication))))) {
        p.experiment = "A changed predictor requires two fresh comparisons. Keep the fallback.";
        continue;
      }
    }
    let replacement: Plan["replacement"];
    const failed = transfers && !t?.viable ? screen?.history ?? uniformLoss(transfers, input) : null;
    if (transfers && failed) {
      // Compare optimistic pilot value against displacement and reserve
      // the maximum number of comparisons before buying another look.
      const discovery = transfers.discovery;
      const reps = transfers.panels.slice(1).reduce((n, panel) => n + panel.frame.cases.length, 0);
      const best = failed.rows.reduce((sum, row) => sum +
        BigInt(row.control - 2 * transfers.conversionCharge - 23 * transfers.byteCharge), 0n);
      const optimistic = (best * BigInt(original.terms.volume) / BigInt(discovery.length)
        - BigInt(original.terms.fixedCost)) * fixed("1") / unit;
      const reserve = pilot((discovery.length * (study.parent ? 8 : 4) + reps * 2) * transfers.probeCharge, original.terms.ticksPerUnit);
      if (optimistic > 0n && improvement(optimistic) > spent + reserve && study.sources.every(w => w.cutoff > Date.now())) {
        const prefix = "Residual " + study.sources[0]!.version + " ";
        const locked = prior?.content.split("\n").find(line => line.startsWith(prefix))?.slice(prefix.length);
        if (phase === "challenge" && !locked) continue;
        const old = phase === "challenge" ? locked : undefined;
        const result = old?.startsWith("hold ") ? { probes: Number(old.slice(5)), winner: undefined,
          reason: "The pilot did not qualify a replacement." } : proposeReplacement(transfers, failed, targets.length, old, study.parent?.program);
        if (!Number.isInteger(result.probes) || result.probes < 0 || result.probes > discovery.length * 8) return;
        spent += pilot(result.probes * transfers.probeCharge, original.terms.ticksPerUnit);
        replacement = result.winner;
        receipts.push(prefix + (replacement ? JSON.stringify(replacement.receipt) : "hold " + result.probes));
        if (!replacement) { p.experiment = result.reason; continue }
        t = replacement.test;
      }
    }
    if (!t || !t.viable) {
      p.experiment = "History did not establish a material, quality-preserving switch after controls. Obtain fresh matched cases.";
      continue;
    }
    const adoption=experiment?.history.charter.need.alternatives.find(a=>a.route==="build");
    const forecast=adoption ? adoptionNet(adoption,BigInt(t.predicted),BigInt(t.terms.fixedCost))
      : BigInt(t.predicted)-BigInt(t.terms.fixedCost);
    const prediction = money(String(forecast), t);
    if(experiment && forecast<=experiment.requiredNet) {
      p.experiment="Predicted gain cannot beat the strongest eligible alternative and materiality. Leave reserves unopened.";
      continue;
    }
    const delta = improvement(prediction);
    if (delta <= spent) {
      p.experiment = "No feasible portfolio improvement after costs and current restrictions. Reserved readings left unused.";
      continue;
    }
    p.experiment = "Unverified potential portfolio gain " + t.terms.unit + " " + decimal(delta) + ". Reserved readings pending.";
    plans.push({ study, experiment, parentCutoff:experiment?.deadline??parentCutoff, test: t, delta,
      protocol: experiment?.statement ?? (replacement ? replacement.protocol : original.protocol), displaced: prediction - delta, transfers, replacement, screen: screen ?? undefined });
  }
  plans.sort((a, b) => a.delta === b.delta ? a.study.key.localeCompare(b.study.key) : a.delta > b.delta ? -1 : 1);
  for (const plan of plans) plan.delta -= spent;
  // A forecast for an empty reserve cannot crowd out a ready study.
  const plan = plans.find(p => !p.study.pending && p.delta > 0n) ?? plans.find(p => p.delta > 0n);
  if (!plan) {
    if (phase === "propose") r.method = method("No admissible decision-changing comparison. Recheck units, time, access, quality and net advantage." +
      (spent ? " Pilot cost " + r.mandate.reportingCurrency + " " + decimal(spent) + "." : ""));
    if (phase==="propose" && spent===0n) return "unallocated" as const;
    return;
  }
  const lock = register(r, plan, receipts, spent, plans.find(p => p !== plan && p.delta > 0n && !p.study.pending));
  // Keep enough space for results in the existing 4096 character Work
  // field. Never truncate the commitment or open a cut we cannot report.
  if (lock.content.length > 2850) {
    r.method = method("Prediction too large to audit in this Work. Retain the fallback and simplify the operating terms.");
    return;
  }
  if (plan.study.pending) {
    const p = targets.find(p => p.key === plan.study.key)!;
    p.experiment = "Await the missing measurements. No forecast credit until both registered panels are checked.";
    r.method = { ...lock, comparison: comparison(plan.study, plan.test) };
    return;
  }
  if (phase === "propose") { r.method = lock; return }
  const { study, test } = plan;
  const p = targets.find(p => p.key === study.key)!;
  const firstPass = prior?.digest === lock.digest && prior.content === lock.content;
  if (r.event !== "proposed" || !prior || prior.digest !== sha256(prior.content) ||
      !(firstPass || prior.content.startsWith(lock.content + "\nRevision "))) {
    p.experiment = "No matching prior prediction. Leave reserved results sealed.";
    return;
  }
  if (plan.transfers) {
    if (!firstPass || study.sources.some(w => w.cutoff <= Date.now())) return;
    if (plan.replacement) {
      const scale = BigInt(test.terms.ticksPerUnit);
      const ceil = (value: bigint) => (value * scale + fixed("1") - 1n) / fixed("1");
      const result = challengeReplacement(plan.transfers, test, plan.replacement.receipt.code, {
        spent: ceil(spent), displaced: ceil(plan.displaced), cutoff: Math.min(...study.sources.map(w => w.cutoff)),
      });
      const findings = [prior.content, "Prediction " + prior.digest, result.reason,
        result.attempts + " reserved probes. All probes cost " + result.cost + " ticks.",
        "Local cross-decode only. Require endpoint review, operating costs and fresh originals before any use."].join("\n");
      if (findings.length > 4096) {
        p.experiment = "Withhold the forecast. The comparison exceeds the reporting limit.";
        return;
      }
      r.method = method(findings);
      if (result.net === null) {
        p.experiment = "Keep the fallback. " + result.reason;
        return;
      }
      const expense = BigInt(test.terms.fixedCost) + result.cost;
      const cost = (expense * fixed("1") + scale - 1n) / scale;
      const gross = money(String(result.net + expense), test);
      if (gross - cost <= plan.displaced) return;
      p.projectedNet = decimal(gross - cost);
      p.estimate = { contribution: decimal(gross), incrementalCost: decimal(cost) };
      const w = study.sources[0]!;
      p.deliveryTest = { version: 1, sourceId: w.source, sourceVersion: w.version, contentHash: w.digest,
        program: plan.replacement.receipt.code, trials: plan.replacement.receipt.trials,
        probes: result.attempts + plan.transfers.discovery.length * (1 + plan.replacement.receipt.trials),
        ...(study.parent && { reviewedParent: study.parent.digest }) };
      p.experiment = "Review the reversible encoding against the current delivery quote. Confirm receiver support and all costs before adoption.";
      return;
    }
    if (!plan.screen) return;
    const { testTransfers } = await import("./transfer-measurement");
    const { panels } = plan.transfers;
    const scale = BigInt(test.terms.ticksPerUnit);
    const pilotTicks = (spent * scale + fixed("1") - 1n) / fixed("1");
    if (pilotTicks > 1000000000000n) return;
    const result = testTransfers(plan.transfers, plan.screen, Number(pilotTicks),
      (plan.displaced * scale + fixed("1") - 1n) / fixed("1"),
      () => Date.now() < Date.parse(r.mandate.grant.controllerDeadline) &&
        study.sources.every(w => w.cutoff > Date.now()));
    if (study.sources.some(w => w.cutoff <= Date.now())) {
      p.experiment = "Last usable time passed during measurement. Keep the fallback.";
    } else if (result.status === "supported") {
      const expense = BigInt(test.terms.fixedCost) + BigInt(result.cost);
      const cost = (expense * fixed("1") + scale - 1n) / scale;
      const gross = money(String(BigInt(result.forecastTicks) + expense), test);
      p.projectedNet = decimal(gross - cost);
      p.estimate = { contribution: decimal(gross), incrementalCost: decimal(cost) };
      p.experiment = "Both codecs cleared the locked comparison. Recheck on fresh originals before rollout.";
    } else {
      p.experiment = "Keep the fallback due to " + result.reason + "." + (result.need ?
        " Obtain new representative panels with at least " + result.need.join(" and ") +
        " more independent routed examples respectively. Do not duplicate or reweight the old ones." : "");
    }
    r.method = method([prior.content, "Prediction " + prior.digest,
      "Reserved probes " + result.probes + " of " + (panels[1]!.frame.cases.length + panels[2]!.frame.cases.length) +
        ", including " + result.pilots + " pilot probes. Total metering cost including pilots " + result.cost + " ticks.",
      ...result.panels.map((s, i) => (i ? "Replication" : "Validation") + " · " + s.wins + "/" + s.active +
        " wins in " + s.pairs + " pairs. Probed " + s.probes + ". Gross " + s.gross + ", stressed " + s.stressed +
        ", universal upper bound " + (s.globalCeiling ?? "unsafe") + " ticks."),
      "Same operator. Independent operation, representativeness, adoption and cash remain unverified.", p.experiment].join("\n"));
    return;
  }
  const receipt = comparison(study, test);
  const registrations=plan.experiment ? previous.filter(x=>x.registration===receipt.registration &&
    x.predictor===receipt.predictor && x.committed && x.commitment && !x.validation && !x.replication) : [];
  if(plan.experiment && !registrations.length) {
    p.experiment="Retain the fallback. No committed prediction with both panels still sealed. Leave results unopened.";
    r.method={...prior,comparison:receipt};
    return;
  }
  const a = await readLog(client, r, study, 1);
  if (!a || !("measurements" in a) || sha256(a.terms) !== sha256(test.terms) || study.sources.some(s => s.cutoff <= Date.now())) {
    p.experiment = "Withhold the estimate. Validation unavailable or inconsistent.";
    return;
  }
  // A contradicted exact model is retired. Never refit it on a reserved panel.
  const revision = test.rule.margin || plan.experiment ? null : reviseOperatingTest(test, a.measurements);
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
  if (!b || !("measurements" in b) || sha256(b.terms) !== sha256(test.terms) ||
      study.sources.some(s => s.cutoff <= Date.now())) {
    p.experiment = "Withhold the estimate. Evidence, units, scope or usable time changed.";
    return;
  }
  let release:ReturnType<typeof assessChallenge>|undefined;
  let diagnosis="";
  if (plan.experiment) {
    const registration=registrations.find(x=>"verified" in a && a.verified.stage==="validation" &&
      x.commitment===a.verified.registration);
    if (!registration || !("verified" in a) || !("verified" in b)) {
      p.experiment="Retain the fallback. Registration does not match the signed observations.";
      r.method={...prior,comparison:receipt};
      return;
    }
    release=assessChallenge(plan.experiment,test,a.verified,b.verified,registration,Date.now());
    diagnosis=unexpectedEvidence(b.verified,a.verified.measurements);
  }
  if (test.rule.margin) {
    const left = marginPanel.safeParse(a.measurements), right = marginPanel.safeParse(b.measurements);
    if (!left.success || !right.success || !await replayMargin(test.rule.margin, [left.data, right.data], deadline) ||
        (plan.parentCutoff ?? Infinity) <= Date.now() || study.sources.some(w => w.cutoff <= Date.now())) {
      p.experiment = "Hold the forecast. Isolated replay was incomplete or the comparison expired.";
      r.method = { ...prior, comparison: receipt };
      return;
    }
  }
  const result = evaluateOperatingTest(test, a.measurements, b.measurements);
  if (result.status === "hold") {
    r.method = { ...prior, comparison: receipt };
    p.experiment = "Withhold the estimate due to " + result.reason + ". Obtain fresh originals.";
    return;
  }
  const summary = (s: typeof result.validation) => s.wins + "/" + s.active + " wins in " + s.pairs +
    " pairs, " + s.repeated + " repeats, gross " + s.gross + ", stressed " + s.stressed + ", error " + s.error + ", placebo " + s.placebo +
    ", all " + (s.global ?? "unsafe") + " ticks. " + (s.failure ?? "Passed") +
    (s.comparison ? ". " + s.comparison.errors + " margin errors. Improved " + s.comparison.better + "/" +
      s.comparison.changed + " changes, stressed lift " + s.comparison.lift + " ticks." : "");
  const adoption=plan.experiment?.history.charter.need.alternatives.find(a=>a.route==="build");
  const fixedCost=BigInt(test.terms.fixedCost);
  const adjusted=result.forecastTicks!==null && adoption
    ? String(adoptionNet(adoption,BigInt(result.forecastTicks)+fixedCost,fixedCost)) : result.forecastTicks;
  if (release?.accepted) plan.parentCutoff=release.expiresAt;
  if (plan.experiment && (!release?.accepted || Date.now()>=(plan.parentCutoff??0))) {
    p.experiment="Retain the fallback. " + (release?.accepted===false ? release.reason : "Approval expired.");
  } else if (adjusted !== null && money(adjusted, test) > spent + plan.displaced &&
      (!plan.experiment || BigInt(adjusted)>plan.experiment.requiredNet)) {
    // The descendant must wake and lose eligibility at the earlier of
    // its own and its parent's last usable time, including a silent expiry.
    if (plan.parentCutoff && (!p.expiresAt || Date.parse(p.expiresAt) > plan.parentCutoff))
      p.expiresAt = new Date(plan.parentCutoff).toISOString();
    p.projectedNet = decimal(money(adjusted, test) - spent);
    p.estimate = { contribution: decimal(money(adjusted, test) + money(String(test.terms.fixedCost), test)),
      incrementalCost: decimal(money(String(test.terms.fixedCost), test) + spent) };
    p.experiment = "Both digital samples cleared the tests. Review the conditional rule in the investigation method and recheck on new originals before rollout.";
  } else {
    p.experiment = adjusted !== null ? "Retain the incumbent after metering and displacement costs." :
      "Keep the fallback. " + (result.validation.failure ? "Validation" : "Replication") +
      " failed due to " + result.reason + ". Check a fresh paired sample and calibration.";
  }
  const minimum = Math.ceil(Math.log2(test.signDenominator));
  const missing = [result.validation, result.replication].map(row => Math.max(0, minimum - row.active));
  if (missing.some(Boolean) && result.reason === "insufficient positive signs") {
    p.experiment = "Keep the fallback. Even perfect signs require " + minimum +
      " independent routed cases per cut. Seek new representative panels with at least " + missing.join(" and ") +
      " more respectively. Do not reuse or reweight old observations.";
  }
  if (result.reason === "unconfirmed improvement over the original rule") {
    const counts = [result.validation, result.replication].map(s => s.comparison!.changed);
    p.experiment = "Keep the fallback. Changed " + counts.join(" and ") + " decisions. Require two fresh representative panels with at least " +
      minimum + " changes each, even with perfect signs. Recheck stressed improvement after removing the biggest gain.";
  }
  const diagnostic = !firstPass && revision && testRevision(test, revision.next, b.measurements);
  if (diagnostic) p.experiment = "Keep the fallback. The revised rule " + (diagnostic.failure ? "failed" : "survived") +
    " one new comparison. Require fresh confirmation and replication before any forecast.";
  if (release?.accepted && p.projectedNet!==null)
    p.experiment="Eligible "+release.decision+" forecast within the approved volume. Recheck before use. "+release.digest;
  if (result.reason && diagnosis) p.experiment+=diagnosis;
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
  } else {
    const supported = p.projectedNet !== null && test.rule.margin && !test.rule.margin.parent && result.distinctOperatorLabels;
    r.method = { ...method(findings), comparison: { ...receipt, ...(supported && { supportedMargin: origin(r, study, test) }) } };
  }
}
