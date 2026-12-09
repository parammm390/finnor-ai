import type { BeliefClaim, BeliefView } from "@finnor/shared-types";
import { z } from "zod";
import { canonicalExact, exactBinary } from "../../private-equity/src/evidence-execution/exact";

type Period = { start: string; end: string };
export type MetricRequest = {
  operation: "recorded_value" | "recorded_change" | "interpret_metric";
  metric: string;
  currency: string;
  unit: string;
  periods: Period[];
};

export const EvidenceRequestSchema = z.object({
  requestEvidence: z.object({
    claimIds: z.array(z.string().min(1).max(300)).max(12).optional(),
    entityTypes: z.array(z.string().min(1).max(100)).max(4).optional(),
  }).strict().refine(request => (request.claimIds?.length ?? 0) + (request.entityTypes?.length ?? 0) > 0),
}).strict();

export const ReviewSchema = z.object({
  status: z.enum(["SUPPORTED", "UNSUPPORTED"]), issues: z.array(z.string().max(1000)).max(20),
}).strict();

/** Group verified decimals so the shared PII filter retains their exact digits. */
export function promptDecimal(value: string): string {
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(value)) return value;
  const [whole, fraction] = value.split(".");
  return whole!.replace(/\B(?=(?:\d{3})+(?!\d))/g, "_")
    + (fraction === undefined ? "" : "." + fraction.match(/.{1,3}/g)!.join("_"));
}
type MetricFact = {
  claimId: string;
  sourceRevision: string;
  metricSeriesId: string;
  seriesState: "active" | "inactive" | "unspecified";
  metric: string;
  subject: BeliefView["root"];
  period: Period;
  currency: string;
  unit: string;
  truthClass: BeliefClaim["kind"];
  value: string;
};

const metric = String.raw`([a-z][a-z0-9_]{0,79}) in ([a-z]{3}) ([a-z][a-z0-9_-]{0,39})`;
const period = String.raw`(\d{4}-\d{2}-\d{2}) through (\d{4}-\d{2}-\d{2})`;
const valueQuestion = new RegExp(`^what is the recorded ${metric} for ${period}\\?$`, "i");
const changeQuestion = new RegExp(`^what is the change in recorded ${metric} from ${period} to ${period}\\?$`, "i");
const interpretationQuestion = new RegExp(`^assess the recorded ${metric} for ${period}\\.?$`, "i");

function exactDay(value: string): string | null {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  const instant = new Date(timestamp).toISOString();
  return instant.slice(0, 10) === value ? instant : null;
}

/** These closed forms bind every operand. Other statements keep the analysis
 * lane, including requests with additional operations or conversational references. */
export function compileMetricRequest(instruction: string): MetricRequest | null {
  const text = instruction.trim().replace(/\s+/g, " ")
    .replace(/^(?:please )?(?:(?:can|could|would|will) you )?(?:please )?/i, "");
  const change = changeQuestion.exec(text);
  const interpretation = interpretationQuestion.exec(text);
  const match = change ?? interpretation ?? valueQuestion.exec(text);
  if (!match) return null;
  const dates = change ? [[match[4]!, match[5]!], [match[6]!, match[7]!]] : [[match[4]!, match[5]!]];
  const periods: Period[] = [];
  for (const [from, to] of dates) {
    const start = exactDay(from!), end = exactDay(to!);
    if (!start || !end || end < start) return null;
    periods.push({ start, end });
  }
  if (change && periods[0]!.end >= periods[1]!.start) return null;
  return { operation: change ? "recorded_change" : interpretation ? "interpret_metric" : "recorded_value",
    metric: match[1]!.toLowerCase(), currency: match[2]!.toUpperCase(), unit: match[3]!.toLowerCase(), periods };
}

function instant(value: unknown): string | null {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null;
  // PostgreSQL snapshots may retain fractional precision finer than JS Date.
  const fraction = value.match(/\.(\d+)/)?.[1];
  if (fraction && /[1-9]/.test(fraction.slice(3))) return null;
  return new Date(value).toISOString();
}

