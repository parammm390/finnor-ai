import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { lockTenantMaterialCutTx, type Db } from "@finnor/db";
import { tx } from "./owner-context";
import type { PeMutationContext } from "./types";

type Key = readonly [owner: string, ...identity: string[]];
export type MaterialAccess = { key: Key; mode: "read" | "write" };
export type MaterialPlan = readonly MaterialAccess[] | ((client: PoolClient) => Promise<readonly MaterialAccess[]>);
const sharedMaterialClients = new WeakSet<PoolClient>();

export function hasSharedMaterialFence(client: PoolClient): boolean {
  return sharedMaterialClients.has(client);
}

export function materialRead(owner: string, ...identity: string[]): MaterialAccess {
  return { key: [owner, ...identity], mode: "read" };
}

export function materialWrite(owner: string, ...identity: string[]): MaterialAccess {
  return { key: [owner, ...identity], mode: "write" };
}

/** The tenant lock is shared with other scoped operations and exclusive for every
 * legacy owner and material-source trigger. Plan discovery may read immutable
 * links. Mutable facts and authority are checked after all owner locks are held. */
export function scopedMaterialTx<T>(ctx: PeMutationContext, plan: MaterialPlan, body: (client: PoolClient, db: Db) => Promise<T>) {
  return tx(ctx, async (client, db) => {
    const tenant = ctx.auth.tenantId.toLowerCase();
    await lockTenantMaterialCutTx(db, tenant, "shared");
    const access = typeof plan === "function" ? await plan(client) : plan;
    const locks = new Map<string, { high: number; low: number; write: boolean }>();
    for (const { key, mode } of access) {
      const hash = createHash("sha256").update(JSON.stringify(["finnor-material-owner-v1", tenant, key])).digest();
      const high = hash.readInt32BE(0), low = hash.readInt32BE(4);
      const scheduleKey = `${high}:${low}`;
      locks.set(scheduleKey, { high, low, write: mode === "write" || Boolean(locks.get(scheduleKey)?.write) });
    }
    // The two-integer advisory namespace is separate from the legacy bigint
    // gate. Order by the physical lock key, including after hash collisions.
    // Each volatile lock call is in the SELECT projection after the ORDER BY.
    const ordered = [...locks.values()];
    if (ordered.length) await client.query(`
      SELECT CASE WHEN wants_write THEN pg_advisory_xact_lock(high,low)
                  ELSE pg_advisory_xact_lock_shared(high,low) END
      FROM unnest($1::int[], $2::int[], $3::boolean[]) AS locks(high,low,wants_write)
      ORDER BY high,low`, [ordered.map(lock => lock.high), ordered.map(lock => lock.low), ordered.map(lock => lock.write)]);
    sharedMaterialClients.add(client);
    try {
      return await body(client, db);
    } finally {
      sharedMaterialClients.delete(client);
    }
  });
}
