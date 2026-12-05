import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, afterAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { closePool, tenants, withTenant } from "@finnor/db";
import { migrate } from "../../packages/db/migrate";
import { reserveProviderBudgetsTx, settleProviderBudgetTx, reclaimProviderBudgetGrantsTx,
  providerBudgetLedgerSnapshot, type ProviderBudgetDispatch, type ProviderBudgetRequirement } from "../../packages/tools/src/provider-budget-ledger";
import { releaseBudget } from "../../packages/tools/src/provider-budget";

const day = "2026-12-04";
let tenantId: string;
const requirement = (provider: string, cap: number, key = randomUUID()): ProviderBudgetRequirement => ({ provider, cap, quantity: 1,
  metric: "capability_submissions", unit: "submissions", reservationKey: key });
const dispatch = (budgets: ProviderBudgetRequirement[], ownerId = randomUUID()): ProviderBudgetDispatch => ({ tenantId, attemptId: randomUUID(), ownerKind: "capability_run", ownerId,
  acceptedDay: day, provider: budgets[0]?.provider ?? "modal", operation: "create", requestDigest: "a".repeat(64), evidence: { jobId: randomUUID(), claimFence: 1 }, budgets });
const reserve = (input: ProviderBudgetDispatch) => withTenant(tenantId, db => reserveProviderBudgetsTx(db, input));
const snapshot = (provider: string, date = day) => withTenant(tenantId, db => providerBudgetLedgerSnapshot(db, tenantId, provider, date));
const accept = (input: ProviderBudgetDispatch, evidenceKey = randomUUID(), evidence: Record<string, unknown> = { providerRequestId: "provider-accepted-1", actualMoney: null }) =>
  withTenant(tenantId, db => settleProviderBudgetTx(db, { tenantId, attemptId: input.attemptId, disposition: "accepted", evidenceKey, evidence }));

