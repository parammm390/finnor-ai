import { z } from "zod";
import { peClientTransaction, type PeClient } from "../repository";
import { PeDomainError, type PeMutationContext } from "../types";
import { parseForecast, type CapitalForecast } from "./forecast";

export const ReturnObservation = z.object({
  benchmark: z.string().min(1).max(120),
  currency: z.string().regex(/^[A-Z]{3}$/),
  targetReturnBps: z.number().int().min(-10_000).max(1_000_000),
  benchmarkReturnBps: z.number().int().min(-10_000).max(1_000_000),
}).strict();

export interface Result {
  id: string;
  source: string;
  version: string;
  knownAt: string | null;
  // The fact is for this exact window end and the original target.
  validAt: string;
  observed: string;
  sourceAsOf: string;
  value: unknown;
  current: boolean;
  correctedAt?: string | null;
}
export interface LedgerRow {
  id: string;
  entity: string;
  kind: "decision" | "screen";
  title: string;
  action: string;
  rationale: string | null;
  decidedAt: string;
  knownAt: string | null;
  caseId: string | null;
  actor: string | null;
  authority: string | null;
  receipt: string | null;
  packet: string | null;
  earlier: string | null;
  versions: number | null;
  forecast: CapitalForecast | null;
  outcomes: Result[];
}

// Temporal ordering uses fixed-width UTC strings, including all six database
// fractional digits. Equality is not evidence of strictly earlier knowledge.
export function resolveObservation(row: LedgerRow, cut: string) {
  const f = row.forecast;
  if (!f) return { state: "NO_FORECAST" } as const;
  const due = new Date(f.horizon).toISOString().replace("Z", "000Z");
  if (!row.knownAt || row.knownAt >= due) return { state: "UNVERIFIED_CLOCK" } as const;
  if (due > cut) return { state: "PENDING" } as const;
  if (!row.outcomes.length) return { state: "MISSING" } as const;
  if (row.outcomes.length > 1) return { state: "CONFLICT" } as const;
  const item = row.outcomes[0]!;
  const value = ReturnObservation.safeParse(item.value);
  if (!item.knownAt || !item.sourceAsOf || !item.observed || item.knownAt > cut || item.knownAt < item.observed || item.knownAt < item.sourceAsOf
      || item.observed < due || item.validAt !== due || item.sourceAsOf < due || !item.current
      || !value.success || value.data.benchmark !== f.benchmark || value.data.currency !== f.currency) {
    return { state: "UNVERIFIED_BASIS" } as const;
  }
  const excess = value.data.targetReturnBps - value.data.benchmarkReturnBps;
  return { state: "OBSERVED", ...value.data, excess, knownAt: item.knownAt,
    outcomeId: item.id, evidenceVersion: item.version, hit: excess > 0 ? 1 : 0 } as const;
}

// A correction must not erase information that actually reached an earlier
// decision. A disputed outcome cannot be the current scoring label either.
export function withdrawnSignal(row: LedgerRow, cut: string) {
  const [first, second] = row.outcomes;
  if (!first?.knownAt || (!first.current && !first.correctedAt) || (second && !second.knownAt)) return;
  const until = [first.correctedAt, second?.knownAt].filter((t): t is string => !!t).sort()[0];
  if (!until || until <= first.knownAt || until > cut) return;
  const earlier = resolveObservation({ ...row, outcomes: [{ ...first, current: true }] }, cut);
  if (earlier.state === "OBSERVED") return { known: first.knownAt, marginBps: earlier.excess, until };
}

const utc = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const commit = (table: string) =>
  `CASE WHEN current_setting('track_commit_timestamp')='on' THEN pg_xact_commit_timestamp(${table}.xmin) END`;
const denied = () => new PeDomainError("IC_CASE_NOT_FOUND", "Capital history unavailable");

async function owner(client: PeClient, ctx: PeMutationContext) {
  if (ctx.auth.role !== "owner" || !(await client.query(
    "SELECT 1 FROM finnor_os.users WHERE tenant_id=$1 AND id=$2 AND status='active' AND role='owner'",
    [ctx.auth.tenantId, ctx.auth.userId])).rowCount) throw denied();
}