function metricSubject(view: BeliefView): BeliefView["root"] | null {
  if (view.root.entityType === "external_organization" || view.root.entityType === "pe_portfolio_holding") return view.root;
  if (view.root.entityType !== "pe_deal") return null;
  const deal = view.claims.find(c => c.ownerRef.entityType === view.root.entityType && c.ownerRef.id === view.root.entityId);
  return typeof deal?.value.targetOrganizationId === "string"
    ? { entityType: "external_organization", entityId: deal.value.targetOrganizationId } : null;
}

/** Join exact qualifiers to the already authorized S1 view. Preserve competing
 * observations, even when they come from different series with the same dimensions. */
export function selectMetricEvidence(view: BeliefView, request: MetricRequest) {
  const subject = metricSubject(view);
  if (!subject) return null;
  const series = view.claims.filter(c => c.ownerRef.entityType === "pe_metric_series"
    && c.value.subjectType === subject.entityType && c.value.subjectId === subject.entityId
    && c.value.metricKey === request.metric && c.value.unit === request.unit && c.value.currencyCode === request.currency);
  const seriesById = new Map(series.map(c => [c.ownerRef.id, c]));
  const groups = request.periods.map(({ start, end }) => view.claims.filter(c => c.ownerRef.entityType === "pe_metric_observation"
    && seriesById.has(String(c.value.metricSeriesId)) && instant(c.value.periodStart) === start && instant(c.value.periodEnd) === end));
  const facts: MetricFact[] = [];
  for (const [i, group] of groups.entries()) {
    for (const c of group) {
      // A restatement needs the historical and replacement records qualified
      // together. Keep that case in reviewed analysis.
      if (c.value.supersededAt != null || c.kind !== "OBSERVED_RECORD"
        || c.value.valueType !== "number" || typeof c.value.valueNumeric !== "string"
        || !/^[+-]?\d{1,38}(?:\.\d{1,12})?$/.test(c.value.valueNumeric)) continue;
      const metricSeriesId = String(c.value.metricSeriesId);
      const active = seriesById.get(metricSeriesId)?.value.active;
      const source = c.provenance.find(ref => ref.entityType === "evidence_source_version");
      facts.push({ claimId: c.id, sourceRevision: source?.revisionId ?? c.ownerRef.revisionId, metricSeriesId,
        seriesState: active === true ? "active" : active === false ? "inactive" : "unspecified", metric: request.metric, subject,
        period: request.periods[i]!, currency: request.currency, unit: request.unit, truthClass: c.kind,
        value: canonicalExact(c.value.valueNumeric) });
    }
  }
  return { subject, series, groups, facts };
}

export type MetricEvidence = NonNullable<ReturnType<typeof selectMetricEvidence>>;

export function calculateRecordedMetric(view: BeliefView, request: MetricRequest, selected: MetricEvidence) {
  if (request.operation === "interpret_metric" || view.coverage.canonicalStatus !== "COMPLETE" || view.coverage.truncated) return null;
  const records = selected.groups.flat();
  if (records.length > 64 || selected.groups.some(group => !group.length) || selected.facts.length !== records.length) return null;
  const witnesses = new Set(view.claims.flatMap(claim => [claim.id, claim.ownerRef.revisionId]));
  if (records.some(claim => claim.dependencyRefs.some(ref => !witnesses.has(ref)))) return null;
  const sourceClaims = new Set(records.flatMap(claim => claim.provenance
    .filter(ref => ref.entityType === "evidence_source_version").map(ref => `evidence:${ref.revisionId}`)));
  // Source assertions can introduce different propositions than the registered
  // numeric row. Keep those cases in the reasoning lane with both witnesses.
  if (view.contradictions.some(c => c.claimRefs.some(id => sourceClaims.has(id)))) return null;
  const values = request.periods.map(p => [...new Set(selected.facts.filter(f => f.period === p).map(f => f.value))]);
  const conflicting = values.some(group => group.length > 1);
  if (request.operation === "recorded_change"
    && (conflicting || new Set(selected.facts.map(fact => fact.metricSeriesId)).size !== 1)) return null;
  const difference = request.operation === "recorded_change" ? exactBinary("subtract", values[1]![0]!, values[0]![0]!) : null;
  return { facts: selected.facts, records, conflicting, values, difference };
}

