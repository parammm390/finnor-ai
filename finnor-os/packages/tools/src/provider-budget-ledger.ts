import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { withTenant, type Db } from "@finnor/db";

/** These are submissions. Token completion thresholds and provider money are
 * separate owners and must never be converted into submission capacity. */
export interface ProviderBudgetRequirement {
  provider: string;
  metric: "capability_submissions";
  unit: "submissions";
  reservationKey: string;
  cap: number;
  quantity: number;
}
export interface ProviderBudgetDispatch {
  tenantId: string;
  attemptId: string;
  ownerKind: string;
  ownerId: string;
  workId?: string;
  acceptedDay: string;
  provider: string;
  operation: string;
  requestDigest: string;
  evidence: Record<string, unknown>;
  budgets: ProviderBudgetRequirement[];
}
interface ReservationRow extends Record<string, unknown> {
  id: string; tenant_id: string; owner_kind: string; owner_id: string; work_id: string | null;
  first_attempt_id: string; provider: string; metric: string; unit: string; accepted_day: string;
  reservation_key: string; cap: string | number; quantity: string | number; state: "reserved" | "settled" | "released";
  grant_id: string | null; legacy_adopted: boolean;
  cap_source: "dispatch_admission" | "current_policy_at_legacy_adoption";
}
export type ProviderBudgetResult = { allowed: true; reservations: ReservationRow[]; duplicate: boolean }
  | { allowed: false; refusedProvider: string; cap: number; used: number };
