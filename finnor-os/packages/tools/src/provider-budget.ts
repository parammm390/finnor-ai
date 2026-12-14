// Phase 4 (§4.4): per-tenant daily caps on outbound messages/calls/spend, enforced in
// the capability layer. Reuses the existing api_rate_limits table (bucket_key +
// window_started_at, real unique PK — migration 0006) rather than adding a new one;
// the bucket key convention below is this module's own, that table has no other
// current writer.

import { adminDb, apiRateLimits, getPool, transactionClient, type Db } from "@finnor/db";
import { and, eq } from "drizzle-orm";
import { recordProviderBudget } from "./compute-receipt";

export { captureComputeReceipt, DeterministicComputeViolation, recordComputeLane, rejectLaneChange, runDeterministicRead } from "./compute-receipt";
export type { ComputeReceipt } from "./compute-receipt";

function todayBucket(): string {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

function normalizeBucketDate(value?: string | Date): string {
  const date = value instanceof Date ? value.toISOString().slice(0, 10) : value ?? todayBucket();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(`${date}T00:00:00.000Z`).getTime())) {
    throw new Error(`Invalid provider budget date: ${date}`);
  }
  if (new Date(date + "T00:00:00.000Z").toISOString().slice(0, 10) !== date) throw new Error("Invalid provider budget day");
  return date;
}

function bucketKey(tenantId: string, provider: string, metric: string, date = todayBucket()): string {
  return `budget:${tenantId}:${provider}:${metric}:${date}`;
}

export interface BudgetCheck {
  allowed: boolean;
  used: number;
  cap: number;
}

export interface BudgetReservation extends BudgetCheck {
  requested: number;
  granted: number;
  date: string;
}

function prepareReservation(tenantId: string, provider: string, metric: string, cap: number, amount: number,
  bucketDate?: string | Date, reservationKey?: string) {
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("Provider budget amount must be a non-negative integer");
  if (!Number.isSafeInteger(cap) || cap < 0 || cap > 2_147_483_647) throw new Error("Provider budget cap must fit a non-negative PostgreSQL integer");
  const date = normalizeBucketDate(bucketDate);
  const key = bucketKey(tenantId, provider, metric, date);
  const markerKey = reservationKey ? `budget-reservation:${tenantId}:${provider}:${metric}:${date}:${reservationKey}` : null;
  const windowStartedAt = new Date(`${date}T00:00:00.000Z`);
  return { provider, metric, cap, amount, date, key, markerKey, windowStartedAt };
}

type ReservationDecision = { result: BudgetReservation; fact: Parameters<typeof recordProviderBudget>[0] };

/** Both callers use the same lock, ledger, and replay semantics. The owner of the
 * surrounding transaction publishes positive receipt facts only after commit. */
async function reserveOnClient(client: ReturnType<typeof transactionClient>,
  { provider, metric, cap, amount, date, key, markerKey, windowStartedAt }: ReturnType<typeof prepareReservation>,
): Promise<ReservationDecision> {
  // A transaction-scoped lock avoids two reservations both reading the same prior
  // count. hashtextextended keeps the key stable without exposing tenant data.
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
  const priorRows = await client.query<{ bucket_key: string; count: number }>(
    "SELECT bucket_key,count FROM api_rate_limits WHERE bucket_key=ANY($1::text[]) AND window_started_at=$2 FOR UPDATE",
    [markerKey ? [key, markerKey] : [key], windowStartedAt],
  );
  const existing = priorRows.rows.find(row => row.bucket_key === key);
  const marker = priorRows.rows.find(row => row.bucket_key === markerKey);
  const prior = existing?.count ?? 0;
  if (marker) {
    const granted = marker.count;
    if (!existing || prior < granted) throw new Error("Inconsistent provider reservation ledger");
    return { result: { allowed: granted === amount, requested: amount, granted, used: prior, cap, date },
      fact: { kind: "reservation_replay", provider, metric, date, requested: amount, granted } };
  }
  const granted = Math.max(0, Math.min(amount, cap - prior));
  const used = prior + granted;
  // Keep the aggregate and any replay marker in the caller's transaction.
  // An unexpected insert conflict must abort, never overwrite another grant.
  await client.query(`
    WITH changed AS (
      UPDATE api_rate_limits SET count=$3
       WHERE bucket_key=$1 AND window_started_at=$2 RETURNING bucket_key
    )
    INSERT INTO api_rate_limits (bucket_key,window_started_at,count)
    SELECT $1,$2,$3 WHERE NOT EXISTS (SELECT 1 FROM changed)
    UNION ALL SELECT $4::text,$2,$5::int WHERE $4::text IS NOT NULL`,
  [key, windowStartedAt, used, markerKey, granted]);
  return { result: { allowed: granted === amount, requested: amount, granted, used, cap, date },
    fact: { kind: "reserve", provider, metric, date, requested: amount, granted } };
}