export async function readLedger(ctx: PeMutationContext, asOf?: string) {
  return peClientTransaction(ctx, async client => {
    await owner(client, ctx);
    const now = (await client.query<{ now: string }>(`SELECT ${utc("clock_timestamp()")} now`)).rows[0]!.now;
    const cut = asOf ? z.string().datetime({ precision: 6 }).parse(asOf) : now;
    if (cut > now) throw new PeDomainError("IC_INVALID_INPUT", "Future knowledge is unavailable.");
    // Include superseded decisions and rejected screens before inspecting
    // forecast or outcome coverage. Reconsiderations are linked, never erased.
    const decisions = await client.query<LedgerRow>(`
      WITH candidates AS (
        SELECT d.id,g.target_organization_id entity,'decision' kind,d.title,d.decision action,d.rationale,
          d.decided_at at_time,d.supersedes_decision_id earlier,d.decided_by_party_id actor,
          l.ic_case_id,l.authority_decision_id,l.decision_receipt_id,${commit("v")} known
        FROM finnor_os.pe_decisions d JOIN finnor_os.pe_deals g ON g.tenant_id=d.tenant_id AND g.id=d.deal_id
        LEFT JOIN finnor_os.pe_ic_decision_links l ON l.tenant_id=d.tenant_id AND l.decision_id=d.id
        LEFT JOIN LATERAL (
          SELECT h.xmin FROM finnor_os.canonical_entity_versions h
          WHERE h.tenant_id=d.tenant_id AND h.entity_type='pe_decision' AND h.entity_id=d.id
            AND h.snapshot->>'state'='final' AND h.origin='mutation' ORDER BY h.entity_version LIMIT 1
        ) v ON true
        WHERE d.tenant_id=$1 AND d.state IN ('final','superseded') AND d.decided_at<=$2
          AND NOT coalesce((SELECT recused FROM finnor_os.pe_ic_case_recusals r WHERE r.tenant_id=$1
            AND r.ic_case_id=l.ic_case_id AND r.employee_id=$3 ORDER BY revision DESC LIMIT 1),false)
        UNION ALL
        SELECT o.id,o.target_organization_id,'screen',o.name,'REJECTED',o.rejection_reason,
          o.rejected_at,NULL,NULL,NULL,NULL,NULL,${commit("o")}
        FROM finnor_os.pe_opportunities o WHERE o.tenant_id=$1 AND o.state='rejected' AND o.rejected_at<=$2
      ), recent AS (
        SELECT * FROM candidates WHERE known<=$2 OR known IS NULL
        ORDER BY at_time DESC,id DESC LIMIT 100
      )
      SELECT d.id,d.entity,d.kind,d.title,d.action,d.rationale,d.actor,d.earlier,
        ${utc("d.at_time")} AS "decidedAt",${utc("d.known")} AS "knownAt",
        d.ic_case_id AS "caseId",d.authority_decision_id AS authority,d.decision_receipt_id AS receipt,
        r.proposed_action->>'expectedPacketRevision' AS packet,r.proposed_action->'forecast' AS forecast,
        jsonb_array_length(r.proposed_action->'investmentBasis'->'basis') AS versions
      FROM recent d LEFT JOIN finnor_os.decision_receipts r ON r.tenant_id=$1 AND r.id=d.decision_receipt_id
        AND r.finalized_at IS NOT NULL AND r.actual_result->>'decisionId'=d.id::text
      ORDER BY d.at_time,d.id`, [ctx.auth.tenantId, cut, ctx.auth.employeeId ?? ctx.auth.userId]);
    if (asOf && decisions.rows.some(row => !row.knownAt)) throw new PeDomainError("IC_HISTORY_CLOCK_MISMATCH",
      "At least one decision lacks commit history. This historical cut cannot be reconstructed.");
    const ids = decisions.rows.filter(row => row.forecast && row.kind === "decision").map(row => row.id);
    const result = await client.query<Result & { decision: string }>(`
      SELECT d.id decision,t.id,t.evidence_source_id AS source,t.evidence_version_id AS version,
        ${utc("t.known")} AS "knownAt",${utc("t.valid_from")} AS "validAt",
        ${utc("t.observed_at")} AS observed,${utc("v.as_of")} AS "sourceAsOf",t.observed_value AS value,
        (correction.first_known IS NULL AND NOT correction.missing_clock) AS current,
        CASE WHEN NOT correction.missing_clock THEN ${utc("correction.first_known")} END AS "correctedAt"
      FROM finnor_os.pe_decisions d JOIN finnor_os.pe_deals g ON g.tenant_id=d.tenant_id AND g.id=d.deal_id
      CROSS JOIN LATERAL (
        SELECT o.*,${commit("o")} known FROM finnor_os.pe_outcomes o
        WHERE o.tenant_id=d.tenant_id AND o.decision_id=d.id AND o.outcome_type='capital.target-return.v1'
          AND o.subject_type='external_organization' AND o.subject_id=g.target_organization_id
          AND o.created_at<=$3 AND o.observed_at<=$3 AND o.valid_from<=$3
          AND (o.superseded_at IS NULL OR o.superseded_at>$3)
          AND (${commit("o")} IS NULL OR ${commit("o")}<=$3)
        ORDER BY known NULLS FIRST,o.id LIMIT 2
      ) t
      JOIN finnor_os.evidence_source_versions v ON v.id=t.evidence_version_id AND v.source_id=t.evidence_source_id
        AND (v.tenant_id=$1 OR v.scope='public')
      CROSS JOIN LATERAL (
        SELECT min(${commit("v2")}) AS first_known, count(*) FILTER (WHERE ${commit("v2")} IS NULL)>0 AS missing_clock
        FROM finnor_os.evidence_source_versions v2 WHERE v2.source_id=v.source_id AND v2.version_number>v.version_number
          AND (${commit("v2")}<=$3 OR ${commit("v2")} IS NULL)
      ) correction
      WHERE d.tenant_id=$1 AND d.id=ANY($2::uuid[])`, [ctx.auth.tenantId, ids, cut]);
    if (asOf && result.rows.some(row => !row.knownAt)) throw new PeDomainError("IC_HISTORY_CLOCK_MISMATCH",
      "The outcome commit history is incomplete.");
    return { cut, rows: decisions.rows.map(row => ({ ...row,
      forecast: row.forecast ? parseForecast(row.forecast)! : null,
      outcomes: result.rows.filter(item => item.decision === row.id),
    })) };
  }, { readOnly: true });
}