export class ProviderBudgetEvidenceError extends Error {}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).filter(key => record[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
}
export const providerBudgetEvidenceDigest = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");
const bucket = (tenant: string, provider: string, metric: string, day: string) => `budget:${tenant}:${provider}:${metric}:${day}`;
const marker = (tenant: string, requirement: ProviderBudgetRequirement, day: string) => `budget-reservation:${tenant}:${requirement.provider}:${requirement.metric}:${day}:${requirement.reservationKey}`;

function validate(input: ProviderBudgetDispatch): void {
  if (!input.ownerKind || !input.ownerId || !input.attemptId || input.attemptId.length > 1024 || !input.requestDigest || !input.operation || !input.provider)
    throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_OWNER_REQUIRED");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.acceptedDay) || new Date(`${input.acceptedDay}T00:00:00Z`).toISOString().slice(0, 10) !== input.acceptedDay)
    throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_ACCEPTED_DAY_INVALID");
  const seen = new Set<string>();
  for (const requirement of input.budgets) {
    if (requirement.unit !== "submissions" || requirement.metric !== "capability_submissions" || !/^[A-Za-z0-9_-]{1,128}$/.test(requirement.provider) || !requirement.reservationKey || requirement.reservationKey.length > 1024
      || !Number.isSafeInteger(requirement.quantity) || requirement.quantity < 1 || !Number.isSafeInteger(requirement.cap) || requirement.cap < 0)
      throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_REQUIREMENT_INVALID");
    const key = `${requirement.provider}:${requirement.metric}:${requirement.reservationKey}`;
    if (seen.has(key)) throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_DUPLICATE_REQUIREMENT");
    seen.add(key);
  }
  if (input.budgets.length && !input.budgets.some(requirement => requirement.provider === input.provider))
    throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_DISPATCH_PROVIDER_UNBOUND");
}

async function lockBucket(db: Db, key: string): Promise<void> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`);
}
async function aggregate(db: Db, key: string, day: string): Promise<number> {
  const result = await db.execute(sql`SELECT count FROM finnor_os.api_rate_limits WHERE bucket_key=${key}
    AND window_started_at=(${day}::date::timestamp AT TIME ZONE 'UTC') FOR UPDATE`);
  return Number(result.rows[0]?.count ?? 0);
}
async function allocate(db: Db, key: string, day: string, quantity: number): Promise<void> {
  await db.execute(sql`INSERT INTO finnor_os.api_rate_limits(bucket_key,window_started_at,count)
    VALUES(${key},(${day}::date::timestamp AT TIME ZONE 'UTC'),${quantity})
    ON CONFLICT(bucket_key,window_started_at) DO UPDATE SET count=finnor_os.api_rate_limits.count+excluded.count`);
}
async function consumeGrant(db: Db, input: ProviderBudgetDispatch, item: ProviderBudgetRequirement, wait: boolean): Promise<string | null> {
  const result = await db.execute(sql`SELECT id FROM finnor_os.provider_budget_grants
    WHERE tenant_id=${input.tenantId}::uuid AND provider=${item.provider} AND metric=${item.metric}
      AND unit=${item.unit} AND accepted_day=${input.acceptedDay}::date AND cap=${item.cap} AND remaining>=${item.quantity}
    ORDER BY id FOR UPDATE ${wait ? sql`` : sql`SKIP LOCKED`} LIMIT 1`);
  const id = result.rows[0]?.id;
  if (!id) return null;
  await db.execute(sql`UPDATE finnor_os.provider_budget_grants SET remaining=remaining-${item.quantity}
    WHERE tenant_id=${input.tenantId}::uuid AND id=${String(id)}::uuid`);
  return String(id);
}

/** Reclaim only unused credit. A dispatch, provider acceptance, or uncertain
 * operation is never reclaimed by age, lease loss, cap changes, or midnight. */
export async function reclaimProviderBudgetGrantsTx(db: Db, input: { tenantId: string; provider: string; metric: string; acceptedDay: string; keepCap?: number }): Promise<number> {
  const key = bucket(input.tenantId, input.provider, input.metric, input.acceptedDay);
  await lockBucket(db, key);
  const grants = await db.execute(sql`SELECT id,remaining FROM finnor_os.provider_budget_grants
    WHERE tenant_id=${input.tenantId}::uuid AND provider=${input.provider} AND metric=${input.metric}
      AND accepted_day=${input.acceptedDay}::date AND remaining>0
      AND (${input.keepCap ?? null}::bigint IS NULL OR cap<>${input.keepCap ?? null}::bigint) ORDER BY id FOR UPDATE`);
  let quantity = 0;
  for (const grant of grants.rows) {
    quantity += Number(grant.remaining);
    await db.execute(sql`UPDATE finnor_os.provider_budget_grants SET reclaimed=reclaimed+remaining,remaining=0
      WHERE tenant_id=${input.tenantId}::uuid AND id=${String(grant.id)}::uuid`);
  }
  if (quantity) await db.execute(sql`UPDATE finnor_os.api_rate_limits SET count=count-${quantity}
    WHERE bucket_key=${key} AND window_started_at=(${input.acceptedDay}::date::timestamp AT TIME ZONE 'UTC')`);
  return quantity;
}

/** The caller's transaction is the dispatch boundary. Its final Work/job fence
 * and checkpoint must commit with this reservation before any provider send. */
export async function reserveProviderBudgetsTx(db: Db, input: ProviderBudgetDispatch): Promise<ProviderBudgetResult> {
  validate(input);
  const requirements = [...input.budgets].sort((a, b) => `${a.provider}:${a.metric}:${a.reservationKey}`.localeCompare(`${b.provider}:${b.metric}:${b.reservationKey}`));
  // The requested policy belongs to this exact dispatch. A later operation may
  // reuse a logical debit whose original admitted cap must remain unchanged.
  const dispatchEvidence = { ...input.evidence, requestedBudgets: requirements };
  await db.execute(sql`SAVEPOINT provider_budget_dispatch`);
  const inserted = await db.execute(sql`INSERT INTO finnor_os.provider_budget_dispatches
    (tenant_id,attempt_id,owner_kind,owner_id,work_id,accepted_day,provider,operation,request_digest,evidence)
    VALUES(${input.tenantId}::uuid,${input.attemptId},${input.ownerKind},${input.ownerId},${input.workId ?? null}::uuid,
      ${input.acceptedDay}::date,${input.provider},${input.operation},${input.requestDigest},${JSON.stringify(dispatchEvidence)}::jsonb)
    ON CONFLICT(tenant_id,attempt_id) DO NOTHING RETURNING attempt_id`);
  if (!inserted.rows.length) {
    const previous = await db.execute(sql`SELECT *,accepted_day::text FROM finnor_os.provider_budget_dispatches
      WHERE tenant_id=${input.tenantId}::uuid AND attempt_id=${input.attemptId} FOR UPDATE`);
    const row = previous.rows[0];
    if (!row || row.owner_kind !== input.ownerKind || row.owner_id !== input.ownerId || row.work_id !== (input.workId ?? null)
      || row.accepted_day !== input.acceptedDay || row.provider !== input.provider || row.operation !== input.operation
      || row.request_digest !== input.requestDigest || providerBudgetEvidenceDigest(row.evidence) !== providerBudgetEvidenceDigest(dispatchEvidence))
      throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_ATTEMPT_BINDING_MISMATCH");
    const selected = await db.execute(sql`SELECT r.*,r.accepted_day::text FROM finnor_os.provider_budget_reservations r
      JOIN finnor_os.provider_budget_dispatch_debits d ON (d.tenant_id,d.reservation_id)=(r.tenant_id,r.id)
      WHERE d.tenant_id=${input.tenantId}::uuid AND d.attempt_id=${input.attemptId} ORDER BY r.provider,r.metric,r.reservation_key`);
    const reservations = selected.rows as ReservationRow[];
    if (reservations.length !== requirements.length || reservations.some((r, i) => r.provider !== requirements[i]!.provider || r.metric !== requirements[i]!.metric
      || r.reservation_key !== requirements[i]!.reservationKey || r.unit !== requirements[i]!.unit || Number(r.quantity) !== requirements[i]!.quantity))
      throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_ATTEMPT_REQUIREMENTS_MISMATCH");
    if (row.state === "not_dispatched" || reservations.some(r => r.state === "released")) throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_RELEASED_ATTEMPT_CANNOT_REDISPATCH");
    await db.execute(sql`RELEASE SAVEPOINT provider_budget_dispatch`);
    return { allowed: true, reservations, duplicate: true };
  }
  const reservations: ReservationRow[] = [];
  const disjoint = process.env.FINNOR_PROVIDER_BUDGET_DISJOINT_GRANTS === "1";
  // Take exact-identity locks before any counter/grant lock. A multi-budget
  // dispatch and a one-budget retry can otherwise invert the same two locks.
  for (const item of requirements) await lockBucket(db, `provider-debit:${input.tenantId}:${item.provider}:${item.metric}:${item.reservationKey}`);
  // For multi-budget acquisition retain a common ordering for bucket locks, grant
  // rows and reservation rows; no inversion with a concurrent larger dispatch.
  if (!disjoint || requirements.length > 1) {
    for (const key of [...new Set(requirements.map(item => bucket(input.tenantId, item.provider, item.metric, input.acceptedDay)))].sort()) await lockBucket(db, key);
  }
  for (const item of requirements) {
    const prior = await db.execute(sql`SELECT *,accepted_day::text FROM finnor_os.provider_budget_reservations
      WHERE tenant_id=${input.tenantId}::uuid AND provider=${item.provider} AND metric=${item.metric} AND reservation_key=${item.reservationKey} FOR UPDATE`);
    let reservation = prior.rows[0] as ReservationRow | undefined;
    if (reservation) {
      if (reservation.owner_kind !== input.ownerKind || reservation.owner_id !== input.ownerId || reservation.work_id !== (input.workId ?? null)
        || reservation.accepted_day !== input.acceptedDay || reservation.unit !== item.unit || Number(reservation.quantity) !== item.quantity || reservation.state === "released")
        throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_RESERVATION_BINDING_MISMATCH");
    } else {
      const key = bucket(input.tenantId, item.provider, item.metric, input.acceptedDay);
      // An existing legacy marker already consumed capacity. Check it before
      // touching escrow; otherwise adoption could consume a second debit from
      // an unrelated worker's free grant. Disjoint mode requires legacy writers
      // to have drained before it is enabled.
      const existingMarker = await db.execute(sql`SELECT count FROM finnor_os.api_rate_limits WHERE bucket_key=${marker(input.tenantId, item, input.acceptedDay)}
        AND window_started_at=(${input.acceptedDay}::date::timestamp AT TIME ZONE 'UTC') FOR UPDATE`);
      const legacy = Number(existingMarker.rows[0]?.count ?? 0) >= item.quantity;
      let grantId: string | null = !legacy && disjoint ? await consumeGrant(db, input, item, false) : null;
      if (!legacy && !grantId) {
        await lockBucket(db, key);
        // Waiting is intentional: SKIP LOCKED finding no row is not a quota refusal.
        if (disjoint) grantId = await consumeGrant(db, input, item, true);
        if (!grantId) {
          await reclaimProviderBudgetGrantsTx(db, { tenantId: input.tenantId, provider: item.provider, metric: item.metric, acceptedDay: input.acceptedDay, keepCap: item.cap });
          const used = await aggregate(db, key, input.acceptedDay);
          if (used + item.quantity > item.cap) {
            await db.execute(sql`ROLLBACK TO SAVEPOINT provider_budget_dispatch`);
            await db.execute(sql`RELEASE SAVEPOINT provider_budget_dispatch`);
            return { allowed: false, refusedProvider: item.provider, cap: item.cap, used };
          }
          if (disjoint) {
            const capacity = Math.min(item.cap - used, Math.max(item.quantity, Math.min(256, Math.max(8, Math.ceil(item.cap / 4)))));
            await allocate(db, key, input.acceptedDay, capacity);
            const grants: Array<{ id: string; capacity: number; remaining: number }> = [];
            let remaining = capacity, slots = Math.min(8, Math.floor(capacity / item.quantity));
            while (remaining > 0) {
              const size = Math.min(remaining, Math.max(item.quantity, Math.ceil(remaining / slots)));
              const id = randomUUID();
              grants.push({ id, capacity: size, remaining: size }); remaining -= size; slots--;
            }
            await db.execute(sql`INSERT INTO finnor_os.provider_budget_grants(id,tenant_id,provider,metric,unit,accepted_day,cap,capacity,remaining)
              SELECT g.id,${input.tenantId}::uuid,${item.provider},${item.metric},${item.unit},${input.acceptedDay}::date,${item.cap},g.capacity,g.remaining
              FROM jsonb_to_recordset(${JSON.stringify(grants)}::jsonb) AS g(id uuid,capacity bigint,remaining bigint)`);
            grantId = await consumeGrant(db, input, item, true);
            if (!grantId) throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_GRANT_ALLOCATION_FAILED");
          } else await allocate(db, key, input.acceptedDay, item.quantity);
        }
      }
      const result = await db.execute(sql`INSERT INTO finnor_os.provider_budget_reservations
        (tenant_id,owner_kind,owner_id,work_id,first_attempt_id,provider,metric,unit,accepted_day,reservation_key,cap,quantity,grant_id,legacy_adopted,cap_source)
        VALUES(${input.tenantId}::uuid,${input.ownerKind},${input.ownerId},${input.workId ?? null}::uuid,${input.attemptId},${item.provider},${item.metric},${item.unit},
          ${input.acceptedDay}::date,${item.reservationKey},${item.cap},${item.quantity},${grantId}::uuid,${legacy},${legacy ? "current_policy_at_legacy_adoption" : "dispatch_admission"}) RETURNING *,accepted_day::text`);
      reservation = result.rows[0] as ReservationRow;
      // A marker makes adoption auditable and protects still-draining legacy
      // readers. It is not a second debit and must not be summed with this row.
      if (!legacy) await db.execute(sql`INSERT INTO finnor_os.api_rate_limits(bucket_key,window_started_at,count)
        VALUES(${marker(input.tenantId, item, input.acceptedDay)},(${input.acceptedDay}::date::timestamp AT TIME ZONE 'UTC'),${item.quantity})
        ON CONFLICT(bucket_key,window_started_at) DO NOTHING`);
    }
    await db.execute(sql`INSERT INTO finnor_os.provider_budget_dispatch_debits(tenant_id,attempt_id,reservation_id)
      VALUES(${input.tenantId}::uuid,${input.attemptId},${reservation.id}::uuid)`);
    reservations.push(reservation);
  }
  await db.execute(sql`RELEASE SAVEPOINT provider_budget_dispatch`);
  return { allowed: true, reservations, duplicate: false };
}

export interface ProviderBudgetSettlement {
  tenantId: string; attemptId: string; evidenceKey: string;
  disposition: "accepted" | "not_dispatched";
  evidence: Record<string, unknown>;
  /** Only the owning provider's debit is settled by its acceptance. */
  providers?: string[];
}
export async function settleProviderBudgetTx(db: Db, input: ProviderBudgetSettlement): Promise<void> {
  if (!input.evidenceKey || !input.attemptId || input.disposition === "not_dispatched" && input.evidence.dispatchDisposition !== "NOT_DISPATCHED")
    throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_SETTLEMENT_EVIDENCE_REQUIRED");
  const dispatch = await db.execute(sql`SELECT * FROM finnor_os.provider_budget_dispatches WHERE tenant_id=${input.tenantId}::uuid AND attempt_id=${input.attemptId} FOR UPDATE`);
  const attempt = dispatch.rows[0];
  if (!attempt) throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_ATTEMPT_NOT_FOUND");
  const providers = input.providers ?? [String(attempt.provider)];
  if (providers.length !== 1 || providers[0] !== attempt.provider)
    throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_SETTLEMENT_PROVIDER_MISMATCH");
  const digest = providerBudgetEvidenceDigest({ attemptId: input.attemptId, disposition: input.disposition, evidence: input.evidence, providers });
  const existing = await db.execute(sql`SELECT evidence_digest FROM finnor_os.provider_budget_settlements WHERE tenant_id=${input.tenantId}::uuid AND evidence_key=${input.evidenceKey}`);
  if (existing.rows.length) {
    if (existing.rows[0]!.evidence_digest !== digest) throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_EVIDENCE_CONFLICT");
    return;
  }
  if (attempt.state !== "reserved" && attempt.state !== input.disposition) throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_DISPOSITION_CONFLICT");
  const previousFacts = await db.execute(sql`SELECT evidence FROM finnor_os.provider_budget_settlements
    WHERE tenant_id=${input.tenantId}::uuid AND attempt_id=${input.attemptId}`);
  for (const fact of previousFacts.rows) {
    const previous = fact.evidence as Record<string, unknown>;
    for (const field of ["providerRequestId", "actualMoney", "actualMoneyCurrency"]) {
      if (previous[field] !== undefined && previous[field] !== null && input.evidence[field] !== undefined && input.evidence[field] !== null
        && canonical(previous[field]) !== canonical(input.evidence[field])) throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_PROVIDER_EVIDENCE_CONFLICT");
    }
  }
  if (input.disposition === "not_dispatched") {
    const bindings = await db.execute(sql`SELECT r.provider,r.metric,r.accepted_day::text FROM finnor_os.provider_budget_reservations r
      JOIN finnor_os.provider_budget_dispatch_debits d ON (d.tenant_id,d.reservation_id)=(r.tenant_id,r.id)
      WHERE d.tenant_id=${input.tenantId}::uuid AND d.attempt_id=${input.attemptId}
        AND r.provider=ANY(${sql.param(providers)}::text[]) ORDER BY r.provider,r.metric,r.accepted_day`);
    for (const binding of bindings.rows) await lockBucket(db, bucket(input.tenantId, String(binding.provider), String(binding.metric), String(binding.accepted_day)));
  }
  const selected = await db.execute(sql`SELECT r.*,r.accepted_day::text FROM finnor_os.provider_budget_reservations r
    JOIN finnor_os.provider_budget_dispatch_debits d ON (d.tenant_id,d.reservation_id)=(r.tenant_id,r.id)
    WHERE d.tenant_id=${input.tenantId}::uuid AND d.attempt_id=${input.attemptId}
      AND r.provider=ANY(${sql.param(providers)}::text[])
    ORDER BY r.provider,r.metric,r.reservation_key FOR UPDATE OF r`);
  const reservations = selected.rows as ReservationRow[];
  if (!reservations.length) {
    const bound = await db.execute(sql`SELECT 1 FROM finnor_os.provider_budget_dispatch_debits
      WHERE tenant_id=${input.tenantId}::uuid AND attempt_id=${input.attemptId} LIMIT 1`);
    if (bound.rows.length) throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_SETTLEMENT_PROVIDER_MISMATCH");
  }
  for (const row of reservations) {
    if (input.disposition === "accepted") {
      if (row.state === "released") throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_ACCEPTANCE_AFTER_RELEASE");
      if (row.state === "reserved") await db.execute(sql`UPDATE finnor_os.provider_budget_reservations SET state='settled',settled_at=clock_timestamp()
        WHERE tenant_id=${input.tenantId}::uuid AND id=${row.id}::uuid`);
    } else {
      if (row.state === "settled" || row.first_attempt_id !== input.attemptId) throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_RELEASE_NOT_OWNED");
      // A new no-send receipt cannot disprove consumption by an unavailable
      // pre-ledger attempt represented by an adopted legacy marker.
      if (row.legacy_adopted) throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_LEGACY_CONSUMPTION_UNRESOLVED");
      const other = await db.execute(sql`SELECT attempt_id FROM finnor_os.provider_budget_dispatch_debits WHERE tenant_id=${input.tenantId}::uuid
        AND reservation_id=${row.id}::uuid AND attempt_id<>${input.attemptId} LIMIT 1`);
      if (other.rows.length) throw new ProviderBudgetEvidenceError("PROVIDER_BUDGET_OTHER_ATTEMPT_UNRESOLVED");
      if (row.state === "reserved") {
        const key = bucket(input.tenantId, row.provider, row.metric, row.accepted_day);
        await lockBucket(db, key);
        await db.execute(sql`UPDATE finnor_os.provider_budget_reservations SET state='released',settled_at=clock_timestamp()
          WHERE tenant_id=${input.tenantId}::uuid AND id=${row.id}::uuid`);
        await db.execute(sql`UPDATE finnor_os.api_rate_limits SET count=count-${Number(row.quantity)} WHERE bucket_key=${key}
          AND window_started_at=(${row.accepted_day}::date::timestamp AT TIME ZONE 'UTC')`);
        await db.execute(sql`UPDATE finnor_os.api_rate_limits SET count=greatest(0,count-${Number(row.quantity)})
          WHERE bucket_key=${`budget-reservation:${input.tenantId}:${row.provider}:${row.metric}:${row.accepted_day}:${row.reservation_key}`}
          AND window_started_at=(${row.accepted_day}::date::timestamp AT TIME ZONE 'UTC')`);
      }
    }
  }
  await db.execute(sql`INSERT INTO finnor_os.provider_budget_settlements(tenant_id,evidence_key,attempt_id,disposition,evidence_digest,evidence,reservation_ids)
    VALUES(${input.tenantId}::uuid,${input.evidenceKey},${input.attemptId},${input.disposition},${digest},${JSON.stringify(input.evidence)}::jsonb,${sql.param(reservations.map(row => row.id))}::uuid[])`);
  await db.execute(sql`UPDATE finnor_os.provider_budget_dispatches SET state=${input.disposition},settled_at=coalesce(settled_at,clock_timestamp())
    WHERE tenant_id=${input.tenantId}::uuid AND attempt_id=${input.attemptId}`);
}
export async function settleProviderBudget(input: ProviderBudgetSettlement): Promise<void> {
  await withTenant(input.tenantId, db => settleProviderBudgetTx(db, input));
}

export async function providerBudgetLedgerSnapshot(db: Db, tenantId: string, provider: string, day: string): Promise<Record<string, unknown>> {
  const key = bucket(tenantId, provider, "capability_submissions", day);
  const selected = await db.execute(sql`SELECT
    coalesce((SELECT count FROM finnor_os.api_rate_limits WHERE bucket_key=${key} AND window_started_at=(${day}::date::timestamp AT TIME ZONE 'UTC')),0)::text AS allocated,
    coalesce((SELECT sum(remaining) FROM finnor_os.provider_budget_grants WHERE tenant_id=${tenantId}::uuid AND provider=${provider} AND metric='capability_submissions' AND accepted_day=${day}::date),0)::text AS unused,
    coalesce(sum(quantity) FILTER(WHERE state='reserved'),0)::text AS unresolved,
    coalesce(sum(quantity) FILTER(WHERE state='settled'),0)::text AS settled,
    coalesce(sum(quantity) FILTER(WHERE state='released'),0)::text AS released
    FROM finnor_os.provider_budget_reservations WHERE tenant_id=${tenantId}::uuid AND provider=${provider} AND metric='capability_submissions' AND accepted_day=${day}::date`);
  return selected.rows[0] ?? {};
}
