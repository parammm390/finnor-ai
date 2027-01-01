import { createHmac, timingSafeEqual } from "node:crypto";
import { canonical } from "../../../governed-execution/src/canonical";
import { requireExecution, units } from "./store";

export const executionOperations = ["observe", "prepare", "modify", "contact", "commit", "pay"] as const;
export type ExecutionOperation = typeof executionOperations[number];

export interface ExecutionGrantScope {
  readonly allowedOperations: readonly ExecutionOperation[];
  readonly expiresAt: number;
  readonly maxExposure: number;
}

export interface ExecutionGrantBody extends ExecutionGrantScope {
  readonly tenantId: string;
  readonly principalId: string;
  readonly target: string;
  readonly policyVersion: string;
  readonly generation: number;
}

export interface ExecutionGrant {
  readonly body: ExecutionGrantBody;
  readonly caveats: readonly ExecutionGrantScope[];
  readonly signature: string;
}

function mac(secret: Buffer, input: unknown): Buffer {
  return createHmac("sha256", secret).update(canonical(input)).digest();
}

function valid(scope: ExecutionGrantScope): boolean {
  return Array.isArray(scope.allowedOperations) && scope.allowedOperations.length > 0
    && new Set(scope.allowedOperations).size === scope.allowedOperations.length
    && scope.allowedOperations.every(op => executionOperations.includes(op))
    && units(scope.expiresAt) && units(scope.maxExposure);
}

function narrows(prior: ExecutionGrantScope, next: ExecutionGrantScope): boolean {
  return valid(next) && next.expiresAt <= prior.expiresAt && next.maxExposure <= prior.maxExposure
    && next.allowedOperations.every(op => prior.allowedOperations.includes(op));
}

export function signExecutionGrant(secret: Buffer, body: ExecutionGrantBody): ExecutionGrant {
  requireExecution(secret.length >= 32 && valid(body), "INVALID_GRANT");
  return { body: structuredClone(body), caveats: [], signature: mac(secret, ["finnor.execution.grant.v1", body]).toString("hex") };
}

export function attenuateExecutionGrant(grant: ExecutionGrant, scope: ExecutionGrantScope): ExecutionGrant {
  requireExecution(narrows(grant.caveats.at(-1) ?? grant.body, scope), "GRANT_CANNOT_WIDEN");
  return { body: structuredClone(grant.body), caveats: [...structuredClone(grant.caveats), structuredClone(scope)],
    signature: mac(Buffer.from(grant.signature, "hex"), ["finnor.execution.caveat.v1", scope]).toString("hex") };
}

export function verifyExecutionGrant(secret: Buffer, grant: ExecutionGrant): ExecutionGrantScope {
  requireExecution(valid(grant.body) && /^[a-f0-9]{64}$/.test(grant.signature) && Array.isArray(grant.caveats), "INVALID_GRANT");
  let signature = mac(secret, ["finnor.execution.grant.v1", grant.body]);
  let scope: ExecutionGrantScope = grant.body;
  for (const caveat of grant.caveats) {
    requireExecution(narrows(scope, caveat), "GRANT_CANNOT_WIDEN");
    signature = mac(signature, ["finnor.execution.caveat.v1", caveat]);
    scope = caveat;
  }
  requireExecution(timingSafeEqual(signature, Buffer.from(grant.signature, "hex")), "INVALID_GRANT");
  return scope;
}