const priority = ["pe_deal_risk", "pe_finding", "pe_closing_condition", "pe_closing_item", "pe_dependency", "pe_metric_observation", "pe_metric_series", "evidence_source_version"];
const rank = (claim: BeliefClaim) => {
  const index = priority.indexOf(claim.ownerRef.entityType);
  return index < 0 ? priority.length : index;
};

/** Keep dependents and conflict partners together. Every expansion is a lookup
 * within the same permissioned view, and never a model-selected owner query. */
export function analysisEvidenceSelection(view: BeliefView, metricEvidence: MetricEvidence | null) {
  const byId = new Map(view.claims.map(claim => [claim.id, claim]));
  const byRevision = new Map(view.claims.map(claim => [claim.ownerRef.revisionId, claim.id]));
  const conflicts = new Map<string, Set<string>>();
  for (const conflict of view.contradictions) {
    for (const id of conflict.claimRefs) {
      const related = conflicts.get(id) ?? new Set<string>();
      for (const other of conflict.claimRefs) related.add(other);
      conflicts.set(id, related);
    }
  }
  const selected = new Map<string, BeliefClaim>();
  const sizes = new Map<string, number>();
  let bytes = 0;
  function include(seeds: readonly BeliefClaim[], expansion = false) {
    const pending = [...seeds];
    const extra = new Map<string, BeliefClaim>();
    let extraBytes = 0;
    while (pending.length) {
      const claim = pending.pop()!;
      if (selected.has(claim.id) || extra.has(claim.id)) continue;
      extra.set(claim.id, claim);
      let size = sizes.get(claim.id);
      if (size === undefined) { size = Buffer.byteLength(JSON.stringify(claim)); sizes.set(claim.id, size); }
      extraBytes += size;
      if (selected.size + extra.size > (expansion ? 80 : 64) || bytes + extraBytes > (expansion ? 90_000 : 70_000)) return false;
      for (const related of [...claim.dependencyRefs, ...(conflicts.get(claim.id) ?? [])]) {
        const dependency = byId.get(related) ?? byId.get(byRevision.get(related) ?? "");
        if (dependency) pending.push(dependency);
      }
    }
    for (const [id, claim] of extra) selected.set(id, claim);
    bytes += extraBytes;
    return true;
  }
  const ordered = [...view.claims].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
  const metricRecords = metricEvidence?.groups.flat() ?? [];
  const focused = metricEvidence !== null && metricEvidence.groups.every(group => group.length > 0)
    && include([...metricEvidence.series, ...metricRecords]);
  if (!focused) for (const claim of ordered) include([claim]);

  return {
    selected,
    focused,
    includeContext: (claims: readonly BeliefClaim[]) => include(claims),
    extend(request: { claimIds?: string[]; entityTypes?: string[] }) {
      const exact = (request.claimIds ?? []).map(id => byId.get(id));
      if (exact.some(claim => claim === undefined)) throw new Error("GROUNDING_CITATION_UNAVAILABLE");
      const before = selected.size;
      include(exact.filter((claim): claim is BeliefClaim => claim !== undefined), true);
      const requested = new Set(request.entityTypes ?? []);
      for (const claim of ordered) if (requested.has(claim.ownerRef.entityType)) include([claim], true);
      return selected.size > before;
    },
    omittedTypes() {
      const result = new Set<string>();
      for (const claim of ordered) if (!selected.has(claim.id)) result.add(claim.ownerRef.entityType);
      return [...result].sort();
    },
  };
}
