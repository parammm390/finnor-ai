import { AsyncLocalStorage } from "node:async_hooks";
import type { PoolClient as Client } from "pg";
import { withTenantClientTransaction } from "@finnor/db";
import { PRIVATE_EQUITY_VERTICAL_KEY, PeDomainError, type PeMutationContext } from "./types";
import type { SqlRow } from "./repository";

export function assertPeText(value: string, label: string): void {
  if (!value.trim()) throw new PeDomainError("PE_INVALID_INPUT", `${label} is required`);
}

function camelKey(key: string): string {
  return key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

export function shapePeRow(row: SqlRow): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [camelKey(key), value]));
}

export function peProvenance(ctx: PeMutationContext): {
  sourceSystem: string;
  externalId: string | null;
  createdBy: string;
  observedAt: Date | null;
} {
  const createdBy = ctx.provenance?.createdBy ?? ctx.auth.employeeId ?? ctx.auth.userId;
  assertPeText(createdBy, "createdBy");
  return {
    sourceSystem: ctx.provenance?.sourceSystem?.trim() || "@finnor/private-equity",
    externalId: ctx.provenance?.externalId?.trim() || null,
    createdBy,
    observedAt: ctx.provenance?.observedAt ?? null,
  };
}

const canvasReadScope = new AsyncLocalStorage<{ context: PeMutationContext; client: Client }>();

/** Join existing PE read owners to a caller's read-only, tenant-scoped snapshot. */
export async function withPeReadClient<T>(ctx: PeMutationContext, client: Client, read: () => Promise<T>): Promise<T> {
  await assertActivePeVertical(ctx, client);
  return canvasReadScope.run({ context: ctx, client }, read);
}

async function assertActivePeVertical(ctx: PeMutationContext, client: Client): Promise<void> {
  const active = await client.query<{ vertical_key: string | null }>(
    "SELECT finnor_os.active_tenant_vertical($1::uuid) AS vertical_key", [ctx.auth.tenantId],
  );
  const actual = active.rows[0]?.vertical_key ?? null;
  if (actual !== PRIVATE_EQUITY_VERTICAL_KEY) {
    throw new PeDomainError("PE_VERTICAL_INACTIVE", "Private Equity is not the authenticated tenant's active vertical", { activeVertical: actual });
  }
}

export async function bindPeActor(ctx: PeMutationContext, client: Client, source: ReturnType<typeof peProvenance>) {
  await client.query("SELECT set_config('app.pe_actor', $1, true), set_config('app.pe_source', $2, true)", [
    source.createdBy,
    source.sourceSystem,
  ]);
  await assertActivePeVertical(ctx, client);
}

// A read must never need to load effect handlers or their worker dependencies.
export async function readPeSnapshot<T>(
  ctx: PeMutationContext, fn: (client: Client) => Promise<T>,
  options: { isolation?: "read committed" | "repeatable read" | "serializable"; retryReadLock?: "snapshot" } = {},
): Promise<T> {
  const read = canvasReadScope.getStore();
  if (read?.context === ctx) return fn(read.client);
  const source = peProvenance(ctx);
  return withTenantClientTransaction(ctx.auth.tenantId, {
    userId: ctx.auth.userId, isolation: options.isolation ?? "repeatable read", readOnly: true,
    retryReadLock: options.retryReadLock,
  }, async client => {
    await bindPeActor(ctx, client, source);
    return fn(client);
  });
}
