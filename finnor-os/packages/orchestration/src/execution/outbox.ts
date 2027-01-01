import { canonical, digest } from "../../../governed-execution/src/canonical";
import type { ExecutionGrant } from "./capability";
import type { SagaContract, WriteOperation } from "./saga";

export type ExecutionJson = null | boolean | number | string | readonly ExecutionJson[] | { readonly [key: string]: ExecutionJson };

export interface EvidenceContract {
  readonly expectedDestinationProof: string;
  readonly expectedActor: string;
  readonly expectedAccount: string;
  readonly expectedRequestId: string;
  readonly expectedVersion: string;
  readonly expectedEpoch: number;
}

export interface ExecutionRequest {
  readonly idempotencyKey: string;
  readonly actorId: string;
  readonly version: string;
  readonly target: string;
  readonly adapterId: string;
  readonly action: string;
  readonly operation: WriteOperation;
  readonly deadline: number;
  readonly exposure: number;
  readonly payload: ExecutionJson;
  readonly evidence: EvidenceContract;
  readonly saga: SagaContract;
}

export interface ExecutionEnvelope {
  readonly tenantId: string;
  readonly principalId: string;
  readonly request: ExecutionRequest;
  readonly requestDigest: string;
}

export interface DestinationProof {
  readonly proofId: string;
  readonly tenantId: string;
  readonly target: string;
  readonly actorId: string;
  readonly accountId: string;
  readonly requestId: string;
  readonly version: string;
  readonly epoch: number;
  readonly requestDigest: string;
  readonly destinationProof: string;
}

export type DestinationObservation = { readonly kind: "UNKNOWN" }
  | { readonly kind: "PRESENT" | "FINAL_ABSENCE"; readonly proof: DestinationProof };

export interface ExecutionReader {
  // FINAL_ABSENCE requires an owning record proving this exact operation did not
  // apply and cannot apply later. A missing row, timeout, or 404 is UNKNOWN.
  read(envelope: ExecutionEnvelope): Promise<DestinationObservation>;
}

export interface ExecutionWriter {
  // Begin the send on invocation. The destination must atomically reject stale
  // epochs, bind the request identity, and apply at most once. A response is
  // never evidence; only the separately provisioned reader can prove an effect.
  send(envelope: ExecutionEnvelope): Promise<void>;
}

export type OutboxStatus = "READY" | "AMBIGUOUS_HOLD" | "CONFIRMED" | "UNCREDITED_MISMATCH"
  | "NOT_APPLIED" | "BLOCKED_BEFORE_SEND" | "CANCELLED_BEFORE_SEND";

export interface ExecutionOutboxRecord {
  readonly envelope: ExecutionEnvelope;
  readonly grant: ExecutionGrant;
  readonly poolId: string;
  readonly status: OutboxStatus;
  readonly effectCredit: 0 | 1;
  readonly proof?: DestinationProof;
  readonly remedyKey?: string;
  readonly remedyOf?: string;
}

export type ExecutionReceipt = Omit<ExecutionOutboxRecord, "grant">;

export function receipt({ grant: _grant, ...record }: ExecutionOutboxRecord): ExecutionReceipt {
  return record;
}

export function envelopeFor(tenantId: string, principalId: string, request: ExecutionRequest): ExecutionEnvelope {
  return { tenantId, principalId, request, requestDigest: digest(canonical(["finnor.execution.request.v1", tenantId, principalId, request])) };
}

export function proofMatches(envelope: ExecutionEnvelope, proof: DestinationProof): boolean {
  const { evidence, target } = envelope.request;
  return !!proof.proofId && proof.tenantId === envelope.tenantId && proof.target === target
    && proof.actorId === evidence.expectedActor && proof.accountId === evidence.expectedAccount
    && proof.requestId === evidence.expectedRequestId && proof.version === evidence.expectedVersion
    && proof.epoch === evidence.expectedEpoch && proof.requestDigest === envelope.requestDigest
    && proof.destinationProof === evidence.expectedDestinationProof;
}
