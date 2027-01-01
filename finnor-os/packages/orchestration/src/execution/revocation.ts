import { type ExecutionTransaction, requireExecution } from "./store";

interface PrincipalScopes {
  readonly generation: number;
  readonly departed: boolean;
}

export async function principalScopes(tx: ExecutionTransaction, principalId: string): Promise<PrincipalScopes> {
  return await tx.get<PrincipalScopes>("principal", principalId) ?? { generation: 0, departed: false };
}

export async function revokePrincipalScopes(tx: ExecutionTransaction, principalId: string, departed: boolean): Promise<void> {
  const current = await principalScopes(tx, principalId);
  requireExecution(current.generation < Number.MAX_SAFE_INTEGER, "SCOPE_GENERATION_EXHAUSTED");
  await tx.put("principal", principalId, { generation: current.generation + 1, departed: current.departed || departed });
}
