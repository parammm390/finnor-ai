import type { ExecutionEnvelope, DestinationObservation, DestinationProof, ExecutionReader, ExecutionWriter, ExecutionJson } from "./outbox";
import { key, type ExecutionTransaction, PostgresExecutionStore, requireExecution } from "./store";

interface DestinationEntry {
  readonly observation: Exclude<DestinationObservation, { kind: "UNKNOWN" }>;
}

export interface DestinationIdentity {
  readonly actorId: string;
  readonly accountId: string;
}

// Destination owner installs this on its own database. The callback performs the
// actual business mutation in the destination transaction, never in the broker DB.
export class PostgresFencedWriter implements ExecutionWriter {
  constructor(private readonly destination: PostgresExecutionStore, private readonly adapterId: string,
    private readonly identity: DestinationIdentity,
    private readonly apply: (tx: ExecutionTransaction, input: {
      readonly target: string;
      readonly action: string;
      readonly operation: ExecutionEnvelope["request"]["operation"];
      readonly payload: ExecutionJson;
      readonly exposure: number;
    }) => Promise<{ readonly proofId: string; readonly destinationProof: string; readonly version: string }>,
    private readonly now: () => number = Date.now) {}

  async send(envelope: ExecutionEnvelope): Promise<void> {
    const { tenantId, request, requestDigest } = envelope;
    const { evidence } = request;
    requireExecution(request.adapterId === this.adapterId && evidence.expectedActor === this.identity.actorId
      && evidence.expectedAccount === this.identity.accountId, "DESTINATION_IDENTITY_MISMATCH");
    await this.destination.transact({ auth: { tenantId, userId: this.identity.actorId } }, async tx => {
      const resource = key(this.adapterId, this.identity.accountId, request.target);
      const id = key(resource, request.idempotencyKey);
      const prior = await tx.get<DestinationEntry>("destination-receipt", id);
      if (prior) {
        requireExecution(prior.observation.kind === "PRESENT" && prior.observation.proof.requestDigest === requestDigest,
          "DESTINATION_REQUEST_CONFLICT");
        return;
      }
      const floor = await tx.get<number>("destination-fence", resource) ?? 0;
      requireExecution(Number.isSafeInteger(evidence.expectedEpoch) && evidence.expectedEpoch > floor, "DESTINATION_STALE_FENCE");
      requireExecution(this.now() < request.deadline, "DESTINATION_EXPIRED");
      const observed = await this.apply(tx, { target: request.target, action: request.action,
        operation: request.operation, payload: request.payload, exposure: request.exposure });
      const proof: DestinationProof = { ...observed, tenantId, target: request.target, actorId: this.identity.actorId,
        accountId: this.identity.accountId, requestId: request.idempotencyKey, epoch: evidence.expectedEpoch, requestDigest };
      const entry: DestinationEntry = { observation: { kind: "PRESENT", proof } };
      await tx.put("destination-receipt", id, entry);
      await tx.put("destination-fence", resource, evidence.expectedEpoch);
    });
  }

  // Called by the destination operator, not the worker. The same lock and
  // unique identity as send make absence final rather than a momentary 404.
  async sealExpiredAbsence(envelope: ExecutionEnvelope, proofId: string): Promise<void> {
    const { tenantId, request, requestDigest } = envelope;
    const { evidence } = request;
    requireExecution(proofId && request.adapterId === this.adapterId && evidence.expectedActor === this.identity.actorId
      && evidence.expectedAccount === this.identity.accountId, "DESTINATION_IDENTITY_MISMATCH");
    await this.destination.transact({ auth: { tenantId, userId: this.identity.actorId } }, async tx => {
      requireExecution(this.now() >= request.deadline, "DESTINATION_REQUEST_STILL_LIVE");
      const id = key(key(this.adapterId, this.identity.accountId, request.target), request.idempotencyKey);
      requireExecution(!await tx.get<DestinationEntry>("destination-receipt", id), "DESTINATION_REQUEST_ALREADY_RECORDED");
      const proof: DestinationProof = { proofId, tenantId, target: request.target, actorId: this.identity.actorId,
        accountId: this.identity.accountId, requestId: request.idempotencyKey, epoch: evidence.expectedEpoch, requestDigest,
        version: request.version, destinationProof: evidence.expectedDestinationProof };
      const entry: DestinationEntry = { observation: { kind: "FINAL_ABSENCE", proof } };
      await tx.put("destination-receipt", id, entry);
    });
  }
}

export class PostgresEffectReader implements ExecutionReader {
  constructor(private readonly destination: PostgresExecutionStore, private readonly adapterId: string,
    private readonly accountId: string, private readonly readerId: string) {}

  read(envelope: ExecutionEnvelope): Promise<DestinationObservation> {
    const { tenantId, request } = envelope;
    return this.destination.inspect({ auth: { tenantId, userId: this.readerId } }, async tx => {
      requireExecution(request.adapterId === this.adapterId, "DESTINATION_IDENTITY_MISMATCH");
      const resource = key(this.adapterId, this.accountId, request.target);
      const entry = await tx.get<DestinationEntry>("destination-receipt", key(resource, request.idempotencyKey));
      return entry?.observation ?? { kind: "UNKNOWN" };
    });
  }
}