// Resolve only pins already on an authorized receipt. Arbitrary canonical IDs
// from a caller must never become a cross-case history reader.
export async function inspectBasis(ctx: PeMutationContext, id: string, cut: string) {
  const history = await readLedger(ctx, cut);
  const decision = history.rows.find(d => d.id === id && d.receipt);
  if (!decision) throw denied();
  return peClientTransaction(ctx, async client => {
    await owner(client, ctx);
    const pins = await client.query<{
      kind: string; id: string; version: number; digest: string; statement: string; materiality: string | null;
      value: string | null; unit: string | null; changed: string | null; reason: string | null; valid: boolean;
    }>(`
      SELECT pin.kind,pin.id,pin.version,pin.hash digest,
        coalesce(h.snapshot->>'statement',h.snapshot->>'title') statement,
        h.snapshot->>'materiality' materiality,(h.snapshot->'value')::text AS value,
        coalesce(h.snapshot->>'currency_code',h.snapshot->>'unit') unit,
        delta.snapshot->>'state' changed,delta.snapshot->>'invalidation_reason' reason,
        h.snapshot_hash=pin.hash AND h.snapshot_hash=encode(pg_catalog.sha256(convert_to(h.snapshot::text,'UTF8')),'hex') valid
      FROM finnor_os.decision_receipts r
      JOIN finnor_os.pe_ic_decision_links l ON l.tenant_id=r.tenant_id AND l.decision_receipt_id=r.id
      CROSS JOIN LATERAL jsonb_to_recordset(r.proposed_action->'investmentBasis'->'basis')
        pin(kind text,id uuid,version integer,hash text)
      JOIN finnor_os.canonical_entity_versions h ON h.tenant_id=r.tenant_id AND h.entity_type=pin.kind
        AND h.entity_id=pin.id AND h.entity_version=pin.version
      LEFT JOIN LATERAL (SELECT c.snapshot FROM finnor_os.canonical_entity_versions c
        WHERE c.tenant_id=h.tenant_id AND c.entity_type=h.entity_type AND c.entity_id=h.entity_id
          AND c.entity_version>h.entity_version AND ${commit("c")}<=$3 ORDER BY c.entity_version DESC LIMIT 1) delta ON true
      WHERE r.tenant_id=$1 AND r.id=$2 AND l.decision_id=$4
        AND pin.kind IN ('pe_investment_case','pe_assumption','pe_thesis')
        AND coalesce(h.snapshot->>'investment_case_id',h.snapshot->>'id')=l.investment_case_id::text
        AND NOT coalesce((SELECT recused FROM finnor_os.pe_ic_case_recusals x WHERE x.tenant_id=$1
          AND x.ic_case_id=l.ic_case_id AND x.employee_id=$5 ORDER BY revision DESC LIMIT 1),false)
      ORDER BY pin.kind,pin.id LIMIT 513`,
    [ctx.auth.tenantId, decision.receipt, cut, id, ctx.auth.employeeId ?? ctx.auth.userId]);
    if (pins.rows.length > 512) throw new PeDomainError("IC_LIMIT", "Inspect the original committee packet for this large case.");
    if (pins.rows.length !== decision.versions || pins.rows.some(pin => !pin.valid)) throw denied();
    return { decision: id, cut, pins: pins.rows };
  }, { readOnly: true });
}