describe("atomic provider submission ledger on PostgreSQL", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("This accounting qualification requires a real PostgreSQL DATABASE_URL; it must not silently skip");
    await migrate(process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL);
  }, 120_000);
  beforeEach(async () => {
    delete process.env.FINNOR_PROVIDER_BUDGET_DISJOINT_GRANTS;
    tenantId = randomUUID();
    await withTenant(tenantId, db => db.insert(tenants).values({ id: tenantId, name: "Provider accounting qualification" }));
  });
  afterAll(async () => { delete process.env.FINNOR_PROVIDER_BUDGET_DISJOINT_GRANTS; await closePool(); });

  it("rolls back every new debit and dispatch when the second budget refuses", async () => {
    const input = dispatch([requirement("a_first", 10), requirement("z_second", 0)]);
    expect(await reserve(input)).toEqual({ allowed: false, refusedProvider: "z_second", cap: 0, used: 0 });
    expect(await snapshot("a_first")).toMatchObject({ allocated: "0", unresolved: "0" });
    const counts = await withTenant(tenantId, db => db.execute(sql`SELECT (SELECT count(*) FROM finnor_os.provider_budget_dispatches) AS attempts,
      (SELECT count(*) FROM finnor_os.provider_budget_reservations) AS reservations`));
    expect(counts.rows[0]).toEqual({ attempts: "0", reservations: "0" });
  });

  it("commits its reservation with the caller's fence and rolls it back on fence failure", async () => {
    const input = dispatch([requirement("parallel", 5)]);
    await expect(withTenant(tenantId, async db => { await reserveProviderBudgetsTx(db, input); throw new Error("FINAL_FENCE_EXPIRED"); })).rejects.toThrow("FINAL_FENCE_EXPIRED");
    expect(await snapshot("parallel")).toMatchObject({ allocated: "0", unresolved: "0" });
  });

  it("is idempotent for concurrent exact reservation attempts", async () => {
    const input = dispatch([requirement("parallel", 5)]);
    const results = await Promise.all([reserve(input), reserve(input), reserve(input)]);
    expect(results.every(r => r.allowed)).toBe(true);
    expect(results.filter(r => r.allowed && !r.duplicate)).toHaveLength(1);
    expect(await snapshot("parallel")).toMatchObject({ allocated: "1", unresolved: "1" });
  });

  it("keeps exact owner, operation, accepted day and requirement bindings immutable", async () => {
    const input = dispatch([requirement("parallel", 5)]);
    await reserve(input);
    await expect(reserve({ ...input, ownerId: randomUUID() })).rejects.toThrow("BINDING_MISMATCH");
    await expect(reserve({ ...input, acceptedDay: "2026-12-05" })).rejects.toThrow("BINDING_MISMATCH");
    await expect(reserve({ ...input, operation: "other" })).rejects.toThrow("BINDING_MISMATCH");
    await expect(reserve({ ...input, budgets: [] })).rejects.toThrow("BINDING_MISMATCH");
    await expect(withTenant(tenantId, db => db.execute(sql`UPDATE finnor_os.provider_budget_reservations SET cap=100 WHERE tenant_id=${tenantId}::uuid`)))
      .rejects.toMatchObject({ cause: { message: "PROVIDER_BUDGET_BINDING_IMMUTABLE" } });
    expect(await snapshot("parallel")).toMatchObject({ allocated: "1", unresolved: "1" });
  });

  it("retries a later operation under changed policy while preserving the original debit cap", async () => {
    const ownerId = randomUUID(), original = requirement("modal", 1, ownerId);
    await reserve(dispatch([original], ownerId));
    const later = { ...dispatch([{ ...original, cap: 2 }], ownerId), operation: "stdin" };
    const first = await reserve(later), duplicate = await reserve(later);
    expect(first.allowed && !first.duplicate).toBe(true);
    expect(duplicate.allowed && duplicate.duplicate).toBe(true);
    expect(duplicate.allowed && Number(duplicate.reservations[0]!.cap)).toBe(1);
    await expect(reserve({ ...later, budgets: [{ ...original, cap: 3 }] })).rejects.toThrow("BINDING_MISMATCH");
    const record = await withTenant(tenantId, db => db.execute(sql`SELECT evidence FROM finnor_os.provider_budget_dispatches
      WHERE tenant_id=${tenantId}::uuid AND attempt_id=${later.attemptId}`));
    expect(record.rows[0]!.evidence).toMatchObject({ requestedBudgets: [{ cap: 2 }] });
    expect(await snapshot("modal")).toMatchObject({ allocated: "1", unresolved: "1" });
  });

  it("retains a possible consumption after the worker disappears", async () => {
    const input = dispatch([requirement("parallel", 1)]);
    await reserve(input);
    // The worker has no live state here; a new transaction sees the committed hold.
    expect(await reserve(dispatch([requirement("parallel", 1)]))).toMatchObject({ allowed: false, used: 1 });
    await withTenant(tenantId, db => reclaimProviderBudgetGrantsTx(db, { tenantId, provider: "parallel", metric: "capability_submissions", acceptedDay: day }));
    expect(await snapshot("parallel")).toMatchObject({ allocated: "1", unresolved: "1", released: "0" });
  });

  it("settles delayed provider evidence once and never silently invents money", async () => {
    const input = dispatch([requirement("parallel", 1)]);
    await reserve(input);
    const key = randomUUID(), evidence = { providerRequestId: "p-1", actualMoney: null };
    await Promise.all([accept(input, key, evidence), accept(input, key, evidence)]);
    expect(await snapshot("parallel")).toMatchObject({ allocated: "1", settled: "1", unresolved: "0" });
    const rows = await withTenant(tenantId, db => db.execute(sql`SELECT evidence FROM finnor_os.provider_budget_settlements WHERE tenant_id=${tenantId}::uuid`));
    expect(rows.rows).toHaveLength(1); expect(rows.rows[0]!.evidence).toMatchObject({ actualMoney: null });
    await expect(accept(input, key, { providerRequestId: "p-2", actualMoney: null })).rejects.toThrow("EVIDENCE_CONFLICT");
    await expect(accept(input, randomUUID(), { providerRequestId: "p-2", actualMoney: null })).rejects.toThrow("PROVIDER_EVIDENCE_CONFLICT");
    await accept(input, randomUUID(), { providerRequestId: "p-1", actualMoney: "0.0123", actualMoneyCurrency: "USD" });
    await expect(accept(input, randomUUID(), { providerRequestId: "p-1", actualMoney: "0.013", actualMoneyCurrency: "USD" })).rejects.toThrow("PROVIDER_EVIDENCE_CONFLICT");
    expect(await snapshot("parallel")).toMatchObject({ settled: "1" });
  });

  it("settles a late receipt against the original UTC day, without reopening tomorrow's quota", async () => {
    const input = dispatch([requirement("parallel", 1)]); await reserve(input);
    const next = { ...dispatch([requirement("parallel", 1)]), acceptedDay: "2026-12-05" };
    expect((await reserve(next)).allowed).toBe(true);
    await accept(input);
    expect(await snapshot("parallel", day)).toMatchObject({ allocated: "1", settled: "1", unresolved: "0" });
    expect(await snapshot("parallel", "2026-12-05")).toMatchObject({ allocated: "1", settled: "0", unresolved: "1" });
    await expect(reserve({ ...input, attemptId: randomUUID(), acceptedDay: "2026-12-05" })).rejects.toThrow("BINDING_MISMATCH");
  });

  it("settles only the actual provider and rejects empty or unrelated provider filters", async () => {
    const input = { ...dispatch([requirement("shinka", 1), requirement("modal", 1)]), provider: "modal" };
    await reserve(input);
    for (const providers of [[], ["unknown"], ["shinka"], ["modal", "shinka"]]) {
      await expect(withTenant(tenantId, db => settleProviderBudgetTx(db, { tenantId, attemptId: input.attemptId,
        disposition: "accepted", evidenceKey: randomUUID(), providers, evidence: { providerRequestId: "sandbox-1" } })))
        .rejects.toThrow("SETTLEMENT_PROVIDER_MISMATCH");
    }
    expect(await snapshot("modal")).toMatchObject({ unresolved: "1", settled: "0" });
    await accept(input);
    expect(await snapshot("modal")).toMatchObject({ unresolved: "0", settled: "1" });
    expect(await snapshot("shinka")).toMatchObject({ unresolved: "1", settled: "0" });
  });

  it("journals an accepted unmetered control without inventing a submission debit", async () => {
    const input = { ...dispatch([]), operation: "provider-control" };
    expect((await reserve(input)).allowed).toBe(true);
    await accept(input);
    const result = await withTenant(tenantId, db => db.execute(sql`SELECT d.state,s.reservation_ids FROM finnor_os.provider_budget_dispatches d
      JOIN finnor_os.provider_budget_settlements s USING(tenant_id,attempt_id) WHERE d.tenant_id=${tenantId}::uuid AND d.attempt_id=${input.attemptId}`));
    expect(result.rows).toEqual([{ state: "accepted", reservation_ids: [] }]);
    expect(await snapshot("modal")).toMatchObject({ allocated: "0", settled: "0", unresolved: "0" });
  });

  it("releases only trusted definite pre-send evidence, idempotently", async () => {
    const input = dispatch([requirement("modal", 1)]); await reserve(input);
    await expect(withTenant(tenantId, db => settleProviderBudgetTx(db, { tenantId, attemptId: input.attemptId, evidenceKey: "missing-proof", disposition: "not_dispatched", evidence: {} })))
      .rejects.toThrow("EVIDENCE_REQUIRED");
    const settlement = { tenantId, attemptId: input.attemptId, evidenceKey: randomUUID(), disposition: "not_dispatched" as const,
      evidence: { dispatchDisposition: "NOT_DISPATCHED", actualMoney: "0" } };
    await withTenant(tenantId, db => settleProviderBudgetTx(db, settlement));
    await withTenant(tenantId, db => settleProviderBudgetTx(db, settlement));
    expect(await snapshot("modal")).toMatchObject({ allocated: "0", released: "1" });
    await expect(reserve(input)).rejects.toThrow("RELEASED_ATTEMPT_CANNOT_REDISPATCH");
    await expect(accept(input)).rejects.toThrow("DISPOSITION_CONFLICT");
    expect((await reserve(dispatch([requirement("modal", 1)]))).allowed).toBe(true);
  });

  it("refuses legacy refunds of ledger-owned possible consumption", async () => {
    const item = requirement("modal", 1), input = dispatch([item]); await reserve(input);
    await expect(releaseBudget(tenantId, "modal", "capability_submissions", 1, day, item.reservationKey)).rejects.toThrow("PROVIDER_BUDGET_EVIDENCE_REQUIRED");
    expect(await snapshot("modal")).toMatchObject({ allocated: "1", unresolved: "1" });
  });

  it("retains the existing Shinka debit when a new Modal child is refused", async () => {
    const ownerId = randomUUID(), shinka = requirement("shinka", 1, ownerId), parent = dispatch([shinka], ownerId);
    await reserve(parent);
    const child = dispatch([shinka, requirement("modal", 0, `${ownerId}:${randomUUID()}`)], ownerId);
    expect(await reserve(child)).toMatchObject({ allowed: false, refusedProvider: "modal" });
    expect(await snapshot("shinka")).toMatchObject({ allocated: "1", unresolved: "1" });
    expect(await snapshot("modal")).toMatchObject({ allocated: "0", unresolved: "0" });
  });

  it("journals Modal create and stdin separately while consuming one sandbox debit", async () => {
    const owner = randomUUID(), item = requirement("modal", 1, owner), create = dispatch([item], owner);
    const supply = { ...dispatch([item], owner), operation: "stdin" };
    await reserve(create); await accept(create); await reserve(supply);
    const count = await withTenant(tenantId, db => db.execute(sql`SELECT (SELECT count(*) FROM finnor_os.provider_budget_dispatches WHERE tenant_id=${tenantId}::uuid) AS attempts,
      (SELECT count(*) FROM finnor_os.provider_budget_reservations WHERE tenant_id=${tenantId}::uuid) AS debits`));
    expect(count.rows[0]).toEqual({ attempts: "2", debits: "1" });
    expect(await snapshot("modal")).toMatchObject({ allocated: "1", settled: "1" });
  });

  it("enforces the same hard cap across competing disjoint reservations", async () => {
    process.env.FINNOR_PROVIDER_BUDGET_DISJOINT_GRANTS = "1";
    const results = await Promise.all(Array.from({ length: 24 }, () => reserve(dispatch([requirement("parallel", 8)]))));
    expect(results.filter(result => result.allowed)).toHaveLength(8);
    expect(results.filter(result => !result.allowed)).toHaveLength(16);
    expect(await snapshot("parallel")).toMatchObject({ allocated: "8", unresolved: "8", unused: "0" });
  });

  it("lets another worker use free credit while the shared counter and one grant are locked", async () => {
    process.env.FINNOR_PROVIDER_BUDGET_DISJOINT_GRANTS = "1";
    await reserve(dispatch([requirement("parallel", 100)]));
    let started!: () => void, release!: () => void;
    const locked = new Promise<void>(resolve => { started = resolve; }), wait = new Promise<void>(resolve => { release = resolve; });
    const locker = withTenant(tenantId, async db => {
      await db.execute(sql`SELECT bucket_key FROM finnor_os.api_rate_limits WHERE bucket_key=${`budget:${tenantId}:parallel:capability_submissions:${day}`} FOR UPDATE`);
      await db.execute(sql`SELECT id FROM finnor_os.provider_budget_grants WHERE tenant_id=${tenantId}::uuid AND remaining>0 ORDER BY id FOR UPDATE LIMIT 1`);
      started(); await wait;
    });
    await locked;
    try {
      const result = await Promise.race([reserve(dispatch([requirement("parallel", 100)])), new Promise<"blocked">((resolve) => { setTimeout(() => resolve("blocked"), 1500); })]);
      expect(result).not.toBe("blocked"); expect(typeof result === "object" && result.allowed).toBe(true);
    } finally { release(); await locker; }
    expect(await snapshot("parallel")).toMatchObject({ allocated: "25", unresolved: "2", unused: "23" });
  });

  it("waits for a locked remaining grant instead of reporting a false quota refusal", async () => {
    process.env.FINNOR_PROVIDER_BUDGET_DISJOINT_GRANTS = "1";
    await reserve(dispatch([requirement("parallel", 2)]));
    let started!: () => void, release!: () => void;
    const locked = new Promise<void>(resolve => { started = resolve; }), wait = new Promise<void>(resolve => { release = resolve; });
    const locker = withTenant(tenantId, async db => {
      await db.execute(sql`SELECT id FROM finnor_os.provider_budget_grants WHERE tenant_id=${tenantId}::uuid AND remaining>0 FOR UPDATE`);
      started(); await wait;
    });
    await locked;
    const pending = reserve(dispatch([requirement("parallel", 2)]));
    await new Promise(resolve => setTimeout(resolve, 60)); release(); await locker;
    expect((await pending).allowed).toBe(true);
    expect(await snapshot("parallel")).toMatchObject({ allocated: "2", unresolved: "2", unused: "0" });
  });

  it("reclaims only free grants when the applicable cap decreases", async () => {
    process.env.FINNOR_PROVIDER_BUDGET_DISJOINT_GRANTS = "1";
    await reserve(dispatch([requirement("parallel", 100)]));
    // Explicit administrative reclamation is separately committed; an atomic
    // rejected dispatch correctly rolls back all changes within its savepoint.
    await withTenant(tenantId, db => reclaimProviderBudgetGrantsTx(db, { tenantId, provider: "parallel", metric: "capability_submissions", acceptedDay: day, keepCap: 1 }));
    expect(await reserve(dispatch([requirement("parallel", 1)]))).toMatchObject({ allowed: false, used: 1 });
    expect(await snapshot("parallel")).toMatchObject({ allocated: "1", unresolved: "1", unused: "0", released: "0" });
  });

  it("adopts an old idempotency marker without double charging the existing quota", async () => {
    const ownerId = randomUUID(), item = requirement("parallel", 1, ownerId);
    await withTenant(tenantId, db => db.execute(sql`INSERT INTO finnor_os.api_rate_limits(bucket_key,window_started_at,count) VALUES
      (${`budget:${tenantId}:parallel:capability_submissions:${day}`},${`${day}T00:00:00Z`}::timestamptz,1),
      (${`budget-reservation:${tenantId}:parallel:capability_submissions:${day}:${ownerId}`},${`${day}T00:00:00Z`}::timestamptz,1)`));
    const input = dispatch([item], ownerId), adopted = await reserve(input);
    expect(adopted.allowed).toBe(true);
    expect(adopted.allowed && adopted.reservations[0]).toMatchObject({ legacy_adopted: true, cap_source: "current_policy_at_legacy_adoption", grant_id: null });
    await expect(withTenant(tenantId, db => settleProviderBudgetTx(db, { tenantId, attemptId: input.attemptId, evidenceKey: randomUUID(),
      disposition: "not_dispatched", evidence: { dispatchDisposition: "NOT_DISPATCHED", actualMoney: "0" } })))
      .rejects.toThrow("LEGACY_CONSUMPTION_UNRESOLVED");
    expect(await snapshot("parallel")).toMatchObject({ allocated: "1", unresolved: "1" });
  });

  it("adopts legacy consumption before touching another worker's unused disjoint credit", async () => {
    process.env.FINNOR_PROVIDER_BUDGET_DISJOINT_GRANTS = "1";
    const ownerId = randomUUID(), item = requirement("parallel", 100, ownerId);
    await withTenant(tenantId, db => db.execute(sql`INSERT INTO finnor_os.api_rate_limits(bucket_key,window_started_at,count) VALUES
      (${`budget:${tenantId}:parallel:capability_submissions:${day}`},${`${day}T00:00:00Z`}::timestamptz,1),
      (${`budget-reservation:${tenantId}:parallel:capability_submissions:${day}:${ownerId}`},${`${day}T00:00:00Z`}::timestamptz,1)`));
    await reserve(dispatch([requirement("parallel", 100)]));
    const before = await snapshot("parallel");
    expect(before).toMatchObject({ allocated: "26", unresolved: "1", unused: "24" });
    const adopted = await reserve(dispatch([item], ownerId));
    expect(adopted.allowed && adopted.reservations[0]).toMatchObject({ legacy_adopted: true, cap_source: "current_policy_at_legacy_adoption", grant_id: null });
    expect(await snapshot("parallel")).toMatchObject({ allocated: before.allocated, unused: before.unused, unresolved: "2" });
  });

  it("keeps central allocation as default and reports each real debit independently", async () => {
    const first = dispatch([requirement("parallel", 2)]), second = dispatch([requirement("parallel", 2)]);
    await reserve(first); await reserve(second);
    expect(await reserve(dispatch([requirement("parallel", 2)]))).toMatchObject({ allowed: false });
    const grants = await withTenant(tenantId, db => db.execute(sql`SELECT count(*) FROM finnor_os.provider_budget_grants WHERE tenant_id=${tenantId}::uuid`));
    expect(grants.rows[0]!.count).toBe("0");
    expect(await snapshot("parallel")).toMatchObject({ allocated: "2", unresolved: "2", unused: "0" });
  });
});
