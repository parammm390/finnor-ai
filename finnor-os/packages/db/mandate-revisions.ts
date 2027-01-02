import { deliveryCheckpoints, deliveryProof } from "../shared-types/src/mandate-v1";
import type { PoolClient } from "pg";
import { MissionRevision, type MandateRevision, type Requirement } from "../shared-types/src/mission-ports";

/** Writers hold the native loop and Work locks, in that order. A signal that
 * arrives while inspecting waits for this cursor and survives the commit. */
export async function mandateHeadTx(client: PoolClient, tenantId: string, workId: string, lock = false) {
  const { rows: [row] } = await client.query<{ body: unknown; dirty: boolean }>(`
    SELECT r.body,w.dirty FROM finnor_os.work_mandate_watches w
    JOIN finnor_os.work_mandate_revisions r USING(tenant_id,work_id,revision)
    WHERE w.tenant_id=$1 AND w.work_id=$2 ${lock ? "FOR UPDATE OF w" : ""}`, [tenantId, workId]);
  return row ? { current: MissionRevision.parse(row.body), dirty: row.dirty } : null;
}

function observationSource(missing: string): Requirement["source"] {
  if (missing.includes("permission")) return "authority";
  if (missing === deliveryProof || missing.includes("finance") || missing.includes("ledger")) return "field_ledger";
  if (["declared metric", "absolute target", "reporting period"].includes(missing)) return "owner_instruction";
  return "operating_profile";
}

function earliest(dates: string[]) {
  return dates.reduce((a,b) => Date.parse(a) <= Date.parse(b) ? a : b);
}

function dutyLimit(value: MandateRevision) {
  const { period, grant, basis } = value.mandate;
  const validUntil = [period?.endAt, ...(basis?.commitments?.map(c => c.dueAt) ?? [])]
    .filter((date): date is string => Boolean(date && Date.parse(date) > Date.parse(value.observedAt)));
  return earliest([grant.controllerDeadline, ...validUntil]);
}

// A redirect, handoff or retry cannot buy more time for the same unknown.
// Recheck all surviving requirements on the same wake. Their deadlines are
// independent of the delivery lease and can tighten on a newly resolved close.
export function evidenceDutiesFor(value: MandateRevision): Requirement[] {
  const limit = dutyLimit(value);
  const previous = new Map(value.evidenceDuties?.map(d => [d.missing, d.expiresAt]));
  return value.unknowns.map(missing => ({
    missing, source: observationSource(missing), ownerId: value.ownerId, successor: "observe",
    expiresAt: earliest([limit, previous.get(missing) ?? limit, ...(missing === deliveryProof
      ? deliveryCheckpoints(value.mandate, value.unknowns).filter(date => Date.parse(date) > Date.parse(value.observedAt)) : [])]),
  }));
}

export async function appendMandateRevisionTx(client: PoolClient, value: MandateRevision, inspected = false, scopeReplacesBasis = false) {
  const limit = dutyLimit(value);
  const assign = (d: MandateRevision["next"]) => ({ ...d, ownerId: value.ownerId,
    expiresAt: earliest([limit, d.expiresAt ?? limit]) });
  const r = MissionRevision.parse({ ...value, next: assign(value.next), pending: value.pending.map(assign),
    evidenceDuties: evidenceDutiesFor(value) });
  const m = r.mandate;
  const args = [m.tenantId, m.workId, m.loopId, m.workInputId, r.ownerId, r.revision, r.generation, JSON.stringify(r), scopeReplacesBasis];
  // Bind the actual original input, owner, immutable goal and finite grant.
  // Neither a redirect nor a newly active employee can re-base these.
  const result = await client.query(`INSERT INTO finnor_os.work_mandate_revisions
      (tenant_id,work_id,loop_id,work_input_id,owner_id,revision,generation,body)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8::jsonb FROM finnor_os.work_objective_loops l
      JOIN finnor_os.works w ON w.tenant_id=l.tenant_id AND w.id=l.work_id
      JOIN finnor_os.work_inputs i ON i.tenant_id=w.tenant_id AND i.work_id=w.id AND i.id=$4
      LEFT JOIN finnor_os.work_mandate_revisions prior ON prior.tenant_id=w.tenant_id
        AND prior.work_id=w.id AND prior.revision=$6::integer-1
      LEFT JOIN finnor_os.work_mandate_revisions original ON original.tenant_id=w.tenant_id
        AND original.work_id=w.id AND original.revision=1
    WHERE l.tenant_id=$1 AND l.work_id=$2 AND l.id=$3 AND l.revision=$7
      AND coalesce(w.current_owner_id,w.created_by)=$5
      AND l.objective=i.instruction_text AND l.objective=$8::jsonb#>>'{mandate,wording}'
      AND i.instruction_id::text=$8::jsonb#>>'{mandate,instructionId}'
      AND l.success_condition#>>'{economic,workInputId}'=$4::uuid::text
      AND ($6::integer=1 OR
        (original.body->'mandate')-ARRAY['period','basis','root','reportingCurrency'] =
          ($8::jsonb->'mandate')-ARRAY['period','basis','root','reportingCurrency']
        AND (prior.body#>'{mandate,reportingCurrency}'='null'::jsonb OR
             prior.body#>'{mandate,reportingCurrency}'=$8::jsonb#>'{mandate,reportingCurrency}')
        AND (prior.body#>'{mandate,root}'='null'::jsonb OR prior.body#>'{mandate,root}'=$8::jsonb#>'{mandate,root}')
        AND (prior.body#>'{mandate,period}'='null'::jsonb OR prior.body#>'{mandate,period}'=$8::jsonb#>'{mandate,period}')
        AND (prior.body#>'{mandate,basis}'='null'::jsonb OR
             (nullif($8::jsonb#>'{mandate,basis}','null'::jsonb)-ARRAY['availableCash','fiscalYears']) @>
             (nullif(prior.body#>'{mandate,basis}','null'::jsonb)-ARRAY['availableCash','fiscalYears']) OR
             ($9::boolean AND $8::jsonb#>'{mandate,basis}'='null'::jsonb
              AND $8::jsonb#>>'{event}'='observed'
              AND jsonb_typeof($8::jsonb#>'{reporting_perimeter,includedEntityIds}')='array'
              AND NOT (($8::jsonb#>'{reporting_perimeter,includedEntityIds}') ?
                  lower(prior.body#>>'{mandate,basis,companyId}')))))
    RETURNING revision`, args);
  if (result.rowCount !== 1) throw new Error("Mandate origin or current owner changed");
  const cursor = await client.query(`INSERT INTO finnor_os.work_mandate_watches AS w
      (tenant_id,work_id,principal_id,registration_id,revision)
    VALUES($1,$2,$3,$4,$5)
    ON CONFLICT (tenant_id,work_id) DO UPDATE SET revision=excluded.revision,
      principal_id=excluded.principal_id,registration_id=excluded.registration_id,
      dirty=CASE WHEN $6 THEN false ELSE w.dirty END WHERE w.revision=excluded.revision-1
    RETURNING revision`, [m.tenantId, m.workId, r.ownerId, m.basis?.ledger?.id ?? null, r.revision, inspected]);
  if (cursor.rowCount !== 1) throw new Error("Stale mandate revision");
  return r;
}