/** Exactly one operational submission, on the already-fenced dispatch transaction.
 * This never starts a transaction or borrows another connection. */
export function reserveSubmissionForCheckpoint(db: Db, tenantId: string, provider: string, cap: number,
  acceptedDay: Date, runId: string): Promise<ReservationDecision> {
  return reserveOnClient(transactionClient(db),
    prepareReservation(tenantId, provider, "capability_submissions", cap, 1, acceptedDay, runId));
}

export { recordProviderBudget };

/** Atomically reserves up to `amount` units on any calendar bucket. Unlike the old
 * increment-then-check implementation, refused capacity is never counted as usage;
 * callers can reserve a future 200-call Vapi batch without racing another campaign. */
export async function reserveBudget(
  tenantId: string,
  provider: string,
  metric: string,
  cap: number,
  amount: number,
  bucketDate?: string | Date,
  reservationKey?: string,
): Promise<BudgetReservation> {
  const request = prepareReservation(tenantId, provider, metric, cap, amount, bucketDate, reservationKey);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path = finnor_os, public");
    await client.query("SET LOCAL statement_timeout = 10000");
    const { result, fact } = await reserveOnClient(client, request);
    await client.query("COMMIT");
    recordProviderBudget(fact);
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Releases only capacity this process previously reserved, used when provider-side
 * campaign creation fails before Vapi accepts the batch. */
export async function releaseBudget(
  tenantId: string,
  provider: string,
  metric: string,
  amount: number,
  bucketDate?: string | Date,
  reservationKey?: string,
): Promise<number> {
  const { key, date, markerKey, windowStartedAt } = prepareReservation(
    tenantId, provider, metric, 0, amount, bucketDate, reservationKey);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path = finnor_os, public");
    await client.query("SET LOCAL statement_timeout = 10000");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
    const aggregate = await client.query<{ count: number }>(
      "SELECT count FROM api_rate_limits WHERE bucket_key=$1 AND window_started_at=$2 FOR UPDATE",
      [key, windowStartedAt]);
    const prior = aggregate.rows[0]?.count ?? 0;
    let refundable: number;
    if (markerKey) {
      const marker = await client.query<{ count: number }>(
        "SELECT count FROM api_rate_limits WHERE bucket_key=$1 AND window_started_at=$2 FOR UPDATE",
        [markerKey, windowStartedAt]);
      refundable = marker.rows[0]?.count ?? 0;
    } else {
      // Legacy anonymous refunds can touch only the unmarked remainder.
      // Resolve it under the same daily lock, including pre-upgrade markers.
      const marked = await client.query<{ held: string }>(`
        SELECT coalesce(sum(count),0)::text AS held FROM api_rate_limits
         WHERE window_started_at=$1 AND starts_with(bucket_key,$2)`,
      [windowStartedAt, `budget-reservation:${tenantId}:${provider}:${metric}:${date}:`]);
      refundable = prior - Number(marked.rows[0]!.held);
    }
    if (refundable < 0 || refundable > prior) throw new Error("Inconsistent provider reservation ledger");
    const released = Math.min(amount, refundable);
    if (released > 0) {
      await client.query("UPDATE api_rate_limits SET count=count-$3 WHERE bucket_key=$1 AND window_started_at=$2",
        [key, windowStartedAt, released]);
      // A zero marker prevents replay of a cancelled attempt from buying
      // another grant or a delayed refund from touching a successor.
      if (markerKey) await client.query(
        "UPDATE api_rate_limits SET count=count-$3 WHERE bucket_key=$1 AND window_started_at=$2",
        [markerKey, windowStartedAt, released]);
    }
    await client.query("COMMIT");
    recordProviderBudget({ kind: "release", provider, metric, date, requested: amount, granted: released });
    return prior - released;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Atomically claims one unit against today's cap for (tenant, provider, metric).
 *  Real enforcement, not advisory: if the cap is already hit, the caller must not
 *  proceed with the real provider call. metric distinguishes e.g. "sms" vs "call" vs
 *  "spend_usd" caps on the same provider. */
export async function claimBudget(tenantId: string, provider: string, metric: string, cap: number, amount = 1): Promise<BudgetCheck> {
  const reservation = await reserveBudget(tenantId, provider, metric, cap, amount);
  return { allowed: reservation.allowed, used: reservation.used, cap: reservation.cap };
}

export async function budgetUsage(tenantId: string, provider: string, metric: string): Promise<number> {
  const date = todayBucket();
  const key = bucketKey(tenantId, provider, metric, date);
  const windowStartedAt = new Date(`${date}T00:00:00.000Z`);
  const [row] = await adminDb()
    .select()
    .from(apiRateLimits)
    .where(and(eq(apiRateLimits.bucketKey, key), eq(apiRateLimits.windowStartedAt, windowStartedAt)));
  return row?.count ?? 0;
}
