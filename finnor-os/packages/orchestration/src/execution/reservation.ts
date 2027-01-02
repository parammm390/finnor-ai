import { type ExecutionTransaction, requireExecution, units } from "./store";

interface ExposurePool {
  readonly limit: number;
  readonly held: number;
  readonly settled: number;
}

export async function setExposureLimit(tx: ExecutionTransaction, poolId: string, limit: number): Promise<void> {
  const pool = await tx.get<ExposurePool>("exposure", poolId);
  requireExecution(units(limit) && limit >= (pool?.held ?? 0) + (pool?.settled ?? 0), "EXPOSURE_LIMIT");
  await tx.put("exposure", poolId, { held: 0, settled: 0, ...pool, limit });
}

export async function checkExposure(tx: ExecutionTransaction, poolId: string, maxExposure: number, additional: number) {
  const pool = await tx.get<ExposurePool>("exposure", poolId);
  requireExecution(pool && units(additional)
    && additional <= Math.min(maxExposure, pool.limit) - pool.held - pool.settled, "EXPOSURE_LIMIT");
  return pool;
}

export async function reserveExposure(tx: ExecutionTransaction, poolId: string, maxExposure: number, amount: number): Promise<void> {
  const pool = await checkExposure(tx, poolId, maxExposure, amount);
  await tx.put("exposure", poolId, { ...pool, held: pool.held + amount });
}

export async function resolveExposure(tx: ExecutionTransaction, poolId: string, amount: number, settled: boolean): Promise<void> {
  const pool = await tx.get<ExposurePool>("exposure", poolId);
  requireExecution(pool && units(amount) && amount <= pool.held, "EXPOSURE_INVARIANT");
  await tx.put("exposure", poolId, { ...pool, held: pool.held - amount, settled: pool.settled + (settled ? amount : 0) });
}
